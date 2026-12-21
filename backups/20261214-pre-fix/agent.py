"""Autonomous NIFTY options-buying agent.

This module is the brain that ties the existing services together. It never
invents market data and never sends an order that has not passed the risk
engine. When it cannot see enough information to act confidently it must return
``NO_TRADE``.

Design rules
------------
* Quant rules only. No conversational model decides or submits an order.
* Option buying only. ``BUY_CE`` and ``BUY_PE`` are the only entry decisions.
* Paper and live ledgers stay separate; the position manager may monitor both
  ledgers so a mode change or pause cannot abandon an existing position.
* Live order placement is delegated to ``services.live`` which enforces the
  runtime switch, the armed state and the broker session.
* Manual actions are limited to a single emergency exit; there is no manual
  entry path in this module or its routes.
"""

from __future__ import annotations

import logging
import math
import threading
import time
import copy
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_DOWN
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from ..config import settings
from ..models import (
    AgentActivityLog,
    AiDecision,
    AiModel,
    AiModelVersion,
    DailyPerformance,
    Instrument,
    LiveOrder,
    LivePosition,
    MarketIndicator,
    PaperAccount,
    PaperOrder,
    PaperPosition,
    SystemSetting,
    TradeJournal,
)
from . import broker as broker_service
from . import execution as execution_service
from . import live as live_service
from . import market as market_service
from . import market_calendar
from . import notifications as notification_service
from . import paper as paper_service
from . import indicator_advisor
from . import indicators as indicator_service
from . import strategy_engine
from .option_analysis import assess_contract_candles, build_technical_quality
from . import risk as risk_service
from .rationale import clean_rationale
from .audit import record

logger = logging.getLogger("karna.agent")
IST = ZoneInfo(settings.timezone)

MODE_KEY = "agent.mode"
CONFIG_KEY = "agent.config"
ENABLED_KEY = "agent.enabled"
PAPER_SWITCH_KEY = "agent.paper_switch_pending"

MODE_PAPER = "paper"
MODE_LIVE = "live"
VALID_MODES = {MODE_PAPER, MODE_LIVE}

DECISION_BUY_CE = "BUY_CE"
DECISION_BUY_PE = "BUY_PE"
DECISION_NO_TRADE = "NO_TRADE"

# Risk allocation. The AI sizes within these guardrails, never beyond.
MIN_CANDLES = 20
EMA_FAST = 9
EMA_SLOW = 21

# Entry-quality guards. Speed must never override validation.
MAX_TICK_AGE_SECONDS = market_service.OPTION_TICK_MAX_AGE_SECONDS  # reject stale premium data
MAX_SPREAD_PCT = Decimal("6")       # reject illiquid / wide-spread contracts
MIN_REWARD_RISK = Decimal("1.3")    # target distance must justify stop distance
MAX_ENTRY_SLIPPAGE_PCT = Decimal("2")  # limit price cap for live fills
EXECUTION_BUFFER_PCT = Decimal("2")    # headroom for charges, taxes and fill price
MAX_STRIKE_DISTANCE_PCT = Decimal("4")  # never chase a strike far from spot
MAX_SCANNED_OPTIONS_PER_SIDE = 21  # same 21-strike window subscribed by the market stream
MAX_TECHNICAL_CANDIDATES_PER_SIDE = 3
MIN_CONTRACT_QUALITY_SCORE = 60
OPTION_RESPONSE_LOOKBACK_SECONDS = 120
OPTION_RESPONSE_MIN_SPAN_SECONDS = 60
OPTION_RESPONSE_MAX_TICK_SKEW_SECONDS = 45
OPTION_RESPONSE_MIN_SPOT_MOVE_PCT = Decimal("0.03")
OPTION_RESPONSE_EXIT_AFTER_SECONDS = 300  # one five-minute strategy candle
OPTION_RESPONSE_EXIT_MIN_SPOT_MOVE_PCT = Decimal("0.10")
AUTO_SQUARE_OFF_START_DATE = date(2026, 12, 10)
ENTRY_CUTOFF_MINUTE_OF_DAY = 15 * 60
AUTO_SQUARE_OFF_MINUTE_OF_DAY = 15 * 60 + 10
AUTO_SQUARE_OFF_RETRY_SECONDS = 30

_WORKER_STOP = threading.Event()
_WORKER_THREAD: threading.Thread | None = None
_WORKER_LOCK = threading.Lock()
WORKER_TICK_SECONDS = 2.5
_SCANNER_CACHE_LOCK = threading.Lock()
_SCANNER_CACHE: tuple[float, tuple, dict] | None = None
SCANNER_CACHE_SECONDS = 4.0
_STATUS_CACHE_LOCK = threading.Lock()
_STATUS_BUILD_LOCK = threading.Lock()
_STATUS_CACHE: dict[str, Any] | None = None
_STATUS_CACHE_UPDATED_MONOTONIC: float | None = None
_STATUS_REFRESH_STARTED = False
_STATUS_REFRESH_LAST_REQUEST = 0.0
STATUS_REFRESH_MIN_SECONDS = 3.0
STATUS_STALE_SECONDS = 15.0
_LAST_ANALYSIS: dict[str, Any] | None = None
_LAST_ANALYSIS_AT: datetime | None = None
_LAST_CYCLE_AT: datetime | None = None
_LAST_CYCLE_ERROR: str | None = None


class AgentError(RuntimeError):
    pass


class AgentRejected(AgentError):
    """A guard rejected an action; the message is safe to show."""


class AgentModeBlocked(AgentRejected):
    """Paper mode cannot be selected until all live positions are closed."""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _dec(value: Any) -> Decimal:
    return Decimal(str(value))


def _num(value: Any) -> float | None:
    return None if value is None else float(value)


def _timestamp_age_seconds(value: Any) -> float | None:
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    moment = value.replace(tzinfo=IST) if value.tzinfo is None else value.astimezone(IST)
    return (_now() - moment).total_seconds()


def _direction_alignment_score(ensemble: dict, option_type: str) -> int | None:
    """Return directional family alignment on 0-100; this is not a probability."""
    votes = ensemble.get("family_votes") or []
    if not votes:
        return None
    desired = strategy_engine.BULLISH if option_type == "CE" else strategy_engine.BEARISH
    opposing = strategy_engine.BEARISH if desired == strategy_engine.BULLISH else strategy_engine.BULLISH
    signed = sum(
        float(item.get("confidence") or 0.0)
        * (1 if item.get("direction") == desired else -1 if item.get("direction") == opposing else 0)
        for item in votes
    )
    return max(0, min(100, round(50 + 50 * signed / len(votes))))


def _market_regime(ensemble: dict, direction_scores: dict[str, int], indicators: dict) -> str:
    direction = ensemble.get("direction")
    if not ensemble.get("quorum_met") or direction not in {"bullish", "bearish"}:
        return "SIDEWAYS"
    score = direction_scores.get("CE" if direction == "bullish" else "PE")
    if score is None:
        return "SIDEWAYS"
    adx = indicators.get("adx14")
    if direction == "bullish":
        return "STRONG BULLISH" if score >= 78 and adx is not None and adx >= 25 else "BULLISH"
    return "STRONG BEARISH" if score >= 78 and adx is not None and adx >= 25 else "BEARISH"


def _persist_indicator_snapshot(
    db: Session,
    *,
    token: int | str | None,
    timestamp: Any,
    metrics: dict[str, Any] | None,
    layer: str,
) -> int:
    """Idempotently persist one candle's numeric indicator snapshot."""
    if not token or not isinstance(timestamp, datetime) or not metrics:
        return 0
    rows = []
    for name, value in metrics.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        if not math.isfinite(float(value)):
            continue
        rows.append({
            "instrument_token": int(token),
            "interval": "FIVE_MINUTE",
            "ts": timestamp,
            "name": str(name)[:32],
            "value": float(value),
            "params": {"source": "angel_one", "layer": layer},
        })
    if not rows:
        return 0
    statement = pg_insert(MarketIndicator.__table__).values(rows)
    db.execute(
        statement.on_conflict_do_nothing(
            constraint="uq_market_indicators_token_interval_ts_name"
        )
    )
    return len(rows)


def _now() -> datetime:
    return datetime.now(IST)


def _today() -> datetime:
    return _now().replace(hour=0, minute=0, second=0, microsecond=0)


def _get_setting(db: Session, key: str, default: dict | None = None) -> dict:
    row = db.get(SystemSetting, key)
    if row is None or not isinstance(row.value, dict):
        return default or {}
    return row.value


def _put_setting(db: Session, key: str, value: dict) -> None:
    row = db.get(SystemSetting, key)
    if row is None:
        db.add(SystemSetting(key=key, value=value, is_secret=False))
    else:
        row.value = value


def _paper_switch_pending(db: Session) -> bool:
    return bool(_get_setting(db, PAPER_SWITCH_KEY).get("pending"))


def cancel_paper_switch(db: Session, *, actor_id: int | None) -> dict:
    """Resume live entries and cancel a queued switch-to-paper request."""
    was_pending = _paper_switch_pending(db)
    _put_setting(
        db,
        PAPER_SWITCH_KEY,
        {"pending": False, "changed_at": _now().isoformat(), "actor_id": actor_id},
    )
    if was_pending:
        record(
            db,
            agent="agent",
            action="agent.mode.paper_cancelled",
            detail="Pending switch to PAPER was cancelled by operator.",
            context={"actor_id": actor_id},
        )
    db.commit()
    return {"pending": False}


# ---------------------------------------------------------------------------
# Execution mode — one global switch, default PAPER on every startup
# ---------------------------------------------------------------------------

def get_mode(db: Session) -> str:
    value = _get_setting(db, MODE_KEY, {"mode": MODE_PAPER})
    mode = str(value.get("mode", MODE_PAPER)).lower()
    if mode not in VALID_MODES:
        return MODE_PAPER
    # Live mode is only reported live while the runtime switch is enabled and
    # the broker session is still armed and connected.
    if mode == MODE_LIVE:
        if not live_service.is_armed(db):
            return MODE_PAPER
    return mode


def set_mode(db: Session, mode: str, *, phrase: str | None, actor_id: int | None) -> dict:
    mode = (mode or "").strip().lower()
    if mode not in VALID_MODES:
        raise AgentRejected("Mode must be 'paper' or 'live'.")

    if mode == MODE_PAPER:
        # Reconcile against Angel One before trusting the local open-position
        # list. If sync fails, the local open rows remain the fail-safe blocker.
        if live_service.is_armed(db):
            try:
                live_service.sync_positions(db)
            except Exception as exc:  # noqa: BLE001 - local open rows still block
                db.rollback()
                logger.warning("Could not sync live positions before paper switch: %s", exc)
        open_live_positions = db.scalars(
            select(LivePosition)
            .where(LivePosition.status.in_(("OPEN", "CLOSING")))
            .order_by(LivePosition.opened_at)
        ).all()
        if open_live_positions:
            symbols = ", ".join(dict.fromkeys(row.symbol for row in open_live_positions))
            _put_setting(
                db,
                PAPER_SWITCH_KEY,
                {"pending": True, "changed_at": _now().isoformat(), "actor_id": actor_id},
            )
            record(
                db,
                agent="agent",
                action="agent.mode.paper_waiting",
                detail=f"Paper mode is waiting for live position(s) to close: {symbols}.",
                context={"actor_id": actor_id},
            )
            db.commit()
            raise AgentModeBlocked(
                f"Paper mode is waiting for live position(s) to close: {symbols}. "
                "Live mode will remain active until every position is closed."
            )
        unresolved_live_orders = db.scalars(
            select(LiveOrder)
            .where(
                LiveOrder.status.in_(
                    (
                        "SUBMITTED",
                        "OPEN",
                        "PARTIAL",
                        "PARTIALLY_FILLED",
                        "UNKNOWN",
                        "SUBMISSION_PENDING",
                        "POSITION_RECONCILIATION_REQUIRED",
                    )
                )
            )
            .order_by(LiveOrder.placed_at)
        ).all()
        if unresolved_live_orders:
            symbols = ", ".join(dict.fromkeys(row.symbol for row in unresolved_live_orders))
            raise AgentModeBlocked(
                f"Paper mode is waiting for live order reconciliation: {symbols}. "
                "Sync broker orders and positions before switching modes."
            )

    if mode == MODE_LIVE:
        # Delegate every live gate to the live service. It raises with a clear
        # reason when the switch is off, the broker is down or checks fail.
        live_service.arm(db, phrase or "", actor_id=actor_id)
        _put_setting(
            db,
            PAPER_SWITCH_KEY,
            {"pending": False, "changed_at": _now().isoformat(), "actor_id": actor_id},
        )
        _put_setting(
            db,
            MODE_KEY,
            {"mode": MODE_LIVE, "changed_at": _now().isoformat(), "actor_id": actor_id},
        )
        record(
            db,
            agent="agent",
            action="agent.mode.live",
            detail="Global execution mode switched to LIVE.",
            context={"actor_id": actor_id},
        )
        db.commit()
        return {"mode": MODE_LIVE, "armed": True}

    # Switching back to paper disarms live execution immediately.
    if live_service.is_armed(db):
        live_service.disarm(db, actor_id=actor_id, reason="Global mode switched to PAPER.")
    _put_setting(
        db,
        PAPER_SWITCH_KEY,
        {"pending": False, "changed_at": _now().isoformat(), "actor_id": actor_id},
    )
    _put_setting(
        db,
        MODE_KEY,
        {"mode": MODE_PAPER, "changed_at": _now().isoformat(), "actor_id": actor_id},
    )
    record(
        db,
        agent="agent",
        action="agent.mode.paper",
        detail="Global execution mode switched to PAPER.",
        context={"actor_id": actor_id},
    )
    db.commit()
    return {"mode": MODE_PAPER, "armed": False}


def reset_mode_on_startup(db: Session) -> None:
    """Every application start returns to PAPER with live execution disarmed."""
    try:
        live_service.reset_armed_state(db)
    except Exception:  # noqa: BLE001 - table may not exist yet
        pass
    _put_setting(db, MODE_KEY, {"mode": MODE_PAPER, "changed_at": _now().isoformat()})
    db.commit()


# ---------------------------------------------------------------------------
# Configuration — capital, daily trade limit, enabled flag
# ---------------------------------------------------------------------------

def get_config(db: Session) -> dict:
    stored = _get_setting(db, CONFIG_KEY)
    limits = risk_service.limits(db)
    account = _active_account(db)
    capital = stored.get("capital")
    if capital is None:
        capital = float(account.starting_capital) if account else settings.default_starting_capital
    available = _num(account.available_cash) if account else float(capital)
    # In live mode, prefer the current balance reported by Angel One RMS.
    if get_mode(db) == MODE_LIVE:
        balance = broker_service.live_balance(db)
        if balance is not None:
            capital = float(balance)
            available = float(balance)
    return {
        "capital": float(capital),
        "max_trades_per_day": int(limits.max_trades_per_day),
        "available_capital": available,
        "enabled": bool(_get_setting(db, ENABLED_KEY, {"enabled": True}).get("enabled", True)),
    }


def update_config(
    db: Session,
    *,
    capital: float | None = None,
    max_trades_per_day: int | None = None,
    enabled: bool | None = None,
    actor_id: int | None = None,
) -> dict:
    if capital is not None:
        if capital <= 0:
            raise AgentRejected("Capital must be greater than zero.")
        account = _active_account(db)
        if account is not None:
            delta = _dec(capital) - _dec(account.starting_capital)
            account.starting_capital = _dec(capital)
            new_cash = _dec(account.available_cash) + delta
            account.available_cash = new_cash if new_cash >= 0 else Decimal("0")
            db.flush()
            paper_service._recompute_equity(db, account)  # noqa: SLF001 - internal equity helper
        _put_setting(db, CONFIG_KEY, {"capital": float(capital)})
        current_limits = risk_service.limits(db)
        capital_limit = _dec(capital)
        adjusted_limits = {
            field: float(capital_limit)
            for field in ("max_capital_per_trade", "max_daily_loss")
            if _dec(getattr(current_limits, field)) > capital_limit
        }
        if adjusted_limits:
            risk_service.update_limits(db, adjusted_limits, actor_id=actor_id)
        record(
            db,
            agent="agent",
            action="agent.capital.update",
            detail=f"Trading capital set to INR {capital}.",
            context={"actor_id": actor_id},
        )

    if max_trades_per_day is not None:
        if max_trades_per_day < 1:
            raise AgentRejected("Maximum trades per day must be at least 1.")
        risk_service.update_limits(
            db, {"max_trades_per_day": int(max_trades_per_day)}, actor_id=actor_id
        )

    if enabled is not None:
        _put_setting(db, ENABLED_KEY, {"enabled": bool(enabled)})
        record(
            db,
            agent="agent",
            action="agent.enabled" if enabled else "agent.disabled",
            detail="Autonomous agent " + ("started." if enabled else "paused."),
            context={"actor_id": actor_id},
        )

    db.commit()
    return get_config(db)


def _active_account(db: Session) -> PaperAccount | None:
    return db.scalar(
        select(PaperAccount)
        .where(PaperAccount.is_active.is_(True))
        .order_by(PaperAccount.id)
        .limit(1)
    )


# ---------------------------------------------------------------------------
# Market analysis engine
# ---------------------------------------------------------------------------

def _ema(values: list[float], period: int) -> float | None:
    if len(values) < period:
        return None
    k = 2 / (period + 1)
    ema = sum(values[:period]) / period
    for value in values[period:]:
        ema = value * k + ema * (1 - k)
    return ema


def _activated_trailing_candidate(
    entry_price: Decimal,
    peak_price: Decimal,
    trail_fraction: Decimal,
    quantity: int,
) -> Decimal:
    """Trail from the premium peak while protecting estimated net breakeven."""
    if quantity <= 0:
        return Decimal("0")
    entry_fees = paper_service.estimate_charges("BUY", entry_price, quantity)
    breakeven = entry_price + (
        entry_fees + paper_service.estimate_charges("SELL", entry_price, quantity)
    ) / Decimal(quantity)
    candidate = max(breakeven, peak_price * (Decimal("1") - trail_fraction))
    # Recalculate the sell-side fee at the proposed stop to avoid understating
    # the fee floor on a different premium level.
    candidate = max(
        candidate,
        entry_price
        + (entry_fees + paper_service.estimate_charges("SELL", candidate, quantity))
        / Decimal(quantity),
    )
    return paper_service._money(candidate)  # noqa: SLF001


