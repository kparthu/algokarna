"""Compact trading-readiness read model for the dashboard.

Each row comes from PostgreSQL or a live worker snapshot. Missing, stale or
invalid values are reported as such; nothing is filled in and nothing is
recalculated as a fresh value.
"""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import settings
from ..models import AiDecision, HistoricalCandle, Instrument, LiveTick, PaperOrder
from . import agent as agent_service
from . import broker as broker_service
from . import market as market_service
from . import option_analysis
from . import risk as risk_service

READY = "READY"
STALE = "STALE"
MISSING = "MISSING"
INVALID = "INVALID"
RATE_LIMITED = "RATE LIMITED"
BLOCKED = "BLOCKED"
FAILED = "FAILED"
NO_SIGNAL = "NO SIGNAL"

QUOTE_MAX_AGE_SECONDS = 180
CANDLE_MAX_AGE_SECONDS = option_analysis.MAX_OPTION_CANDLE_AGE_SECONDS


def _row(component: str, status: str, details: str) -> dict[str, str]:
    return {"component": component, "status": status, "details": details}


IST = ZoneInfo(settings.timezone)


def _age_label(age: float | None) -> str:
    return "age unavailable" if age is None else f"age {int(age)}s"


def _stamp(value: datetime | None) -> str:
    """Render a stored moment in IST for display."""
    if value is None:
        return "unknown time"
    moment = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    return moment.astimezone(IST).strftime("%Y-%m-%d %H:%M IST")


def _option_token_query(db: Session):
    expiry = market_service.active_expiry(db)
    if expiry is None:
        return None
    return select(Instrument.instrument_token).where(
        Instrument.instrument_type == "OPT",
        Instrument.name == market_service.UNDERLYING,
        Instrument.segment == market_service.OPTION_SEGMENT,
        Instrument.option_type.in_(("CE", "PE")),
        Instrument.expiry == expiry,
        Instrument.is_active.is_(True),
    )


def _nifty_candles_row(db: Session, now: datetime) -> dict[str, str]:
    latest = db.scalar(
        select(func.max(HistoricalCandle.ts)).where(
            HistoricalCandle.instrument_token == int(market_service.INDEX_TOKEN),
            HistoricalCandle.interval == "FIVE_MINUTE",
            HistoricalCandle.source == "angel_one",
        )
    )
    if latest is None:
        return _row("NIFTY candles", MISSING, "No completed NIFTY 5-minute candle is stored.")
    age = option_analysis.candle_completion_age_seconds(latest, now=now)
    if age is None or age < -5:
        return _row("NIFTY candles", INVALID, f"Newest candle timestamp {latest} is not usable.")
    if age > CANDLE_MAX_AGE_SECONDS:
        return _row(
            "NIFTY candles",
            STALE,
            f"Newest completed candle is {_age_label(age)}; limit {CANDLE_MAX_AGE_SECONDS}s.",
        )
    return _row("NIFTY candles", READY, f"Newest completed candle {_age_label(age)}.")


