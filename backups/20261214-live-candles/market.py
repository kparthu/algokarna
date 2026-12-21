"""Angel One market data: instrument master, candles, option chain and live feed.

Honesty rules for this module
-----------------------------
* Nothing is reported LIVE unless a tick actually arrived during this request.
* Option-chain values come from broker quotes/stream; IV and Greeks are only
  populated from Angel One's optionGreek endpoint and are never estimated.
* Every action that needs a verified broker session refuses with a clear reason
  instead of returning placeholder prices.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import case, func, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session

from ..config import settings
from ..db import SessionLocal, engine
from ..models import (
    AiDecision,
    AgentActivityLog,
    HistoricalCandle,
    Instrument,
    LiveTick,
    MarketIndicator,
    OptionChainSnapshot,
    PaperPosition,
    SystemLog,
    TradeJournal,
)
from . import broker as broker_service
from . import market_calendar

logger = logging.getLogger("karna.market")

# Public contract master; no authentication required.
INSTRUMENT_MASTER_URL = (
    "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json"
)
UNDERLYING = "NIFTY"
INDEX_TOKEN = "99926000"  # NSE NIFTY 50 spot index
INDEX_EXCHANGE = "NSE"
OPTION_SEGMENT = "NFO"

FEED_LIVE_SECONDS = 10
FEED_DELAYED_SECONDS = 60
OPTION_TICK_MAX_AGE_SECONDS = 180
# Selected or actively evaluated contracts get historical candles first.
PRIORITY_CANDLE_TTL_SECONDS = 900

_priority_candle_lock = threading.Lock()
_priority_candle_tokens: dict[int, float] = {}


def register_priority_candle_tokens(tokens: list[int] | tuple[int, ...] | set[int]) -> None:
    """Mark contracts the agent is evaluating so their candles sync first."""
    now = time.monotonic()
    with _priority_candle_lock:
        for token in tokens:
            try:
                value = int(token)
            except (TypeError, ValueError):
                continue
            if value > 0:
                _priority_candle_tokens[value] = now
        cutoff = now - PRIORITY_CANDLE_TTL_SECONDS
        for value, seen in list(_priority_candle_tokens.items()):
            if seen < cutoff:
                del _priority_candle_tokens[value]


def priority_candle_tokens() -> list[int]:
    """Current priority contracts, newest request first."""
    with _priority_candle_lock:
        rows = sorted(_priority_candle_tokens.items(), key=lambda item: item[1], reverse=True)
    return [token for token, _ in rows]
CHAIN_STRIKE_WINDOW = 10
STRIKE_STEP = Decimal("50")

STATE_CLOSED = "closed"
STATE_DISCONNECTED = "disconnected"
STATE_CONNECTING = "connecting"
STATE_LIVE = "live"
STATE_DELAYED = "delayed"
STATE_STALE = "stale"

CANDLE_INTERVALS = {
    "ONE_MINUTE",
    "THREE_MINUTE",
    "FIVE_MINUTE",
    "TEN_MINUTE",
    "FIFTEEN_MINUTE",
    "THIRTY_MINUTE",
    "ONE_HOUR",
    "ONE_DAY",
}
CANDLE_INTERVAL_MINUTES = {
    "ONE_MINUTE": 1,
    "THREE_MINUTE": 3,
    "FIVE_MINUTE": 5,
    "TEN_MINUTE": 10,
    "FIFTEEN_MINUTE": 15,
    "THIRTY_MINUTE": 30,
    "ONE_HOUR": 60,
}
OPTION_CANDLE_HISTORY_LIMIT = 21
# A direct probe against the live account showed Angel One accepting three
# historical calls in one burst and refusing the fourth. A batch of three is
# the largest burst this account can use; a bigger batch only creates refusals.
OPTION_CANDLE_SYNC_BATCH_SIZE = 3
OPTION_CANDLE_SYNC_INTERVAL_SECONDS = 30
OPTION_GREEK_SYNC_INTERVAL_SECONDS = 60
OPTION_CHAIN_SYNC_INTERVAL_SECONDS = 60
OPTION_GREEK_MAX_AGE_SECONDS = 180
OPTION_GREEK_INTERVAL = "OPTION_GREEK"
OPTION_GREEK_FIELDS = (
    "implied_volatility", "delta", "gamma", "theta", "vega",
)
_option_greek_sync_lock = threading.Lock()
_option_greek_last_sync_monotonic = 0.0
_option_chain_sync_lock = threading.Lock()
_option_chain_last_sync_monotonic = 0.0


class MarketError(RuntimeError):
    """Base market-data error."""


class MarketSessionRequired(MarketError):
    """The action needs a verified Angel One session."""


class MarketDataUnavailable(MarketError):
    """The broker answered but the payload was unusable."""


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _safe_error_detail(exc: Exception) -> str:
    """Keep useful broker diagnostics while excluding URLs and credentials."""
    detail = " ".join(str(exc).split())
    detail = re.sub(r"https?://\S+", "[broker endpoint]", detail, flags=re.IGNORECASE)
    detail = re.sub(
        r"(?i)\b(jwt|feed[_ -]?token|api[_ -]?key|authorization)\b\s*[:=]\s*[^ ,;]+",
        r"\1=[redacted]",
        detail,
    )
    summary = f"{type(exc).__name__}: {detail}" if detail else type(exc).__name__
    return summary[:240]


def _ist_now() -> datetime:
    return datetime.now(ZoneInfo(settings.timezone))


# --------------------------------------------------------------------------
# Pure helpers (unit-testable without a network or database)
# --------------------------------------------------------------------------


def parse_expiry(value: str | None) -> date | None:
    """Angel One contract expiries look like ``08DEC2026``."""
    if not value:
        return None
    try:
        return datetime.strptime(value.strip().upper(), "%d%b%Y").date()
    except (ValueError, TypeError):
        return None


def parse_scaled(value: Any) -> Decimal | None:
    """The contract master stores prices as integers scaled by 100."""
    if value in (None, "", "0"):
        return None
    try:
        return (Decimal(str(value)) / Decimal(100)).quantize(Decimal("0.01"))
    except (InvalidOperation, ValueError, TypeError):
        return None


def valid_ohlc(open_: Any, high: Any, low: Any, close: Any) -> bool:
    """Reject malformed or non-positive OHLC bars instead of persisting them."""
    try:
        opening, maximum, minimum, closing = (
            Decimal(str(value)) for value in (open_, high, low, close)
        )
    except (InvalidOperation, ValueError, TypeError):
        return False
    if not all(value.is_finite() and value > 0 for value in (opening, maximum, minimum, closing)):
        return False
    return maximum >= max(opening, closing, minimum) and minimum <= min(opening, closing, maximum)


def normalise_instrument_row(row: dict) -> dict | None:
    """Convert one contract-master row into instrument columns.

    Returns ``None`` for anything this build does not track, so a 40 MB master
    file only ever lands as NIFTY spot, NIFTY options and NIFTY futures.
    """
    token = str(row.get("token") or "").strip()
    if not token.isdigit():
        return None
    segment = str(row.get("exch_seg") or "").strip().upper()
    name = str(row.get("name") or "").strip().upper()
    symbol = str(row.get("symbol") or "").strip()
    kind = str(row.get("instrumenttype") or "").strip().upper()

    if segment == "NSE" and token == INDEX_TOKEN:
        return {
            "instrument_token": int(token),
            "exchange": "NSE",
            "segment": "NSE",
            "symbol": symbol or INDEX_TOKEN,
            "name": name or UNDERLYING,
            "instrument_type": "INDEX",
            "expiry": None,
            "strike": None,
            "option_type": None,
            "lot_size": 1,
            "tick_size": Decimal("0.05"),
            "raw": row,
        }

    if segment != OPTION_SEGMENT or name != UNDERLYING:
        return None
    if kind not in {"OPTIDX", "FUTIDX"}:
        return None

    expiry = parse_expiry(row.get("expiry"))
    if expiry is None:
        return None

    option_type = None
    instrument_type = "FUT"
    if kind == "OPTIDX":
        upper_symbol = symbol.upper()
        if upper_symbol.endswith("CE"):
            option_type = "CE"
        elif upper_symbol.endswith("PE"):
            option_type = "PE"
        else:
            return None
        instrument_type = "OPT"

    lot = row.get("lotsize")
    try:
        lot_size = int(lot) if lot not in (None, "") else None
    except (TypeError, ValueError):
        lot_size = None

    return {
        "instrument_token": int(token),
        "exchange": "NSE",
        "segment": OPTION_SEGMENT,
        "symbol": symbol,
        "name": name,
        "instrument_type": instrument_type,
        "expiry": expiry,
        "strike": parse_scaled(row.get("strike")),
        "option_type": option_type,
        "lot_size": lot_size,
        "tick_size": parse_scaled(row.get("tick_size")),
        "raw": row,
    }


def atm_strike(spot: Decimal | float | None, step: Decimal = STRIKE_STEP) -> Decimal | None:
    if spot is None:
        return None
    price = Decimal(str(spot))
    if price <= 0:
        return None
    return (price / step).quantize(Decimal("1")) * step


def compute_pcr(rows: list[dict]) -> Decimal | None:
    """Put/call OI ratio; incomplete chains are unavailable, never zero-filled."""
    if not rows or any(row.get("ce_oi") is None or row.get("pe_oi") is None for row in rows):
        return None
    call_oi = sum(int(row["ce_oi"]) for row in rows)
    put_oi = sum(int(row["pe_oi"]) for row in rows)
    if call_oi <= 0:
        return None
    return (Decimal(put_oi) / Decimal(call_oi)).quantize(Decimal("0.0001"))


def _option_chain_rows(strikes: dict[Decimal, dict]) -> list[dict]:
    """Flatten CE/PE broker quotes without discarding their own volume values."""
    rows: list[dict] = []
    for strike in sorted(strikes):
        bucket = strikes[strike]
        call = bucket.get("ce")
        put = bucket.get("pe")
        rows.append(
            {
                "strike": float(strike),
                "ce_ltp": float(call["ltp"]) if call and call.get("ltp") else None,
                "ce_oi": call.get("oi") if call else None,
                "ce_volume": call.get("volume") if call else None,
                "pe_ltp": float(put["ltp"]) if put and put.get("ltp") else None,
                "pe_oi": put.get("oi") if put else None,
                "pe_volume": put.get("volume") if put else None,
            }
        )
    return rows


def market_is_open(now: datetime | None = None) -> bool:
    """Trading-day session window, including the notified NSE holidays."""
    from . import market_calendar

    return market_calendar.is_market_open(now)


def classify_feed_state(
    *,
    market_open: bool,
    running: bool,
    connected: bool,
    error: str | None,
    last_tick_at: datetime | None,
    now: datetime | None = None,
) -> tuple[str, str]:
    """Derive the reported feed state. Never returns LIVE without a recent tick."""
    moment = now or _utcnow()
    if error:
        return STATE_DISCONNECTED, error
    if not market_open:
        return STATE_CLOSED, "Outside the NSE session (09:15–15:30 IST, Mon–Fri)."
    if not running:
        return STATE_DISCONNECTED, "Live feed is not running. Start it from the Market deck."
    if not connected:
        return STATE_CONNECTING, "Connecting to the Angel One streaming socket."
    if last_tick_at is None:
        return STATE_CONNECTING, "Socket open; waiting for the first tick."
    age = (moment - last_tick_at).total_seconds()
    if age <= FEED_LIVE_SECONDS:
        return STATE_LIVE, f"Last tick {age:.0f}s ago."
    if age <= FEED_DELAYED_SECONDS:
        return STATE_DELAYED, f"No tick for {age:.0f}s; quotes are delayed."
    return STATE_STALE, f"No tick for {age / 60:.0f} min; the feed may have stalled."


# --------------------------------------------------------------------------
# Instrument master
# --------------------------------------------------------------------------


def _audit(db: Session, action: str, detail: str, *, level: str = "info", ok: bool = True) -> None:
    db.add(
        AgentActivityLog(
            agent="market",
            action=action,
            status="info" if ok else "error",
            detail=detail,
        )
    )
    db.add(SystemLog(level=level, logger="market", message=detail))


def sync_instruments(db: Session) -> dict:
    """Download the public contract master and upsert the NIFTY universe."""
    try:
        response = broker_service.smartapi_call(
            "instrument_master",
            lambda: httpx.get(INSTRUMENT_MASTER_URL, timeout=90.0, follow_redirects=True),
            priority=8,
            dedupe_key=INSTRUMENT_MASTER_URL,
        )
    except broker_service.AngelRateLimited as exc:
        raise MarketDataUnavailable(str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - network failure is an honest error
        raise MarketDataUnavailable(
            f"Could not reach the Angel One contract master ({type(exc).__name__})."
        ) from exc
    if response.status_code != 200:
        raise MarketDataUnavailable(
            f"Contract master returned HTTP {response.status_code}."
        )
    try:
        raw_rows = response.json()
    except ValueError as exc:
        raise MarketDataUnavailable("Contract master response was not JSON.") from exc
    if not isinstance(raw_rows, list):
        raise MarketDataUnavailable("Contract master response had an unexpected shape.")

    records = [rec for rec in (normalise_instrument_row(row) for row in raw_rows) if rec]
    if not records:
        raise MarketDataUnavailable("Contract master contained no NIFTY instruments.")

    # Everything previously tracked for NIFTY is stale until re-upserted.
    db.execute(
        update(Instrument)
        .where(Instrument.name == UNDERLYING, Instrument.exchange == "NSE")
        .values(is_active=False)
    )

    now = _utcnow()
    statement = pg_insert(Instrument.__table__).values(records)
    statement = statement.on_conflict_do_update(
        index_elements=[Instrument.__table__.c.instrument_token],
        set_={
            "exchange": statement.excluded.exchange,
            "segment": statement.excluded.segment,
            "symbol": statement.excluded.symbol,
            "name": statement.excluded.name,
            "instrument_type": statement.excluded.instrument_type,
            "expiry": statement.excluded.expiry,
            "strike": statement.excluded.strike,
            "option_type": statement.excluded.option_type,
            "lot_size": statement.excluded.lot_size,
            "tick_size": statement.excluded.tick_size,
            "is_active": True,
            "raw": statement.excluded.raw,
            "updated_at": now,
        },
    )
    db.execute(statement)
    db.commit()

    options = sum(1 for rec in records if rec["instrument_type"] == "OPT")
    _audit(
        db,
        "market.instruments.sync",
        f"Instrument master synced: {len(records)} NIFTY contracts ({options} options).",
    )
    db.commit()
    return {
        "contracts": len(records),
        "options": options,
        "expiries": len({rec["expiry"] for rec in records if rec["expiry"]}),
        "synced_at": now,
    }


def instrument_counts(db: Session) -> dict:
    total = int(db.scalar(select(func.count(Instrument.id))) or 0)
    options = int(
        db.scalar(select(func.count(Instrument.id)).where(Instrument.instrument_type == "OPT")) or 0
    )
    active = int(
        db.scalar(select(func.count(Instrument.id)).where(Instrument.is_active.is_(True))) or 0
    )
    synced_at = db.scalar(select(func.max(Instrument.updated_at)))
    return {
        "total": total,
        "options": options,
        "active": active,
        "synced_at": synced_at,
    }


def list_expiries(db: Session) -> list[dict]:
    """Future option expiries, nearest first, with the strike count for each."""
    today = _ist_now().date()
    rows = db.execute(
        select(Instrument.expiry, func.count(Instrument.id))
        .where(
            Instrument.instrument_type == "OPT",
            Instrument.expiry.is_not(None),
            Instrument.expiry >= today,
            Instrument.is_active.is_(True),
        )
        .group_by(Instrument.expiry)
        .order_by(Instrument.expiry)
    ).all()
    return [{"expiry": expiry, "contracts": int(count)} for expiry, count in rows]


def list_contracts(db: Session, expiry: date | None = None, limit: int = 500) -> list[dict]:
    """Option contracts for one expiry, for order entry and chain building."""
    chosen = expiry or active_expiry(db)
    if chosen is None:
        return []
    rows = db.scalars(
        select(Instrument)
        .where(
            Instrument.instrument_type == "OPT",
            Instrument.expiry == chosen,
            Instrument.is_active.is_(True),
        )
        .order_by(Instrument.strike, Instrument.option_type)
        .limit(max(1, min(limit, 2000)))
    ).all()
    return [
        {
            "instrument_token": row.instrument_token,
            "symbol": row.symbol,
            "strike": float(row.strike) if row.strike is not None else None,
            "option_type": row.option_type,
            "lot_size": row.lot_size,
            "expiry": row.expiry.isoformat() if row.expiry else None,
            "tick_size": float(row.tick_size) if row.tick_size is not None else None,
        }
        for row in rows
    ]


def active_expiry(db: Session) -> date | None:
    expiries = list_expiries(db)
    return expiries[0]["expiry"] if expiries else None


# --------------------------------------------------------------------------
# Broker session bridge
# --------------------------------------------------------------------------


def _session_or_raise(db: Session) -> dict:
    material = broker_service.session_material(db)
    if material is None:
        raise MarketSessionRequired(
            "A verified Angel One session is required. Connect the broker in Settings first."
        )
    return material


def _current_candle_start(interval: str, now: datetime | None = None) -> datetime | None:
    minutes = CANDLE_INTERVAL_MINUTES.get(interval)
    if minutes is None:
        return None
    current = (now or _ist_now()).astimezone(ZoneInfo(settings.timezone))
    opened, _ = market_calendar.session_window()
    session_open = datetime.combine(current.date(), opened, tzinfo=current.tzinfo)
    if current < session_open:
        return None
    elapsed = int((current - session_open).total_seconds() // 60)
    bucket = elapsed // minutes * minutes
    return session_open + timedelta(minutes=bucket)


def _last_completed_candle_start(interval: str, now: datetime | None = None) -> datetime | None:
    current_start = _current_candle_start(interval, now)
    minutes = CANDLE_INTERVAL_MINUTES.get(interval)
    if current_start is None or minutes is None:
        return None
    opened, _ = market_calendar.session_window()
    if current_start <= datetime.combine(current_start.date(), opened, tzinfo=current_start.tzinfo):
        return None
    return current_start - timedelta(minutes=minutes)


def _authenticated_client(material: dict) -> Any:
    sdk = broker_service.sdk_client(material["api_key"])
    sdk.setAccessToken(material["jwt"])
    return sdk


def _quote_tokens(db: Session, expiry: date, spot: Decimal | None) -> list[Instrument]:
    query = select(Instrument).where(
        Instrument.instrument_type == "OPT",
        Instrument.expiry == expiry,
        Instrument.is_active.is_(True),
    )
    if spot is not None:
        centre = atm_strike(spot)
        low = centre - STRIKE_STEP * CHAIN_STRIKE_WINDOW
        high = centre + STRIKE_STEP * CHAIN_STRIKE_WINDOW
        query = query.where(Instrument.strike.between(low, high))
    return list(db.scalars(query.order_by(Instrument.strike)).all())


def _quote_int(quote: dict, *keys: str) -> int | None:
    """Read an integer quote field without turning missing data into zero."""
    for key in keys:
        value = quote.get(key)
        if value not in (None, ""):
            try:
                parsed = int(float(value))
                return parsed if parsed >= 0 else None
            except (TypeError, ValueError):
                continue
    return None


def _market_data(client: Any, exchange: str, tokens: list[str]) -> list[dict]:
    # SmartConnect.getMarketData(mode, exchangeTokens) takes two positional
    # arguments; passing a single dict raised TypeError on every quote call.
    token_list = sorted({str(token) for token in tokens})
    try:
        response = broker_service.smartapi_call(
            "quote",
            lambda: client.getMarketData("FULL", {exchange: token_list}),
            priority=1,
            dedupe_key=f"{exchange}:FULL:{','.join(token_list)}",
        )
    except broker_service.AngelRateLimited as exc:
        raise MarketDataUnavailable(str(exc)) from exc
    if not isinstance(response, dict) or response.get("status") is not True:
        message = "Angel One quote request failed."
        if isinstance(response, dict):
            message = response.get("message") or message
        raise MarketDataUnavailable(str(message)[:300])
    data = response.get("data") or {}
    fetched = data.get("fetched") or []
    if not isinstance(fetched, list):
        raise MarketDataUnavailable("Angel One returned an unexpected quote payload.")
    return fetched


def fetch_spot(db: Session, client: Any | None = None) -> Decimal | None:
    """NIFTY spot LTP from the quote API. Returns ``None`` when unavailable."""
    if client is None:
        client = _authenticated_client(_session_or_raise(db))
    rows = _market_data(client, INDEX_EXCHANGE, [INDEX_TOKEN])
    for row in rows:
        if str(row.get("symbolToken")) == INDEX_TOKEN:
            price = row.get("ltp")
            if price not in (None, ""):
                return Decimal(str(price))
    return None


def fetch_option_chain(
    db: Session, *, expiry: date | None = None, persist: bool = True
) -> dict:
    """Live option chain around ATM for one expiry.

    Open interest and premiums come from the broker. IV is intentionally absent:
    SmartAPI quotes do not carry it, and deriving it would need a pricing model
    this build does not have.
    """
    material = _session_or_raise(db)
    client = _authenticated_client(material)

    chosen = expiry or active_expiry(db)
    if chosen is None:
        raise MarketDataUnavailable(
            "No NIFTY expiries are stored. Sync the instrument master first."
        )

    spot = fetch_spot(db, client)

    # Two-phase: if the spot is unknown, quote a window around the last snapshot
    # instead of guessing a strike.
    if spot is None:
        last = db.scalar(
            select(OptionChainSnapshot)
            .order_by(OptionChainSnapshot.ts.desc())
            .limit(1)
        )
        spot = Decimal(last.atm_strike) if last and last.atm_strike else None

    contracts = _quote_tokens(db, chosen, spot)
    if not contracts:
        raise MarketDataUnavailable(
            f"No contracts are stored for {chosen.isoformat()}. Sync the instrument master."
        )

    tokens = [str(contract.instrument_token) for contract in contracts]
    quotes = _market_data(client, OPTION_SEGMENT, tokens)
    by_token = {str(row.get("symbolToken")): row for row in quotes}

    strikes: dict[Decimal, dict] = {}
    for contract in contracts:
        quote = by_token.get(str(contract.instrument_token))
        bucket = strikes.setdefault(
            Decimal(contract.strike or 0),
            {"strike": Decimal(contract.strike or 0), "ce": None, "pe": None},
        )
        if quote is None:
            continue
        entry = {
            "token": contract.instrument_token,
            "symbol": contract.symbol,
            "ltp": Decimal(str(quote["ltp"])) if quote.get("ltp") not in (None, "") else None,
            # The quote API returns ``opnInterest``/``tradeVolume``; older payloads
            # use ``openInterest``/``volume``. Accept both rather than report 0.
            "oi": _quote_int(quote, "opnInterest", "openInterest"),
            "volume": _quote_int(quote, "tradeVolume", "volume"),
        }
        if contract.option_type == "CE":
            bucket["ce"] = entry
        elif contract.option_type == "PE":
            bucket["pe"] = entry

    rows = _option_chain_rows(strikes)

    if not rows:
        raise MarketDataUnavailable(
            "Angel One returned no quotes for the stored contracts."
        )

    centre = atm_strike(spot)
    pcr = compute_pcr(rows)
    oi_complete = bool(rows) and all(
        row.get("ce_oi") is not None and row.get("pe_oi") is not None
        for row in rows
    )
    total_ce = sum(int(row["ce_oi"]) for row in rows) if oi_complete else None
    total_pe = sum(int(row["pe_oi"]) for row in rows) if oi_complete else None
    timestamp = _utcnow()

    if persist:
        db.add(
            OptionChainSnapshot(
                underlying=UNDERLYING,
                expiry=chosen,
                ts=timestamp,
                atm_strike=centre,
                pcr=pcr,
                atm_iv=None,
                total_ce_oi=total_ce,
                total_pe_oi=total_pe,
                payload={"spot": float(spot) if spot is not None else None, "rows": rows},
            )
        )
        _audit(
            db,
            "market.option_chain.snapshot",
            f"Option chain captured for {chosen.isoformat()} ({len(rows)} strikes).",
        )
        db.commit()

    return {
        "underlying": UNDERLYING,
        "expiry": chosen.isoformat(),
        "spot": float(spot) if spot is not None else None,
        "atm_strike": float(centre) if centre is not None else None,
        "pcr": float(pcr) if pcr is not None else None,
        "atm_iv": None,
        "total_ce_oi": total_ce,
        "total_pe_oi": total_pe,
        "rows": rows,
        "captured_at": timestamp,
        "source": "angel_one_quote",
    }


# --------------------------------------------------------------------------
# Historical candles
# --------------------------------------------------------------------------


def fetch_candles(
    db: Session,
    *,
    interval: str = "ONE_MINUTE",
    days: int = 5,
    symbol_token: str = INDEX_TOKEN,
    exchange: str | None = None,
    from_timestamp: datetime | None = None,
) -> dict:
    """Download genuine NIFTY spot or option-contract candles."""
    if interval not in CANDLE_INTERVALS:
        raise MarketDataUnavailable(f"Unsupported candle interval {interval!r}.")
    try:
        token = int(symbol_token)
    except (TypeError, ValueError) as exc:
        raise MarketDataUnavailable("Instrument token must be a positive integer.") from exc
    if token <= 0:
        raise MarketDataUnavailable("Instrument token must be a positive integer.")

    instrument = db.scalar(
        select(Instrument).where(Instrument.instrument_token == token)
    )
    if token == int(INDEX_TOKEN):
        if instrument is None or instrument.instrument_type != "INDEX":
            raise MarketDataUnavailable("Sync the NIFTY contract master before fetching candles.")
        chosen_exchange = INDEX_EXCHANGE
        instrument_symbol = UNDERLYING
    elif (
        instrument is not None
        and instrument.instrument_type == "OPT"
        and (instrument.name or "").upper() == UNDERLYING
        and instrument.segment == OPTION_SEGMENT
        and instrument.option_type in {"CE", "PE"}
    ):
        # SmartAPI's historical endpoint expects the NFO segment for options.
        chosen_exchange = instrument.segment
        instrument_symbol = instrument.symbol
    else:
        raise MarketDataUnavailable(
            "Only the NIFTY 50 index and synced NIFTY option contracts can be archived."
        )
    if exchange is not None and exchange != chosen_exchange:
        raise MarketDataUnavailable("The requested exchange does not match the instrument.")

    days = max(1, min(days, 60))
    now = _ist_now()
    if from_timestamp is None:
        start = (now - timedelta(days=days)).replace(hour=9, minute=15, second=0, microsecond=0)
    else:
        start = from_timestamp
        if start.tzinfo is None:
            start = start.replace(tzinfo=ZoneInfo(settings.timezone))
        else:
            start = start.astimezone(ZoneInfo(settings.timezone))
        if start < now - timedelta(days=60):
            raise MarketDataUnavailable("Incremental candle start is older than the supported 60-day window.")
    end = now
    if from_timestamp is None and interval in CANDLE_INTERVAL_MINUTES:
        minutes = CANDLE_INTERVAL_MINUTES[interval]
        opened, closed = market_calendar.session_window()
        target_day = now.date()
        if not market_calendar.is_trading_day(target_day) or now.time() < opened:
            target_day -= timedelta(days=1)
            while not market_calendar.is_trading_day(target_day):
                target_day -= timedelta(days=1)
        session_close = datetime.combine(target_day, closed, tzinfo=now.tzinfo)
        target = _last_completed_candle_start(interval, now) if target_day == now.date() else None
        if target is None or now >= session_close:
            target = session_close - timedelta(minutes=minutes)
        if target is not None:
            stats = db.execute(
                select(
                    func.count(HistoricalCandle.id),
                    func.min(HistoricalCandle.ts),
                    func.max(HistoricalCandle.ts),
                ).where(
                    HistoricalCandle.instrument_token == token,
                    HistoricalCandle.interval == interval,
                    HistoricalCandle.source == "angel_one",
                    HistoricalCandle.ts >= start,
                    HistoricalCandle.ts <= target,
                )
            ).one()
            expected_count, expected_first = _expected_candle_slots(start, target, minutes, opened, closed)
            count, first, latest = stats
            if (
                expected_count > 0
                and count >= expected_count
                and first is not None
                and latest is not None
                and first <= expected_first
                and latest >= target
            ):
                cached = read_candles(db, interval=interval, limit=200, symbol_token=token)
                cached.update({
                    "accepted_this_fetch": 0,
                    "rejected_this_fetch": 0,
                    "api_response_ms": 0.0,
                    "persistence_ms": 0.0,
                    "cached": True,
                })
                return cached
    params = {
        "exchange": chosen_exchange,
        "symboltoken": str(token),
        "interval": interval,
        "fromdate": start.strftime("%Y-%m-%d %H:%M"),
        "todate": end.strftime("%Y-%m-%d %H:%M"),
    }
    material = _session_or_raise(db)
    client = _authenticated_client(material)
    api_started = time.perf_counter()
    try:
        response = broker_service.smartapi_call(
            "historical",
            lambda: client.getCandleData(params),
            priority=8,
            dedupe_key=(
                f"{chosen_exchange}:{token}:{interval}:"
                f"{params['fromdate']}:{params['todate']}"
            ),
        )
    except broker_service.AngelRateLimited as exc:
        raise MarketDataUnavailable(str(exc)) from exc
    api_response_ms = round((time.perf_counter() - api_started) * 1000, 1)
    if not isinstance(response, dict) or response.get("status") is not True:
        message = "Angel One candle request failed."
        if isinstance(response, dict):
            message = response.get("message") or message
        raise MarketDataUnavailable(str(message)[:300])

    candles = (response.get("data") or [])
    if not isinstance(candles, list):
        raise MarketDataUnavailable("Angel One returned an unexpected candle payload.")

    stored = 0
    rejected = 0
    persistence_started = time.perf_counter()
    now_ist = _ist_now()
    current_candle = _current_candle_start(interval, now_ist)
    opened, closed = market_calendar.session_window()
    for row in candles:
        try:
            ts, open_, high, low, close, volume = row[:6]
            if volume in (None, ""):
                raise ValueError("Candle volume is missing.")
            opening = Decimal(str(open_))
            maximum = Decimal(str(high))
            minimum = Decimal(str(low))
            closing = Decimal(str(close))
            volume_value = int(volume)
            moment = ts if isinstance(ts, datetime) else datetime.fromisoformat(str(ts))
        except (InvalidOperation, TypeError, ValueError, IndexError, OverflowError):
            rejected += 1
            continue
        if volume_value < 0 or not valid_ohlc(opening, maximum, minimum, closing):
            rejected += 1
            continue
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=ZoneInfo(settings.timezone))
        local_moment = moment.astimezone(ZoneInfo(settings.timezone))
        if local_moment > now_ist + timedelta(seconds=30):
            rejected += 1
            continue
        if not market_calendar.is_trading_day(local_moment.date()):
            rejected += 1
            continue
        if interval in CANDLE_INTERVAL_MINUTES:
            if not (opened <= local_moment.time() < closed):
                rejected += 1
                continue
            # Store completed bars only. If an older run saved the live partial
            # bar, a later complete response updates that same genuine candle.
            if market_calendar.is_market_open(now_ist) and current_candle and local_moment >= current_candle:
                rejected += 1
                continue
        statement = pg_insert(HistoricalCandle.__table__).values(
            instrument_token=token,
            interval=interval,
            ts=moment,
            open=opening,
            high=maximum,
            low=minimum,
            close=closing,
            volume=volume_value,
            source="angel_one",
        )
        excluded = statement.excluded
        db.execute(
            statement.on_conflict_do_update(
                constraint="uq_historical_candles_instrument_interval_ts",
                set_={
                    "open": excluded.open,
                    "high": excluded.high,
                    "low": excluded.low,
                    "close": excluded.close,
                    "volume": excluded.volume,
                    "source": "angel_one",
                },
            )
        )
        stored += 1

    _audit(
        db,
        "market.candles.fetch",
        f"{stored} {interval} candles requested for {instrument_symbol} ({days}d).",
    )
    db.commit()
    persistence_ms = round((time.perf_counter() - persistence_started) * 1000, 1)
    result = read_candles(db, interval=interval, limit=200, symbol_token=token)
    result["accepted_this_fetch"] = stored
    result["rejected_this_fetch"] = rejected
    result["api_response_ms"] = api_response_ms
    result["persistence_ms"] = persistence_ms
    return result


def _expected_candle_slots(start: datetime, end: datetime, minutes: int, opened, closed) -> tuple[int, datetime | None]:
    """Count genuine intraday candle slots in trading sessions for cache checks."""
    local_zone = ZoneInfo(settings.timezone)
    start = start.astimezone(local_zone) if start.tzinfo else start.replace(tzinfo=local_zone)
    end = end.astimezone(local_zone) if end.tzinfo else end.replace(tzinfo=local_zone)
    count = 0
    first_slot = None
    day = start.date()
    while day <= end.date():
        if market_calendar.is_trading_day(day):
            session_start = datetime.combine(day, opened, tzinfo=local_zone)
            session_end = datetime.combine(day, closed, tzinfo=local_zone)
            cursor = max(start, session_start)
            if cursor > session_start:
                elapsed = (cursor - session_start).total_seconds() / 60
                offset = int((elapsed + minutes - 1) // minutes) * minutes
                cursor = session_start + timedelta(minutes=offset)
            last_slot = min(end, session_end - timedelta(minutes=minutes))
            while cursor <= last_slot:
                first_slot = first_slot or cursor
                count += 1
                cursor += timedelta(minutes=minutes)
        day += timedelta(days=1)
    return count, first_slot


def read_candles(
    db: Session,
    *,
    interval: str = "ONE_MINUTE",
    limit: int = 200,
    symbol_token: int | str = INDEX_TOKEN,
) -> dict:
    """Stored candles for one synced NIFTY instrument, oldest first."""
    if interval not in CANDLE_INTERVALS:
        raise MarketDataUnavailable(f"Unsupported candle interval {interval!r}.")
    limit = max(1, min(limit, 1000))
    try:
        token = int(symbol_token)
    except (TypeError, ValueError) as exc:
        raise MarketDataUnavailable("Instrument token must be a positive integer.") from exc
    if token <= 0:
        raise MarketDataUnavailable("Instrument token must be a positive integer.")
    instrument = db.scalar(select(Instrument).where(Instrument.instrument_token == token))
    if token == int(INDEX_TOKEN):
        if instrument is not None and instrument.instrument_type != "INDEX":
            raise MarketDataUnavailable("The NIFTY index token does not match the stored instrument.")
    elif (
        instrument is None
        or instrument.instrument_type != "OPT"
        or (instrument.name or "").upper() != UNDERLYING
        or instrument.segment != OPTION_SEGMENT
        or instrument.option_type not in {"CE", "PE"}
    ):
        raise MarketDataUnavailable("Only synced NIFTY option candle series are available.")
    rows = db.scalars(
        select(HistoricalCandle)
        .where(
            HistoricalCandle.instrument_token == token,
            HistoricalCandle.interval == interval,
        )
        .order_by(HistoricalCandle.ts.desc())
        .limit(limit)
    ).all()
    candles = [
        {
            "ts": row.ts,
            "open": float(row.open),
            "high": float(row.high),
            "low": float(row.low),
            "close": float(row.close),
            "volume": int(row.volume or 0),
            "source": row.source,
        }
        for row in reversed(rows)
    ]
    symbol = UNDERLYING if token == int(INDEX_TOKEN) else instrument.symbol if instrument else str(token)
    return {
        "instrument_token": token,
        "symbol": symbol,
        "interval": interval,
        "count": len(candles),
        "candles": candles,
    }


def read_candle_batch(
    db: Session,
    instrument_tokens: list[int],
    *,
    interval: str = "FIVE_MINUTE",
    limit: int = 200,
) -> dict[int, list[dict]]:
    """Read recent genuine Angel One candles for multiple contracts at once."""
    if interval not in CANDLE_INTERVALS:
        raise MarketDataUnavailable(f"Unsupported candle interval {interval!r}.")
    tokens = sorted({int(token) for token in instrument_tokens if int(token) > 0})
    if not tokens:
        return {}
    limit = max(1, min(int(limit), 1000))
    ranked = (
        select(
            HistoricalCandle.id.label("candle_id"),
            HistoricalCandle.instrument_token.label("instrument_token"),
            func.row_number()
            .over(
                partition_by=HistoricalCandle.instrument_token,
                order_by=(HistoricalCandle.ts.desc(), HistoricalCandle.id.desc()),
            )
            .label("rank_no"),
        )
        .where(
            HistoricalCandle.instrument_token.in_(tokens),
            HistoricalCandle.interval == interval,
            HistoricalCandle.source == "angel_one",
        )
        .subquery()
    )
    rows = db.scalars(
        select(HistoricalCandle)
        .join(ranked, HistoricalCandle.id == ranked.c.candle_id)
        .where(ranked.c.rank_no <= limit)
        .order_by(HistoricalCandle.instrument_token, HistoricalCandle.ts)
    ).all()
    result: dict[int, list[dict]] = {}
    for row in rows:
        result.setdefault(int(row.instrument_token), []).append(
            {
                "ts": row.ts,
                "open": float(row.open),
                "high": float(row.high),
                "low": float(row.low),
                "close": float(row.close),
                "volume": int(row.volume or 0),
                "source": row.source,
            }
        )
    return result


def option_greeks_quality(
    values: dict[str, Any] | None,
    *,
    collector: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, dict[str, Any]]:
    """Return a truthful per-field status for the broker's latest Greek row."""
    values = values or {}
    collector = collector or candle_collector_status()
    moment = now or _utcnow()
    stamp = values.get("ts")
    normalized = stamp
    if isinstance(stamp, datetime) and stamp.tzinfo is None:
        normalized = stamp.replace(tzinfo=timezone.utc)
    age = (
        (moment - normalized.astimezone(timezone.utc)).total_seconds()
        if isinstance(normalized, datetime)
        else None
    )
    error = collector.get("greeks_last_error")
    if age is not None and (age < -5 or age > OPTION_GREEK_MAX_AGE_SECONDS):
        shared_status = "STALE DATA"
        shared_reason = (
            "The latest saved Angel One Greek row is timestamped in the future."
            if age < -5
            else f"The latest Greek row is {int(age)}s old; freshness limit is {OPTION_GREEK_MAX_AGE_SECONDS}s."
        )
        if error:
            shared_reason += f" Latest API error: {error}"
    elif error:
        shared_status = "API ERROR"
        shared_reason = str(error)
    elif stamp is None:
        if collector.get("greeks_last_success_at") and not collector.get("greeks_contracts_fetched"):
            shared_status = "WAITING FOR DATA"
            shared_reason = "The last Angel One request succeeded but returned no matching complete contract rows."
        elif not market_is_open():
            shared_status = "WAITING FOR DATA"
            shared_reason = "Angel One option Greeks are collected during the live market session."
        else:
            shared_status = "WAITING FOR DATA"
            shared_reason = "No Angel One optionGreek response has been saved for this contract yet."
    else:
        shared_status = "CALCULATED"
        shared_reason = f"Read from Angel One optionGreek, updated {int(age or 0)}s ago."

    result: dict[str, dict[str, Any]] = {}
    for name in OPTION_GREEK_FIELDS:
        value = values.get(name)
        if shared_status == "CALCULATED" and value is None:
            field_status = "WAITING FOR DATA"
            field_reason = "The broker row did not include this value; no estimate was substituted."
        else:
            field_status = shared_status
            field_reason = shared_reason
        result[name] = {
            "status": field_status,
            "reason": field_reason,
            "last_updated": stamp,
        }
    return result