def analyse(db: Session) -> dict:
    """Combine core strategy votes with optional, AI-selected indicator evidence.

    Optional indicators can confirm or veto a core setup, but cannot create or
    reverse a trade direction on their own.
    """
    # Analysis needs only the in-memory stream snapshot. market_overview() also
    # runs dashboard inventory and historical-row counts that are unrelated to
    # a trading read and were adding several full-table queries to every status
    # request.
    feed = market_service.feed_status(db)
    spot = feed.get("last_price")
    candles = market_service.read_candles(db, interval="FIVE_MINUTE", limit=1000)
    candle_rows = [
        row for row in candles.get("candles", [])
        if row.get("source") == "angel_one"
    ]
    closes = [float(c["close"]) for c in candle_rows]
    indicator_calculation_error = None
    try:
        nifty_indicators = indicator_service.snapshot(candle_rows)
    except Exception as exc:  # corrupted legacy rows must be visible, never turned into a trade signal
        logger.warning("NIFTY indicator calculation failed (%s).", type(exc).__name__)
        nifty_indicators = {}
        indicator_calculation_error = type(exc).__name__
    nifty_indicators["volume_acceleration_pct"] = (
        (nifty_indicators.get("volume_ratio20") - 1.0) * 100.0
        if nifty_indicators.get("volume_ratio20") is not None
        else None
    )
    option_watch = market_service.option_watch_snapshot(db, spot=spot)
    pcr_status = option_watch.get("pcr") or {}
    pcr = pcr_status.get("value")
    market_open = market_service.market_is_open()
    candle_age = _timestamp_age_seconds(nifty_indicators.get("last_candle_at"))
    collector = market_service.candle_collector_status()
    nifty_token = str(market_service.INDEX_TOKEN)
    nifty_sync_error = (collector.get("last_errors_by_token") or {}).get(nifty_token)
    if isinstance(nifty_sync_error, dict):
        nifty_sync_error = nifty_sync_error.get("error")
    nifty_sync_error = nifty_sync_error or collector.get("last_cycle_error")
    candle_ready = (
        len(candle_rows) >= 40
        and candle_age is not None
        and -5 <= candle_age <= 600
    )
    nifty_quality_metrics = {
        **nifty_indicators,
        "volume_acceleration_pct": (
            (nifty_indicators.get("volume_ratio20") - 1.0) * 100.0
            if nifty_indicators.get("volume_ratio20") is not None
            else None
        ),
    }
    nifty_indicator_quality = build_technical_quality(
        nifty_quality_metrics,
        candle_count=len(candle_rows),
        last_updated=nifty_indicators.get("last_candle_at"),
        age_seconds=candle_age,
        api_error=nifty_sync_error,
        calculation_error=indicator_calculation_error,
    )
    if indicator_calculation_error:
        nifty_history_status = "CALCULATION ERROR"
        nifty_history_reason = f"NIFTY indicator calculation failed ({indicator_calculation_error})."
    elif not candle_rows:
        nifty_history_status = "API ERROR" if nifty_sync_error else "WAITING FOR DATA"
        nifty_history_reason = nifty_sync_error or "No NIFTY candles are stored yet."
    elif candle_age is None or candle_age < -5 or candle_age > 600:
        nifty_history_status = "STALE DATA"
        nifty_history_reason = (
            "NIFTY candle timestamp is invalid."
            if candle_age is None or candle_age < -5
            else f"Latest NIFTY candle is {int(candle_age)}s old; freshness limit is 600s."
        )
        if nifty_sync_error:
            nifty_history_reason += f" Latest NIFTY sync error: {nifty_sync_error}"
    elif len(candle_rows) < 40:
        nifty_history_status = "INSUFFICIENT HISTORY"
        nifty_history_reason = f"The NIFTY layer needs 40 fresh completed 5-minute candles; {len(candle_rows)} are available."
    else:
        incomplete = next(
            (item for item in nifty_indicator_quality.values() if item["status"] != "CALCULATED"),
            None,
        )
        nifty_history_status = incomplete["status"] if incomplete else "CALCULATED"
        nifty_history_reason = incomplete["reason"] if incomplete else "Latest completed NIFTY index candle is fresh."
        if nifty_sync_error:
            nifty_history_reason += f" Latest NIFTY sync attempt failed: {nifty_sync_error}"
    nifty_success_record = (collector.get("last_successes_by_token") or {}).get(nifty_token)
    nifty_attempt_record = (collector.get("last_attempts_by_token") or {}).get(nifty_token)
    nifty_history_quality = {
        "status": nifty_history_status,
        "reason": nifty_history_reason,
        "last_updated": nifty_indicators.get("last_candle_at"),
        "last_attempt_at": nifty_attempt_record,
        "last_success_at": nifty_success_record or nifty_indicators.get("last_candle_at"),
    }

    core_signals = strategy_engine.evaluate(db, closes, pcr=pcr, candles=candle_rows)
    core_ensemble = strategy_engine.consensus(core_signals)
    optional_candidates = strategy_engine.evaluate_optional(
        db, closes, pcr=pcr, candles=candle_rows
    )
    direction_scores = {
        side: _direction_alignment_score(core_ensemble, side) if candle_ready else None
        for side in ("CE", "PE")
    }
    regime = _market_regime(core_ensemble, direction_scores, nifty_indicators)
    latest_candle = nifty_indicators.get("last_candle_at")
    momentum = nifty_indicators.get("premium_momentum_5_pct")
    volatility = "unknown"
    if len(closes) >= MIN_CANDLES:
        window = closes[-MIN_CANDLES:]
        mean = sum(window) / len(window)
        rng = (max(window) - min(window)) / mean * 100 if mean else 0
        volatility = "high" if rng > 1.5 else "low" if rng < 0.4 else "normal"

    selector_context = {
        "spot": spot,
        "trend": {"bullish": "up", "bearish": "down"}.get(core_ensemble["direction"], "neutral"),
        "momentum_pct": momentum,
        "volatility": volatility,
        "pcr": pcr,
        "latest_candle": latest_candle.isoformat() if hasattr(latest_candle, "isoformat") else latest_candle,
        "core_quorum_met": core_ensemble["quorum_met"],
        "entry_context_ready": spot is not None and candle_ready and feed.get("state") == market_service.STATE_LIVE,
    }
    indicator_selection = indicator_advisor.select(
        db, context=selector_context, core_signals=core_signals, candidates=optional_candidates
    )
    selected_keys = set(indicator_selection.get("selected") or [])
    selected_indicators = [item for item in optional_candidates if item["engine"] in selected_keys]
    direction = core_ensemble["direction"]
    optional_conflicts = [
        item for item in selected_indicators
        if item["direction"] in {"bullish", "bearish"} and item["direction"] != direction
    ]
    signals = core_signals + selected_indicators

    reasons: list[str] = []
    if spot is None:
        reasons.append("No live NIFTY spot value is available.")
    if indicator_calculation_error:
        reasons.append(f"NIFTY indicator calculation failed ({indicator_calculation_error}); entries are blocked.")
    if len(candle_rows) < 40:
        reasons.append(f"Insufficient genuine NIFTY 5-minute candles ({len(candle_rows)}/40).")
    elif candle_age is None or candle_age < -5 or candle_age > 600:
        age_text = "unknown" if candle_age is None else f"{int(candle_age)}s old"
        reasons.append(f"NIFTY 5-minute candle data is stale or invalid ({age_text}).")
    if market_open and feed.get("state") != market_service.STATE_LIVE:
        reasons.append(f"NIFTY live feed is {feed.get('state') or 'unavailable'}.")
    if not market_open:
        reasons.append("NSE market is closed; new entries are unavailable.")
    if pcr is None:
        reasons.append(f"OI-based PCR unavailable: {pcr_status.get('reason') or 'OI data is missing.'}")
    reasons.extend(core_ensemble["reasons"])
    if direction != strategy_engine.NEUTRAL and not core_ensemble["quorum_met"]:
        reasons.append(
            f"Only {core_ensemble['agreeing']} independent signal families agree; "
            f"{core_ensemble['quorum']} are required."
        )
    if indicator_selection.get("status") == "unavailable":
        reasons.append("Optional indicators were not used because local AI selection was unavailable.")
    elif indicator_selection.get("status") == "skipped":
        reasons.append(f"AI skipped optional indicators: {indicator_selection.get('reason', '')}")
    elif selected_indicators:
        selected_names = ", ".join(item["strategy"] for item in selected_indicators)
        reasons.append(f"AI selected optional indicator evidence ({selected_names}): {indicator_selection.get('reason', '')}")
    elif indicator_selection.get("status") == "not_needed":
        reasons.append(f"AI did not select optional indicators: {indicator_selection.get('reason', '')}")
    for item in optional_conflicts:
        reasons.append(f"Optional indicator warning: {item['strategy']} points {item['direction']}; entry is blocked.")

    actionable = bool(
        spot is not None
        and market_open
        and feed.get("state") == market_service.STATE_LIVE
        and candle_ready
        and core_ensemble["quorum_met"]
        and not optional_conflicts
        and direction in {"bullish", "bearish"}
    )

    side_rule_scores = {}
    for option_type, side_direction in (("CE", "bullish"), ("PE", "bearish")):
        supporting = [item for item in core_signals if item["direction"] == side_direction]
        conflicting = [item for item in core_signals if item["direction"] in {"bullish", "bearish"} and item["direction"] != side_direction]
        aligned_families = [item for item in core_ensemble.get("family_votes", []) if item.get("direction") == side_direction]
        conflicting_families = [item for item in core_ensemble.get("family_votes", []) if item.get("direction") not in {side_direction, strategy_engine.NEUTRAL}]
        score = direction_scores[option_type]
        missing = []
        if spot is None:
            missing.append("Live NIFTY spot is unavailable.")
        if not candle_ready:
            missing.append("NIFTY indicators DATA UNAVAILABLE: need 40 fresh completed 5-minute candles.")
        if feed.get("state") != market_service.STATE_LIVE:
            missing.append(f"NIFTY feed is {feed.get('state') or 'unavailable'}.")
        if pcr is None:
            missing.append(str(pcr_status.get("reason") or "OI-based PCR is unavailable."))
        side_rule_scores[option_type] = {
            "rule_score": score,
            "nifty_direction_score": score,
            "score_definition": "Distinct-family NIFTY directional alignment score; not a win probability.",
            "category": "DATA UNAVAILABLE" if score is None else "STRONG ALIGNMENT" if score >= 70 else "MIXED" if score >= 55 else "LOW ALIGNMENT",
            "supporting_signals": [item["reason"] for item in supporting],
            "conflicting_signals": [item["reason"] for item in conflicting],
            "missing_data": missing,
            "calculated_at": _now(),
            "votes_for": len(aligned_families),
            "votes_against": len(conflicting_families),
            "rules_evaluated": len(core_ensemble.get("family_votes") or []),
            "strategy_direction": side_direction,
            "entry_signal_aligned": bool(actionable and direction == side_direction),
        }

    data_status = (
        "READY" if candle_ready and feed.get("state") == market_service.STATE_LIVE
        else "MARKET CLOSED" if not market_open
        else "DATA UNAVAILABLE"
    )
    return {
        "spot": spot,
        "spot_ts": feed.get("last_tick_at"),
        "feed_state": feed.get("state"),
        "candles": len(closes),
        "candle_age_seconds": round(candle_age, 1) if candle_age is not None else None,
        "market_data_status": data_status,
        "nifty_indicators": nifty_indicators,
        "nifty_indicator_quality": nifty_indicator_quality,
        "nifty_history_quality": nifty_history_quality,
        "market_regime": regime,
        "direction_scores": direction_scores,
        "ema_fast": nifty_indicators.get("ema9"),
        "ema_slow": nifty_indicators.get("ema21"),
        "momentum_pct": momentum,
        "trend": {"bullish": "up", "bearish": "down"}.get(direction, "sideways"),
        "direction": direction,
        "volatility": volatility,
        "pcr": pcr,
        "pcr_status": pcr_status,
        "option_watch": option_watch,
        "actionable": actionable,
        "side_rule_scores": side_rule_scores,
        "reasons": reasons,
        "strategy": core_ensemble["leader"],
        "strategy_id": core_ensemble["leader_id"],
        "indicator_selection": indicator_selection,
        "optional_indicators": [{**item, "selected": item["engine"] in selected_keys} for item in optional_candidates],
        "signals": [
            {"engine": item["engine"], "strategy": item["strategy"], "direction": item["direction"],
             "confidence": item["confidence"], "reason": item["reason"], "family": item.get("family")}
            for item in signals
        ],
        "quorum": {
            "direction": core_ensemble["direction"],
            "agreeing": core_ensemble["agreeing"],
            "required": core_ensemble["quorum"],
            "met": core_ensemble["quorum_met"],
            "family_votes": core_ensemble.get("family_votes") or [],
            "optional_conflicts": len(optional_conflicts),
        },
        "analysed_at": _now(),
    }


def _per_trade_allocation(db: Session, capital: Decimal) -> Decimal:
    """Capital actually usable for one entry: configured, available and capped."""
    limits = risk_service.limits(db)
    account = _active_account(db)
    available = _dec(account.available_cash) if account is not None else _dec(capital)
    allocation = min(_dec(limits.max_capital_per_trade), _dec(capital), available)
    return max(Decimal("0"), allocation)


def _max_affordable_premium(
    db: Session, allocation: Decimal, lot_size: int, lots: int = 1
) -> Decimal:
    """Maximum premium per unit after charges, taxes and a fill-price buffer."""
    if allocation <= 0 or lot_size <= 0 or lots <= 0:
        return Decimal("0")
    quantity = int(lot_size) * int(lots)
    upper = allocation / Decimal(quantity)
    charges = paper_service.estimate_charges("BUY", upper, quantity)
    budget = allocation - charges
    if budget <= 0:
        return Decimal("0")
    per_unit = budget / Decimal(quantity)
    return paper_service._money(  # noqa: SLF001
        per_unit / (Decimal("1") + EXECUTION_BUFFER_PCT / Decimal("100"))
    )


def _affordable_lots(
    db: Session, premium: Decimal, lot_size: int, allocation: Decimal
) -> int:
    """Largest whole-lot quantity whose full cost stays inside the allocation."""
    if premium <= 0 or lot_size <= 0 or allocation <= 0:
        return 0
    effective = premium * (Decimal("1") + EXECUTION_BUFFER_PCT / Decimal("100"))
    lots = int((allocation / (effective * lot_size)).to_integral_value(rounding=ROUND_DOWN))
    lots = min(lots, 50)
    while lots > 0:
        quantity = lots * lot_size
        cost = effective * quantity + paper_service.estimate_charges("BUY", effective, quantity)
        if cost <= allocation:
            return lots
        lots -= 1
    return 0


def _permitted_risk(db: Session) -> Decimal:
    """Paper risk left today after realized loss and open-position reserves."""
    limits = risk_service.limits(db)
    remaining = risk_service.capital_limited(db, limits.max_daily_loss)
    if get_mode(db) == MODE_PAPER:
        remaining -= risk_service.paper_loss_used(db)
    else:
        try:
            perf = db.scalar(
                select(DailyPerformance).where(
                    DailyPerformance.day == _now().date(),
                    DailyPerformance.mode == get_mode(db),
                )
            )
        except Exception:  # noqa: BLE001
            perf = None
        if perf is not None:
            remaining -= max(Decimal("0"), -_dec(perf.net_pnl))
    return max(Decimal("0"), remaining)


def _position_quantity(
    db: Session,
    premium: Decimal,
    stop_loss: Decimal,
    lot_size: int,
    capital: Decimal,
) -> int:
    """Whole-lot size that satisfies both capital affordability and risk limits."""
    allocation = _per_trade_allocation(db, capital)
    cap_lots = _affordable_lots(db, premium, lot_size, allocation)
    if cap_lots <= 0:
        return 0
    risk_per_lot = (premium - stop_loss) * lot_size
    risk_per_lot += paper_service.estimate_charges("BUY", premium, lot_size)
    risk_per_lot += paper_service.estimate_charges("SELL", stop_loss, lot_size)
    if risk_per_lot <= 0:
        return 0
    risk_lots = int(
        (_permitted_risk(db) / risk_per_lot).to_integral_value(rounding=ROUND_DOWN)
    )
    return max(0, min(cap_lots, risk_lots)) * lot_size