def _option_candles_row(db: Session, now: datetime) -> dict[str, str]:
    """Mandatory entry-data coverage: the 21 nearest CE and 21 nearest PE.

    The denominator is the required entry set, not every contract collected
    during the day. A contract collected earlier stays in the wider monitored
    count, and a required contract with a missing bar blocks READY.
    """
    required = market_service.entry_required_tokens(db)
    if not required:
        return _row(
            "Option candles",
            MISSING,
            "NIFTY spot is unknown, so the required entry contracts cannot be listed.",
        )
    index_token = int(market_service.INDEX_TOKEN)
    options = [token for token in required if token != index_token]
    # The NIFTY bar is the reference. A later bar for one option (a backfill)
    # must not change the coverage story.
    reference = db.scalar(
        select(func.max(HistoricalCandle.ts)).where(
            HistoricalCandle.instrument_token == index_token,
            HistoricalCandle.interval == "FIVE_MINUTE",
            HistoricalCandle.source == "angel_one",
            HistoricalCandle.ts >= risk_service.trading_day_start(),
        )
    )
    if reference is None:
        return _row(
            "Option candles",
            MISSING,
            f"0/{len(options)} required contracts; no NIFTY bar is stored for today.",
        )
    covered_tokens = set(
        db.scalars(
            select(HistoricalCandle.instrument_token).where(
                HistoricalCandle.instrument_token.in_(options),
                HistoricalCandle.interval == "FIVE_MINUTE",
                HistoricalCandle.source == "angel_one",
                HistoricalCandle.ts == reference,
            )
        ).all()
    )
    missing = [token for token in options if token not in covered_tokens]
    monitored = int(
        db.scalar(
            select(func.count(func.distinct(HistoricalCandle.instrument_token))).where(
                HistoricalCandle.instrument_token.in_(_option_token_query(db)),
                HistoricalCandle.interval == "FIVE_MINUTE",
                HistoricalCandle.source == "angel_one",
                HistoricalCandle.ts >= risk_service.trading_day_start(),
            )
        )
        or 0
    )
    age = option_analysis.candle_completion_age_seconds(reference, now=now)
    stamp = reference.astimezone(IST).strftime("%H:%M")
    per_side = market_service.OPTION_CANDLE_HISTORY_LIMIT
    detail = (
        f"{len(covered_tokens)}/{len(options)} required options at the {stamp} bar "
        f"({per_side} CE + {per_side} PE); {monitored} monitored; {_age_label(age)}."
    )
    if missing:
        preview = ", ".join(str(token) for token in missing[:3])
        more = "" if len(missing) <= 3 else f" +{len(missing) - 3} more"
        return _row("Option candles", STALE, f"{detail} Missing: {preview}{more}.")
    if age is None or age < -5:
        return _row("Option candles", INVALID, detail)
    if age > CANDLE_MAX_AGE_SECONDS:
        return _row("Option candles", STALE, f"{detail} Limit {CANDLE_MAX_AGE_SECONDS}s.")
    return _row("Option candles", READY, detail)


def _live_quotes_row(db: Session, now: datetime, feed: dict[str, Any]) -> dict[str, str]:
    state = feed.get("state")
    if state in (market_service.STATE_CLOSED, market_service.STATE_DISCONNECTED):
        return _row("Live quotes", MISSING, f"Feed is {state}; no live quote can arrive.")
    tokens = _option_token_query(db)
    latest = None
    if tokens is not None:
        latest = db.scalar(
            select(func.max(LiveTick.ts)).where(
                LiveTick.instrument_token.in_(tokens),
                LiveTick.ts >= risk_service.trading_day_start(),
            )
        )
    if latest is None:
        return _row("Live quotes", MISSING, "No option quote is stored for today.")
    moment = latest if latest.tzinfo else latest.replace(tzinfo=timezone.utc)
    age = (now - moment.astimezone(timezone.utc)).total_seconds()
    if age < -5 or age > QUOTE_MAX_AGE_SECONDS:
        return _row("Live quotes", STALE, f"Newest option quote {_age_label(age)}; feed {state}.")
    return _row("Live quotes", READY if state == market_service.STATE_LIVE else STALE,
                f"Newest option quote {_age_label(age)}; feed {state}.")


def _api_row(db: Session) -> dict[str, str]:
    api = broker_service.smartapi_rate_status()
    broker = broker_service.get_status(db)
    next_retry = next(
        (
            item.get("next_retry_at")
            for item in api.get("endpoints", {}).values()
            if item.get("next_retry_at")
        ),
        None,
    )
    errors = sum(item.get("rate_limit_errors", 0) for item in api.get("endpoints", {}).values())
    if api.get("status") == "RATE LIMITED":
        return _row(
            "Angel One API",
            RATE_LIMITED,
            f"Rate limited; {errors} limit errors, next retry {next_retry or 'pending'}.",
        )
    if broker.state == broker_service.STATE_CONNECTION_FAILED:
        return _row("Angel One API", FAILED, broker.error or "Broker connection failed.")
    if broker.state == broker_service.STATE_NOT_CONFIGURED:
        return _row("Angel One API", MISSING, "No Angel One credentials are configured.")
    if broker.state == broker_service.STATE_SESSION_EXPIRED:
        return _row("Angel One API", INVALID, "Broker session expired; re-authenticate.")
    if api.get("status") == "FAILED":
        return _row(
            "Angel One API",
            FAILED,
            f"Last request failed; {errors} limit errors recorded. Session {broker.state}.",
        )
    return _row(
        "Angel One API",
        READY if broker.state == broker_service.STATE_CONNECTED else MISSING,
        f"Session {broker.state}; {errors} rate-limit errors.",
    )