def _parse_option_greek_item(
    item: Any,
    token_by_contract: dict[tuple[Decimal, str], int],
    *,
    expected_expiry: date | None = None,
    expected_name: str = UNDERLYING,
) -> tuple[int, str, dict[str, Decimal]] | None:
    """Validate one broker row and resolve it only to a known subscribed token."""
    if not isinstance(item, dict):
        return None
    fields = {
        "impliedVolatility": "implied_volatility",
        "delta": "delta",
        "gamma": "gamma",
        "theta": "theta",
        "vega": "vega",
    }
    try:
        returned_name = item.get("name")
        if returned_name and str(returned_name).upper() != expected_name.upper():
            return None
        raw_expiry = item.get("expiry")
        returned_expiry = parse_expiry(raw_expiry)
        if raw_expiry and returned_expiry is None:
            return None
        if expected_expiry is not None and returned_expiry is not None and returned_expiry != expected_expiry:
            return None
        strike = Decimal(str(item.get("strikePrice")))
        option_type = str(item.get("optionType") or "").upper()
        if not strike.is_finite() or option_type not in {"CE", "PE"}:
            return None
        token = token_by_contract.get((strike, option_type))
        if token is None:
            return None
        parsed: dict[str, Decimal] = {}
        for source_name, metric_name in fields.items():
            value = Decimal(str(item.get(source_name)))
            if not value.is_finite():
                return None
            parsed[metric_name] = value
        if (
            parsed["implied_volatility"] < 0
            or parsed["implied_volatility"] > 1000
            or parsed["delta"] < -1
            or parsed["delta"] > 1
            or parsed["gamma"] < 0
            or parsed["vega"] < 0
        ):
            return None
    except (InvalidOperation, TypeError, ValueError):
        return None
    return token, option_type, parsed