def _plan_entry(
    db: Session,
    option_type: str,
    spot: float,
    capital: Decimal,
    *,
    preferred_token: int | None = None,
) -> dict:
    """Choose a suitable, affordable contract using live option prices.

    Spread, staleness and volume are checked on the nearest strikes first. The
    chosen contract is then the *highest premium that still fits the affordable
    budget*: within a fixed allocation the most expensive contract you can buy
    is the one closest to the money, so capital buys delta instead of a cheap
    far-OTM lottery ticket. A fresh two-minute NIFTY/option quote window must
    also show a favorable index move and an option premium response that covers
    estimated round-trip charges at the quoted bid/ask. If a candidate fails,
    the search steps to the next lower premium.
    """
    plan_started = time.perf_counter()
    limits = risk_service.limits(db)
    sl_pct = _dec(limits.stop_loss_pct)
    tp_pct = _dec(limits.target_pct)
    allocation = _per_trade_allocation(db, capital)
    rejections: list[str] = []
    scanned: list[dict[str, Any]] = []
    if allocation <= 0:
        return {"contract": None, "rejections": ["No available trading capital."], "scanned_contracts": scanned,
                "contracts_scanned": 0, "affordable_contract_count": 0, "technical_eligible_count": 0,
                "selection_status": "NO ELIGIBLE CONTRACT"}

    try:
        expiry = market_service.active_expiry(db)
        if expiry is None:
            return {"contract": None, "rejections": ["No active option expiry."], "scanned_contracts": scanned,
                    "contracts_scanned": 0, "affordable_contract_count": 0, "technical_eligible_count": 0,
                    "selection_status": "NO ELIGIBLE CONTRACT"}
        contracts = market_service.list_contracts(db, expiry=expiry, limit=2000)
    except Exception as exc:  # noqa: BLE001
        return {"contract": None, "rejections": [f"Contract master unavailable: {type(exc).__name__}"],
                "scanned_contracts": scanned, "contracts_scanned": 0, "affordable_contract_count": 0,
                "technical_eligible_count": 0, "selection_status": "NO ELIGIBLE CONTRACT"}

    candidates = [
        c
        for c in contracts
        if (c.get("option_type") or "").upper() == option_type
        and c.get("strike")
        and str(c.get("expiry") or "")[:10] == expiry.isoformat()
    ]
    candidates.sort(key=lambda c: abs(float(c["strike"]) - spot))
    scan_candidates = candidates[:MAX_SCANNED_OPTIONS_PER_SIDE]

    # Screen real, persisted quotes and one-lot affordability before loading
    # candle history or calculating option indicators. This keeps the technical
    # evaluation budget for contracts the account could actually enter.
    quote_screen_started = time.perf_counter()
    quote_screen: dict[int, dict[str, Any]] = {}
    quote_query_started = time.perf_counter()
    quote_read_error = None
    try:
        latest_ticks = market_service.latest_tick_batch(
            db,
            [int(contract["instrument_token"]) for contract in scan_candidates if contract.get("instrument_token")]
            + [int(market_service.INDEX_TOKEN)],
        )
    except Exception as exc:  # noqa: BLE001 - missing persisted quotes must block evaluation
        logger.warning("Latest option quote batch read failed (%s).", type(exc).__name__)
        latest_ticks = {}
        quote_read_error = f"Latest quote store read failed ({type(exc).__name__})."
    quote_query_ms = (time.perf_counter() - quote_query_started) * 1000
    for contract in scan_candidates:
        token = int(contract["instrument_token"]) if contract.get("instrument_token") else None
        strike = float(contract["strike"])
        result: dict[str, Any] = {
            "status": "UNKNOWN",
            "distance_pct": abs(strike - spot) / spot * 100 if spot else 0.0,
        }
        if token is None:
            result["reason"] = "Instrument token unavailable; no LTP can be validated."
        else:
            tick = latest_ticks.get(token)
            result["tick"] = tick
            if tick is None:
                result["reason"] = quote_read_error or "No live LTP is available; affordability cannot be established."
            else:
                ts = tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=IST)
                age_seconds = (_now() - ts).total_seconds()
                result.update({"quote_ts": ts, "age_seconds": age_seconds})
                bid = _dec(tick.bid) if tick.bid is not None else None
                ask = _dec(tick.ask) if tick.ask is not None else None
                ltp = _dec(tick.ltp)
                result.update({"bid": bid, "ask": ask, "ltp": ltp})
                lot_size = int(contract.get("lot_size") or 0)
                if lot_size <= 0:
                    result["reason"] = "Contract lot size unavailable; affordability cannot be established."
                elif ltp <= 0:
                    result["reason"] = "Live LTP is invalid; affordability cannot be established."
                else:
                    ltp_limit = allocation / Decimal(lot_size)
                    result.update({"lot_size": lot_size, "ltp_affordable_limit": ltp_limit})
                    if ltp > ltp_limit:
                        # Deliberately retain only aggregate scan counts. No
                        # unaffordable contract details or rejection text leak
                        # into candidate diagnostics.
                        result.update({"affordability_status": "FAIL", "status": "UNAFFORDABLE"})
                    else:
                        result["affordability_status"] = "PASS"
                        # Apply the LTP affordability gate before freshness,
                        # liquidity, candle reads, and technical calculations.
                        if result["distance_pct"] > float(MAX_STRIKE_DISTANCE_PCT):
                            result.update({"status": "FAIL", "reason": f"Outside {MAX_STRIKE_DISTANCE_PCT}% strike-distance limit."})
                        elif age_seconds > MAX_TICK_AGE_SECONDS or age_seconds < -5:
                            result.update({"status": "FAIL", "reason": "Quote is stale or timestamp is in the future."})
                        elif bid is None or ask is None or bid <= 0 or ask <= 0:
                            result.update({"status": "FAIL", "reason": "Two-sided live quote unavailable."})
                        elif ask < bid:
                            result.update({"status": "FAIL", "reason": "Crossed bid/ask quote."})
                        else:
                            spread_pct = (ask - bid) / bid * Decimal("100")
                            result.update({"spread_pct": spread_pct, "premium": ask})
                            if spread_pct > MAX_SPREAD_PCT:
                                result.update({"status": "FAIL", "reason": f"Spread too wide ({spread_pct:.2f}%)."})
                            elif tick.volume is None or int(tick.volume) < lot_size:
                                result.update({"status": "FAIL", "reason": "Live traded volume is below one contract lot or unavailable."})
                            else:
                                result.update({"status": "PASS", "reason": None})
        quote_screen[token] = result
    quote_screen_ms = round((time.perf_counter() - quote_screen_started) * 1000, 1)

    affordable_candidates = _rank_affordable_contracts(scan_candidates, quote_screen, spot)
    candidate_shortlist = affordable_candidates[:MAX_TECHNICAL_CANDIDATES_PER_SIDE]
    # Give the contracts under evaluation first claim on the next candle sync.
    market_service.register_priority_candle_tokens(
        [
            int(contract["instrument_token"])
            for contract in candidate_shortlist
            if contract.get("instrument_token")
        ]
    )
    technical_candidates = [
        contract for contract in candidate_shortlist
        if contract.get("instrument_token") is not None
        and quote_screen.get(int(contract["instrument_token"]), {}).get("status") == "PASS"
    ]
    affordable_quote_count = len(affordable_candidates)
    option_candle_read_error = None
    candle_read_started = time.perf_counter()
    try:
        option_candles = market_service.read_candle_batch(
            db,
            [int(c["instrument_token"]) for c in technical_candidates],
            interval="FIVE_MINUTE",
            limit=160,
        )
    except Exception as exc:  # noqa: BLE001 - an unreadable candle store blocks entries below
        logger.warning("Option candle history read failed (%s).", type(exc).__name__)
        option_candles = {}
        option_candle_read_error = f"Option candle store read failed ({type(exc).__name__}): {' '.join(str(exc).split())[:160]}"
    candle_read_ms = round((time.perf_counter() - candle_read_started) * 1000, 1)
    collector = market_service.candle_collector_status()
    greek_read_error = None
    greeks_read_started = time.perf_counter()
    try:
        option_greeks = market_service.read_option_greeks(
            db,
            [
                int(c["instrument_token"])
                for c in technical_candidates
            ],
            max_age_seconds=None,
        )
    except Exception as exc:  # noqa: BLE001 - optional Greeks never decide entry eligibility
        logger.warning("Persisted option Greeks read failed (%s).", type(exc).__name__)
        option_greeks = {}
        greek_read_error = f"Persisted Greek data read failed ({type(exc).__name__}): {' '.join(str(exc).split())[:160]}"
    greek_read_ms = round((time.perf_counter() - greeks_read_started) * 1000, 1)
    greek_collector = (
        {**collector, "greeks_last_error": greek_read_error}
        if greek_read_error
        else collector
    )

    index_token = int(market_service.INDEX_TOKEN)
    confirmation_start_ticks: dict[int, Any] = {}
    confirmation_tick_read_error = None
    if technical_candidates:
        try:
            confirmation_start_ticks = market_service.first_tick_batch(
                db,
                [int(contract["instrument_token"]) for contract in technical_candidates]
                + [index_token],
                since=_now() - timedelta(seconds=OPTION_RESPONSE_LOOKBACK_SECONDS),
            )
        except Exception as exc:  # noqa: BLE001 - unavailable quote history blocks entry confirmation
            logger.warning("Entry confirmation quote-history batch failed (%s).", type(exc).__name__)
            confirmation_tick_read_error = f"Quote-history read failed ({type(exc).__name__})."

    # Only LTP-affordable contracts become candidate rows. Their technical,
    # freshness, and liquidity failures remain visible with their real reason.
    indicator_started = time.perf_counter()
    assessed: list[dict] = []
    for premium_rank, contract in enumerate(candidate_shortlist, start=1):
        strike = float(contract["strike"])
        row = {
            "instrument_token": contract.get("instrument_token"),
            "symbol": contract.get("symbol"),
            "option_type": option_type,
            "premium_rank": premium_rank,
            "strike": strike,
            "expiry": contract.get("expiry"),
            "lot_size": contract.get("lot_size"),
            "status": "rejected",
            "rejection_reason": None,
            "quote_collection": {
                "status": "WAITING FOR DATA",
                "reason": "No validated live quote has been processed for this contract yet.",
            },
            "affordability": {"status": "PASS", "reason": "LTP is within available capital per lot."},
        }
        scanned.append(row)
        token = int(contract["instrument_token"]) if contract.get("instrument_token") else None
        preflight = quote_screen.get(token, {"reason": "Instrument token is unavailable."})
        row["distance_from_spot_pct"] = round(float(preflight.get("distance_pct") or 0), 4)
        if preflight.get("quote_ts") is not None:
            row.update({
                "quote_ts": preflight["quote_ts"],
                "ltp": _num(preflight.get("ltp")),
                "bid": _num(preflight.get("bid")),
                "ask": _num(preflight.get("ask")),
                "spread_pct": _num(preflight.get("spread_pct")),
                "open_interest": getattr(preflight.get("tick"), "open_interest", None),
                "traded_volume": getattr(preflight.get("tick"), "volume", None),
            })
        if preflight.get("status") != "PASS":
            reason = preflight.get("reason") or f"{strike:.0f} {option_type}: quote or affordability check failed."
            row["rejection_reason"] = reason
            row["execution_reason"] = reason
            quote_status = "WAITING FOR DATA"
            if preflight.get("quote_ts") is not None:
                if preflight.get("age_seconds", 0) > MAX_TICK_AGE_SECONDS or preflight.get("age_seconds", 0) < -5:
                    quote_status = "STALE DATA"
                elif preflight.get("bid") is None or preflight.get("ask") is None:
                    quote_status = "WAITING FOR DATA"
                elif preflight.get("ask") < preflight.get("bid"):
                    quote_status = "API ERROR"
                else:
                    quote_status = "COLLECTED"
            row["quote_collection"] = {
                "status": quote_status,
                "reason": reason,
                "last_updated": preflight.get("quote_ts"),
                "age_seconds": round(preflight["age_seconds"], 1) if preflight.get("age_seconds") is not None else None,
            }
            row["allocation"] = float(allocation)
            row["affordable_premium_limit"] = _num(preflight.get("ltp_affordable_limit"))
            row["affordability"] = {
                "status": "PASS",
                "reason": f"LTP {preflight.get('ltp')} is within available capital {allocation} / lot size {contract.get('lot_size')}.",
            }
            rejections.append(reason)
            continue
        row["quote_collection"] = {
            "status": "COLLECTED",
            "reason": "Fresh two-sided quote passed the pre-technical affordability screen.",
            "last_updated": preflight.get("quote_ts"),
            "age_seconds": round(preflight.get("age_seconds", 0), 1),
        }
        row["affordable_premium_limit"] = float(preflight["ltp_affordable_limit"])
        row["allocation"] = float(allocation)
        row["affordability"] = {
            "status": "PASS",
            "reason": f"LTP {preflight['ltp']} is within available capital {allocation} / lot size {contract.get('lot_size')}.",
        }
        candle_rows = option_candles.get(token, []) if token is not None else []
        token_error = (collector.get("last_errors_by_token") or {}).get(str(token)) if token is not None else None
        if isinstance(token_error, dict):
            token_error = token_error.get("error")
        token_error = token_error or option_candle_read_error
        chart = assess_contract_candles(candle_rows, now=_now(), api_error=token_error)
        chart.update({"instrument_token": token, "symbol": contract.get("symbol")})
        token_key = str(token) if token is not None else ""
        last_attempt = (collector.get("last_attempts_by_token") or {}).get(token_key)
        last_success = (collector.get("last_successes_by_token") or {}).get(token_key)
        if token_error:
            candle_collection = {
                "status": "API ERROR",
                "reason": str(token_error),
                "last_attempt_at": (collector.get("last_errors_by_token") or {}).get(token_key, {}).get("at")
                if isinstance((collector.get("last_errors_by_token") or {}).get(token_key), dict)
                else last_attempt,
            }
        elif last_success is not None:
            candle_collection = {
                "status": "COLLECTED",
                "reason": "Angel One historical candles were successfully fetched and committed.",
                "last_attempt_at": last_attempt,
                "last_success_at": last_success,
            }
        else:
            candle_collection = {
                "status": "WAITING FOR DATA",
                "reason": (collector.get("last_skip_reason") or
                           "No successful historical request is recorded for this contract in this backend session."),
                "last_attempt_at": last_attempt,
            }
        chart["pipeline_diagnostics"] = {
            "candle_collection": candle_collection,
            "candle_persistence": {
                "status": "API ERROR" if option_candle_read_error else (
                    "PERSISTED" if candle_rows else "WAITING FOR DATA"
                ),
                "reason": option_candle_read_error or (
                    f"{len(candle_rows)} Angel One candle rows were read from PostgreSQL."
                    if candle_rows else "No genuine Angel One candles are currently stored for this token."
                ),
            },
            "history_sufficiency": {
                "status": "SUFFICIENT" if len(candle_rows) >= 40 else "INSUFFICIENT HISTORY",
                "reason": f"{len(candle_rows)}/40 genuine five-minute candles are available.",
            },
            "indicator_calculation": {
                "status": chart.get("data_quality_status"),
                "reason": "; ".join(chart.get("reasons") or []) or
                f"Technical indicators recalculated from {len(candle_rows)} persisted contract candles.",
            },
            "data_freshness": {
                "status": "STALE DATA" if chart.get("data_quality_status") == "STALE DATA" else (
                    "FRESH" if chart.get("age_seconds") is not None and chart.get("age_seconds") <= 600
                    else "WAITING FOR DATA"
                ),
                "last_candle_at": chart.get("last_candle_at"),
                "age_seconds": chart.get("age_seconds"),
                "reason": (
                    f"Last stored contract candle is {chart.get('age_seconds'):.0f}s old; limit is 600s."
                    if chart.get("age_seconds") is not None and chart.get("age_seconds") > 600
                    else "Freshness is measured from this contract's latest persisted candle timestamp."
                    if chart.get("age_seconds") is not None
                    else "No candle timestamp is available to verify freshness."
                ),
            },
        }
        latest_greeks = option_greeks.get(token, {}) if token is not None else {}
        greek_quality = market_service.option_greeks_quality(latest_greeks, collector=greek_collector, now=_now())
        greek_values = (
            latest_greeks
            if all(item["status"] == "CALCULATED" for item in greek_quality.values())
            else {}
        )
        chart_indicators = chart.setdefault("indicators", {})
        chart_indicators.update(
            {
                "implied_volatility": greek_values.get("implied_volatility"),
                "theta": greek_values.get("theta"),
                "delta": greek_values.get("delta"),
                "gamma": greek_values.get("gamma"),
                "vega": greek_values.get("vega"),
            }
        )
        chart_quality = chart.setdefault("indicator_quality", {})
        chart_quality.update(greek_quality)
        greek_overall_status = next(
            (item["status"] for item in greek_quality.values() if item["status"] != "CALCULATED"),
            "CALCULATED",
        )
        greek_overall_reason = next(iter(greek_quality.values()))["reason"]
        chart["greeks_status"] = f"{greek_overall_status}: {greek_overall_reason}"
        chart["greeks_data_quality"] = greek_quality
        chart["greeks_ts"] = latest_greeks.get("ts")
        chart["greeks_source"] = "angel_one_option_greek" if greek_values else None
        overall_priority = ("API ERROR", "STALE DATA", "CALCULATION ERROR", "INSUFFICIENT HISTORY", "WAITING FOR DATA")
        all_quality = list(chart_quality.values())
        chart["data_quality_status"] = next(
            (status for status in overall_priority if any(item["status"] == status for item in all_quality)),
            "CALCULATED",
        )
        chart["unavailable_fields"] = [
            f"{name}: {item['status']} — {item['reason']}"
            for name, item in chart_quality.items()
            if item["status"] != "CALCULATED"
        ]
        row["option_analysis"] = chart
        row["option_technical_score"] = chart.get("technical_score")
        row["option_data_status"] = chart.get("status")
        row["implied_volatility"] = greek_values.get("implied_volatility")
        row["theta"] = greek_values.get("theta")
        row["greeks"] = {
            key: greek_values.get(key) for key in ("delta", "gamma", "theta", "vega")
        }
        row["greeks_ts"] = latest_greeks.get("ts")
        row["greeks_expiry"] = greek_values.get("expiry")
        row["greeks_source"] = "angel_one_option_greek" if greek_values else None
        row["greeks_data_quality"] = greek_quality
        row["greeks_status"] = chart["greeks_status"]
        row["execution_eligibility"] = "FAIL"
        row["execution_reason"] = "Contract has not passed all quote, technical, directional and risk checks."

        def reject(reason: str) -> None:
            row["rejection_reason"] = reason
            row["execution_reason"] = reason
            rejections.append(reason)

        distance_pct = abs(strike - spot) / spot * 100 if spot else 0.0
        if distance_pct > float(MAX_STRIKE_DISTANCE_PCT):
            reason = f"{strike:.0f} {option_type}: outside {MAX_STRIKE_DISTANCE_PCT}% strike-distance limit."
            row["rejection_reason"] = reason
            rejections.append(reason)
            continue
        row["distance_from_spot_pct"] = round(distance_pct, 4)
        # Keep all checks in this evaluation tied to the exact persisted quote
        # used by the LTP affordability filter. Execution refreshes the plan
        # and quote again immediately before an order is submitted.
        tick = preflight.get("tick")
        if tick is None:
            quote_reason = f"{strike:.0f} {option_type}: no live quote."
            row["quote_collection"] = {"status": "WAITING FOR DATA", "reason": quote_reason}
            reject(quote_reason)
            continue
        ts = tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=IST)
        if (_now() - ts).total_seconds() > MAX_TICK_AGE_SECONDS:
            row["quote_ts"] = ts
            quote_reason = f"{strike:.0f} {option_type}: stale quote."
            row["quote_collection"] = {"status": "STALE DATA", "reason": quote_reason, "last_updated": ts}
            reject(quote_reason)
            continue
        age_seconds = (_now() - ts).total_seconds()
        if age_seconds < -5:
            row["quote_ts"] = ts
            quote_reason = f"{strike:.0f} {option_type}: quote timestamp is in the future."
            row["quote_collection"] = {"status": "STALE DATA", "reason": quote_reason, "last_updated": ts}
            reject(quote_reason)
            continue
        ltp = _dec(tick.ltp)
        bid = _dec(tick.bid) if tick.bid is not None else None
        ask = _dec(tick.ask) if tick.ask is not None else None
        if bid is None or ask is None or bid <= 0 or ask <= 0:
            row.update({"ltp": _num(tick.ltp), "bid": _num(tick.bid), "ask": _num(tick.ask), "quote_ts": ts})
            quote_reason = f"{strike:.0f} {option_type}: two-sided live quote unavailable."
            row["quote_collection"] = {"status": "WAITING FOR DATA", "reason": quote_reason, "last_updated": ts}
            reject(quote_reason)
            continue
        if ask < bid:
            row.update({"ltp": _num(tick.ltp), "bid": float(bid), "ask": float(ask), "quote_ts": ts})
            quote_reason = f"{strike:.0f} {option_type}: crossed bid/ask quote."
            row["quote_collection"] = {"status": "API ERROR", "reason": quote_reason, "last_updated": ts}
            reject(quote_reason)
            continue
        spread_pct = (ask - bid) / bid * Decimal("100")
        row.update({
            "ltp": _num(tick.ltp), "bid": float(bid), "ask": float(ask),
            "spread_pct": float(spread_pct), "quote_ts": ts,
            "open_interest": tick.open_interest, "traded_volume": tick.volume,
        })
        row["quote_collection"] = {
            "status": "COLLECTED",
            "reason": "Live quote has a valid timestamp and uncrossed bid/ask.",
            "last_updated": ts,
            "age_seconds": round(age_seconds, 1),
        }
        if spread_pct > MAX_SPREAD_PCT:
            reject(f"{strike:.0f} {option_type}: spread too wide ({spread_pct:.2f}%).")
            continue
        premium = ask
        if premium <= 0:
            premium = ltp
        if premium <= 0:
            continue
        if tick.volume is not None and int(tick.volume) <= 0:
            reject(f"{strike:.0f} {option_type}: no traded volume.")
            continue

        lot_size = int(contract.get("lot_size") or 0)
        if lot_size <= 0:
            reject(f"{strike:.0f} {option_type}: lot size missing.")
            continue
        if tick.volume is None or int(tick.volume) < lot_size:
            reject(f"{strike:.0f} {option_type}: live traded volume is below one contract lot or unavailable.")
            continue

        lot_cap = _max_affordable_premium(db, allocation, lot_size, 1)
        if premium > lot_cap:
            reason = f"{strike:.0f} {option_type}: current ask plus estimated charges exceeds executable one-lot buying power; entry not submitted."
            row["execution_affordability"] = {"status": "FAIL", "reason": reason}
            reject(reason)
            continue

        spread_quality = max(0.0, 100.0 * (1.0 - float(spread_pct / MAX_SPREAD_PCT)))
        freshness_quality = max(0.0, 100.0 * (1.0 - max(0.0, age_seconds) / MAX_TICK_AGE_SECONDS))
        traded_volume = int(tick.volume or 0)
        volume_lots = traded_volume / lot_size
        activity_quality = 100.0 if volume_lots >= 20 else 70.0 if volume_lots >= 5 else 50.0
        oi_quality = 100.0 if tick.open_interest is not None and int(tick.open_interest) > 0 else 50.0
        quality_score = round(
            spread_quality * 0.45
            + freshness_quality * 0.25
            + activity_quality * 0.20
            + oi_quality * 0.10
        )
        row["contract_quality_score"] = quality_score
        row["execution_reason"] = "Quote checks passed; option chart and portfolio checks remain."
        if quality_score < MIN_CONTRACT_QUALITY_SCORE:
            reject(f"{strike:.0f} {option_type}: contract quality score {quality_score}/100 is below {MIN_CONTRACT_QUALITY_SCORE}.")
            continue

        if chart.get("status") != "READY":
            reason = "; ".join(chart.get("reasons") or []) or "Option chart history is unavailable."
            reject(f"{strike:.0f} {option_type}: option indicators {chart.get('status', 'DATA UNAVAILABLE')}: {reason}")
            continue
        if not chart.get("entry_technical_ok"):
            reason = "; ".join(chart.get("reasons") or []) or "Option premium technical alignment is insufficient."
            reject(f"{strike:.0f} {option_type}: {reason}")
            continue

        row.update({"status": "assessed", "buy_premium": float(premium)})
        assessed.append(
            {
                "contract": contract,
                "strike": strike,
                "distance": distance_pct,
                "premium": premium,
                "lot_size": lot_size,
                "scan_row": row,
                "option_score": int(chart.get("technical_score") or 0),
                "quality_score": quality_score,
            }
        )

    technical_eligible_count = sum(
        1 for row in scanned
        if (row.get("option_analysis") or {}).get("entry_technical_ok") is True
    )
    performance = {
        "quote_and_affordability_ms": quote_screen_ms,
        "candle_query_ms": candle_read_ms,
        "greeks_query_ms": greek_read_ms,
        "indicator_and_entry_checks_ms": round((time.perf_counter() - indicator_started) * 1000, 1),
        "plan_total_ms": round((time.perf_counter() - plan_started) * 1000, 1),
        "database_query_ms": round(candle_read_ms + greek_read_ms + quote_query_ms, 1),
    }
    ltp_known_for_all = bool(scan_candidates) and all(
        contract.get("instrument_token") is not None
        and quote_screen.get(int(contract["instrument_token"]), {}).get("ltp") is not None
        and quote_screen.get(int(contract["instrument_token"]), {}).get("lot_size")
        for contract in scan_candidates
    )
    selection_status = (
        "NO AFFORDABLE CONTRACTS"
        if scan_candidates and affordable_quote_count == 0 and ltp_known_for_all
        else "WAITING FOR LTP"
        if scan_candidates and affordable_quote_count == 0
        else "NO ELIGIBLE CONTRACT"
    )
    if not assessed:
        if not rejections and selection_status == "NO ELIGIBLE CONTRACT":
            rejections.append(
                f"No {option_type} contract is available within the {MAX_STRIKE_DISTANCE_PCT}% strike-distance limit."
            )
        return {
            "contract": None,
            "rejections": rejections,
            "scanned_contracts": scanned,
            "contracts_scanned": len(scan_candidates),
            "affordable_contract_count": affordable_quote_count,
            "candidate_shortlist_count": len(candidate_shortlist),
            "technical_eligible_count": technical_eligible_count,
            "performance": performance,
            "selection_status": selection_status,
        }

    # Rank only technically sound contracts that already passed the affordable
    # quote screen, so price never consumes technical evaluation capacity.
    assessed.sort(
        key=lambda item: (
            -item["option_score"],
            -item["quality_score"],
            item["distance"],
            -float(item["premium"]),
            0 if item["contract"].get("instrument_token") == preferred_token else 1,
        )
    )

    for item in assessed:
        contract = item["contract"]
        strike = item["strike"]
        premium = item["premium"]
        lot_size = item["lot_size"]
        lot_cap = _max_affordable_premium(db, allocation, lot_size, 1)

        confirmation = _option_response_confirmation(
            db,
            token=int(contract["instrument_token"]),
            option_type=option_type,
            lot_size=lot_size,
            quote_window={
                "option_start": confirmation_start_ticks.get(int(contract["instrument_token"])),
                "option_end": latest_ticks.get(int(contract["instrument_token"])),
                "spot_start": confirmation_start_ticks.get(index_token),
                "spot_end": latest_ticks.get(index_token),
            },
            quote_window_error=confirmation_tick_read_error,
        )
        if not confirmation["passed"]:
            item["scan_row"]["status"] = "rejected"
            item["scan_row"]["rejection_reason"] = confirmation["reason"]
            rejections.append(f"{strike:.0f} {option_type}: {confirmation['reason']}")
            continue

        stop_loss = paper_service._money(  # noqa: SLF001
            premium * (Decimal("1") - sl_pct / Decimal("100"))
        )
        target = paper_service._money(  # noqa: SLF001
            premium * (Decimal("1") + tp_pct / Decimal("100"))
        )
        quantity = _position_quantity(db, premium, stop_loss, lot_size, capital)
        if quantity <= 0:
            item["scan_row"]["status"] = "rejected"
            item["scan_row"]["rejection_reason"] = "Risk per lot exceeds the remaining daily risk."
            rejections.append(f"{strike:.0f} {option_type}: risk per lot exceeds the remaining daily risk.")
            continue

        lots = quantity // lot_size
        for scanned_row in scanned:
            if scanned_row.get("status") == "assessed":
                scanned_row["status"] = "not_selected"
                scanned_row["rejection_reason"] = "Passed chart and quote checks but ranked behind the strongest affordable suitable contract."
        item["scan_row"].update({
            "status": "candidate_selected",
            "rejection_reason": None,
            "estimated_charges": float(paper_service.estimate_charges("BUY", premium, quantity)),
            "quantity": quantity,
            "lots": lots,
            "stop_loss": float(paper_service._money(premium * (Decimal("1") - sl_pct / Decimal("100")))),
            "target": float(paper_service._money(premium * (Decimal("1") + tp_pct / Decimal("100")))),
            "option_analysis": item["scan_row"].get("option_analysis"),
            "contract_quality_score": item["quality_score"],
            "selection_reason": "Highest-ranked option technical and quote-quality candidate that passed affordability, option response, and risk checks.",
        })
        item["scan_row"]["execution_eligibility"] = "PASS"
        item["scan_row"]["execution_reason"] = "Option chart, live quote, affordability, response and risk checks passed; NIFTY alignment is checked separately."
        return {
            "contract": contract,
            "premium": premium,
            "quantity": quantity,
            "lots": lots,
            "stop_loss": stop_loss,
            "target": target,
            "max_premium": _max_affordable_premium(db, allocation, lot_size, lots),
            "allocation": allocation,
            "option_confirmation": confirmation,
            "option_analysis": item["scan_row"].get("option_analysis"),
            "contract_quality_score": item["quality_score"],
            "rejections": rejections,
            "scanned_contracts": scanned,
            "contracts_scanned": len(scan_candidates),
            "affordable_contract_count": affordable_quote_count,
            "candidate_shortlist_count": len(candidate_shortlist),
            "technical_eligible_count": technical_eligible_count,
            "selection_status": "CANDIDATE SELECTED",
        }

    return {
        "contract": None,
        "rejections": rejections,
        "scanned_contracts": scanned,
        "contracts_scanned": len(scan_candidates),
        "affordable_contract_count": affordable_quote_count,
        "candidate_shortlist_count": len(candidate_shortlist),
        "technical_eligible_count": technical_eligible_count,
        "performance": performance,
        "selection_status": selection_status,
    }