def _affordability_row(db: Session) -> dict[str, str]:
    limits = risk_service.limits(db)
    account = agent_service._active_account(db)  # noqa: SLF001 - shared capital rule
    capital = (
        Decimal(account.starting_capital) if account is not None
        else Decimal(str(agent_service.get_config(db).get("capital") or 0))
    )
    allocation = agent_service._per_trade_allocation(db, capital)  # noqa: SLF001
    lot_size = db.scalar(
        select(Instrument.lot_size)
        .where(
            Instrument.instrument_type == "OPT",
            Instrument.name == market_service.UNDERLYING,
            Instrument.segment == market_service.OPTION_SEGMENT,
            Instrument.is_active.is_(True),
        )
        .limit(1)
    )
    cap = agent_service._max_affordable_premium(  # noqa: SLF001
        db, allocation, int(lot_size or 0)
    )
    detail = (
        f"Cash INR {account.available_cash if account else capital}, allocation "
        f"INR {allocation}, one-lot premium cap INR {cap}."
    )
    if allocation <= 0 or not lot_size or cap <= 0:
        return _row("Affordability", MISSING, f"No executable one-lot buying power. {detail}")
    return _row(
        "Affordability",
        READY,
        f"{detail} Limit per trade INR {limits.max_capital_per_trade}.",
    )


def _risk_row(db: Session, mode: str) -> dict[str, str]:
    limits = risk_service.limits(db)
    streak = risk_service.consecutive_losses(db, mode)
    halted, reason = risk_service.halt_state(db)
    detail = f"Today's consecutive losses {streak}/{limits.max_consecutive_losses}."
    if halted:
        return _row("Risk control", BLOCKED, f"Trading halted: {reason or 'no reason'}. {detail}")
    if streak >= limits.max_consecutive_losses:
        return _row("Risk control", BLOCKED, detail)
    return _row("Risk control", READY, detail)


def _strategy_row(db: Session) -> dict[str, str]:
    row = db.scalar(select(AiDecision).order_by(AiDecision.ts.desc()).limit(1))
    if row is None:
        return _row("Strategy", MISSING, "No AI decision is stored.")
    stamp = _stamp(row.ts)
    if row.decision != "NO_TRADE":
        return _row("Strategy", READY, f"{row.decision} {row.option_symbol or ''} at {stamp}.")
    reasons = row.reasons if isinstance(row.reasons, dict) else {}
    signals = [str(item) for item in (reasons.get("signals") or []) if item]
    reason = signals[0] if signals else "No stored rejection reason."
    return _row("Strategy", NO_SIGNAL, f"{reason} ({stamp})")


def _execution_row(db: Session, mode: str) -> dict[str, str]:
    halted, reason = risk_service.halt_state(db)
    if halted:
        return _row("Paper execution", BLOCKED, f"Halted: {reason or 'no reason'}.")
    if mode != "paper":
        return _row("Paper execution", READY, "Mode is live; paper orders are idle.")
    day_start = risk_service.trading_day_start()
    today_order = db.scalar(
        select(PaperOrder)
        .where(PaperOrder.placed_at >= day_start)
        .order_by(PaperOrder.placed_at.desc())
        .limit(1)
    )
    if today_order is not None:
        return _row(
            "Paper execution",
            READY,
            f"Paper order {today_order.id} {today_order.status} {today_order.symbol} "
            f"at {_stamp(today_order.placed_at)}.",
        )
    previous = db.scalar(select(PaperOrder).order_by(PaperOrder.placed_at.desc()).limit(1))
    if previous is None:
        return _row("Paper execution", READY, "No paper order is recorded; no blocker.")
    return _row(
        "Paper execution",
        READY,
        f"No paper order today. Last recorded {previous.id} {previous.status} "
        f"{previous.symbol} on {_stamp(previous.placed_at)}.",
    )


def trading_readiness(db: Session, *, now: datetime | None = None) -> dict[str, Any]:
    """Return the eight compact readiness rows for the dashboard."""
    moment = now or datetime.now(timezone.utc)
    mode = agent_service.get_mode(db)
    feed = market_service.feed_status(db)
    limits = risk_service.limits(db)
    rows = [
        _nifty_candles_row(db, moment),
        _option_candles_row(db, moment),
        _live_quotes_row(db, moment, feed),
        _api_row(db),
        _affordability_row(db),
        _risk_row(db, mode),
        _strategy_row(db),
        _execution_row(db, mode),
    ]
    return {
        "generated_at": moment,
        "mode": mode,
        "feed_state": feed.get("state"),
        "consecutive_losses": risk_service.consecutive_losses(db, mode),
        "max_consecutive_losses": limits.max_consecutive_losses,
        "rows": rows,
    }


__all__ = ["trading_readiness"]