def fetch_option_greeks(db: Session, *, expiry: date | None = None) -> dict:
    """Persist Angel One's live-expiry IV and Greeks without estimating them."""
    if not market_is_open():
        return {"fetched": 0, "skipped": "Market is closed; Angel One supplies Greeks for live contracts."}
    chosen = expiry or active_expiry(db)
    if chosen is None:
        return {"fetched": 0, "skipped": "No active option expiry."}
    with _feed_lock:
        if not _feed.running or not _feed.connected:
            return {"fetched": 0, "skipped": "Angel One market feed is not connected."}
        subscribed_tokens = {int(token) for token in _feed.tokens}
    if not subscribed_tokens:
        return {"fetched": 0, "skipped": "No option contracts are subscribed."}
    material = _session_or_raise(db)
    client = _authenticated_client(material)
    option_greek = getattr(client, "optionGreek", None)
    if not callable(option_greek):
        raise MarketDataUnavailable("The installed Angel One client does not support optionGreek.")
    try:
        response = broker_service.smartapi_call(
            "option_greek",
            lambda: option_greek({"name": UNDERLYING, "expirydate": chosen.strftime("%d%b%Y").upper()}),
            priority=4,
            dedupe_key=f"{UNDERLYING}:{chosen.isoformat()}",
        )
    except broker_service.AngelRateLimited as exc:
        raise MarketDataUnavailable(str(exc)) from exc
    if not isinstance(response, dict) or response.get("status") is not True:
        message = response.get("message") if isinstance(response, dict) else None
        raise MarketDataUnavailable(str(message or "Angel One option Greeks are unavailable.")[:300])
    rows = response.get("data")
    if not isinstance(rows, list):
        raise MarketDataUnavailable("Angel One returned an invalid option Greek payload.")

    instruments = db.scalars(
        select(Instrument).where(
            Instrument.instrument_type == "OPT",
            Instrument.name == UNDERLYING,
            Instrument.segment == OPTION_SEGMENT,
            Instrument.expiry == chosen,
            Instrument.is_active.is_(True),
            Instrument.option_type.in_(("CE", "PE")),
        )
    ).all()
    token_by_contract = {
        (Decimal(str(item.strike)), str(item.option_type).upper()): int(item.instrument_token)
        for item in instruments
        if item.strike is not None
        and item.instrument_token
        and int(item.instrument_token) in subscribed_tokens
    }
    captured_at = _utcnow()
    metrics: list[dict] = []
    accepted = 0
    rejected = 0
    for item in rows:
        parsed_item = _parse_option_greek_item(
            item,
            token_by_contract,
            expected_expiry=chosen,
            expected_name=UNDERLYING,
        )
        if parsed_item is None:
            rejected += 1
            continue
        token, option_type, parsed = parsed_item
        for name, value in parsed.items():
            metrics.append({
                "instrument_token": token,
                "interval": OPTION_GREEK_INTERVAL,
                "ts": captured_at,
                "name": name,
                "value": value,
                "params": {
                    "source": "angel_one_option_greek",
                    "expiry": chosen.isoformat(),
                    "option_type": option_type,
                },
            })
        accepted += 1

    if metrics:
        statement = pg_insert(MarketIndicator.__table__).values(metrics)
        db.execute(
            statement.on_conflict_do_nothing(
                constraint="uq_market_indicators_token_interval_ts_name"
            )
        )
        db.commit()
    return {
        "fetched": accepted,
        "rejected": rejected,
        "expiry": chosen.isoformat(),
        "captured_at": captured_at,
        "source": "angel_one_option_greek",
    }