def _rank_affordable_contracts(
    contracts: list[dict], quote_screen: dict[int, dict[str, Any]], spot: float
) -> list[dict]:
    """Return only LTP-affordable contracts, ranked premium-high to low."""
    affordable = [
        contract for contract in contracts
        if contract.get("instrument_token") is not None
        and quote_screen.get(int(contract["instrument_token"]), {}).get("affordability_status") == "PASS"
    ]
    affordable.sort(
        key=lambda contract: (
            -quote_screen[int(contract["instrument_token"])]["ltp"],
            abs(float(contract["strike"]) - spot),
            int(contract["instrument_token"]),
        )
    )
    return affordable


SCANNER_QUOTE_KEYS = (
    "ltp", "bid", "ask", "open_interest", "change_in_open_interest",
    "traded_volume", "last_updated", "age_seconds", "freshness", "data_source",
)


def _merge_scanner_quote(item: dict, live: dict | None) -> dict:
    """Keep the executed entry quote coherent; keep the watch quote separate.

    A scanner row built from the entry plan must never receive part of a later
    option-watch snapshot. Otherwise LTP, bid, ask and premium describe two
    different moments. The plan quote stays authoritative; the watch values are
    stored under ``scanner_quote`` for comparison.
    """
    merged = {**item}
    if not live:
        merged.setdefault("quote_source", "entry_plan")
        return merged
    merged["currently_monitoring"] = bool(live.get("currently_monitoring"))
    plan_has_quote = any(
        merged.get(key) is not None for key in ("ltp", "bid", "ask", "premium", "buy_premium")
    )
    if plan_has_quote:
        merged.setdefault("quote_source", "entry_plan")
        merged["scanner_quote"] = {key: live.get(key) for key in SCANNER_QUOTE_KEYS}
        # Non-price activity fields may be filled when the plan has no value.
        for key in ("open_interest", "change_in_open_interest", "traded_volume"):
            if merged.get(key) is None:
                merged[key] = live.get(key)
    else:
        for key in SCANNER_QUOTE_KEYS:
            merged[key] = live.get(key)
        merged["quote_source"] = "option_watch_snapshot"
    return merged


def _scanner_snapshot(
    db: Session, analysis: dict, *, known_plans: dict[str, dict] | None = None
) -> dict:
    """Build a short-lived real-time scan for both sides using the entry selector."""
    snapshot_started_at = _now()
    snapshot_started = time.perf_counter()
    global _SCANNER_CACHE
    current_mode = get_mode(db)
    account = _active_account(db)
    capital = _dec(account.starting_capital) if account else _dec(settings.default_starting_capital)
    watch = analysis.get("option_watch") or market_service.option_watch_snapshot(
        db, spot=analysis.get("spot")
    )
    config_enabled = bool(get_config(db)["enabled"])
    open_positions = _open_positions(db, current_mode)
    held_tokens = {int(position.get("instrument_token")) for position in open_positions if position.get("instrument_token")}
    held_symbols = {str(position.get("symbol")) for position in open_positions if position.get("symbol")}
    watched_by_token = {
        int(row["instrument_token"]): row
        for rows in watch.get("contracts", {}).values()
        for row in rows
    }
    quote_signature = tuple(
        (
            option_type,
            tuple(
                (
                    row.get("instrument_token"), row.get("ltp"), row.get("bid"),
                    row.get("ask"), row.get("open_interest"), row.get("traded_volume"),
                    str(row.get("last_updated")), row.get("freshness"),
                )
                for row in watch.get("contracts", {}).get(option_type, [])
            ),
        )
        for option_type in ("CE", "PE")
    )
    with _SCANNER_CACHE_LOCK:
        cached = _SCANNER_CACHE
        bind = db.get_bind()
        engine = getattr(bind, "engine", bind)
        database_url = getattr(engine, "url", None)
        database_identity = (
            database_url.render_as_string(hide_password=True)
            if database_url is not None
            else f"{type(engine).__module__}.{type(engine).__qualname__}"
        )
        signature = (
            database_identity,
            current_mode,
            config_enabled,
            str(capital),
            analysis.get("spot"),
            analysis.get("direction"),
            analysis.get("pcr"),
            analysis.get("feed_state"),
            str(analysis.get("spot_ts")),
            str((analysis.get("nifty_indicators") or {}).get("last_candle_at")),
            analysis.get("market_data_status"),
            tuple(sorted((analysis.get("direction_scores") or {}).items())),
            watch.get("expiry"),
            (watch.get("feed") or {}).get("state"),
            (watch.get("feed") or {}).get("last_tick_at"),
            quote_signature,
            tuple(sorted(held_tokens)),
            tuple(sorted(held_symbols)),
            market_service.market_is_open(),
            _entries_cut_off(),
            tuple(
                (side, (analysis.get("side_rule_scores") or {}).get(side, {}).get("rule_score"))
                for side in ("CE", "PE")
            ),
        )
        if (
            not known_plans
            and cached is not None
            and cached[1] == signature
            and (time.monotonic() - cached[0]) < SCANNER_CACHE_SECONDS
        ):
            return cached[2]

        plans: dict[str, dict] = {}
        sides: dict[str, dict] = {}

        for option_type in ("CE", "PE"):
            try:
                if known_plans and option_type in known_plans:
                    plan = known_plans[option_type]
                else:
                    plan = _plan_entry(
                        db,
                        option_type,
                        float(analysis["spot"]),
                        capital,
                    ) if analysis.get("spot") else {
                        "contract": None,
                        "rejections": ["Live NIFTY spot is unavailable."],
                        "scanned_contracts": [],
                    }
            except Exception as exc:  # noqa: BLE001 - a scanner read cannot interrupt the agent
                logger.warning("Option scanner %s read failed (%s).", option_type, type(exc).__name__)
                plan = {
                    "contract": None,
                    "rejections": [f"Contract evaluation unavailable ({type(exc).__name__})."],
                    "scanned_contracts": [],
                }
            plans[option_type] = plan
            rules = (analysis.get("side_rule_scores") or {}).get(option_type) or {}
            watched = watch.get("contracts", {}).get(option_type) or []
            selected = plan.get("contract")
            selected_token = int(selected["instrument_token"]) if selected else None
            scanned = []
            for item in plan.get("scanned_contracts") or []:
                token = int(item["instrument_token"]) if item.get("instrument_token") else None
                live = watched_by_token.get(token) if token is not None else None
                item = _merge_scanner_quote(item, live)
                if live:
                    # Greeks come from the separate Angel One optionGreek endpoint.
                    # Preserve entry-plan values when no fresh endpoint value exists.
                    for key in (
                        "implied_volatility", "greeks", "greeks_ts", "greeks_age_seconds",
                        "greeks_expiry", "greeks_source", "greeks_status", "greeks_data_quality",
                    ):
                        if live.get(key) is not None:
                            item[key] = live.get(key)
                item["currently_holding"] = bool(
                    (token is not None and token in held_tokens)
                    or (item.get("symbol") and item["symbol"] in held_symbols)
                )
                scanned.append(item)

            if selected:
                selected_row = next(
                    (item for item in scanned if int(item.get("instrument_token") or 0) == selected_token),
                    None,
                )
                selection = {
                    "instrument_token": selected_token,
                    "symbol": selected.get("symbol"),
                    "strike": selected.get("strike"),
                    "expiry": selected.get("expiry"),
                    "premium": _num(plan.get("premium")),
                    "quantity": plan.get("quantity"),
                    "lots": plan.get("lots"),
                    "status": "CANDIDATE SELECTED",
                    "reason": (selected_row or {}).get("selection_reason") or "Selected by the live capital, quote and risk checks.",
                    "option_analysis": (selected_row or {}).get("option_analysis"),
                    "quote_ts": (selected_row or {}).get("quote_ts"),
                    "candle_ts": (selected_row or {}).get("option_analysis", {}).get("last_candle_at")
                    if (selected_row or {}).get("option_analysis") else None,
                    "quote_source": (selected_row or {}).get("quote_source"),
                }
            else:
                selection = {
                    "instrument_token": None,
                    "symbol": None,
                    "strike": None,
                    "expiry": watch.get("expiry"),
                    "premium": None,
                    "quantity": None,
                    "lots": None,
                    "status": plan.get("selection_status", "NO ELIGIBLE CONTRACT"),
                    "reason": (
                        "NO AFFORDABLE CONTRACTS: no current LTP is at or below available capital per lot."
                        if plan.get("selection_status") == "NO AFFORDABLE CONTRACTS"
                        else "; ".join(_entry_rejection_summary(plan.get("rejections")))
                    ),
                }

            for item in scanned:
                if selected_token is not None and int(item.get("instrument_token") or 0) == selected_token:
                    item["status"] = "candidate_selected"
                    item["currently_monitoring"] = bool(item.get("currently_monitoring"))
                elif item.get("currently_holding"):
                    item["status"] = "currently_holding"
                elif item.get("status") == "not_selected":
                    item["status"] = "eligible_not_selected"
                item["nifty_direction_score"] = rules.get("nifty_direction_score", rules.get("rule_score", 50))
                item["directional_alignment"] = (
                    "ALIGNED" if analysis.get("direction") == rules.get("strategy_direction")
                    else "CONFLICTING" if analysis.get("direction") in {"bullish", "bearish"}
                    else "NO DIRECTION"
                )
                option_momentum = (item.get("option_analysis") or {}).get("indicators", {}).get("premium_momentum_5_pct")
                item["option_momentum_pct"] = option_momentum
                expected_direction = "bullish" if option_type == "CE" else "bearish"
                if option_momentum is None:
                    item["signal_relationship"] = "OPTION MOMENTUM UNAVAILABLE"
                elif option_momentum > 0 and analysis.get("direction") != expected_direction:
                    item["signal_relationship"] = "OPTION PREMIUM RISING WHILE NIFTY DIRECTION GATE IS NOT ALIGNED"
                elif option_momentum <= 0 and analysis.get("direction") == expected_direction:
                    item["signal_relationship"] = "NIFTY BIAS ALIGNED BUT OPTION MOMENTUM IS NOT POSITIVE"
                else:
                    item["signal_relationship"] = "NO DIRECTIONAL DIVERGENCE"

            selected_analysis_row = next(
                (item for item in scanned if selected_token is not None
                 and int(item.get("instrument_token") or 0) == selected_token),
                None,
            )
            diagnostic_analysis_row = next(
                (
                    item for item in scanned
                    if item.get("option_analysis")
                    and int(item["option_analysis"].get("candle_count") or 0) > 0
                ),
                scanned[0] if scanned else None,
            )
            analysis_row = selected_analysis_row or diagnostic_analysis_row
            display_analysis = (
                selected_analysis_row.get("option_analysis")
                if selected_analysis_row and selected_analysis_row.get("option_analysis")
                else diagnostic_analysis_row.get("option_analysis")
                if diagnostic_analysis_row
                else None
            )
            analysis_contract = (
                {
                    "instrument_token": analysis_row.get("instrument_token"),
                    "symbol": analysis_row.get("symbol"),
                    "strike": analysis_row.get("strike"),
                    "expiry": analysis_row.get("expiry"),
                    "role": "SELECTED_CANDIDATE" if selected_analysis_row else "DIAGNOSTIC_ONLY_NO_ELIGIBLE_CONTRACT",
                }
                if analysis_row
                else None
            )

            sides[option_type] = {
                **rules,
                "contracts": scanned,
                "selection": selection,
                "contract_count": len(scanned),
                "contracts_scanned": plan.get("contracts_scanned", len(scanned)),
                "affordable_contract_count": plan.get("affordable_contract_count", 0),
                "candidate_shortlist_count": plan.get("candidate_shortlist_count", 0),
                "technical_eligible_count": plan.get("technical_eligible_count", 0),
                "performance": plan.get("performance") or {},
                "signal_disagreements": [
                    {
                        "instrument_token": item.get("instrument_token"),
                        "symbol": item.get("symbol"),
                        "option_momentum_pct": item.get("option_momentum_pct"),
                        "directional_alignment": item.get("directional_alignment"),
                        "reason": item.get("signal_relationship"),
                    }
                    for item in scanned
                    if item.get("signal_relationship") in {
                        "OPTION PREMIUM RISING WHILE NIFTY DIRECTION GATE IS NOT ALIGNED",
                        "NIFTY BIAS ALIGNED BUT OPTION MOMENTUM IS NOT POSITIVE",
                    }
                ],
                "opportunity_rejections": plan.get("rejections") or [],
                "option_technical_score": (display_analysis or {}).get("technical_score"),
                "contract_quality_score": plan.get("contract_quality_score"),
                "option_analysis": display_analysis,
                "analysis_contract": analysis_contract,
            }

        final_side = "CE" if analysis.get("direction") == "bullish" else "PE" if analysis.get("direction") == "bearish" else None
        final_candidate = sides.get(final_side, {}).get("selection") if final_side else None
        # Keep decision diagnostics focused on blockers. Optional-indicator
        # commentary belongs in the signal detail, not ahead of the reason a
        # directional setup could not enter.
        final_reasons = (
            list(analysis.get("reasons") or [])
            if not analysis.get("actionable")
            else []
        )

        def add_final_reason(reason: str | None) -> None:
            if reason and reason not in final_reasons:
                final_reasons.append(reason)

        entry_eligible = bool(
            analysis.get("actionable")
            and final_side
            and final_candidate
            and final_candidate.get("instrument_token") is not None
            and watch.get("feed", {}).get("state") == market_service.STATE_LIVE
            and market_service.market_is_open()
            and config_enabled
            and not _entries_cut_off()
        )
        if entry_eligible and current_mode == MODE_PAPER:
            opened = db.scalar(
                select(func.count(PaperPosition.id)).where(PaperPosition.status == "OPEN")
            ) or 0
            if opened:
                entry_eligible = False
                add_final_reason("A Paper position is already open; additional entries are paused.")
        if not entry_eligible:
            if final_side is None:
                add_final_reason("NIFTY direction is unclear; no CE or PE side has the required independent-family quorum.")
            elif not analysis.get("actionable"):
                if not final_reasons:
                    add_final_reason("NIFTY entry checks failed; fresh spot, candles, live feed, session, and direction quorum are required.")
            else:
                if not market_service.market_is_open():
                    add_final_reason("NSE market is closed; new entries are unavailable.")
                if watch.get("feed", {}).get("state") != market_service.STATE_LIVE:
                    add_final_reason(f"Angel One market feed is {watch.get('feed', {}).get('state') or 'unavailable'}.")
                if not config_enabled:
                    add_final_reason("Agent is paused.")
                if _entries_cut_off():
                    add_final_reason("New entries are blocked from 15:00 IST onward.")
                if final_candidate and final_candidate.get("instrument_token") is None:
                    blockers = _entry_rejection_summary(
                        sides.get(final_side, {}).get("opportunity_rejections")
                    )
                    for blocker in blockers:
                        add_final_reason(f"{final_side} option blocked: {blocker}")
        if final_side and final_candidate and final_candidate.get("instrument_token") is not None:
            selected_plan = plans[final_side]
            guards = _entry_guards(
                db,
                contract=selected_plan["contract"],
                premium=selected_plan["premium"],
                stop_loss=selected_plan["stop_loss"],
                target=selected_plan["target"],
            )
            if guards:
                entry_eligible = False
                for reason in guards:
                    add_final_reason(f"Entry blocked: {reason}")
        for option_type, side_data in sides.items():
            selected_row = next(
                (item for item in side_data.get("contracts", []) if item.get("status") == "candidate_selected"),
                None,
            )
            is_final_side = option_type == final_side
            passed = bool(entry_eligible and is_final_side)
            if selected_row is not None:
                selected_row["execution_eligibility"] = "PASS" if passed else "FAIL"
                if passed:
                    selected_row["execution_reason"] = "NIFTY direction, option chart, quote, affordability, and current risk checks all pass."
                elif not is_final_side:
                    selected_row["execution_reason"] = "Option contract passed its own checks but conflicts with the current NIFTY direction."
                elif not analysis.get("actionable"):
                    selected_row["execution_reason"] = "NIFTY layer is not entry-eligible (direction quorum, fresh candles/feed, or market session)."
                elif not market_service.market_is_open():
                    selected_row["execution_reason"] = "Market is closed."
                elif not config_enabled:
                    selected_row["execution_reason"] = "Agent is paused."
                elif _entries_cut_off():
                    selected_row["execution_reason"] = "New entries are blocked from 15:00 IST onward."
                else:
                    selected_row["execution_reason"] = "; ".join(_entry_rejection_summary(final_reasons)) or "Portfolio or risk guard blocked entry."
            side_data["execution_eligibility"] = "PASS" if passed else "FAIL"
            side_data["execution_reason"] = (
                selected_row.get("execution_reason") if selected_row else
                side_data.get("selection", {}).get("reason") or "No contract passed quote, chart, affordability, and risk checks."
            )
            if side_data.get("selection"):
                side_data["selection"]["execution_eligibility"] = side_data["execution_eligibility"]
                side_data["selection"]["nifty_direction_score"] = side_data.get("nifty_direction_score", 50)
                side_data["selection"]["option_technical_score"] = side_data.get("option_technical_score")
                side_data["selection"]["contract_quality_score"] = side_data.get("contract_quality_score")
                side_data["selection"]["option_analysis"] = side_data.get("option_analysis")
        if final_side and final_candidate and not final_candidate.get("instrument_token"):
            if not final_reasons:
                add_final_reason(final_candidate.get("reason") or "No option contract passed the entry checks.")
        elif final_side and not (analysis.get("side_rule_scores") or {}).get(final_side, {}).get("entry_signal_aligned"):
            add_final_reason(f"{final_side} rule score is not supported by the required strategy quorum.")
        elif not final_side and not final_reasons:
            add_final_reason("No valid directional signal.")

        model_status = {
            "status": "MODEL NOT TRAINED",
            "confidence": None,
            "version": None,
            "prediction_at": None,
            "note": "Outcome model has no trained production version; it does not affect deterministic decisions.",
        }
        try:
            from .learning import PAPER_OUTCOME_MODEL, score_paper_decision
            from .paper_outcome import ENTRY_SNAPSHOT_KEY, capture_entry_snapshot

            model = db.scalar(select(AiModel).where(AiModel.name == PAPER_OUTCOME_MODEL))
            versions = []
            if model is not None:
                versions = db.scalars(
                    select(AiModelVersion)
                    .where(AiModelVersion.model_id == model.id)
                    .order_by(AiModelVersion.created_at.desc())
                    .limit(1)
                ).all()
            if versions:
                model_status = {
                    "status": "MODEL UNAVAILABLE",
                    "confidence": None,
                    "version": None,
                    "prediction_at": None,
                    "note": "No promoted Paper production version is available for inference.",
                }
            if current_mode != MODE_PAPER:
                model_status = {
                    "status": "MODEL UNAVAILABLE",
                    "confidence": None,
                    "version": None,
                    "prediction_at": None,
                    "note": "The outcome model is Paper-only and is not applied in Live mode.",
                }
            elif final_side and final_candidate and final_candidate.get("instrument_token") is not None:
                picked_plan = plans[final_side]
                chosen = picked_plan["contract"]
                preview = SimpleNamespace(
                    id="monitor-preview",
                    decision=f"BUY_{final_side}",
                    entry_price=picked_plan["premium"],
                    stop_loss=picked_plan["stop_loss"],
                    target=picked_plan["target"],
                    confidence=Decimal("0.60"),
                    ts=_now(),
                    reasons={
                        "market_context": {
                            "trend": analysis.get("trend"),
                            "market_regime": analysis.get("market_regime"),
                            "momentum_pct": analysis.get("momentum_pct"),
                            "volatility": analysis.get("volatility"),
                            "pcr": analysis.get("pcr"),
                            "nifty_direction_score": (analysis.get("direction_scores") or {}).get(final_side),
                            "nifty_indicators": analysis.get("nifty_indicators") or {},
                            "option_analysis": picked_plan.get("option_analysis") or {},
                        },
                        "quorum": analysis.get("quorum") or {},
                        "strategies": analysis.get("signals") or [],
                    },
                )
                preview.reasons[ENTRY_SNAPSHOT_KEY] = capture_entry_snapshot(preview, captured_at=_now())
                score = score_paper_decision(db, preview, mode=current_mode)
                if score is not None:
                    model_status = {
                        "status": "AVAILABLE · SHADOW OBSERVATION",
                        "confidence": round(max(score["probability"], 1 - score["probability"]) * 100, 1),
                        "version": score["version"],
                        "prediction_at": _now(),
                        "note": "Classifier confidence only; not a calibrated win probability and not used to gate this decision.",
                    }
        except Exception as exc:  # noqa: BLE001 - monitoring output cannot affect execution
            logger.warning("Outcome model monitor read failed (%s).", type(exc).__name__)
            model_status["status"] = "MODEL UNAVAILABLE"
            model_status["confidence"] = None
            model_status["note"] = f"Outcome model status could not be read ({type(exc).__name__})."

        captured_at = _now()
        result = {
            "captured_at": captured_at,
            "calculated_at": captured_at,
            "underlying": "NIFTY",
            "mode": current_mode,
            "expiry": watch.get("expiry"),
            "spot": watch.get("spot"),
            "data_source": "Angel One SmartAPI stream; missing values remain unavailable.",
            "feed": watch.get("feed"),
            "contracts": sides,
            "performance": {
                "snapshot_build_ms": round((time.perf_counter() - snapshot_started) * 1000, 1),
                "option_candle_collector": market_service.candle_collector_status(),
                "counts": {
                    side: {
                        "scanned": side_data.get("contracts_scanned", 0),
                        "affordable": side_data.get("affordable_contract_count", 0),
                        "shortlist": side_data.get("candidate_shortlist_count", 0),
                        "technically_eligible": side_data.get("technical_eligible_count", 0),
                        "final_eligible": 1 if side_data.get("execution_eligibility") == "PASS" else 0,
                    }
                    for side, side_data in sides.items()
                },
            },
            "nifty_analysis": {
                "status": analysis.get("market_data_status", "DATA UNAVAILABLE"),
                "regime": analysis.get("market_regime", "SIDEWAYS"),
                "direction": analysis.get("direction", "neutral"),
                "direction_scores": analysis.get("direction_scores") or {},
                "candle_count": analysis.get("candles", 0),
                "candle_age_seconds": analysis.get("candle_age_seconds"),
                "indicators": analysis.get("nifty_indicators") or {},
                "indicator_quality": analysis.get("nifty_indicator_quality") or {},
                "history_sync": analysis.get("nifty_history_quality") or {},
                "source": "NIFTY index candles · Angel One historical OHLCV",
                "collector": market_service.candle_collector_status(),
            },
            "pcr": watch.get("pcr"),
            "volume_pcr": watch.get("volume_pcr"),
            "model": model_status,
            "probability_of_success": {
                "status": "NOT CALIBRATED",
                "value": None,
                "validation_period": None,
                "sample_size": 0,
                "note": "No calibrated out-of-sample success probability is available.",
            },
            "final_decision": {
                "decision": f"BUY_{final_side}" if entry_eligible else DECISION_NO_TRADE,
                "selected_contract": final_candidate if entry_eligible else None,
                "confidence": sides[final_side].get("nifty_direction_score") if final_side else None,
                "confidence_kind": "NIFTY DIRECTION ALIGNMENT · NOT A WIN PROBABILITY",
                "entry_eligible": entry_eligible,
                "rejection_reasons": [] if entry_eligible else final_reasons,
                "timestamp": captured_at,
                "timestamps": {
                    "analysis_started": snapshot_started_at,
                    "market_snapshot": analysis.get("spot_ts"),
                    "nifty_candle": (analysis.get("nifty_indicators") or {}).get("last_candle_at"),
                    "option_quote": (final_candidate or {}).get("quote_ts") if entry_eligible else None,
                    "option_candle": (final_candidate or {}).get("candle_ts") if entry_eligible else None,
                    "decision_completed": captured_at,
                },
            },
        }
        if not known_plans:
            _SCANNER_CACHE = (time.monotonic(), signature, result)
        return result


def scanner_status(db: Session) -> dict:
    """Authenticated read model for the UI and persisted decision details."""
    return _scanner_snapshot(db, analyse(db))


def _latest_tick(db: Session, instrument_token: int | None):
    if not instrument_token:
        return None
    from ..models import LiveTick

    return db.scalar(
        select(LiveTick)
        .where(LiveTick.instrument_token == instrument_token)
        .order_by(LiveTick.ts.desc())
        .limit(1)
    )


def _first_tick_since(db: Session, instrument_token: int, since: datetime):
    from ..models import LiveTick

    return db.scalar(
        select(LiveTick)
        .where(
            LiveTick.instrument_token == instrument_token,
            LiveTick.ts >= since,
        )
        .order_by(LiveTick.ts.asc())
        .limit(1)
    )


def _tick_timestamp(tick) -> datetime:
    return tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=IST)


def _option_response_confirmation(
    db: Session,
    *,
    token: int,
    option_type: str,
    lot_size: int,
    quote_window: dict[str, Any] | None = None,
    quote_window_error: str | None = None,
) -> dict:
    """Require the option itself to confirm a recent favorable NIFTY move.

    Comparing executable ask-to-bid prices captures the combined effect of
    delta, time decay, volatility changes and the current spread without
    pretending that NIFTY candles alone predict an option's premium.
    """
    from ..models import LiveTick

    now = _now()
    index_token = int(market_service.INDEX_TOKEN)
    if quote_window is not None:
        option_start = quote_window.get("option_start")
        option_end = quote_window.get("option_end")
        spot_start = quote_window.get("spot_start")
        spot_end = quote_window.get("spot_end")
        if quote_window_error:
            return {"passed": False, "reason": quote_window_error}
    else:
        window_start = now - timedelta(seconds=OPTION_RESPONSE_LOOKBACK_SECONDS)
        option_start = _first_tick_since(db, token, window_start)
        option_end = _latest_tick(db, token)
        spot_start = _first_tick_since(db, index_token, window_start)
        spot_end = _latest_tick(db, index_token)

    if any(tick is None for tick in (option_start, option_end, spot_start, spot_end)):
        return {
            "passed": False,
            "reason": "waiting for at least 60 seconds of live NIFTY and option quote history.",
        }

    option_start_ts = _tick_timestamp(option_start)
    option_end_ts = _tick_timestamp(option_end)
    spot_start_ts = _tick_timestamp(spot_start)
    spot_end_ts = _tick_timestamp(spot_end)
    if (now - option_end_ts).total_seconds() > MAX_TICK_AGE_SECONDS:
        return {"passed": False, "reason": "latest option quote is stale."}
    if (now - spot_end_ts).total_seconds() > MAX_TICK_AGE_SECONDS:
        return {"passed": False, "reason": "latest NIFTY quote is stale."}
    if min(
        (option_end_ts - option_start_ts).total_seconds(),
        (spot_end_ts - spot_start_ts).total_seconds(),
    ) < OPTION_RESPONSE_MIN_SPAN_SECONDS:
        return {
            "passed": False,
            "reason": "waiting for a full 60-second paired price response.",
        }
    if abs((option_start_ts - spot_start_ts).total_seconds()) > OPTION_RESPONSE_MAX_TICK_SKEW_SECONDS:
        return {"passed": False, "reason": "NIFTY and option history is not time-aligned."}
    if abs((option_end_ts - spot_end_ts).total_seconds()) > OPTION_RESPONSE_MAX_TICK_SKEW_SECONDS:
        return {"passed": False, "reason": "latest NIFTY and option quotes are not synchronized."}

    spot_start_price = _dec(spot_start.ltp)
    spot_end_price = _dec(spot_end.ltp)
    option_entry_ask = _dec(option_start.ask) if option_start.ask is not None else Decimal("0")
    option_exit_bid = _dec(option_end.bid) if option_end.bid is not None else Decimal("0")
    if min(spot_start_price, spot_end_price, option_entry_ask, option_exit_bid) <= 0:
        return {
            "passed": False,
            "reason": "two-sided option quotes are needed to verify premium response after spread and fees.",
        }

    favorable_spot_move = spot_end_price - spot_start_price
    if option_type == "PE":
        favorable_spot_move = -favorable_spot_move
    favorable_spot_pct = favorable_spot_move / spot_start_price * Decimal("100")
    if favorable_spot_pct < OPTION_RESPONSE_MIN_SPOT_MOVE_PCT:
        return {
            "passed": False,
            "reason": (
                f"NIFTY has not confirmed {option_type} direction over the last "
                f"{OPTION_RESPONSE_LOOKBACK_SECONDS}s ({favorable_spot_pct:.3f}% favorable; "
                f"{OPTION_RESPONSE_MIN_SPOT_MOVE_PCT:.2f}% required)."
            ),
        }

    gross_per_lot = (option_exit_bid - option_entry_ask) * lot_size
    estimated_charges = (
        paper_service.estimate_charges("BUY", option_entry_ask, lot_size)
        + paper_service.estimate_charges("SELL", option_exit_bid, lot_size)
    )
    net_per_lot = gross_per_lot - estimated_charges
    premium_return_pct = (
        (option_exit_bid - option_entry_ask) / option_entry_ask * Decimal("100")
    )
    if net_per_lot <= 0:
        return {
            "passed": False,
            "reason": (
                f"{option_type} premium response is {premium_return_pct:.2f}% from "
                f"entry ask to current bid; estimated one-lot net after charges is "
                f"INR {net_per_lot:.2f}."
            ),
        }

    return {
        "passed": True,
        "lookback_seconds": OPTION_RESPONSE_LOOKBACK_SECONDS,
        "nifty_favorable_move_pct": float(favorable_spot_pct),
        "option_executable_return_pct": float(premium_return_pct),
        "estimated_one_lot_net_after_charges": float(net_per_lot),
        "reason": (
            f"NIFTY moved {favorable_spot_pct:.3f}% in the {option_type} direction; "
            f"option ask-to-bid response {premium_return_pct:.2f}%, estimated net "
            f"INR {net_per_lot:.2f} per lot after charges."
        ),
    }


def _option_response_failure_reason(
    db: Session,
    *,
    decision: AiDecision | None,
    opened_at: datetime | None,
    entry_price: Decimal,
    exit_bid: Decimal | None,
    quantity: int,
) -> str | None:
    """Exit a non-responsive long option after a confirmed favorable index move.

    This is a thesis-failure guard, not a price forecast: after one strategy
    candle, a favorable NIFTY move with no positive option P&L after quoted
    spread and estimated charges means the option is not paying for the
    directional exposure KARNA bought.
    """
    if decision is None or opened_at is None or exit_bid is None or exit_bid <= 0:
        return None
    opened = opened_at if opened_at.tzinfo else opened_at.replace(tzinfo=IST)
    if (_now() - opened).total_seconds() < OPTION_RESPONSE_EXIT_AFTER_SECONDS:
        return None
    if entry_price <= 0 or quantity <= 0:
        return None

    reasons = decision.reasons if isinstance(decision.reasons, dict) else {}
    context = reasons.get("market_context") if isinstance(reasons, dict) else {}
    if not isinstance(context, dict):
        return None
    try:
        entry_spot = _dec(context.get("spot"))
    except (InvalidOperation, TypeError, ValueError):
        return None
    if entry_spot <= 0:
        return None

    spot_tick = _latest_tick(db, int(market_service.INDEX_TOKEN))
    if spot_tick is None or (_now() - _tick_timestamp(spot_tick)).total_seconds() > MAX_TICK_AGE_SECONDS:
        return None
    spot_now = _dec(spot_tick.ltp)
    favorable_move = spot_now - entry_spot
    if decision.decision == DECISION_BUY_PE:
        favorable_move = -favorable_move
    favorable_pct = favorable_move / entry_spot * Decimal("100")
    if favorable_pct < OPTION_RESPONSE_EXIT_MIN_SPOT_MOVE_PCT:
        return None

    estimated_charges = (
        paper_service.estimate_charges("BUY", entry_price, quantity)
        + paper_service.estimate_charges("SELL", exit_bid, quantity)
    )
    net_estimate = (exit_bid - entry_price) * quantity - estimated_charges
    if net_estimate > 0:
        return None
    return (
        f"Option response failed after {OPTION_RESPONSE_EXIT_AFTER_SECONDS // 60}m: "
        f"NIFTY moved {favorable_pct:.2f}% in favor, but the option is still "
        f"INR {net_estimate:.2f} net per position after estimated charges."
    )


def _entry_rejection_summary(rejections: list[str] | None) -> list[str]:
    """Return concise, actionable blockers without hiding the failed gate."""
    rows = list(dict.fromkeys(str(reason) for reason in (rejections or []) if reason))
    if not rows:
        return ["No option contract passed the entry checks."]

    quote_markers = {
        "missing live quote": ("no live quote.",),
        "stale quote": ("stale quote.", "quote timestamp is in the future."),
        "two-sided quote unavailable": ("two-sided live quote unavailable.",),
        "crossed bid/ask": ("crossed bid/ask quote.",),
    }
    classified: dict[str, int] = {name: 0 for name in quote_markers}
    quote_rows = []
    for reason in rows:
        lower = reason.lower()
        matched = False
        for label, markers in quote_markers.items():
            if any(marker in lower for marker in markers):
                classified[label] += 1
                matched = True
                break
        if matched:
            quote_rows.append(reason)

    useful = [reason for reason in rows if reason not in quote_rows]
    if useful:
        if all("outside " in reason.lower() and "strike-distance limit" in reason.lower() for reason in useful):
            return ["No CE/PE contract was within the configured strike-distance limit."]
        return useful[-3:]
    if quote_rows:
        details = [f"{name}: {count}" for name, count in classified.items() if count]
        return [
            "No fresh usable option quote passed across the scanned contracts ("
            + "; ".join(details)
            + ")."
        ]
    return rows[-3:]