def read_option_greeks(
    db: Session,
    instrument_tokens: list[int],
    *,
    max_age_seconds: int | None = OPTION_GREEK_MAX_AGE_SECONDS,
) -> dict[int, dict]:
    """Read persisted Angel One Greeks; by default return only fresh rows.

    Passing ``None`` is reserved for display diagnostics, which still hide old
    values while exposing their timestamp as STALE DATA.
    """
    tokens = sorted({int(token) for token in instrument_tokens if int(token) > 0})
    if not tokens:
        return {}
    now = _utcnow()
    filters = [
        MarketIndicator.instrument_token.in_(tokens),
        MarketIndicator.interval == OPTION_GREEK_INTERVAL,
        MarketIndicator.ts <= now + timedelta(seconds=5),
        MarketIndicator.name.in_(OPTION_GREEK_FIELDS),
    ]
    if max_age_seconds is not None:
        filters.append(MarketIndicator.ts >= now - timedelta(seconds=max(1, int(max_age_seconds))))
    ranked = (
        select(
            MarketIndicator.id.label("indicator_id"),
            MarketIndicator.instrument_token.label("instrument_token"),
            MarketIndicator.name.label("name"),
            func.row_number()
            .over(
                partition_by=(MarketIndicator.instrument_token, MarketIndicator.name),
                order_by=(MarketIndicator.ts.desc(), MarketIndicator.id.desc()),
            )
            .label("rank_no"),
        )
        .where(*filters)
        .subquery()
    )
    rows = db.scalars(
        select(MarketIndicator)
        .join(ranked, MarketIndicator.id == ranked.c.indicator_id)
        .where(ranked.c.rank_no == 1)
    ).all()
    result: dict[int, dict] = {}
    for row in rows:
        bucket = result.setdefault(int(row.instrument_token), {})
        bucket[row.name] = float(row.value)
        bucket["ts"] = row.ts
        bucket["expiry"] = (row.params or {}).get("expiry")
    return result


def sync_option_greeks(db: Session) -> dict:
    """Refresh subscribed contract Greeks at most once per minute in-session."""
    global _option_greek_last_sync_monotonic
    if not market_is_open():
        with _history_collector_lock:
            _history_collector_state["greeks_last_skip_reason"] = "Market is closed; Greeks refresh during the live session."
        return {"fetched": 0, "skipped": "Market is closed."}
    with _feed_lock:
        if not _feed.running or not _feed.connected:
            with _history_collector_lock:
                _history_collector_state["greeks_last_skip_reason"] = _feed.error or "Angel One market feed is not connected."
            return {"fetched": 0, "skipped": "Angel One market feed is not connected."}
    with _option_greek_sync_lock:
        now = time.monotonic()
        elapsed = now - _option_greek_last_sync_monotonic
        if _option_greek_last_sync_monotonic and elapsed < OPTION_GREEK_SYNC_INTERVAL_SECONDS:
            return {
                "fetched": 0,
                "skipped": "Refresh interval has not elapsed.",
                "retry_after_seconds": round(OPTION_GREEK_SYNC_INTERVAL_SECONDS - elapsed),
            }
        _option_greek_last_sync_monotonic = now
    attempted_at = _utcnow()
    with _history_collector_lock:
        _history_collector_state.update(
            greeks_last_attempt_at=attempted_at,
            greeks_last_skip_reason=None,
        )
    result = fetch_option_greeks(db)
    result["last_success_at"] = _utcnow()
    with _history_collector_lock:
        _history_collector_state.update(
            greeks_last_success_at=result["last_success_at"],
            greeks_last_error=None,
            greeks_contracts_fetched=result.get("fetched", 0),
            greeks_response_rejected=result.get("rejected", 0),
            greeks_last_skip_reason=None,
        )
    return result


def sync_option_chain_snapshot(db: Session) -> dict:
    """Persist a genuine, bounded Angel One chain capture during market hours."""
    global _option_chain_last_sync_monotonic
    if not market_is_open():
        return {"captured": False, "skipped": "Market is closed."}
    with _option_chain_sync_lock:
        now = time.monotonic()
        elapsed = now - _option_chain_last_sync_monotonic
        if _option_chain_last_sync_monotonic and elapsed < OPTION_CHAIN_SYNC_INTERVAL_SECONDS:
            return {
                "captured": False,
                "skipped": "Refresh interval has not elapsed.",
                "retry_after_seconds": round(OPTION_CHAIN_SYNC_INTERVAL_SECONDS - elapsed),
            }
        _option_chain_last_sync_monotonic = now

    result = fetch_option_chain(db, persist=True)
    captured_at = result.get("captured_at") or _utcnow()
    with _history_collector_lock:
        _history_collector_state.update(
            option_chain_last_success_at=captured_at,
            option_chain_last_error=None,
            option_chain_strikes_fetched=len(result.get("rows") or []),
        )
    return {"captured": True, **result}