def _entry_guards(
    db: Session,
    *,
    contract: dict,
    premium: Decimal,
    stop_loss: Decimal | None,
    target: Decimal | None,
) -> list[str]:
    """Every entry gate that must pass before an order can be submitted."""
    reasons: list[str] = []

    if not market_service.market_is_open():
        reasons.append("Market is closed (outside 09:15-15:30 IST, Mon-Fri).")

    token = contract.get("instrument_token")
    tick = _latest_tick(db, token)
    if tick is None:
        reasons.append("No live premium tick for the selected contract.")
    else:
        ts = tick.ts
        age = _now() - (ts if ts.tzinfo else ts.replace(tzinfo=IST))
        if age.total_seconds() > MAX_TICK_AGE_SECONDS:
            reasons.append(
                f"Premium data is stale ({int(age.total_seconds())}s old)."
            )
        bid = _dec(tick.bid) if tick.bid is not None else None
        ask = _dec(tick.ask) if tick.ask is not None else None
        if bid is None or ask is None or bid <= 0 or ask <= 0:
            reasons.append("A two-sided option quote is required to check spread and executable response.")
        elif ask < bid:
            reasons.append("The selected option has a crossed bid/ask quote.")
        else:
            spread_pct = (ask - bid) / bid * Decimal("100")
            if spread_pct > MAX_SPREAD_PCT:
                reasons.append(f"Bid/ask spread {spread_pct:.1f}% is too wide.")

    if stop_loss is not None and target is not None and premium > stop_loss:
        reward = target - premium
        risk = premium - stop_loss
        if risk <= 0 or reward / risk < MIN_REWARD_RISK:
            rewards = (reward / risk) if risk > 0 else Decimal("0")
            reasons.append(
                f"Reward/risk {rewards:.2f} is below the {MIN_REWARD_RISK} minimum."
            )

    symbol = contract.get("symbol")
    if symbol:
        open_position = db.scalar(
            select(PaperPosition).where(
                PaperPosition.status == "OPEN", PaperPosition.symbol == symbol
            ).limit(1)
        )
        if open_position is not None:
            reasons.append(f"A position in {symbol} is already open.")

    try:
        exposure = risk_service.exposure(db, mode=get_mode(db))
        reasons.extend(exposure.get("breaches") or [])
    except Exception:  # noqa: BLE001 - missing limits are handled elsewhere
        pass

    return reasons


# ---------------------------------------------------------------------------
# Quantitative decision engine
# ---------------------------------------------------------------------------


def decide(
    db: Session,
    *,
    actor_id: int | None = None,
    execute: bool = False,
    analysis: dict | None = None,
) -> dict:
    analysis = analysis or analyse(db)
    if _entries_cut_off():
        analysis = dict(analysis)
        analysis["actionable"] = False
        analysis["reasons"] = list(analysis.get("reasons") or [])
        analysis["reasons"].append("New entries are blocked from 15:00 IST onward.")
    limits = risk_service.limits(db)
    account = _active_account(db)
    capital = _dec(account.starting_capital) if account else _dec(settings.default_starting_capital)

    decision_code = DECISION_NO_TRADE
    option_type = None
    contract = None
    entry = None
    quantity = 0
    stop_loss = None
    target = None
    plan = None
    reasons = list(analysis["reasons"])

    if analysis["actionable"]:
        option_type = "CE" if analysis["direction"] == "bullish" else "PE"
        plan = _plan_entry(db, option_type, float(analysis["spot"]), capital)
        contract = plan.get("contract")
        if contract is None:
            reasons.append(
                "No affordable suitable contract: "
                + "; ".join(_entry_rejection_summary(plan.get("rejections")))
            )
        else:
            premium = plan["premium"]
            quantity = plan["quantity"]
            candidate_stop = plan["stop_loss"]
            candidate_target = plan["target"]
            guards = _entry_guards(
                db,
                contract=contract,
                premium=premium,
                stop_loss=candidate_stop,
                target=candidate_target,
            )
            if guards:
                reasons.extend(f"Entry blocked: {reason}" for reason in guards)
                quantity = 0
            else:
                decision_code = DECISION_BUY_CE if option_type == "CE" else DECISION_BUY_PE
                entry = premium
                stop_loss = candidate_stop
                target = candidate_target
                reasons.append(
                    f"{analysis['trend'].upper()} trend; buying {option_type} "
                    f"strike {contract.get('strike')} at {premium} with {plan['lots']} lot(s) "
                    f"(allocation INR {plan['allocation']}, max premium {plan['max_premium']})."
                )
                confirmation = plan.get("option_confirmation") or {}
                if confirmation.get("reason"):
                    reasons.append(f"Option response confirmed: {confirmation['reason']}")

    scanner = _scanner_snapshot(
        db,
        analysis,
        known_plans={option_type: plan} if option_type and plan is not None else None,
    )
    analysis["option_scanner"] = scanner

    expiry_value = None
    if contract and contract.get("expiry"):
        try:
            expiry_value = date.fromisoformat(str(contract["expiry"]))
        except ValueError:
            expiry_value = None

    # A fast evaluation loop must not write the same rejected no-trade row
    # (and audit entry) on every tick. Reuse an identical decision within 30s.
    row = None
    if decision_code == DECISION_NO_TRADE:
        last = db.scalar(
            select(AiDecision)
            .where(AiDecision.decision == DECISION_NO_TRADE)
            .order_by(AiDecision.ts.desc())
            .limit(1)
        )
        if last is not None and last.ts is not None:
            last_ts = last.ts if last.ts.tzinfo else last.ts.replace(tzinfo=IST)
            previous = last.reasons if isinstance(last.reasons, dict) else {}
            same_reasons = list(previous.get("signals") or []) == reasons
            if same_reasons and (_now() - last_ts).total_seconds() < 30:
                row = last

    if row is None:
        row = AiDecision(
            ts=_now(),
            instrument_token=contract.get("instrument_token") if contract else None,
            decision=decision_code,
            strategy_id=analysis.get("strategy_id"),
            option_symbol=contract.get("symbol") if contract else None,
            strike=_dec(contract["strike"]) if contract and contract.get("strike") else None,
            expiry=expiry_value,
            entry_price=entry,
            stop_loss=stop_loss,
            target=target,
            quantity=quantity or None,
            confidence=Decimal("0.60") if decision_code != DECISION_NO_TRADE else Decimal("0.00"),
            reasons={
                "analysis": analysis["reasons"],
                "signals": reasons,
                "strategies": analysis.get("signals") or [],
                "quorum": analysis.get("quorum"),
                "leader": analysis.get("strategy"),
                "indicator_selection": analysis.get("indicator_selection"),
                "optional_indicators": analysis.get("optional_indicators") or [],
                "option_scanner": _decorate(scanner),
                "market_context": {
                    "spot": analysis.get("spot"),
                    "trend": analysis.get("trend"),
                    "market_regime": analysis.get("market_regime"),
                    "momentum_pct": analysis.get("momentum_pct"),
                    "volatility": analysis.get("volatility"),
                    "pcr": analysis.get("pcr"),
                    "nifty_direction_score": (analysis.get("direction_scores") or {}).get(option_type) if option_type else None,
                    "nifty_indicators": _decorate(analysis.get("nifty_indicators") or {}),
                    "option_analysis": _decorate(plan.get("option_analysis")) if plan else None,
                    "option_confirmation": (
                        plan.get("option_confirmation") if contract else None
                    ),
                },
            },
            status="proposed" if decision_code != DECISION_NO_TRADE else "no_trade",
        )
        _persist_indicator_snapshot(
            db,
            token=market_service.INDEX_TOKEN,
            timestamp=(analysis.get("nifty_indicators") or {}).get("last_candle_at"),
            metrics=analysis.get("nifty_indicators"),
            layer="nifty_underlying",
        )
        for side_data in (scanner.get("contracts") or {}).values():
            for scanned_contract in side_data.get("contracts") or []:
                candle_analysis = scanned_contract.get("option_analysis") or {}
                _persist_indicator_snapshot(
                    db,
                    token=scanned_contract.get("instrument_token"),
                    timestamp=candle_analysis.get("last_candle_at"),
                    metrics=candle_analysis.get("indicators"),
                    layer=f"option_{scanned_contract.get('option_type', 'unknown').lower()}",
                )
        db.add(row)
        record(
            db,
            agent="agent",
            action="agent.decision",
            detail=f"Decision {decision_code}."
            + (f" {row.option_symbol} x{quantity}." if decision_code != DECISION_NO_TRADE else ""),
            context={"trend": analysis["trend"], "direction": analysis["direction"]},
        )
        db.commit()

    result = {
        "decision": decision_code,
        "id": row.id,
        "symbol": row.option_symbol,
        "strike": _num(row.strike),
        "entry_price": _num(entry),
        "quantity": quantity,
        "stop_loss": _num(stop_loss),
        "target": _num(target),
        "option_confirmation": (
            plan.get("option_confirmation")
            if analysis["actionable"] and contract is not None
            else None
        ),
        "reasons": reasons,
        "analysis": analysis,
    }

    if execute and decision_code != DECISION_NO_TRADE:
        result["execution"] = execute_decision(db, row.id, actor_id=actor_id)
    return result


def _refresh_entry(db: Session, row: AiDecision, *, mode: str) -> dict:
    """Revalidate the chosen contract immediately before submission.

    Premiums move between signal generation and execution. If the original
    strike is no longer affordable, liquid or fresh, the next suitable strike is
    selected, and quantity, stop and target are recalculated before anything is
    sent to the broker.
    """
    analysis = analyse(db)
    if not analysis.get("actionable") or not analysis.get("spot"):
        row.status = "rejected"
        decision_reasons = dict(row.reasons or {}) if isinstance(row.reasons, dict) else {}
        signals = list(decision_reasons.get("signals") or [])
        signals.extend(analysis.get("reasons") or [])
        decision_reasons["signals"] = signals
        row.reasons = decision_reasons
        db.commit()
        raise AgentRejected("Market conditions are no longer actionable; entry cancelled.")
    # Keep the decision linked to the strategy that actually cleared quorum,
    # even if the ensemble read changed between signal generation and execution.
    row.strategy_id = analysis.get("strategy_id")

    capital = _dec(get_config(db)["capital"])
    option_type = "CE" if row.decision == DECISION_BUY_CE else "PE"
    plan = _plan_entry(
        db,
        option_type,
        float(analysis["spot"]),
        capital,
        preferred_token=row.instrument_token,
    )
    contract = plan.get("contract")
    if contract is None:
        row.status = "rejected"
        db.commit()
        record(
            db,
            agent="agent",
            action="agent.entry.unaffordable",
            detail="Entry cancelled: " + "; ".join(_entry_rejection_summary(plan.get("rejections"))),
            ok=False,
        )
        db.commit()
        raise AgentRejected(
            "No affordable contract at execution time: "
            + "; ".join(_entry_rejection_summary(plan.get("rejections")))
        )

    previous_symbol = row.option_symbol
    previous_premium = _dec(row.entry_price) if row.entry_price is not None else None
    token = contract.get("instrument_token")
    if token != row.instrument_token or previous_symbol != contract.get("symbol"):
        record(
            db,
            agent="agent",
            action="agent.entry.reselect",
            detail=(
                f"{previous_symbol or 'contract'} at {previous_premium} no longer suitable; "
                f"switched to {contract.get('symbol')} at {plan['premium']}."
            ),
            context={"mode": mode},
        )

    row.instrument_token = token
    row.option_symbol = contract.get("symbol")
    row.strike = _dec(contract["strike"]) if contract.get("strike") else None
    try:
        row.expiry = date.fromisoformat(str(contract["expiry"])) if contract.get("expiry") else row.expiry
    except ValueError:
        pass
    row.entry_price = plan["premium"]
    row.stop_loss = plan["stop_loss"]
    row.target = plan["target"]
    row.quantity = plan["quantity"]
    reasons = dict(row.reasons or {}) if isinstance(row.reasons, dict) else {}
    signals = list(reasons.get("signals") or [])
    signals.append(
        f"Pre-submission check: {plan['lots']} lot(s) at {plan['premium']}, "
        f"max affordable premium {plan['max_premium']}."
    )
    confirmation = plan.get("option_confirmation") or {}
    if confirmation.get("reason"):
        signals.append(f"Option response confirmed: {confirmation['reason']}")
    reasons["signals"] = signals
    reasons["strategies"] = analysis.get("signals") or []
    reasons["quorum"] = analysis.get("quorum")
    reasons["market_context"] = {
        "spot": analysis.get("spot"),
        "trend": analysis.get("trend"),
        "market_regime": analysis.get("market_regime"),
        "momentum_pct": analysis.get("momentum_pct"),
        "volatility": analysis.get("volatility"),
        "pcr": analysis.get("pcr"),
        "nifty_direction_score": (analysis.get("direction_scores") or {}).get(option_type),
        "nifty_indicators": _decorate(analysis.get("nifty_indicators") or {}),
        "option_analysis": _decorate(plan.get("option_analysis") or {}),
        "option_confirmation": plan.get("option_confirmation"),
    }
    _persist_indicator_snapshot(
        db,
        token=market_service.INDEX_TOKEN,
        timestamp=(analysis.get("nifty_indicators") or {}).get("last_candle_at"),
        metrics=analysis.get("nifty_indicators"),
        layer="nifty_underlying",
    )
    option_metrics = (plan.get("option_analysis") or {}).get("indicators") or {}
    _persist_indicator_snapshot(
        db,
        token=contract.get("instrument_token"),
        timestamp=(plan.get("option_analysis") or {}).get("last_candle_at"),
        metrics=option_metrics,
        layer=f"option_{option_type.lower()}",
    )
    if mode == MODE_PAPER:
        from .paper_outcome import ENTRY_SNAPSHOT_KEY, capture_entry_snapshot

        reasons[ENTRY_SNAPSHOT_KEY] = capture_entry_snapshot(row, captured_at=_now())
    row.reasons = reasons

    from .learning import score_paper_decision

    model_score = score_paper_decision(db, row, mode=mode)
    if model_score is not None:
        reasons["trade_outcome_model"] = model_score
        if not model_score["allow"]:
            row.status = "rejected"
            row.reasons = reasons
            db.commit()
            record(
                db,
                agent="agent",
                action="agent.outcome_model.filter",
                detail=(
                    f"Entry filtered by outcome model v{model_score['version']}: "
                    f"estimated profitable-trade probability {model_score['probability']:.1%} "
                    f"is below {model_score['threshold']:.1%}."
                ),
                context={"decision_id": row.id, "version": model_score["version"], "mode": mode},
            )
            db.commit()
            raise AgentRejected(
                "Entry filtered: the promoted Trade Outcome Model estimated "
                f"a {model_score['probability']:.0%} chance of positive net P&L, below its "
                f"{model_score['threshold']:.0%} threshold."
            )
    row.reasons = reasons
    db.commit()
    return plan


def execute_decision(db: Session, decision_id: int, *, actor_id: int | None) -> dict:
    row = db.get(AiDecision, decision_id)
    if row is None:
        raise AgentRejected("Decision not found.")
    if row.status not in {"proposed", "no_trade"}:
        raise AgentRejected(f"Decision already processed ({row.status}).")
    if row.decision == DECISION_NO_TRADE:
        raise AgentRejected("The agent chose not to trade.")
    if _paper_switch_pending(db):
        raise AgentRejected(
            "A switch to Paper is waiting for live positions to close; new entries are paused."
        )
    if _entries_cut_off():
        raise AgentRejected("New entries are blocked from 15:00 IST onward.")

    mode = get_mode(db)
    plan = _refresh_entry(db, row, mode=mode)
    payload = {
        "instrument_token": row.instrument_token,
        "quantity": row.quantity,
        "reference_price": _num(row.entry_price),
        "decision_id": row.id,
    }
    try:
        if mode == MODE_PAPER:
            outcome = paper_service.place_order(db, payload, actor_id=actor_id)
            order = outcome.get("order") or {}
            filled_price = _dec(order.get("filled_price") or 0)
            filled_qty = int(order.get("quantity") or row.quantity or 0)
            charges = _dec(order.get("charges") or 0)
            if filled_price > 0 and filled_price * filled_qty + charges > plan["allocation"] + Decimal("1"):
                position_id = (outcome.get("position") or {}).get("id")
                if position_id:
                    paper_service.close_position(
                        db,
                        position_id,
                        {"exit_reason": "Flattened: fill exceeded the approved capital allocation"},
                        actor_id=actor_id,
                    )
                row.status = "rejected"
                db.commit()
                raise AgentRejected(
                    "Fill price exceeded the approved capital allocation; position flattened."
                )
        else:
            instrument = db.scalar(
                select(Instrument)
                .where(Instrument.instrument_token == row.instrument_token)
                .limit(1)
            )
            if instrument is None:
                raise AgentRejected("Contract is missing from the instrument table.")
            # Same backend risk gate the manual path used to run: halt state,
            # broker session, arm state, feed, lot size, exposure, trade count.
            live_service.validate_live_entry(
                db, instrument, int(row.quantity), _dec(row.entry_price)
            )
            lot_size = int(instrument.lot_size or 0)
            lots = max(1, int(row.quantity) // lot_size) if lot_size else 1
            max_premium = _max_affordable_premium(db, plan["allocation"], lot_size, lots)
            limit_price = min(
                _dec(row.entry_price) * (Decimal("1") + MAX_ENTRY_SLIPPAGE_PCT / Decimal("100")),
                max_premium,
            )
            if limit_price <= 0:
                raise AgentRejected("The affordable limit price is zero; entry cancelled.")
            fill = execution_service.place_confirmed_order(
                db,
                instrument=instrument,
                quantity=int(row.quantity),
                side="BUY",
                limit_price=limit_price,
                actor_id=actor_id,
                decision_id=row.id,
            )
            if not fill.get("filled_quantity"):
                row.status = "submitted_unfilled"
                db.commit()
                return {"mode": mode, "order": fill, "position": None}
            outcome = {
                "order": fill,
                "position": {"id": fill.get("position_id")} if fill.get("position_id") else None,
            }
            if fill.get("position_id"):
                from ..models import LivePosition

                live_position = db.get(LivePosition, int(fill["position_id"]))
                if live_position is not None:
                    live_position.decision_id = row.id
    except Exception as exc:  # noqa: BLE001
        uncertain = isinstance(exc, execution_service.ExecutionUncertain)
        row.status = "execution_unknown" if uncertain else "rejected"
        db.commit()
        record(
            db,
            agent="agent",
            action="agent.execute.unknown" if uncertain else "agent.execute.rejected",
            detail=(
                f"Execution outcome is unknown; do not retry automatically: {exc}"
                if uncertain
                else f"Execution rejected: {exc}"
            ),
            ok=False,
        )
        db.commit()
        raise

    if mode == MODE_PAPER:
        from .learning import record_shadow_predictions

        record_shadow_predictions(db, row, mode=mode)
    row.status = "executed"
    db.commit()
    return {"mode": mode, "order": outcome.get("order"), "position": outcome.get("position")}


# ---------------------------------------------------------------------------
# Position monitoring — AI-controlled stop-loss, trailing and exit
# ---------------------------------------------------------------------------

def _close_paper(db: Session, position: PaperPosition, *, reason: str, actor_id: int | None) -> bool:
    try:
        paper_service.close_position(
            db, position.id, {"exit_reason": reason.capitalize()}, actor_id=actor_id
        )
        record(
            db,
            agent="agent",
            action="agent.position.exit",
            detail=f"Closed {position.symbol}: {reason}.",
            context={"position_id": position.id},
        )
        db.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        record(
            db,
            agent="agent",
            action="agent.position.exit_failed",
            detail=f"Could not close {position.symbol}: {exc}",
            ok=False,
        )
        db.commit()
        return False


def _square_off_window(moment: datetime | None = None) -> bool:
    """Square off during the final 20 minutes, starting on 10 Dec 2026."""
    current = (moment or _now()).astimezone(IST)
    minute_of_day = current.hour * 60 + current.minute
    return (
        current.date() >= AUTO_SQUARE_OFF_START_DATE
        and minute_of_day >= AUTO_SQUARE_OFF_MINUTE_OF_DAY
        and market_calendar.is_market_open(current)
    )


def _entries_cut_off(moment: datetime | None = None) -> bool:
    current = (moment or _now()).astimezone(IST)
    minute_of_day = current.hour * 60 + current.minute
    return (
        current.date() >= AUTO_SQUARE_OFF_START_DATE
        and minute_of_day >= ENTRY_CUTOFF_MINUTE_OF_DAY
    )


def _square_off_attempt_recent(
    db: Session, *, action: str, position_id: int, now: datetime
) -> bool:
    rows = db.scalars(
        select(AgentActivityLog)
        .where(
            AgentActivityLog.action == action,
            AgentActivityLog.ts >= now - timedelta(seconds=AUTO_SQUARE_OFF_RETRY_SECONDS),
        )
        .order_by(AgentActivityLog.ts.desc())
        .limit(100)
    ).all()
    return any((row.context or {}).get("position_id") == position_id for row in rows)


def _auto_square_off_positions(db: Session) -> list[str]:
    """Close both ledgers after 15:10 IST on each trading day."""
    now = _now()
    actions: list[str] = []

    paper_positions = db.scalars(
        select(PaperPosition).where(PaperPosition.status == "OPEN")
    ).all()
    for position in paper_positions:
        if _square_off_attempt_recent(
            db, action="agent.square_off.paper_attempt", position_id=position.id, now=now
        ):
            continue
        tick = _latest_tick(db, position.instrument_token)
        if tick is None:
            actions.append(f"Paper square-off is waiting for a quote: {position.symbol}.")
            continue
        tick_ts = tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=IST)
        if (now - tick_ts.astimezone(IST)).total_seconds() > MAX_TICK_AGE_SECONDS:
            actions.append(f"Paper square-off is waiting for a fresh quote: {position.symbol}.")
            continue
        record(
            db,
            agent="agent",
            action="agent.square_off.paper_attempt",
            detail=f"Automatic 15:10 IST square-off started for paper position {position.symbol}.",
            context={"position_id": position.id},
        )
        db.commit()
        if _close_paper(
            db,
            position,
            reason="automatic square-off at 15:10 IST",
            actor_id=None,
        ):
            actions.append(f"Paper position {position.symbol} closed by automatic square-off.")
        else:
            actions.append(f"Paper square-off is waiting for a usable quote: {position.symbol}.")

    live_positions = db.scalars(
        select(LivePosition)
        .where(LivePosition.status.in_(("OPEN", "CLOSING")))
        .order_by(LivePosition.opened_at)
    ).all()
    for position in live_positions:
        latest_exit = db.scalar(
            select(LiveOrder)
            .where(LiveOrder.symbol == position.symbol, LiveOrder.side == "SELL")
            .order_by(LiveOrder.placed_at.desc())
            .limit(1)
        )
        latest_status = str(latest_exit.status or "").upper() if latest_exit else ""
        pending_statuses = {
            "NEW",
            "SUBMITTED",
            "OPEN",
            "PENDING",
            "PARTIAL",
            "PARTIALLY_FILLED",
            "UNKNOWN",
            "SUBMISSION_PENDING",
            "POSITION_RECONCILIATION_REQUIRED",
        }
        final_unfilled_statuses = {"CANCELLED", "REJECTED", "ABORTED"}
        if latest_status in pending_statuses and latest_exit is not None:
            order_updated = latest_exit.updated_at or latest_exit.placed_at
            if order_updated is not None and order_updated.tzinfo is None:
                order_updated = order_updated.replace(tzinfo=IST)
            order_is_old = (
                order_updated is not None
                and (now - order_updated.astimezone(IST)).total_seconds()
                >= AUTO_SQUARE_OFF_RETRY_SECONDS
            )
            if order_is_old and not _square_off_attempt_recent(
                db, action="agent.square_off.reconcile", position_id=position.id, now=now
            ):
                record(
                    db,
                    agent="agent",
                    action="agent.square_off.reconcile",
                    detail=f"Checking broker status for the pending exit of {position.symbol}.",
                    context={"position_id": position.id},
                )
                db.commit()
                try:
                    live_service.sync_orders(db)
                    live_service.sync_positions(db)
                    db.refresh(position)
                    latest_exit = db.scalar(
                        select(LiveOrder)
                        .where(LiveOrder.symbol == position.symbol, LiveOrder.side == "SELL")
                        .order_by(LiveOrder.placed_at.desc())
                        .limit(1)
                    )
                    latest_status = str(latest_exit.status or "").upper() if latest_exit else ""
                except Exception as exc:  # noqa: BLE001 - keep waiting, never duplicate blindly
                    db.rollback()
                    logger.warning(
                        "Could not reconcile pending square-off for %s: %s",
                        position.symbol,
                        exc,
                    )
                    continue
                if position.status == "CLOSED":
                    continue
        if latest_status in pending_statuses:
            continue
        if position.status == "CLOSING":
            if latest_status not in final_unfilled_statuses:
                continue
            position.status = "OPEN"
            db.commit()

        if _square_off_attempt_recent(
            db, action="agent.square_off.live_attempt", position_id=position.id, now=now
        ):
            continue

        decision = db.get(AiDecision, position.decision_id) if position.decision_id else None
        token = decision.instrument_token if decision is not None else None
        if token is None:
            token = db.scalar(
                select(Instrument.instrument_token)
                .where(Instrument.symbol == position.symbol)
                .limit(1)
            )
        tick = _latest_tick(db, token)
        if tick is None:
            actions.append(f"Live square-off is waiting for a quote: {position.symbol}.")
            continue
        tick_ts = tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=IST)
        if (now - tick_ts.astimezone(IST)).total_seconds() > MAX_TICK_AGE_SECONDS:
            actions.append(f"Live square-off is waiting for a fresh quote: {position.symbol}.")
            continue

        bid = _dec(tick.bid) if tick.bid is not None and _dec(tick.bid) > 0 else None
        position.ltp = bid or _dec(tick.ltp)
        record(
            db,
            agent="agent",
            action="agent.square_off.live_attempt",
            detail=f"Automatic 15:10 IST square-off started for live position {position.symbol}.",
            context={"position_id": position.id},
        )
        db.commit()
        try:
            result = _live_exit(db, position.id, actor_id=None)
            fill = result.get("fill") or {}
            if position.status == "CLOSED":
                actions.append(f"Live position {position.symbol} closed by automatic square-off.")
            else:
                actions.append(
                    f"Live square-off is still working for {position.symbol} "
                    f"({fill.get('filled_quantity', 0)} filled; {abs(position.quantity)} remaining)."
                )
        except Exception as exc:  # noqa: BLE001 - retry on the next square-off pass
            db.rollback()
            record(
                db,
                agent="agent",
                action="agent.square_off.live_failed",
                detail=f"Automatic square-off failed for live position {position.symbol}: {exc}",
                ok=False,
                context={"position_id": position.id},
            )
            db.commit()
            actions.append(f"Live square-off failed for {position.symbol}; it will retry while market is open.")

    return actions


def _try_live_exit(
    db: Session, position_id: int, *, reason: str, actor_id: int | None
) -> dict:
    try:
        return _live_exit(db, position_id, actor_id=actor_id)
    except Exception as exc:  # noqa: BLE001 - retry on the next monitor cycle
        db.rollback()
        position = db.get(LivePosition, position_id)
        symbol = position.symbol if position is not None else f"position {position_id}"
        record(
            db,
            agent="agent",
            action="agent.live_exit_failed",
            detail=f"Live exit for {symbol} ({reason}) failed: {exc}",
            ok=False,
            context={"position_id": position_id},
        )
        db.commit()
        return {"error": str(exc)}


def _monitor_live(db: Session, *, actor_id: int | None) -> list[str]:
    """Autonomous management of live positions: trail, stop and target."""
    from ..models import LivePosition

    limits = risk_service.limits(db)
    trail_pct = _dec(limits.trailing_stop_pct or limits.stop_loss_pct) / Decimal("100")
    positions = db.scalars(select(LivePosition).where(LivePosition.status == "OPEN")).all()
    actions: list[str] = []
    for position in positions:
        decision = db.get(AiDecision, position.decision_id) if position.decision_id else None
        if decision is None:
            actions.append(
                f"Live position {position.symbol} is not linked to an agent decision; automatic stop management is paused."
            )
            continue
        tick = _latest_tick(db, decision.instrument_token)
        if tick is None:
            continue
        price = (
            _dec(tick.bid)
            if tick.bid is not None and _dec(tick.bid) > 0
            else _dec(tick.ltp)
        )
        position.ltp = price
        if decision.stop_loss is not None:
            position.pnl = paper_service._money(  # noqa: SLF001
                (price - _dec(position.average_price)) * abs(int(position.quantity))
            )
            if decision.target is not None and price >= _dec(decision.target):
                candidate = _activated_trailing_candidate(
                    _dec(position.average_price),
                    price,
                    trail_pct,
                    abs(int(position.quantity)),
                )
                if candidate > _dec(decision.stop_loss):
                    decision.stop_loss = candidate
                    actions.append(
                        f"Live trailing stop activated/raised to {candidate} for {position.symbol}."
                    )
            if price <= _dec(decision.stop_loss):
                result = _try_live_exit(
                    db, position.id, reason="trailing stop", actor_id=actor_id
                )
                actions.append(
                    f"Live trailing exit pending for {position.symbol}."
                    if result.get("error")
                    else f"Live exit {position.symbol} at trailing stop."
                )
                continue
        exit_bid = _dec(tick.bid) if tick.bid is not None and _dec(tick.bid) > 0 else None
        failure_reason = _option_response_failure_reason(
            db,
            decision=decision,
            opened_at=position.opened_at,
            entry_price=_dec(position.average_price),
            exit_bid=exit_bid,
            quantity=abs(int(position.quantity)),
        )
        if failure_reason:
            result = _try_live_exit(
                db, position.id, reason=failure_reason, actor_id=actor_id
            )
            actions.append(
                f"Live exit pending for {position.symbol}: {failure_reason}"
                if result.get("error")
                else f"Live exit {position.symbol}: {failure_reason}"
            )
    db.commit()
    return actions


def monitor(db: Session, *, actor_id: int | None = None) -> dict:
    """Manage open positions in both ledgers, independent of entry mode."""
    actions = _monitor_live(db, actor_id=actor_id)

    limits = risk_service.limits(db)
    trail_pct = _dec(limits.trailing_stop_pct or limits.stop_loss_pct) / Decimal("100")
    open_rows = db.scalars(
        select(PaperPosition).where(PaperPosition.status == "OPEN")
    ).all()

    for position in open_rows:
        tick = _latest_tick(db, position.instrument_token)
        if tick is None:
            continue
        price = (
            _dec(tick.bid)
            if tick.bid is not None and _dec(tick.bid) > 0
            else _dec(tick.ltp)
        )
        position.current_price = price
        entry = _dec(position.entry_price)

        # The configured target is the activation threshold. Once reached,
        # trail the premium and protect at least estimated net breakeven.
        trailing = _dec(position.trailing_stop) if position.trailing_stop is not None else _dec(position.stop_loss)
        if position.target is not None and price >= _dec(position.target):
            candidate = _activated_trailing_candidate(
                entry,
                price,
                trail_pct,
                abs(int(position.quantity)),
            )
            if candidate > trailing:
                position.trailing_stop = candidate
                trailing = candidate
                actions.append(
                    f"Trailing stop activated/raised to {candidate} for {position.symbol}."
                )

        if price <= trailing:
            _close_paper(db, position, reason=f"trailing stop {trailing}", actor_id=actor_id)
            actions.append(f"Exited {position.symbol} at trailing stop.")
        else:
            decision = db.get(AiDecision, position.decision_id) if position.decision_id else None
            exit_bid = _dec(tick.bid) if tick.bid is not None and _dec(tick.bid) > 0 else None
            failure_reason = _option_response_failure_reason(
                db,
                decision=decision,
                opened_at=position.opened_at,
                entry_price=entry,
                exit_bid=exit_bid,
                quantity=abs(int(position.quantity)),
            )
            if failure_reason:
                _close_paper(db, position, reason=failure_reason, actor_id=actor_id)
                actions.append(f"Exited {position.symbol}: {failure_reason}")

    live_open = db.scalar(
        select(func.count(LivePosition.id)).where(
            LivePosition.status.in_(("OPEN", "CLOSING"))
        )
    ) or 0
    if actions:
        db.commit()
    return {"actions": actions, "open_positions": int(live_open) + len(open_rows)}


def manual_exit(
    db: Session, *, position_id: int, mode: str | None = None, actor_id: int | None = None
) -> dict:
    """The only permitted manual trade action. Works in paper and live mode."""
    mode = (mode or get_mode(db)).lower()
    record(
        db,
        agent="agent",
        action="agent.manual_exit",
        detail=f"Manual exit requested for position {position_id} ({mode}).",
        context={"actor_id": actor_id},
    )
    db.commit()

    if mode == MODE_PAPER:
        result = paper_service.close_position(
            db,
            position_id,
            {"exit_reason": "Manual exit by operator"},
            actor_id=actor_id,
        )
        return {"mode": MODE_PAPER, "position": result.get("position")}

    return _live_exit(db, position_id, actor_id=actor_id)


def _live_exit(db: Session, position_id: int, *, actor_id: int | None) -> dict:
    """Close a live long option position with a SELL market order."""
    from ..models import LivePosition

    position = db.get(LivePosition, position_id)
    if position is None:
        raise AgentRejected("Live position not found.")
    if position.status != "OPEN":
        raise AgentRejected("That live position is closed or already awaiting broker reconciliation.")
    if int(position.quantity) <= 0:
        raise AgentRejected(
            "This is a short broker position. The live agent supports long options only and will not submit a sell-to-close order."
        )

    instrument = db.scalar(
        select(Instrument).where(Instrument.symbol == position.symbol).limit(1)
    )
    if instrument is None:
        raise AgentRejected("The live position's instrument is missing from the contract master.")

    # Claim the exit in one conditional database write before contacting the
    # broker. Concurrent monitor/manual-exit requests can no longer both submit
    # a sell for the same local quantity.
    claimed = db.execute(
        update(LivePosition)
        .where(LivePosition.id == position_id, LivePosition.status == "OPEN")
        .values(status="CLOSING", updated_at=_now())
        .execution_options(synchronize_session=False)
    )
    if claimed.rowcount != 1:
        db.rollback()
        raise AgentRejected("Another exit request already claimed this live position.")
    db.commit()
    position = db.get(LivePosition, position_id)
    if position is None:
        raise AgentRejected("Live position disappeared during exit preparation.")

    reference = _dec(position.ltp) if position.ltp is not None else _dec(position.average_price)
    limit_price = reference * (Decimal("1") - MAX_ENTRY_SLIPPAGE_PCT / Decimal("100"))
    requested_quantity = abs(int(position.quantity))
    try:
        fill = execution_service.place_confirmed_order(
            db,
            instrument=instrument,
            quantity=requested_quantity,
            side="SELL",
            limit_price=limit_price,
            actor_id=actor_id,
            decision_id=position.decision_id,
        )
    except execution_service.ExecutionUncertain:
        # Keep CLOSING: a broker-accepted sell may still be working. Reopening it
        # would allow an accidental second sell against the same position.
        raise
    except Exception:
        position.status = "OPEN"
        position.updated_at = _now()
        db.commit()
        raise

    filled = int(fill.get("filled_quantity") or 0)
    remaining = max(0, requested_quantity - filled)
    if filled > 0:
        _record_live_exit_fill(db, position, fill, filled)
    terminal_status = str(fill.get("status") or "").upper() in {
        "CANCELLED", "REJECTED", "ABORTED", "FILLED", "COMPLETE", "EXECUTED"
    }
    if filled and remaining <= 0:
        position.status = "CLOSED"
        position.quantity = 0
    elif filled:
        position.quantity = remaining
        position.status = "OPEN" if terminal_status else "CLOSING"
    elif terminal_status:
        # The broker confirmed the exit order is terminal with no fill.
        position.status = "OPEN"
    else:
        position.status = "CLOSING"
    position.updated_at = _now()
    db.commit()
    record(
        db,
        agent="agent",
        action="agent.live_exit",
        detail=f"Live exit for {position.symbol}: filled {fill.get('filled_quantity')}.",
        context={"actor_id": actor_id, "position_id": position_id},
    )
    db.commit()
    return {"mode": MODE_LIVE, "fill": fill}


def _record_live_exit_fill(
    db: Session, position: LivePosition, fill: dict, quantity: int
) -> None:
    """Record one broker-confirmed exit execution with clearly estimated fees.

    Angel One's order status confirms the fill price and quantity, but this
    code does not receive the contract note's exact statutory charges. The
    journal therefore labels fees as estimates rather than presenting them as
    broker-reported amounts.
    """
    broker_order_id = str(fill.get("broker_order_id") or "").strip()
    exit_price = _dec(fill.get("average_price") or 0)
    if not broker_order_id or exit_price <= 0 or quantity <= 0:
        return

    already_recorded = db.scalar(
        select(TradeJournal.id)
        .where(
            TradeJournal.mode == MODE_LIVE,
            TradeJournal.tags["broker_order_id"].as_string() == broker_order_id,
        )
        .limit(1)
    )
    if already_recorded is not None:
        return

    entry_price = _dec(position.average_price)
    gross = (exit_price - entry_price) * quantity
    charges = paper_service.estimate_charges("BUY", entry_price, quantity) + (
        paper_service.estimate_charges("SELL", exit_price, quantity)
    )
    net = paper_service._money(gross - charges)  # noqa: SLF001
    now = _now()
    db.add(
        TradeJournal(
            ts=now,
            mode=MODE_LIVE,
            decision_id=position.decision_id,
            symbol=position.symbol,
            side="BUY",
            quantity=quantity,
            entry_price=entry_price,
            exit_price=exit_price,
            gross_pnl=paper_service._money(gross),  # noqa: SLF001
            charges=charges,
            net_pnl=net,
            outcome="win" if net > 0 else "loss" if net < 0 else "breakeven",
            notes="Broker-confirmed live exit fill; transaction charges are estimated.",
            tags={
                "source": "live_broker_fill",
                "event_type": "live_exit_fill",
                "broker_order_id": broker_order_id,
                "position_id": position.id,
                "charges_estimated": True,
                "requested_quantity": fill.get("requested_quantity"),
                "fill_status": fill.get("status"),
            },
        )
    )

    from sqlalchemy.dialects.postgresql import insert as pg_insert

    db.execute(
        pg_insert(DailyPerformance)
        .values(day=now.date(), mode=MODE_LIVE)
        .on_conflict_do_nothing(index_elements=["day", "mode"])
    )
    db.execute(
        update(DailyPerformance)
        .where(DailyPerformance.day == now.date(), DailyPerformance.mode == MODE_LIVE)
        .values(
            gross_pnl=DailyPerformance.gross_pnl + paper_service._money(gross),  # noqa: SLF001
            charges=DailyPerformance.charges + charges,
            net_pnl=DailyPerformance.net_pnl + net,
            trades=DailyPerformance.trades + 1,
            wins=DailyPerformance.wins + (1 if net > 0 else 0),
            losses=DailyPerformance.losses + (1 if net < 0 else 0),
        )
    )
    # An exit order can partially fill. This is a count of realized exit-fill
    # events; it is not a count of completed round-trip positions.


# ---------------------------------------------------------------------------
# Status and activity for the trading page
# ---------------------------------------------------------------------------

def _open_positions(db: Session, mode: str) -> list[dict]:
    if mode == MODE_PAPER:
        rows = db.scalars(
            select(PaperPosition).where(PaperPosition.status == "OPEN")
        ).all()
        return [
            {
                "id": row.id,
                "symbol": row.symbol,
                "option_type": row.option_type,
                "strike": _num(row.strike),
                "expiry": row.expiry.isoformat() if row.expiry else None,
                "quantity": row.quantity,
                "entry_price": _num(row.entry_price),
                "current_price": _num(row.current_price),
                "stop_loss": _num(row.stop_loss),
                "target": _num(row.target),
                "trailing_stop": _num(row.trailing_stop),
                "unrealised_pnl": _num(
                    paper_service._money(  # noqa: SLF001
                        (_dec(row.current_price or row.entry_price) - _dec(row.entry_price))
                        * row.quantity
                    )
                ),
                "opened_at": row.opened_at,
            }
            for row in rows
        ]

    from ..models import LivePosition

    rows = db.scalars(
        select(LivePosition).where(LivePosition.status.in_(("OPEN", "CLOSING")))
    ).all()
    return [
        {
            "id": row.id,
            "symbol": row.symbol,
            "quantity": row.quantity,
            "entry_price": _num(row.average_price),
            "current_price": _num(row.ltp),
            "unrealised_pnl": _num(row.pnl),
            "opened_at": row.opened_at,
        }
        for row in rows
    ]