def _reference_spot(db: Session) -> Decimal | None:
    """Latest usable NIFTY spot: the feed, then today's tick, then today's candle."""
    with _feed_lock:
        feed_spot = _feed.last_price
    if feed_spot:
        return Decimal(str(feed_spot))
    today = datetime.now(ZoneInfo(settings.timezone)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    tick = db.scalar(
        select(LiveTick.ltp)
        .where(LiveTick.instrument_token == int(INDEX_TOKEN), LiveTick.ts >= today)
        .order_by(LiveTick.ts.desc(), LiveTick.id.desc())
        .limit(1)
    )
    if tick is not None:
        return Decimal(str(tick))
    close = db.scalar(
        select(HistoricalCandle.close)
        .where(
            HistoricalCandle.instrument_token == int(INDEX_TOKEN),
            HistoricalCandle.interval == "FIVE_MINUTE",
            HistoricalCandle.source == "angel_one",
            HistoricalCandle.ts >= today,
        )
        .order_by(HistoricalCandle.ts.desc())
        .limit(1)
    )
    return Decimal(str(close)) if close is not None else None


def _nearest_option_tokens(
    db: Session,
    expiry: date,
    price: Decimal,
    *,
    subscribed: set[int] | None = None,
) -> list[int]:
    """Nearest CE and PE contracts around the spot, one list per side."""
    query = select(Instrument).where(
        Instrument.instrument_type == "OPT",
        Instrument.name == UNDERLYING,
        Instrument.segment == OPTION_SEGMENT,
        Instrument.option_type.in_(("CE", "PE")),
        Instrument.expiry == expiry,
        Instrument.is_active.is_(True),
    )
    if subscribed is not None:
        query = query.where(Instrument.instrument_token.in_(subscribed))
    rows = db.scalars(query).all()
    result: list[int] = []
    for option_type in ("CE", "PE"):
        nearest = sorted(
            (row for row in rows if row.option_type == option_type),
            key=lambda row: (
                abs(Decimal(str(row.strike or 0)) - price),
                int(row.instrument_token),
            ),
        )[:OPTION_CANDLE_HISTORY_LIMIT]
        result.extend(int(row.instrument_token) for row in nearest)
    return result


def entry_required_tokens(db: Session, *, spot: Decimal | None = None) -> list[int]:
    """The exact contracts an entry needs.

    One index token plus the 21 nearest CE and 21 nearest PE contracts around
    the spot, so 43 tokens when 21 contracts exist on each side. This is the
    mandatory entry set; the wider monitored set can contain many more
    contracts collected earlier as the spot moved.
    """
    expiry = active_expiry(db)
    if expiry is None:
        return []
    price = spot if spot is not None else _reference_spot(db)
    if price is None:
        return []
    return [int(INDEX_TOKEN), *_nearest_option_tokens(db, expiry, price)]


def _decision_history_tokens(db: Session) -> list[int]:
    with _feed_lock:
        if not _feed.running or not _feed.connected:
            return []
        subscribed = {int(token) for token in _feed.tokens}
        feed_spot = _feed.last_price
    expiry = active_expiry(db)
    if expiry is None:
        return []
    spot = feed_spot
    if spot is None:
        tick = db.scalar(
            select(LiveTick)
            .where(LiveTick.instrument_token == int(INDEX_TOKEN))
            .order_by(LiveTick.ts.desc(), LiveTick.id.desc())
            .limit(1)
        )
        spot = float(tick.ltp) if tick is not None else None
    if spot is None:
        return []

    price = Decimal(str(spot))
    return list(
        dict.fromkeys([int(INDEX_TOKEN), *_nearest_option_tokens(db, expiry, price, subscribed=subscribed)])
    )


def _record_candle_skip(reason: str) -> dict:
    with _history_collector_lock:
        _history_collector_state.update(
            last_cycle_at=_utcnow(),
            last_skip_reason=reason,
        )
    return {"fetched": 0, "skipped": reason}


def _staleness_order(
    stale_tokens: list[int],
    latest_by_token: dict[int, datetime],
    failure_counts: dict[str, Any] | None = None,
) -> list[int]:
    """Order stale contracts so the furthest behind are fetched first.

    A contract that failed three or more times in a row drops behind recoverable
    contracts, so one dead token cannot hold a batch slot every cycle.
    """
    failures = failure_counts or {}
    epoch = datetime.min.replace(tzinfo=ZoneInfo(settings.timezone))

    def key(token: int) -> tuple[int, datetime, int]:
        record = failures.get(str(token))
        if isinstance(record, dict):
            count = int(record.get("count") or 0)
        else:
            count = int(record or 0) if record else 0
        return (min(count, 3), latest_by_token.get(int(token)) or epoch, int(token))

    return sorted((int(token) for token in stale_tokens), key=key)


def _interleave_option_sides(
    tokens: list[int], side_by_token: dict[int, str]
) -> list[int]:
    """Alternate CE and PE so neither side can take every rotating slot."""
    ce = [token for token in tokens if side_by_token.get(int(token)) == "CE"]
    pe = [token for token in tokens if side_by_token.get(int(token)) == "PE"]
    other = [token for token in tokens if int(token) not in side_by_token]
    mixed: list[int] = []
    for index in range(max(len(ce), len(pe))):
        if index < len(ce):
            mixed.append(ce[index])
        if index < len(pe):
            mixed.append(pe[index])
    mixed.extend(other)
    return mixed


def _fair_candle_batch(
    token_order: list[int],
    stale_tokens: list[int],
    *,
    batch_size: int,
    option_cursor: int = 0,
    priority_tokens: list[int] | tuple[int, ...] = (),
) -> tuple[list[int], int]:
    """Choose a bounded batch without allowing failing options to starve peers.

    A stale NIFTY index series keeps first priority. Contracts under active
    evaluation are served next. The remaining option tokens rotate across stale
    contracts, including tokens whose last request failed.
    """
    ordered = list(dict.fromkeys(int(token) for token in token_order))
    stale = {int(token) for token in stale_tokens}
    if not stale:
        return [], max(0, int(option_cursor))

    limit = max(1, min(int(batch_size), 12))
    index_token = int(INDEX_TOKEN)
    index_due = index_token in stale
    options = [token for token in ordered if token != index_token]
    batch = [index_token] if index_due else []
    available = max(0, limit - len(batch))
    if not options or available == 0:
        return batch, max(0, int(option_cursor))

    # Actively evaluated contracts (the current candidate shortlist) are served
    # before the rotating batch so their candles are never starved.
    selected: list[int] = []
    for token in priority_tokens:
        candidate = int(token)
        if (
            len(selected) < available
            and candidate in stale
            and candidate in options
            and candidate not in selected
        ):
            selected.append(candidate)

    position = int(option_cursor) % len(options)
    inspected = 0
    while inspected < len(options) and len(selected) < available:
        token = options[position]
        if token in stale and token not in selected:
            selected.append(token)
        position = (position + 1) % len(options)
        inspected += 1
    batch.extend(selected)
    return batch, position


def _sync_token_set(tokens: list[int], priority: list[int]) -> list[int]:
    """Keep evaluated contracts in the candle set after a feed restart.

    A restart can narrow the subscription window and silently drop a contract
    the agent still evaluates. Such a contract stays in the sync set so its
    history does not stop mid-session. The index token appears once, first.
    """
    ordered = list(dict.fromkeys(int(token) for token in [*tokens, *priority]))
    index_token = int(INDEX_TOKEN)
    if index_token in ordered:
        ordered.remove(index_token)
        ordered.insert(0, index_token)
    return ordered


def sync_decision_candles(db: Session, *, batch_size: int = OPTION_CANDLE_SYNC_BATCH_SIZE) -> dict:
    """Fetch a bounded batch of genuine, completed NIFTY and option candles."""
    if not market_is_open():
        return _record_candle_skip("Market is closed; historical candle sync is session-only.")
    # Never fire a historical request while the endpoint is in its rate-limit
    # brake. The limiter would block this thread and the refusal would extend
    # the brake again, which is how the old collector kept itself throttled.
    cooldown = broker_service.endpoint_cooldown_seconds("historical")
    if cooldown > 1:
        reason = (
            f"Angel One historical endpoint is cooling down; next request in "
            f"{int(cooldown + 0.999)}s. No request was sent."
        )
        with _history_collector_lock:
            _history_collector_state.update(
                last_cycle_error=reason,
                last_error=reason,
                last_skip_reason=reason,
                last_cycle_at=_utcnow(),
                history_cooldown_seconds=round(cooldown, 1),
                running=True,
            )
        return {"fetched": 0, "skipped": reason}
    with _feed_lock:
        if not _feed.running or not _feed.connected:
            reason = _feed.error or "Angel One market feed is not connected."
            return _record_candle_skip(reason)
    target = _last_completed_candle_start("FIVE_MINUTE")
    current_bucket = _current_candle_start("FIVE_MINUTE")
    if target is None or current_bucket is None:
        return _record_candle_skip("Waiting for the first completed 5-minute market candle.")

    tokens = _decision_history_tokens(db)
    if not tokens:
        return _record_candle_skip("No subscribed NIFTY option contracts are available.")
    priority = priority_candle_tokens()
    tokens = _sync_token_set(tokens, priority)
    latest_rows = db.execute(
        select(HistoricalCandle.instrument_token, func.max(HistoricalCandle.ts))
        .where(
            HistoricalCandle.instrument_token.in_(tokens),
            HistoricalCandle.interval == "FIVE_MINUTE",
            HistoricalCandle.source == "angel_one",
        )
        .group_by(HistoricalCandle.instrument_token)
    ).all()
    latest_by_token = {
        int(token): stamp.astimezone(ZoneInfo(settings.timezone)) if stamp.tzinfo else stamp.replace(tzinfo=ZoneInfo(settings.timezone))
        for token, stamp in latest_rows
        if stamp is not None
    }
    stale = [
        token for token in tokens
        if latest_by_token.get(token) != target
    ]
    # Always service a stale index first, then the contracts under evaluation,
    # then the stalest contracts. A repeated failure is demoted so one dead
    # token cannot hold a batch slot every cycle.
    with _history_collector_lock:
        failures_before = dict(_history_collector_state.get("last_failures_by_token") or {})
    ordered_stale = _staleness_order(stale, latest_by_token, failures_before)
    side_rows = db.execute(
        select(Instrument.instrument_token, Instrument.option_type).where(
            Instrument.instrument_token.in_(stale)
        )
    ).all()
    side_by_token = {int(token): str(side or "") for token, side in side_rows}
    rotation = _interleave_option_sides(ordered_stale, side_by_token)
    batch_tokens = list(dict.fromkeys([int(INDEX_TOKEN), *priority, *rotation]))
    batch, next_cursor = _fair_candle_batch(
        batch_tokens,
        stale,
        batch_size=batch_size,
        priority_tokens=priority,
    )
    with _history_collector_lock:
        _history_collector_state["option_batch_cursor"] = next_cursor
    accepted = 0
    api_response_ms = 0.0
    persistence_ms = 0.0
    errors: list[str] = []
    failed_tokens: dict[str, dict[str, Any]] = {}
    successful_tokens: list[str] = []
    attempted_tokens: list[int] = []
    attempted_at = _utcnow()
    for token in batch:
        attempted_tokens.append(token)
        try:
            latest_for_token = latest_by_token.get(token)
            fetch_days = 5 if latest_for_token is None else 1
            result = fetch_candles(
                db,
                interval="FIVE_MINUTE",
                days=fetch_days,
                symbol_token=token,
                from_timestamp=(
                    latest_for_token + timedelta(minutes=CANDLE_INTERVAL_MINUTES["FIVE_MINUTE"])
                    if latest_for_token is not None else None
                ),
            )
            accepted += int(result.get("accepted_this_fetch") or 0)
            api_response_ms += float(result.get("api_response_ms") or 0)
            persistence_ms += float(result.get("persistence_ms") or 0)
            returned = result.get("candles") or []
            latest = returned[-1].get("ts") if returned else None
            if isinstance(latest, str):
                latest = datetime.fromisoformat(latest.replace("Z", "+00:00"))
            if isinstance(latest, datetime):
                if latest.tzinfo is None:
                    latest = latest.replace(tzinfo=ZoneInfo(settings.timezone))
                latest_utc = latest.astimezone(timezone.utc)
                target_utc = target.astimezone(timezone.utc) if target.tzinfo else target.replace(tzinfo=ZoneInfo(settings.timezone)).astimezone(timezone.utc)
            else:
                latest_utc = None
                target_utc = target.astimezone(timezone.utc) if target.tzinfo else target.replace(tzinfo=ZoneInfo(settings.timezone)).astimezone(timezone.utc)
            if latest_utc != target_utc:
                raise MarketDataUnavailable(
                    "Historical response did not contain the latest completed 5-minute candle."
                )
            successful_tokens.append(str(token))
        except Exception as exc:  # noqa: BLE001 - collector status reports missing data; it never fabricates it
            detail = _safe_error_detail(exc)
            errors.append(f"{token}: {detail}")
            failed_tokens[str(token)] = {"at": attempted_at, "error": detail}
            logger.warning("Angel One 5-minute candle sync failed for token %s (%s).", token, detail)
            if "RATE_LIMITED" in detail.upper():
                # Stop after the first throttle response; the shared limiter has
                # recorded the cooldown. The next cycle will skip history until
                # that cooldown ends instead of hammering the endpoint.
                with _history_collector_lock:
                    _history_collector_state["last_batch_aborted_reason"] = (
                        f"Batch stopped at token {token}: Angel One rate limit. "
                        "Remaining contracts stay pending."
                    )
                break
    with _history_collector_lock:
        errors_by_token = dict(_history_collector_state.get("last_errors_by_token") or {})
        successes_by_token = dict(_history_collector_state.get("last_successes_by_token") or {})
        attempts_by_token = dict(_history_collector_state.get("last_attempts_by_token") or {})
        for token in attempted_tokens:
            attempts_by_token[str(token)] = attempted_at
        failures_by_token = dict(_history_collector_state.get("last_failures_by_token") or {})
        for token in successful_tokens:
            errors_by_token.pop(token, None)
            successes_by_token[token] = attempted_at
            failures_by_token.pop(token, None)
        errors_by_token.update(failed_tokens)
        for token, info in failed_tokens.items():
            previous = failures_by_token.get(token)
            count = int(previous.get("count") or 0) if isinstance(previous, dict) else 0
            failures_by_token[token] = {**info, "count": count + 1}
        last_success_at = attempted_at if successful_tokens else _history_collector_state.get("last_success_at")
        _history_collector_state.update(
            running=True,
            last_cycle_at=attempted_at,
            last_attempt_at=attempted_at,
            last_success_at=last_success_at,
            last_candles_fetched=accepted,
            last_api_response_ms=round(api_response_ms / max(1, len(attempted_tokens)), 1),
            last_persistence_ms=round(persistence_ms / max(1, len(attempted_tokens)), 1),
            last_error="; ".join(errors)[:600] if errors else None,
            last_errors_by_token=errors_by_token,
            last_successes_by_token=successes_by_token,
            last_attempts_by_token=attempts_by_token,
            last_failures_by_token=failures_by_token,
            last_skip_reason=None,
            last_cycle_error=None,
        )
    pending = max(0, len(stale) - len(attempted_tokens)) + len(failed_tokens)
    with _history_collector_lock:
        _history_collector_state.update(
            pending_contracts=pending,
            source="Angel One historical OHLCV",
        )
    return {
        "fetched": accepted,
        "attempted": len(attempted_tokens),
        "pending": pending,
        "errors": errors,
        "api_response_ms": round(api_response_ms / max(1, len(attempted_tokens)), 1),
        "persistence_ms": round(persistence_ms / max(1, len(attempted_tokens)), 1),
        "api_response_total_ms": round(api_response_ms, 1),
        "persistence_total_ms": round(persistence_ms, 1),
    }


def candle_collector_status() -> dict:
    with _history_collector_lock:
        snapshot = dict(_history_collector_state)
    api_status = broker_service.smartapi_rate_status()
    endpoints = api_status.get("endpoints", {}) or {}
    snapshot["smartapi"] = api_status
    snapshot["requests_per_minute"] = sum(
        item.get("requests_per_minute", 0) for item in endpoints.values()
    )
    snapshot["rate_limit_errors"] = sum(
        item.get("rate_limit_errors", 0) for item in endpoints.values()
    )
    snapshot["history_requests_per_minute"] = int(
        (endpoints.get("historical") or {}).get("requests_per_minute") or 0
    )
    snapshot["quote_requests_per_minute"] = int(
        (endpoints.get("quote") or {}).get("requests_per_minute") or 0
    )
    snapshot["greeks_requests_per_minute"] = int(
        (endpoints.get("option_greek") or {}).get("requests_per_minute") or 0
    )
    history = endpoints.get("historical") or {}
    quote = endpoints.get("quote") or {}
    snapshot["history_api_status"] = history.get("status")
    snapshot["history_api_last_success_at"] = history.get("last_success_at")
    snapshot["quote_api_last_success_at"] = quote.get("last_success_at")
    snapshot["next_retry_at"] = history.get("next_retry_at")
    snapshot["history_cooldown_seconds"] = broker_service.endpoint_cooldown_seconds("historical")
    snapshot["history_suppressed_seconds"] = float(
        history.get("suppressed_seconds") or 0.0
    )
    snapshot["api_status_reason"] = history.get("status_reason")
    snapshot["quote_status"] = quote.get("status")

    reasons: list[str] = []
    if not snapshot.get("running"):
        reasons.append("Collector thread is not running.")
    if history.get("status") == "RATE LIMITED":
        retry = history.get("next_retry_at") or "the next allowed attempt"
        if float(history.get("suppressed_seconds") or 0.0) > 0:
            reasons.append(
                "Angel One refused the historical endpoint three times; all history "
                f"requests are suspended until {retry}. Quotes continue normally."
            )
        else:
            reasons.append(f"Angel One historical requests are rate limited until {retry}.")
    if snapshot.get("pending_contracts"):
        reasons.append(f"{int(snapshot['pending_contracts'])} contract series are behind the latest completed bar.")
    if snapshot.get("last_batch_aborted_reason"):
        reasons.append(str(snapshot["last_batch_aborted_reason"]))
    elif snapshot.get("last_cycle_error"):
        reasons.append(str(snapshot["last_cycle_error"]))
    if quote.get("status") == "RATE LIMITED":
        reasons.append("Option quote requests are also rate limited; freshness may drop.")
    snapshot["degraded_reason"] = " ".join(dict.fromkeys(reasons)) or None
    snapshot["degraded"] = bool(
        snapshot["degraded_reason"]
        or history.get("status") in {"RATE LIMITED", "FAILED"}
        or snapshot.get("last_error")
    )
    snapshot["collector_status"] = "DEGRADED" if snapshot["degraded"] else "HEALTHY"
    return snapshot


def _candle_collector_loop() -> None:
    while not _history_collector_stop.is_set():
        if market_is_open():
            cycle_at = _utcnow()
            with _history_collector_lock:
                _history_collector_state.update(running=True, last_cycle_at=cycle_at)

            # Use a separate database session for each source. A failed candle
            # transaction must not poison a later quote or Greek transaction.
            try:
                with SessionLocal() as db:
                    sync_decision_candles(db)
            except Exception as exc:  # noqa: BLE001 - data collection cannot terminate the API
                detail = _safe_error_detail(exc)
                logger.warning("Decision candle collection failed (%s).", detail)
                with _history_collector_lock:
                    _history_collector_state.update(
                        last_error=detail,
                        last_cycle_error=detail,
                        last_skip_reason=None,
                    )

            try:
                with SessionLocal() as db:
                    sync_option_greeks(db)
            except Exception as exc:  # noqa: BLE001 - optional Greeks must not stop other collection
                detail = _safe_error_detail(exc)
                logger.warning("Angel One option Greek sync failed (%s).", detail)
                with _history_collector_lock:
                    _history_collector_state.update(
                        greeks_last_error=detail,
                        greeks_last_attempt_at=_utcnow(),
                        greeks_last_skip_reason=None,
                    )

            try:
                with SessionLocal() as db:
                    sync_option_chain_snapshot(db)
            except Exception as exc:  # noqa: BLE001 - quote capture must not stop the worker
                detail = _safe_error_detail(exc)
                logger.warning("Angel One option-chain capture failed (%s).", detail)
                with _history_collector_lock:
                    _history_collector_state.update(option_chain_last_error=detail)
            wait = OPTION_CANDLE_SYNC_INTERVAL_SECONDS
        else:
            wait = 60
        _history_collector_stop.wait(wait)


def start_candle_collector() -> bool:
    """Start the single bounded history collector alongside existing workers."""
    global _history_collector_thread, _history_collector_guard_db
    with _history_collector_lock:
        if _history_collector_thread is not None and _history_collector_thread.is_alive():
            return False
        # Keep a dedicated connection bound to this session-level advisory
        # lock. Committing a Session can return its connection to the pool and
        # silently release ownership to another worker.
        guard_db = engine.connect()
        try:
            if guard_db.dialect.name == "postgresql":
                acquired = guard_db.execute(
                    text("SELECT pg_try_advisory_lock(:lock_key)"),
                    {"lock_key": _HISTORY_COLLECTOR_ADVISORY_KEY},
                ).scalar()
                if not acquired:
                    guard_db.close()
                    logger.info("Decision candle collector already owns a PostgreSQL worker lease.")
                    return False
            _history_collector_guard_db = guard_db
        except Exception:
            guard_db.close()
            logger.exception("Could not acquire the decision candle collector database lease.")
            return False
        _history_collector_stop.clear()
        _history_collector_state["running"] = True
        _history_collector_thread = threading.Thread(
            target=_candle_collector_loop,
            name="karna-option-candle-history",
            daemon=True,
        )
        try:
            _history_collector_thread.start()
        except Exception:
            _history_collector_thread = None
            _history_collector_guard_db = None
            if guard_db.dialect.name == "postgresql":
                try:
                    guard_db.execute(
                        text("SELECT pg_advisory_unlock(:lock_key)"),
                        {"lock_key": _HISTORY_COLLECTOR_ADVISORY_KEY},
                    )
                except Exception:
                    logger.warning("Could not release collector lease after thread startup failure.")
            guard_db.close()
            _history_collector_state["running"] = False
            raise
    logger.info("Decision candle collector started (batch %s every %ss).", OPTION_CANDLE_SYNC_BATCH_SIZE, OPTION_CANDLE_SYNC_INTERVAL_SECONDS)
    return True


def stop_candle_collector() -> None:
    global _history_collector_thread, _history_collector_guard_db
    _history_collector_stop.set()
    thread = _history_collector_thread
    if thread is not None and thread.is_alive():
        thread.join(timeout=15.0)
    if thread is not None and thread.is_alive():
        logger.warning("Decision candle collector did not stop before the shutdown timeout.")
        return
    _history_collector_thread = None
    guard_db = _history_collector_guard_db
    _history_collector_guard_db = None
    if guard_db is not None:
        try:
            if guard_db.dialect.name == "postgresql":
                guard_db.execute(
                    text("SELECT pg_advisory_unlock(:lock_key)"),
                    {"lock_key": _HISTORY_COLLECTOR_ADVISORY_KEY},
                )
        except Exception:
            logger.warning("Could not explicitly release collector lease; closing its DB session.")
        finally:
            guard_db.close()
    with _history_collector_lock:
        _history_collector_state["running"] = False


def list_candle_option_contracts(db: Session, *, interval: str) -> list[dict]:
    """Return synced NIFTY option contracts that have stored candles."""
    if interval not in CANDLE_INTERVALS:
        raise MarketDataUnavailable(f"Unsupported candle interval {interval!r}.")
    rows = db.execute(
        select(
            Instrument.instrument_token,
            Instrument.symbol,
            Instrument.expiry,
            Instrument.strike,
            Instrument.option_type,
            Instrument.lot_size,
            func.count(HistoricalCandle.id),
            func.min(HistoricalCandle.ts),
            func.max(HistoricalCandle.ts),
        )
        .join(HistoricalCandle, HistoricalCandle.instrument_token == Instrument.instrument_token)
        .where(
            Instrument.instrument_type == "OPT",
            Instrument.name == UNDERLYING,
            HistoricalCandle.interval == interval,
        )
        .group_by(
            Instrument.instrument_token,
            Instrument.symbol,
            Instrument.expiry,
            Instrument.strike,
            Instrument.option_type,
            Instrument.lot_size,
        )
        .order_by(Instrument.expiry.desc(), Instrument.strike, Instrument.option_type)
    ).all()
    return [
        {
            "instrument_token": int(row[0]),
            "symbol": row[1],
            "expiry": row[2].isoformat() if row[2] else None,
            "strike": float(row[3]) if row[3] is not None else None,
            "option_type": row[4],
            "lot_size": row[5],
            "candles": int(row[6]),
            "first_candle": row[7],
            "last_candle": row[8],
        }
        for row in rows
    ]


# --------------------------------------------------------------------------
# Live feed
# --------------------------------------------------------------------------


@dataclass
class _Feed:
    thread: threading.Thread | None = None
    socket: Any | None = None
    running: bool = False
    connected: bool = False
    error: str | None = None
    started_at: datetime | None = None
    last_tick_at: datetime | None = None
    last_price: float | None = None
    ticks: int = 0
    tokens: list[int] = field(default_factory=list)
    expiry: date | None = None
    rejected_post_close: int = 0
    last_rejected_at: datetime | None = None


_feed = _Feed()
_feed_lock = threading.Lock()
_history_collector_lock = threading.Lock()
_history_collector_stop = threading.Event()
_history_collector_thread: threading.Thread | None = None
_history_collector_guard_db: Connection | None = None
_HISTORY_COLLECTOR_ADVISORY_KEY = 742176221
_history_collector_state: dict[str, Any] = {
    "running": False,
    "last_cycle_at": None,
    "last_attempt_at": None,
    "last_success_at": None,
    "last_candles_fetched": 0,
    "last_error": None,
    "last_cycle_error": None,
    "last_errors_by_token": {},
    "last_successes_by_token": {},
    "last_attempts_by_token": {},
    "option_batch_cursor": 0,
    "last_skip_reason": None,
    "pending_contracts": 0,
    "greeks_last_attempt_at": None,
    "greeks_last_success_at": None,
    "greeks_last_error": None,
    "greeks_last_skip_reason": None,
    "greeks_contracts_fetched": 0,
    "greeks_response_rejected": 0,
    "option_chain_last_success_at": None,
    "option_chain_last_error": None,
    "option_chain_strikes_fetched": 0,
}

# Auto-start bookkeeping. A failed attempt (socket error, no feed token) must
# not be retried on every scheduler tick, so attempts are spaced out.
_autostart_lock = threading.Lock()
_autostart_last_attempt: float = 0.0
AUTOSTART_COOLDOWN_SECONDS = 300


def _feed_thread(db_url: str) -> None:  # pragma: no cover - requires a live socket
    """Connect the SmartAPI v2 socket and persist ticks until stopped."""
    from SmartApi import smartWebSocketV2 as ws_module

    ws_module.logger.disabled = True
    try:
        from SmartApi.smartWebSocketV2 import SmartWebSocketV2
    except Exception as exc:  # noqa: BLE001
        _fail_feed(f"Streaming SDK unavailable ({type(exc).__name__}).")
        return

    try:
        with SessionLocal() as db:
            material = broker_service.session_material(db)
        if material is None or not material.get("feed_token"):
            _fail_feed("A verified session with a feed token is required.")
            return
    except Exception as exc:  # noqa: BLE001
        _fail_feed(f"Could not read broker session ({type(exc).__name__}).")
        return

    with _feed_lock:
        tokens = list(_feed.tokens)
        _feed.connected = False

    token_strings = [str(token) for token in tokens]
    option_tokens = [str(token) for token in tokens if str(token) != INDEX_TOKEN]

    class _Handler(SmartWebSocketV2):
        def on_open(self, wsapp):
            with _feed_lock:
                _feed.connected = True
                _feed.error = None
            subscriptions = [{"exchangeType": 1, "tokens": [INDEX_TOKEN]}]
            if option_tokens:
                subscriptions.append({"exchangeType": 2, "tokens": option_tokens})
            try:
                self.subscribe("karna-nifty", SmartWebSocketV2.SNAP_QUOTE, subscriptions)
            except Exception as exc:  # noqa: BLE001
                _fail_feed(f"Subscription failed ({type(exc).__name__}).")

        def on_data(self, wsapp, message):
            if not isinstance(message, dict):
                return
            self._record(message, token_strings)

        def _record(self, message, token_strings):
            token = str(message.get("token"))
            if token not in token_strings:
                return
            if message.get("last_traded_price") in (None, ""):
                return
            received = _utcnow()
            # Post-close and holiday broadcasts are not live trading data. They
            # are dropped before any write, so a frozen price repeat cannot move
            # a stop or pad the tick store.
            if not market_calendar.accepts_market_data(received):
                with _feed_lock:
                    _feed.rejected_post_close += 1
                    _feed.last_rejected_at = received
                return
            try:
                with SessionLocal() as session:
                    row = store_live_tick(
                        session, message, token=int(token), received_at=received
                    )
                    if row is None:
                        return
                    session.commit()
                    price = row.ltp
            except Exception:  # noqa: BLE001 - a tick write must not kill the feed
                logger.debug("Dropped a live tick that could not be persisted.")
                return
            with _feed_lock:
                _feed.last_tick_at = _utcnow()
                _feed.ticks += 1
                if token == INDEX_TOKEN:
                    _feed.last_price = float(price)

        def on_error(self, *args):
            _fail_feed("Angel One streaming socket reported an error.")

        def on_close(self, *args):
            with _feed_lock:
                if _feed.running:
                    _feed.connected = False
                    if not _feed.error:
                        _feed.error = "Streaming socket closed."

    try:
        socket = _Handler(
            material["jwt"],
            material["api_key"],
            material["client_id"],
            material["feed_token"],
        )
        with _feed_lock:
            _feed.socket = socket
        socket.connect()
    except Exception as exc:  # noqa: BLE001
        _fail_feed(f"Streaming connection failed ({type(exc).__name__}).")


def _best_book_price(message: dict, *, side_flag: int) -> Decimal | None:
    """Read the best bid (flag 1) or ask (flag 0) from SNAP_QUOTE depth.

    SmartWebSocketV2 exposes the five levels as integer paise. The SDK can
    place levels under the opposite-named list, so use each level's documented
    side flag instead of relying on the list name.
    """
    prices: list[Decimal] = []
    for key in ("best_5_buy_data", "best_5_sell_data"):
        levels = message.get(key)
        if not isinstance(levels, list):
            continue
        for level in levels:
            if not isinstance(level, dict):
                continue
            try:
                if int(level.get("flag")) != side_flag:
                    continue
                raw_price = Decimal(str(level.get("price") or 0))
            except (InvalidOperation, TypeError, ValueError):
                continue
            price = raw_price / Decimal("100")
            if price > 0:
                prices.append(price)
    if not prices:
        return None
    return max(prices) if side_flag == 1 else min(prices)


def _bounded_book_raw(message: dict) -> dict:
    """Small, secret-free copy of the depth levels used to judge a tick."""
    book: dict[str, list[dict[str, Any]]] = {}
    for key in ("best_5_buy_data", "best_5_sell_data"):
        levels = message.get(key)
        if not isinstance(levels, list):
            continue
        rows: list[dict[str, Any]] = []
        for level in levels[:5]:
            if not isinstance(level, dict):
                continue
            rows.append({name: level.get(name) for name in ("flag", "price", "quantity")})
        book[key] = rows
    return book


QUOTE_DIAGNOSTIC_INTERVAL_SECONDS = 60
_diagnostic_lock = threading.Lock()
_diagnostic_last: dict[int, float] = {}


def should_capture_quote_diagnostic(
    token: int, *, reject: str | None, now: float | None = None
) -> bool:
    """Sample one option tick per minute; always keep a rejected book."""
    if reject:
        return True
    moment = time.monotonic() if now is None else now
    with _diagnostic_lock:
        last = _diagnostic_last.get(int(token))
        if last is not None and moment - last < QUOTE_DIAGNOSTIC_INTERVAL_SECONDS:
            return False
        _diagnostic_last[int(token)] = moment
    return True


def _tick_diagnostic(
    message: dict,
    *,
    bid: Decimal | None,
    ask: Decimal | None,
    reject: str | None,
    source_ts: datetime,
    received_ts: datetime,
) -> dict:
    """Bounded copy of the depth message so source and parse can be compared."""
    return {
        "source_ts": source_ts.isoformat(),
        "received_ts": received_ts.isoformat(),
        "parsed": {
            "bid": str(bid) if bid is not None else None,
            "ask": str(ask) if ask is not None else None,
        },
        "reject": reject,
        "depth": _bounded_book_raw(message),
    }


def _book_from_message(message: dict) -> tuple[Decimal | None, Decimal | None, str | None]:
    """Return a usable (bid, ask) or reject the book with a reason.

    Crossed depth is never reversed into a tradeable quote. A crossed, locked,
    one-sided, zero or malformed book is rejected, so no simulated fill can use
    an impossible price.
    """
    bid = _best_book_price(message, side_flag=1)
    ask = _best_book_price(message, side_flag=0)
    if bid is None and ask is None:
        return None, None, "no_depth"
    if bid is None or ask is None:
        return None, None, "one_sided_book"
    if bid <= 0 or ask <= 0:
        return None, None, "invalid_price"
    if ask <= bid:
        return None, None, "crossed_bid_ask"
    return bid, ask, None


def tick_exchange_moment(message: dict, *, now: datetime | None = None) -> datetime:
    """The exchange time of a tick, falling back to the given moment."""
    stamp = message.get("exchange_timestamp")
    if isinstance(stamp, (int, float)) and stamp > 0:
        return datetime.fromtimestamp(stamp / 1000, tz=timezone.utc)
    return now or _utcnow()


def _tick_int(value: Any) -> int | None:
    if value in (None, ""):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def build_live_tick(
    message: dict,
    *,
    token: int,
    received_at: datetime,
    inserted_at: datetime,
) -> LiveTick:
    """Build one tick row with separate exchange, receipt and insert times."""
    price = Decimal(str(message.get("last_traded_price"))) / Decimal(100)
    exchange = tick_exchange_moment(message, now=received_at)
    # SmartAPI SNAP_QUOTE flags: 1 = buy/bid, 0 = sell/ask.
    bid, ask, reject = _book_from_message(message)
    raw = None
    if int(token) != int(INDEX_TOKEN) and should_capture_quote_diagnostic(
        int(token), reject=reject
    ):
        # Option ticks keep a bounded depth sample so the source payload can be
        # compared with the parsed book. Rejections are always kept; a valid
        # book is sampled once per minute per contract.
        raw = _tick_diagnostic(
            message,
            bid=bid,
            ask=ask,
            reject=reject,
            source_ts=exchange,
            received_ts=received_at,
        )
    return LiveTick(
        instrument_token=int(token),
        ts=exchange,
        exchange_timestamp=exchange,
        received_at=received_at,
        inserted_at=inserted_at,
        ltp=price,
        volume=_tick_int(message.get("volume_trade_for_the_day")),
        open_interest=_tick_int(message.get("open_interest")),
        bid=bid,
        ask=ask,
        raw=raw,
    )


def store_live_tick(
    session: Session,
    message: dict,
    *,
    token: int,
    received_at: datetime | None = None,
    inserted_at: datetime | None = None,
) -> LiveTick | None:
    """Add a tick row only inside the market-data window.

    Returns ``None`` for a post-close, holiday or malformed message. The caller
    commits; a delayed database insert keeps its own ``inserted_at`` value so a
    late write can be told apart from a late message.
    """
    received = received_at or _utcnow()
    if not market_calendar.accepts_market_data(received):
        return None
    try:
        row = build_live_tick(
            message,
            token=token,
            received_at=received,
            inserted_at=inserted_at or _utcnow(),
        )
    except (InvalidOperation, TypeError, ValueError):
        return None
    session.add(row)
    return row


def classify_option_quote_freshness(age_seconds: float | None) -> str:
    """Match the scanner label to the existing 180-second entry freshness cap."""
    if age_seconds is None:
        return "NO QUOTE"
    if age_seconds < -5 or age_seconds > OPTION_TICK_MAX_AGE_SECONDS:
        return "STALE"
    if age_seconds <= FEED_LIVE_SECONDS:
        return "FRESH"
    return "DELAYED"


def _fail_feed(message: str) -> None:
    with _feed_lock:
        _feed.error = message
        _feed.connected = False
        _feed.running = False
        _feed.thread = None
    logger.warning("Market feed stopped: %s", message)


def start_feed(db: Session) -> dict:
    """Start the live NIFTY feed. Requires a verified session and instruments."""
    material = _session_or_raise(db)
    if not material.get("feed_token"):
        raise MarketSessionRequired(
            "The broker session has no feed token. Re-authenticate in Settings."
        )

    with _feed_lock:
        if _feed.running and _feed.thread and _feed.thread.is_alive():
            return feed_status(db)

    expiry = active_expiry(db)
    if expiry is None:
        raise MarketDataUnavailable(
            "No NIFTY expiries are stored. Sync the instrument master first."
        )

    spot = _feed.last_price
    if spot is None:
        try:
            spot = float(fetch_spot(db))
        except MarketError:
            spot = None
    contracts = _quote_tokens(db, expiry, Decimal(str(spot)) if spot else None)
    tokens = [int(INDEX_TOKEN)] + [c.instrument_token for c in contracts]

    with _feed_lock:
        _feed.error = None
        _feed.connected = False
        _feed.last_tick_at = None
        _feed.ticks = 0
        _feed.tokens = tokens
        _feed.expiry = expiry
        _feed.started_at = _utcnow()
        _feed.running = True
        thread = threading.Thread(
            target=_feed_thread,
            args=(settings.database_url,),
            name="karna-market-feed",
            daemon=True,
        )
        _feed.thread = thread
        thread.start()

    _audit(
        db,
        "market.feed.start",
        f"Live NIFTY feed started ({len(tokens)} tokens, expiry {expiry.isoformat()}).",
    )
    db.commit()
    return feed_status(db)


def auto_start_feed(db: Session) -> dict:
    """Start the live feed when the market is open and prerequisites exist.

    Safe to call on every scheduler tick and at boot: it is idempotent, never
    raises, and only acts during the NSE session with a verified broker session
    and stored NIFTY instruments. Returns a small ``{started, reason}`` report.
    """
    if not settings.feed_autostart_enabled:
        return {"started": False, "reason": "Feed auto-start is disabled by configuration."}

    with _autostart_lock:
        if _feed.running:
            return {"started": False, "reason": "Live feed is already running."}
        if not market_is_open():
            return {"started": False, "reason": "Outside the NSE session."}

        material = broker_service.session_material(db)
        if material is None or not material.get("feed_token"):
            return {
                "started": False,
                "reason": "No verified broker session with a feed token.",
            }
        if active_expiry(db) is None:
            return {
                "started": False,
                "reason": "No NIFTY instruments/expiries stored.",
            }

        global _autostart_last_attempt
        elapsed = time.monotonic() - _autostart_last_attempt
        if _autostart_last_attempt and elapsed < AUTOSTART_COOLDOWN_SECONDS:
            return {
                "started": False,
                "reason": f"Waiting {int(AUTOSTART_COOLDOWN_SECONDS - elapsed)}s before retrying auto-start.",
            }
        _autostart_last_attempt = time.monotonic()

        try:
            start_feed(db)
        except MarketError as exc:
            logger.warning("Market feed auto-start skipped: %s", exc)
            return {"started": False, "reason": str(exc)}
        except Exception as exc:  # noqa: BLE001 - automation must not crash the caller
            logger.warning("Market feed auto-start failed (%s).", type(exc).__name__)
            return {
                "started": False,
                "reason": f"Auto-start failed ({type(exc).__name__}).",
            }

    logger.info("Market feed auto-started.")
    return {"started": True, "reason": "Live feed started automatically."}


def post_market_shutdown(
    db: Session | None = None, *, now: datetime | None = None
) -> dict:
    """Stop streaming and collection after the data cutoff.

    The application, scheduler and open-position monitoring keep running. No
    post-close broadcast is stored, and the feed is not restarted until the next
    trading session (``auto_start_feed`` is calendar-gated).
    """
    moment = now or _utcnow()
    if market_calendar.accepts_market_data(moment):
        return {"stopped": False, "reason": "Inside the market-data window."}
    with _feed_lock:
        running = _feed.running
    if not running:
        return {"stopped": False, "reason": "The live feed is not running."}
    stop_feed(
        db,
        reason="Post-market data cutoff reached; the feed stays stopped until the next session.",
    )
    return {
        "stopped": True,
        "reason": "Live feed stopped after the market-data cutoff.",
    }


def stop_feed(db: Session | None = None, *, reason: str | None = None) -> dict:
    with _feed_lock:
        socket = _feed.socket
        thread = _feed.thread
        running = _feed.running
        _feed.running = False
        _feed.connected = False
        _feed.socket = None
        _feed.thread = None
        if reason:
            _feed.error = reason

    if socket is not None:
        try:
            socket.close_connection()
        except Exception:  # noqa: BLE001 - closing must not raise
            logger.debug("Streaming socket did not close cleanly.")
    if thread is not None and thread.is_alive():
        thread.join(timeout=3.0)

    if db is not None:
        _audit(db, "market.feed.stop", reason or "Live NIFTY feed stopped by the operator.")
        db.commit()
        return feed_status(db)
    return _snapshot()


def restart_feed_if_running() -> bool:
    """Re-subscribe the stream after the broker session rotated.

    A refreshed JWT invalidates the socket's original authorisation, so a feed
    left running would go stale. Returns True when a restart was attempted.
    """
    with _feed_lock:
        active = bool(_feed.running and _feed.thread and _feed.thread.is_alive())
    if not active:
        return False
    stop_feed()
    with SessionLocal() as db:
        try:
            start_feed(db)
        except Exception as exc:  # noqa: BLE001 - a dead feed must not break the scheduler
            logger.warning(
                "Market feed could not restart after session rotation (%s).",
                type(exc).__name__,
            )
            return False
    logger.info("Market feed restarted with the rotated broker session.")
    return True


def _snapshot() -> dict:
    with _feed_lock:
        return {
            "running": _feed.running,
            "connected": _feed.connected,
            "error": _feed.error,
            "started_at": _feed.started_at,
            "last_tick_at": _feed.last_tick_at,
            "last_price": _feed.last_price,
            "ticks": _feed.ticks,
            "rejected_post_close": _feed.rejected_post_close,
            "last_rejected_at": _feed.last_rejected_at,
            "tokens": len(_feed.tokens),
            "subscribed_tokens": list(_feed.tokens),
            "expiry": _feed.expiry,
        }


def option_watch_snapshot(
    db: Session,
    *,
    expiry: date | None = None,
    spot: float | Decimal | None = None,
    contracts_per_side: int = 21,
) -> dict:
    """Read exact subscribed NIFTY option contracts and their latest real ticks.

    The scanner is read-only. It never calls the broker and never fills missing
    prices, OI, volume, IV or Greeks. PCR uses only a complete, fresh set of
    stream OI values for the selected expiry and the subscribed strike window.
    """
    chosen = expiry or active_expiry(db)
    feed = feed_status(db)
    subscribed = {int(token) for token in feed.get("subscribed_tokens", [])}
    contract_rows = list_contracts(db, expiry=chosen, limit=2000) if chosen else []
    price = Decimal(str(spot)) if spot is not None else None
    per_side: dict[str, list[dict]] = {"CE": [], "PE": []}
    selected_tokens: set[int] = set()

    for option_type in ("CE", "PE"):
        side_rows = [
            row for row in contract_rows
            if str(row.get("option_type") or "").upper() == option_type
        ]
        if price is not None:
            side_rows.sort(key=lambda row: abs(Decimal(str(row.get("strike") or 0)) - price))
        else:
            side_rows.sort(key=lambda row: Decimal(str(row.get("strike") or 0)))
        nearest = side_rows[: max(1, min(int(contracts_per_side), 45))]
        watched = [row for row in side_rows if int(row["instrument_token"]) in subscribed]
        # Keep every actually subscribed contract visible even if spot has moved
        # since the socket subscription was created.
        combined = {int(row["instrument_token"]): row for row in [*nearest, *watched]}
        ordered = sorted(
            combined.values(),
            key=lambda row: (
                abs(Decimal(str(row.get("strike") or 0)) - price) if price is not None else Decimal(0),
                Decimal(str(row.get("strike") or 0)),
            ),
        )
        per_side[option_type] = ordered
        selected_tokens.update(int(row["instrument_token"]) for row in ordered)

    ticks_by_token: dict[int, list[LiveTick]] = {}
    if selected_tokens:
        ranked = (
            select(
                LiveTick.id.label("tick_id"),
                func.row_number()
                .over(
                    partition_by=LiveTick.instrument_token,
                    order_by=(LiveTick.ts.desc(), LiveTick.id.desc()),
                )
                .label("rank_no"),
            )
            .where(LiveTick.instrument_token.in_(selected_tokens))
            .subquery()
        )
        tick_rows = db.scalars(
            select(LiveTick)
            .join(ranked, LiveTick.id == ranked.c.tick_id)
            .where(ranked.c.rank_no <= 2)
            .order_by(LiveTick.instrument_token, LiveTick.ts.desc(), LiveTick.id.desc())
        ).all()
        for tick in tick_rows:
            ticks_by_token.setdefault(int(tick.instrument_token), []).append(tick)

    greek_read_error = None
    try:
        # Load last-known timestamps for status only. Values are exposed to the
        # UI only when the same 180-second freshness gate used by the scanner passes.
        greeks_by_token = read_option_greeks(db, sorted(selected_tokens), max_age_seconds=None)
    except Exception as exc:  # noqa: BLE001 - optional Greeks must not break the quote scanner
        logger.warning("Persisted option Greeks could not be read (%s).", type(exc).__name__)
        greeks_by_token = {}
        greek_read_error = f"Persisted Greek lookup failed ({type(exc).__name__})."

    now = _utcnow()
    collector = candle_collector_status()
    if greek_read_error:
        collector = {**collector, "greeks_last_error": greek_read_error}
    result_sides: dict[str, list[dict]] = {"CE": [], "PE": []}
    for option_type, rows in per_side.items():
        for contract in rows:
            token = int(contract["instrument_token"])
            latest_greeks = greeks_by_token.get(token, {})
            greek_ts = latest_greeks.get("ts")
            greek_age = None
            if greek_ts is not None:
                normalized_greek_ts = greek_ts if greek_ts.tzinfo else greek_ts.replace(tzinfo=timezone.utc)
                greek_age = (now - normalized_greek_ts.astimezone(timezone.utc)).total_seconds()
            greek_quality = option_greeks_quality(latest_greeks, collector=collector, now=now)
            greeks_fresh = all(
                item["status"] == "CALCULATED" for item in greek_quality.values()
            )
            greeks = latest_greeks if greeks_fresh else {}
            greek_overall_status = next(
                (item["status"] for item in greek_quality.values() if item["status"] != "CALCULATED"),
                "CALCULATED",
            )
            greek_overall_reason = next(iter(greek_quality.values()))["reason"]
            history = ticks_by_token.get(token, [])
            tick = history[0] if history else None
            previous = history[1] if len(history) > 1 else None
            stamp = None
            age = None
            if tick is not None:
                stamp = tick.ts if tick.ts.tzinfo else tick.ts.replace(tzinfo=timezone.utc)
                age = (now - stamp.astimezone(timezone.utc)).total_seconds()
            freshness = classify_option_quote_freshness(age)
            current_oi = int(tick.open_interest) if tick and tick.open_interest is not None else None
            previous_oi = int(previous.open_interest) if previous and previous.open_interest is not None else None
            result_sides[option_type].append(
                {
                    **contract,
                    "instrument_token": token,
                    "expiry": contract.get("expiry") or (chosen.isoformat() if chosen else None),
                    "ltp": float(tick.ltp) if tick is not None else None,
                    "bid": float(tick.bid) if tick is not None and tick.bid is not None else None,
                    "ask": float(tick.ask) if tick is not None and tick.ask is not None else None,
                    "open_interest": current_oi,
                    "change_in_open_interest": (
                        current_oi - previous_oi
                        if current_oi is not None and previous_oi is not None
                        else None
                    ),
                    "traded_volume": int(tick.volume) if tick is not None and tick.volume is not None else None,
                    "implied_volatility": greeks.get("implied_volatility"),
                    "greeks": {
                        key: greeks.get(key) for key in ("delta", "gamma", "theta", "vega")
                    },
                    "greeks_ts": greek_ts,
                    "greeks_age_seconds": round(greek_age, 1) if greek_age is not None else None,
                    "greeks_expiry": greeks.get("expiry"),
                    "greeks_source": "angel_one_option_greek" if greeks else None,
                    "greeks_data_quality": greek_quality,
                    "greeks_status": f"{greek_overall_status}: {greek_overall_reason}",
                    "last_updated": stamp,
                    "age_seconds": round(age, 1) if age is not None else None,
                    "freshness": freshness,
                    "currently_monitoring": token in subscribed and bool(feed.get("running")),
                    "data_source": "angel_one_smartapi_stream" if tick is not None else None,
                }
            )

    watched_calls = [row for row in result_sides["CE"] if row["currently_monitoring"]]
    watched_puts = [row for row in result_sides["PE"] if row["currently_monitoring"]]
    relevant = [*watched_calls, *watched_puts]
    data_updated = min(
        (row["last_updated"] for row in relevant if row.get("last_updated") is not None),
        default=None,
    )
    call_values = [row.get("open_interest") for row in watched_calls]
    put_values = [row.get("open_interest") for row in watched_puts]
    call_complete = bool(watched_calls) and all(
        value is not None and row["freshness"] in {"FRESH", "DELAYED"}
        for value, row in zip(call_values, watched_calls)
    )
    put_complete = bool(watched_puts) and all(
        value is not None and row["freshness"] in {"FRESH", "DELAYED"}
        for value, row in zip(put_values, watched_puts)
    )
    total_call_oi = sum(int(value) for value in call_values if value is not None)
    total_put_oi = sum(int(value) for value in put_values if value is not None)
    if chosen is None:
        pcr_status, pcr_reason = "invalid_expiry", "No active NIFTY option expiry is available."
    elif not feed.get("connected"):
        pcr_status, pcr_reason = "feed_unavailable", "The option stream is not connected."
    elif not watched_calls or not watched_puts:
        pcr_status, pcr_reason = "option_chain_unavailable", "No subscribed CE and PE contracts are available."
    elif not call_complete or not put_complete:
        pcr_status, pcr_reason = "oi_missing", "Fresh OI is missing for one or more subscribed contracts."
    elif total_call_oi <= 0:
        pcr_status, pcr_reason = "oi_missing", "Total Call OI is zero or unavailable; PCR cannot be calculated."
    else:
        pcr_status, pcr_reason = "calculated", "Complete fresh stream OI for the subscribed strike window."
    oi_pcr = (Decimal(total_put_oi) / Decimal(total_call_oi)).quantize(Decimal("0.0001")) if pcr_status == "calculated" else None

    call_volumes = [row.get("traded_volume") for row in watched_calls]
    put_volumes = [row.get("traded_volume") for row in watched_puts]
    volume_complete = bool(watched_calls and watched_puts) and all(v is not None for v in [*call_volumes, *put_volumes])
    total_call_volume = sum(int(value) for value in call_volumes if value is not None)
    total_put_volume = sum(int(value) for value in put_volumes if value is not None)
    volume_pcr = (
        round(total_put_volume / total_call_volume, 4)
        if volume_complete and total_call_volume > 0
        else None
    )
    return {
        "underlying": UNDERLYING,
        "expiry": chosen.isoformat() if chosen else None,
        "spot": float(price) if price is not None else None,
        "feed": {
            "state": feed["state"],
            "connected": feed["connected"],
            "last_tick_at": feed["last_tick_at"],
            "subscribed_option_tokens": len(watched_calls) + len(watched_puts),
        },
        "contracts": result_sides,
        "pcr": {
            "value": float(oi_pcr) if oi_pcr is not None else None,
            "total_put_oi": total_put_oi if call_complete and put_complete else None,
            "total_call_oi": total_call_oi if call_complete and put_complete else None,
            "expiry": chosen.isoformat() if chosen else None,
            "scope": "Active expiry; Angel One stream subscriptions within ±10 strike steps of ATM.",
            "source": "Angel One SmartAPI live option stream",
            "updated_at": data_updated,
            "status": pcr_status,
            "reason": pcr_reason,
            "coverage": {
                "call_contracts": len(watched_calls),
                "call_with_fresh_oi": sum(
                    row.get("open_interest") is not None and row["freshness"] in {"FRESH", "DELAYED"}
                    for row in watched_calls
                ),
                "put_contracts": len(watched_puts),
                "put_with_fresh_oi": sum(
                    row.get("open_interest") is not None and row["freshness"] in {"FRESH", "DELAYED"}
                    for row in watched_puts
                ),
            },
        },
        "volume_pcr": {
            "value": volume_pcr,
            "total_put_volume": total_put_volume if volume_complete else None,
            "total_call_volume": total_call_volume if volume_complete else None,
            "scope": "Same active expiry and subscribed strike window; cumulative day volume.",
            "status": "calculated" if volume_pcr is not None else "volume_missing",
        },
        "captured_at": now,
    }


def feed_status(db: Session) -> dict:
    snapshot = _snapshot()
    state, reason = classify_feed_state(
        market_open=market_is_open(),
        running=snapshot["running"],
        connected=snapshot["connected"],
        error=snapshot["error"],
        last_tick_at=snapshot["last_tick_at"],
    )
    return {
        **snapshot,
        "state": state,
        "reason": reason,
        "market_open": market_is_open(),
        "server_time": _utcnow(),
        "timezone": settings.timezone,
    }


def latest_ticks(db: Session, *, limit: int = 10) -> list[dict]:
    rows = db.scalars(
        select(LiveTick).order_by(LiveTick.ts.desc()).limit(max(1, min(limit, 50)))
    ).all()
    return [
        {
            "instrument_token": row.instrument_token,
            "ts": row.ts,
            "ltp": float(row.ltp),
            "volume": row.volume,
            "open_interest": row.open_interest,
        }
        for row in rows
    ]


def latest_tick_batch(db: Session, instrument_tokens: list[int]) -> dict[int, LiveTick]:
    """Load one latest persisted quote per token with a single indexed query."""
    tokens = sorted({int(token) for token in instrument_tokens if token})
    if not tokens:
        return {}
    # One indexed lookup per token. The old window function ranked every tick
    # for the tokens first (about 650k rows here) and took about a second per
    # scan side; a grouped DISTINCT ON was even slower because the id tie-break
    # forced a large sort. The (instrument_token, ts) index answers each lookup
    # in well under a millisecond.
    result: dict[int, LiveTick] = {}
    for token in tokens:
        row = db.scalar(
            select(LiveTick)
            .where(LiveTick.instrument_token == token)
            .order_by(LiveTick.ts.desc(), LiveTick.id.desc())
            .limit(1)
        )
        if row is not None:
            result[int(row.instrument_token)] = row
    return result


def first_tick_batch(
    db: Session, instrument_tokens: list[int], *, since: datetime
) -> dict[int, LiveTick]:
    """Load each token's first real quote since a timestamp in one query."""
    tokens = sorted({int(token) for token in instrument_tokens if token})
    if not tokens:
        return {}
    result: dict[int, LiveTick] = {}
    for token in tokens:
        row = db.scalar(
            select(LiveTick)
            .where(LiveTick.instrument_token == token, LiveTick.ts >= since)
            .order_by(LiveTick.ts.asc(), LiveTick.id.asc())
            .limit(1)
        )
        if row is not None:
            result[int(row.instrument_token)] = row
    return result


def market_overview(db: Session) -> dict:
    """Everything the Market deck needs in one honest payload."""
    feed = feed_status(db)
    counts = instrument_counts(db)
    last_tick = db.scalar(select(LiveTick).order_by(LiveTick.ts.desc()).limit(1))
    last_snapshot = db.scalar(
        select(OptionChainSnapshot).order_by(OptionChainSnapshot.ts.desc()).limit(1)
    )
    nifty_update = db.scalar(
        select(func.max(LiveTick.ts)).where(LiveTick.instrument_token == int(INDEX_TOKEN))
    )
    option_update = db.scalar(
        select(func.max(LiveTick.ts))
        .join(Instrument, Instrument.instrument_token == LiveTick.instrument_token)
        .where(
            Instrument.instrument_type == "OPT",
            Instrument.name == UNDERLYING,
            Instrument.segment == OPTION_SEGMENT,
        )
    )
    paper_entry_count = db.scalar(
        select(func.count(TradeJournal.id)).where(func.lower(TradeJournal.mode) == "paper")
    )
    from . import scheduler as scheduler_service

    return {
        "feed": feed,
        "instruments": counts,
        "expiries": list_expiries(db),
        "spot": {
            "value": feed["last_price"],
            "ts": feed["last_tick_at"],
            "source": "stream" if feed["last_price"] is not None else None,
        },
        "last_tick": None
        if last_tick is None
        else {
            "instrument_token": last_tick.instrument_token,
            "ts": last_tick.ts,
            "ltp": float(last_tick.ltp),
        },
        "last_chain": None
        if last_snapshot is None
        else {
            "expiry": last_snapshot.expiry.isoformat(),
            "ts": last_snapshot.ts,
            "atm_strike": float(last_snapshot.atm_strike) if last_snapshot.atm_strike else None,
            "pcr": float(last_snapshot.pcr) if last_snapshot.pcr is not None else None,
            "total_ce_oi": last_snapshot.total_ce_oi,
            "total_pe_oi": last_snapshot.total_pe_oi,
        },
        "collection": {
            "collector": candle_collector_status(),
            "scheduler": scheduler_service.status(),
            "last_nifty_update": nifty_update,
            "last_option_update": option_update,
            "scanned_contracts": max(0, len(feed["subscribed_tokens"]) - 1),
            "saved_snapshots": {
                "candles": int(db.scalar(select(func.count(HistoricalCandle.id))) or 0),
                "indicators": int(db.scalar(select(func.count(MarketIndicator.id))) or 0),
                "option_chains": int(db.scalar(select(func.count(OptionChainSnapshot.id))) or 0),
            },
            "recorded_decisions": int(db.scalar(select(func.count(AiDecision.id))) or 0),
            "paper_entries": int(db.scalar(select(func.count(PaperPosition.id))) or 0),
            "paper_trade_records": int(paper_entry_count or 0),
            "open_paper_positions": int(
                db.scalar(
                    select(func.count(PaperPosition.id)).where(PaperPosition.status == "OPEN")
                )
                or 0
            ),
        },
        "broker": broker_service.get_status(db).as_schema().model_dump(),
    }


def last_snapshot_chain(db: Session) -> dict | None:
    row = db.scalar(select(OptionChainSnapshot).order_by(OptionChainSnapshot.ts.desc()).limit(1))
    if row is None:
        return None
    payload = row.payload or {}
    return {
        "expiry": row.expiry.isoformat(),
        "captured_at": row.ts,
        "spot": payload.get("spot"),
        "atm_strike": float(row.atm_strike) if row.atm_strike else None,
        "pcr": float(row.pcr) if row.pcr is not None else None,
        "total_ce_oi": row.total_ce_oi,
        "total_pe_oi": row.total_pe_oi,
        "rows": payload.get("rows") or [],
    }


__all__ = [
    "MarketDataUnavailable",
    "MarketError",
    "MarketSessionRequired",
    "active_expiry",
    "auto_start_feed",
    "classify_feed_state",
    "classify_option_quote_freshness",
    "candle_collector_status",
    "compute_pcr",
    "fetch_candles",
    "fetch_option_chain",
    "fetch_option_greeks",
    "feed_status",
    "instrument_counts",
    "last_snapshot_chain",
    "latest_ticks",
    "list_contracts",
    "list_expiries",
    "market_is_open",
    "market_overview",
    "option_watch_snapshot",
    "option_greeks_quality",
    "build_live_tick",
    "entry_required_tokens",
    "parse_expiry",
    "post_market_shutdown",
    "read_candles",
    "read_candle_batch",
    "read_option_greeks",
    "restart_feed_if_running",
    "start_feed",
    "start_candle_collector",
    "store_live_tick",
    "stop_candle_collector",
    "sync_decision_candles",
    "sync_option_chain_snapshot",
    "sync_option_greeks",
    "stop_feed",
    "sync_instruments",
]