def _decorate(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, dict):
        return {k: _decorate(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_decorate(v) for v in value]
    return value


def _legacy_full_status(db: Session) -> dict:
    """Former expensive status builder retained only for comparison/debugging.

    HTTP and WebSocket status reads must use the cached read model below.
    """
    status_started = time.perf_counter()
    mode = get_mode(db)
    config = get_config(db)
    analysis_started = time.perf_counter()
    analysis = analyse(db)
    analysis_ms = round((time.perf_counter() - analysis_started) * 1000, 1)
    scanner_started = time.perf_counter()
    option_scanner = _scanner_snapshot(db, analysis)
    scanner_ms = round((time.perf_counter() - scanner_started) * 1000, 1)
    limits = risk_service.limits(db)

    start = _today()
    if mode == MODE_PAPER:
        trades_today = int(
            db.scalar(select(func.count(PaperOrder.id)).where(PaperOrder.placed_at >= start)) or 0
        )
    else:
        trades_today = int(
            db.scalar(select(func.count(LiveOrder.id)).where(LiveOrder.placed_at >= start)) or 0
        )

    performance = db.scalar(
        select(DailyPerformance)
        .where(DailyPerformance.day == start.date(), DailyPerformance.mode == mode)
        .limit(1)
    )
    account = _active_account(db)
    positions = _open_positions(db, mode)
    unrealised = sum(p.get("unrealised_pnl") or 0 for p in positions)

    recent_decisions = db.scalars(
        select(AiDecision).order_by(AiDecision.ts.desc()).limit(10)
    ).all()
    recent_decision_payloads = []
    for row in recent_decisions:
        clean_reasons = clean_rationale(row.reasons)
        if isinstance(clean_reasons, dict):
            # The current scan already has its own live field. Avoid resending
            # historical scan snapshots in every two-second WebSocket frame.
            clean_reasons.pop("option_scanner", None)
        recent_decision_payloads.append(
            {
                "id": row.id,
                "ts": row.ts,
                "decision": row.decision,
                "symbol": row.option_symbol,
                "strike": row.strike,
                "quantity": row.quantity,
                "entry_price": row.entry_price,
                "status": row.status,
                "reasons": clean_reasons,
            }
        )
    activity = db.scalars(
        select(AgentActivityLog).order_by(AgentActivityLog.ts.desc()).limit(20)
    ).all()

    armed = live_service.is_armed(db)
    broker = broker_service.get_status(db)

    return _decorate(
        {
            "mode": mode,
            "paper_switch_pending": _paper_switch_pending(db),
            "live_armed": armed,
            "enabled": config["enabled"],
            "agent_state": "ACTIVE" if config["enabled"] else "PAUSED",
            "market": {
                "spot": analysis["spot"],
                "spot_ts": analysis["spot_ts"],
                "trend": analysis["trend"],
                "direction": analysis["direction"],
                "volatility": analysis["volatility"],
                "feed_state": analysis["feed_state"],
                "pcr": analysis["pcr"],
                "pcr_details": analysis.get("pcr_status"),
                "actionable": analysis["actionable"],
                "reasons": analysis["reasons"],
            },
            "option_scanner": option_scanner,
            "performance": {
                "analysis_ms": analysis_ms,
                "scanner_ms": scanner_ms,
                "status_build_ms": round((time.perf_counter() - status_started) * 1000, 1),
            },
            "capital": {
                "configured": config["capital"],
                "available": config["available_capital"],
                "equity": config["capital"] if get_mode(db) == MODE_LIVE else (_num(account.equity) if account else config["capital"]),
            },
            "trades": {
                "today": trades_today,
                "max": config["max_trades_per_day"],
                "remaining": max(0, config["max_trades_per_day"] - trades_today),
            },
            "pnl": {
                "unrealised": unrealised,
                "realised_today": _num(performance.net_pnl) if performance else 0.0,
                "gross_today": _num(performance.gross_pnl) if performance else 0.0,
            },
            "positions": positions,
            "decisions": recent_decision_payloads,
            "activity": [
                {
                    "id": row.id,
                    "ts": row.ts,
                    "agent": row.agent,
                    "action": row.action,
                    "status": row.status,
                    "detail": clean_rationale(row.detail),
                }
                for row in activity
            ],
            "broker": {"state": broker.state, "error": broker.error},
            "limits": {
                "max_trades_per_day": limits.max_trades_per_day,
                "max_capital_per_trade": _num(risk_service.capital_limited(db, limits.max_capital_per_trade)),
                "max_daily_loss": _num(risk_service.capital_limited(db, limits.max_daily_loss)),
                "stop_loss_pct": _num(limits.stop_loss_pct),
                "target_pct": _num(limits.target_pct),
                "trailing_stop_pct": _num(limits.trailing_stop_pct),
            },
            "checked_at": _now(),
        }
    )


def refresh_status_cache(db: Session) -> dict:
    """Run at most one local status refresh at a time."""
    if not _STATUS_BUILD_LOCK.acquire(blocking=False):
        return status_snapshot()
    try:
        return _build_status_cache(db)
    finally:
        _STATUS_BUILD_LOCK.release()


def _build_status_cache(db: Session) -> dict:
    """Refresh the small dashboard snapshot from local state only.

    This path deliberately does not call ``analyse`` or the option scanner. The
    agent cycle publishes its already-computed market read separately.
    """
    global _STATUS_CACHE, _STATUS_CACHE_UPDATED_MONOTONIC
    started = time.perf_counter()
    now = _now()
    mode = get_mode(db)
    limits = risk_service.limits(db)
    stored_config = _get_setting(db, CONFIG_KEY)
    account = _active_account(db)
    configured_capital = stored_config.get("capital")
    if configured_capital is None:
        configured_capital = float(account.starting_capital) if account else settings.default_starting_capital
    configured_capital = float(configured_capital)
    available_capital = _num(account.available_cash) if account else configured_capital
    enabled = bool(_get_setting(db, ENABLED_KEY, {"enabled": True}).get("enabled", True))
    today = _today()
    order_model = PaperOrder if mode == MODE_PAPER else LiveOrder
    trades_today = int(
        db.scalar(select(func.count(order_model.id)).where(order_model.placed_at >= today)) or 0
    )
    performance = db.scalar(
        select(DailyPerformance)
        .where(DailyPerformance.day == today.date(), DailyPerformance.mode == mode)
        .limit(1)
    )
    positions = _open_positions(db, mode)
    unrealised = sum(p.get("unrealised_pnl") or 0 for p in positions)
    recent = db.scalars(select(AiDecision).order_by(AiDecision.ts.desc()).limit(10)).all()
    decisions = []
    for row in recent:
        reasons = clean_rationale(row.reasons)
        if isinstance(reasons, dict):
            reasons.pop("option_scanner", None)
        decisions.append({
            "id": row.id, "ts": row.ts, "decision": row.decision,
            "symbol": row.option_symbol, "strike": row.strike,
            "quantity": row.quantity, "entry_price": row.entry_price,
            "status": row.status, "reasons": reasons,
        })
    activity_rows = db.scalars(
        select(AgentActivityLog).order_by(AgentActivityLog.ts.desc()).limit(20)
    ).all()
    activity = [{
        "id": row.id, "ts": row.ts, "agent": row.agent, "action": row.action,
        "status": row.status, "detail": clean_rationale(row.detail),
    } for row in activity_rows]

    analysis = _LAST_ANALYSIS
    analysis_at = _LAST_ANALYSIS_AT
    analysis_age = (now - analysis_at).total_seconds() if analysis_at else None
    feed = market_service.feed_status(db)
    market = {
        "spot": analysis.get("spot") if analysis else None,
        "spot_ts": analysis.get("spot_ts") if analysis else None,
        "trend": analysis.get("trend", "unknown") if analysis else "unknown",
        "direction": analysis.get("direction", "unknown") if analysis else "unknown",
        "volatility": analysis.get("volatility") if analysis else None,
        "feed_state": feed.get("state", "UNKNOWN"),
        "pcr": analysis.get("pcr") if analysis else None,
        "pcr_details": analysis.get("pcr_status") if analysis else None,
        "actionable": analysis.get("actionable") if analysis else False,
        "reasons": analysis.get("reasons") if analysis else ["Waiting for the agent's first market evaluation."],
        "status": "STALE" if analysis_age is None or analysis_age > STATUS_STALE_SECONDS else "RUNNING",
        "last_evaluated_at": analysis_at,
        "age_seconds": round(analysis_age) if analysis_age is not None else None,
    }

    with _WORKER_LOCK:
        worker_running = bool(_WORKER_THREAD and _WORKER_THREAD.is_alive())
    cycle_age = (now - _LAST_CYCLE_AT).total_seconds() if _LAST_CYCLE_AT else None
    if _LAST_CYCLE_ERROR:
        agent_state = "FAILED"
    elif not enabled:
        agent_state = "PAUSED"
    elif worker_running and cycle_age is not None and cycle_age <= max(STATUS_STALE_SECONDS, WORKER_TICK_SECONDS * 3):
        agent_state = "RUNNING"
    elif worker_running and cycle_age is not None:
        agent_state = "STALE"
    elif worker_running:
        agent_state = "UNKNOWN"
    else:
        agent_state = "STOPPED"

    broker = broker_service.get_status(db)
    snapshot = _decorate({
        "mode": mode,
        "paper_switch_pending": _paper_switch_pending(db),
        "live_armed": live_service.is_armed(db),
        "enabled": enabled,
        "agent_state": agent_state,
        "market": market,
        "performance": {"status_build_ms": round((time.perf_counter() - started) * 1000, 1)},
        "capital": {
            "configured": configured_capital, "available": available_capital,
            "equity": configured_capital if mode == MODE_LIVE else (_num(account.equity) if account else configured_capital),
        },
        "trades": {"today": trades_today, "max": limits.max_trades_per_day,
                   "remaining": max(0, limits.max_trades_per_day - trades_today)},
        "pnl": {"unrealised": unrealised,
                "realised_today": _num(performance.net_pnl) if performance else 0.0,
                "gross_today": _num(performance.gross_pnl) if performance else 0.0},
        "positions": positions,
        "decisions": decisions,
        "activity": activity,
        "broker": {"state": broker.state, "error": broker.error},
        "feed": feed,
        "limits": {
            "max_trades_per_day": limits.max_trades_per_day,
            "max_capital_per_trade": _num(risk_service.capital_limited(db, limits.max_capital_per_trade)),
            "max_daily_loss": _num(risk_service.capital_limited(db, limits.max_daily_loss)),
            "stop_loss_pct": _num(limits.stop_loss_pct), "target_pct": _num(limits.target_pct),
            "trailing_stop_pct": _num(limits.trailing_stop_pct),
        },
        "checked_at": now,
        "status_cache": {"state": "FRESH", "updated_at": now, "stale": False},
    })
    with _STATUS_CACHE_LOCK:
        _STATUS_CACHE = snapshot
        _STATUS_CACHE_UPDATED_MONOTONIC = time.monotonic()
    return snapshot


def status_snapshot() -> dict:
    """Return a copy of the latest cache without database or market work."""
    with _STATUS_CACHE_LOCK:
        snapshot = (
            {key: copy.deepcopy(value) for key, value in _STATUS_CACHE.items() if key != "option_scanner"}
            if _STATUS_CACHE is not None else None
        )
        updated = _STATUS_CACHE_UPDATED_MONOTONIC
    if snapshot is None:
        now = _now()
        return {
            "mode": "unknown", "enabled": None, "agent_state": "UNKNOWN",
            "market": {"feed_state": "UNKNOWN", "direction": "unknown", "actionable": False,
                       "status": "UNKNOWN", "reasons": ["Status has not been initialized."]},
            "positions": [], "decisions": [], "activity": [],
            "status_cache": {"state": "UNKNOWN", "updated_at": None, "stale": True,
                             "age_seconds": None, "checked_at": now.isoformat()},
        }
    age = max(0.0, time.monotonic() - updated) if updated is not None else None
    stale = age is None or age > STATUS_STALE_SECONDS
    # The scanner has its own on-demand endpoint. Excluding its contract rows
    # keeps routine status and WebSocket frames small and serialization cheap.
    snapshot.pop("option_scanner", None)
    snapshot["status_cache"] = {
        "state": "STALE" if stale else "FRESH",
        "updated_at": snapshot.get("checked_at"),
        "age_seconds": round(age) if age is not None else None,
        "stale": stale,
    }
    if stale:
        snapshot["agent_state"] = "STALE" if snapshot.get("agent_state") == "RUNNING" else snapshot.get("agent_state")
    return snapshot


def request_status_refresh() -> None:
    """Throttle an asynchronous local-state refresh; never block a caller."""
    global _STATUS_REFRESH_STARTED, _STATUS_REFRESH_LAST_REQUEST
    now = time.monotonic()
    with _STATUS_CACHE_LOCK:
        if _STATUS_REFRESH_STARTED or now - _STATUS_REFRESH_LAST_REQUEST < STATUS_REFRESH_MIN_SECONDS:
            return
        _STATUS_REFRESH_STARTED = True
        _STATUS_REFRESH_LAST_REQUEST = now

    def refresh() -> None:
        global _STATUS_REFRESH_STARTED
        try:
            from ..db import SessionLocal
            with SessionLocal() as session:
                refresh_status_cache(session)
        except Exception as exc:  # noqa: BLE001 - stale cache remains explicitly marked
            logger.warning("Background status refresh failed (%s).", type(exc).__name__)
        finally:
            with _STATUS_CACHE_LOCK:
                _STATUS_REFRESH_STARTED = False

    threading.Thread(target=refresh, name="karna-status-refresh", daemon=True).start()


def status(db: Session) -> dict:
    """Synchronous service helper for tests and local callers; no market scan."""
    return refresh_status_cache(db)


# ---------------------------------------------------------------------------
# Autonomous worker
# ---------------------------------------------------------------------------

def run_cycle(db: Session) -> dict:
    """One full autonomous pass: analyse, decide, maybe execute, monitor."""
    if _square_off_window():
        actions = _auto_square_off_positions(db)
        return {
            "skipped": "Automatic 15:10 IST square-off window; new entries are paused.",
            "actions": actions,
        }

    monitor(db)
    if _paper_switch_pending(db):
        open_live_count = db.scalar(
            select(func.count(LivePosition.id)).where(
                LivePosition.status.in_(("OPEN", "CLOSING"))
            )
        ) or 0
        if open_live_count:
            return {
                "skipped": "Paper mode switch pending; managing open live positions and pausing new entries."
            }
        pending = _get_setting(db, PAPER_SWITCH_KEY)
        try:
            switched = set_mode(
                db,
                MODE_PAPER,
                phrase=None,
                actor_id=pending.get("actor_id"),
            )
            return {**switched, "skipped": "Pending switch completed after live positions closed."}
        except AgentModeBlocked as exc:
            return {"skipped": str(exc)}

    if _entries_cut_off():
        return {"skipped": "New entries pause at 15:00 IST; open positions remain under management."}

    config = get_config(db)
    if not config["enabled"]:
        return {"skipped": "agent paused; open positions remain under management"}

    if get_mode(db) == MODE_PAPER:
        open_live_count = db.scalar(
            select(func.count(LivePosition.id)).where(
                LivePosition.status.in_(("OPEN", "CLOSING"))
            )
        ) or 0
        if open_live_count:
            return {
                "skipped": "Live position(s) remain open; new paper entries are paused until they close."
            }

    analysis_started = time.perf_counter()
    analysis = analyse(db)
    global _LAST_ANALYSIS, _LAST_ANALYSIS_AT
    _LAST_ANALYSIS = analysis
    _LAST_ANALYSIS_AT = _now()
    analysis_ms = round((time.perf_counter() - analysis_started) * 1000, 1)
    with _STATUS_CACHE_LOCK:
        if _STATUS_CACHE is not None:
            _STATUS_CACHE["market"] = _decorate({
                "spot": analysis.get("spot"), "spot_ts": analysis.get("spot_ts"),
                "trend": analysis.get("trend", "unknown"),
                "direction": analysis.get("direction", "unknown"),
                "volatility": analysis.get("volatility"),
                "feed_state": analysis.get("feed_state", "UNKNOWN"),
                "pcr": analysis.get("pcr"), "pcr_details": analysis.get("pcr_status"),
                "actionable": analysis.get("actionable", False), "reasons": analysis.get("reasons") or [],
                "status": "RUNNING", "last_evaluated_at": _LAST_ANALYSIS_AT,
                "age_seconds": 0.0,
            })
            _STATUS_CACHE.setdefault("performance", {})["analysis_ms"] = analysis_ms
    if not analysis["actionable"]:
        # Record the ensemble read (deduplicated for 30s) so the operator can see
        # which strategies voted and why no entry cleared the quorum.
        return decide(db, analysis=analysis)

    trade_model = PaperOrder if get_mode(db) == MODE_PAPER else LiveOrder
    trades_today = int(
        db.scalar(select(func.count(trade_model.id)).where(trade_model.placed_at >= _today())) or 0
    )
    if trades_today >= config["max_trades_per_day"]:
        return {"decision": DECISION_NO_TRADE, "reasons": ["Daily trade limit reached."]}

    return decide(db, execute=True, analysis=analysis)


def _worker_loop() -> None:
    from ..db import SessionLocal

    while not _WORKER_STOP.wait(WORKER_TICK_SECONDS):
        try:
            with SessionLocal() as db:
                run_cycle(db)
                global _LAST_CYCLE_AT, _LAST_CYCLE_ERROR
                _LAST_CYCLE_AT = _now()
                _LAST_CYCLE_ERROR = None
        except Exception as exc:  # noqa: BLE001 - the worker must never die
            _LAST_CYCLE_AT = _now()
            _LAST_CYCLE_ERROR = type(exc).__name__
            logger.warning("Agent cycle failed: %s", exc)
            notification_service.publish_critical(type(exc).__name__)
        try:
            notification_service.watch()
        except Exception as exc:  # noqa: BLE001 - notifications must never stop the worker
            logger.warning("Notification watch failed (%s).", type(exc).__name__)


def start_worker() -> None:
    global _WORKER_THREAD
    with _WORKER_LOCK:
        if _WORKER_THREAD and _WORKER_THREAD.is_alive():
            return
        _WORKER_STOP.clear()
        _WORKER_THREAD = threading.Thread(target=_worker_loop, name="karna-agent", daemon=True)
        _WORKER_THREAD.start()
    notification_service.notify_agent_state(True)


def stop_worker() -> None:
    global _WORKER_THREAD
    with _WORKER_LOCK:
        _WORKER_STOP.set()
        _WORKER_THREAD = None
    notification_service.notify_agent_state(False)


def worker_status() -> dict[str, Any]:
    """Return the in-process decision worker state for health reporting."""
    with _WORKER_LOCK:
        running = bool(_WORKER_THREAD and _WORKER_THREAD.is_alive())
    return {"running": running, "tick_seconds": WORKER_TICK_SECONDS}


__all__ = [
    "AgentError",
    "AgentRejected",
    "AgentModeBlocked",
    "DECISION_BUY_CE",
    "DECISION_BUY_PE",
    "DECISION_NO_TRADE",
    "MODE_LIVE",
    "MODE_PAPER",
    "analyse",
    "decide",
    "execute_decision",
    "get_config",
    "get_mode",
    "manual_exit",
    "monitor",
    "reset_mode_on_startup",
    "run_cycle",
    "set_mode",
    "cancel_paper_switch",
    "start_worker",
    "status",
    "stop_worker",
    "worker_status",
    "update_config",
]
