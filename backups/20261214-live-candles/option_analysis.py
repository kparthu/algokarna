"""Contract-specific analysis built only from stored Angel One OHLCV candles."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from . import indicators

MIN_OPTION_CANDLES = 40
MAX_OPTION_CANDLE_AGE_SECONDS = 600
MIN_OPTION_TECHNICAL_SCORE = 60
# A stored candle timestamp is the bar OPEN time. Freshness must be measured
# from the moment the bar completed (open + one 5-minute interval), not from
# its open, otherwise every healthy series looks five minutes older.
CANDLE_INTERVAL_SECONDS = 5 * 60

# These warm-up requirements describe data readiness only. The separate
# 40-candle scanner entry gate and all decision thresholds remain unchanged.
TECHNICAL_INDICATOR_MIN_CANDLES = {
    "ema7": 7,
    "ema21": 21,
    "supertrend_10_3": 10,
    "vwap": 1,
    "macd_histogram": 34,
    "rsi14": 15,
    "adx14": 28,
    "di_plus14": 28,
    "di_minus14": 28,
    "volume_acceleration_pct": 21,
    "volume_ratio20": 20,
    "premium_momentum_5_pct": 6,
    "support_20": 21,
    "resistance_20": 21,
}


def _quality(status: str, reason: str, last_updated: Any = None) -> dict[str, Any]:
    return {"status": status, "reason": reason, "last_updated": last_updated}


def build_technical_quality(
    metrics: dict[str, Any],
    *,
    candle_count: int,
    last_updated: Any,
    age_seconds: float | None,
    max_age_seconds: int = MAX_OPTION_CANDLE_AGE_SECONDS,
    api_error: str | None = None,
    calculation_error: str | None = None,
) -> dict[str, dict[str, Any]]:
    """Explain each OHLCV indicator's data quality without inventing values."""
    statuses: dict[str, dict[str, Any]] = {}
    for name, minimum in TECHNICAL_INDICATOR_MIN_CANDLES.items():
        value = metrics.get(name)
        if calculation_error:
            item = _quality(
                "CALCULATION ERROR",
                f"Indicator calculation failed ({calculation_error}); no value was substituted.",
                last_updated,
            )
        elif candle_count <= 0:
            item = (
                _quality("API ERROR", api_error, last_updated)
                if api_error
                else _quality("WAITING FOR DATA", "No genuine candles are stored for this instrument.", last_updated)
            )
        elif age_seconds is None or age_seconds < -5:
            item = _quality("STALE DATA", "Candle timestamp is missing or in the future; freshness cannot be verified.", last_updated)
        elif age_seconds > max_age_seconds:
            detail = f"Last candle is {int(age_seconds)}s old; the freshness limit is {max_age_seconds}s."
            if api_error:
                detail += f" Latest sync error: {api_error}"
            item = _quality("STALE DATA", detail, last_updated)
        elif candle_count < minimum:
            item = _quality(
                "INSUFFICIENT HISTORY",
                f"This calculation needs {minimum} candles; {candle_count} are available.",
                last_updated,
            )
        elif value is None:
            if name in {"vwap", "volume_acceleration_pct"}:
                item = _quality(
                    "WAITING FOR DATA",
                    "Positive traded volume is not available in the required candle window.",
                    last_updated,
                )
            else:
                item = _quality(
                    "CALCULATION ERROR",
                    "Required history is present, but the indicator returned no value.",
                    last_updated,
                )
        else:
            detail = f"Calculated from {candle_count} genuine 5-minute candles."
            if api_error:
                detail += f" A later sync attempt failed: {api_error}"
            item = _quality("CALCULATED", detail, last_updated)
        statuses[name] = item
    return statuses


def _as_utc(value: Any) -> datetime | None:
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def candle_completion_age_seconds(
    last_candle_at: Any, *, now: datetime | None = None
) -> float | None:
    """Age of the newest completed candle, in seconds from its close time."""
    last_at = _as_utc(last_candle_at)
    if last_at is None:
        return None
    current = _as_utc(now) or datetime.now(timezone.utc)
    return (current - last_at).total_seconds() - CANDLE_INTERVAL_SECONDS


def _family_score(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def candle_continuity(
    candles: list[dict[str, Any]], *, interval_minutes: int = 5, recent: int = 10
) -> dict[str, Any]:
    """Describe missing bars without inventing them.

    A gap larger than three intervals inside the most recent bars means the
    indicator window skipped real trading time, so entry must be blocked.
    """
    stamps = sorted(
        stamp for stamp in (_as_utc(row.get("ts")) for row in candles) if stamp is not None
    )
    gaps: list[float] = []
    for index in range(1, len(stamps)):
        delta = (stamps[index] - stamps[index - 1]).total_seconds() / 60.0
        if delta > interval_minutes * 1.5:
            gaps.append(delta)
    recent_gaps = gaps[-recent:] if gaps else []
    largest_recent = max(recent_gaps) if recent_gaps else 0.0
    return {
        "bars": len(stamps),
        "gap_count": len(gaps),
        "largest_gap_minutes": round(max(gaps), 1) if gaps else 0.0,
        "recent_gap_count": len(recent_gaps),
        "largest_recent_gap_minutes": round(largest_recent, 1),
        "interval_minutes": interval_minutes,
        "max_allowed_gap_minutes": interval_minutes * 3,
        "continuous": largest_recent <= interval_minutes * 3,
    }


def assess_contract_candles(
    candles: list[dict[str, Any]], *, now: datetime | None = None,
    api_error: str | None = None,
) -> dict[str, Any]:
    """Score long-premium technical alignment without using NIFTY candles.

    A complete option read requires real 5-minute option OHLCV data. Missing or
    stale history remains an explicit block; no LTP-derived bars are created.
    """
    calculation_error = None
    try:
        metrics = indicators.snapshot(candles)
    except Exception as exc:  # malformed history must not become a scanner 500
        metrics = {}
        calculation_error = type(exc).__name__
    current = now or datetime.now(timezone.utc)
    current = _as_utc(current) or datetime.now(timezone.utc)
    last_at = _as_utc(metrics.get("last_candle_at"))
    open_age = (current - last_at).total_seconds() if last_at else None
    age = (
        open_age - CANDLE_INTERVAL_SECONDS if open_age is not None else None
    )
    reasons: list[str] = []
    if calculation_error:
        reasons.append(f"Option indicator calculation failed ({calculation_error}); no values were substituted.")
    if len(candles) < MIN_OPTION_CANDLES:
        reasons.append(
            f"Need {MIN_OPTION_CANDLES} genuine 5-minute option candles; only {len(candles)} are stored."
        )
    if last_at is None:
        reasons.append("Option candle timestamp is unavailable.")
    elif age is not None and age < -5:
        reasons.append("Option candle timestamp is in the future; data integrity check failed.")
    elif age is not None and age > MAX_OPTION_CANDLE_AGE_SECONDS:
        reasons.append(f"Option candle history is stale ({int(age)}s old).")

    continuity = candle_continuity(candles)
    if not continuity["continuous"]:
        reasons.append(
            "Option candle series has a "
            f"{continuity['largest_recent_gap_minutes']:.0f}-minute gap in its newest bars; "
            "indicators cannot be trusted."
        )

    required = (
        "ema7", "ema21", "supertrend_10_3", "vwap", "macd_histogram",
        "rsi14", "adx14", "di_plus14", "di_minus14", "premium_momentum_5_pct",
        "volume_ratio20",
    )
    missing = [name for name in required if metrics.get(name) is None]
    if missing:
        reasons.append("Option indicators DATA UNAVAILABLE: " + ", ".join(missing) + ".")

    directions: dict[str, float] = {}
    close = metrics.get("close")
    if close is not None and metrics.get("ema7") is not None and metrics.get("ema21") is not None:
        directions["ema_trend"] = 1.0 if metrics["ema7"] > metrics["ema21"] else -1.0
    if close is not None and metrics.get("supertrend_10_3") is not None:
        directions["supertrend"] = 1.0 if close > metrics["supertrend_10_3"] else -1.0
    if metrics.get("macd_histogram") is not None:
        directions["macd"] = 1.0 if metrics["macd_histogram"] > 0 else -1.0
    if metrics.get("vwap") is not None and close is not None:
        directions["vwap"] = 1.0 if close > metrics["vwap"] else -1.0
    rsi = metrics.get("rsi14")
    if rsi is not None:
        directions["rsi"] = 1.0 if 50 <= rsi <= 75 else -1.0 if rsi < 45 or rsi > 80 else 0.0
    if metrics.get("adx14") is not None and metrics.get("di_plus14") is not None and metrics.get("di_minus14") is not None:
        strength = 1.0 if metrics["adx14"] >= 18 else 0.0
        directions["adx_direction"] = (
            strength if metrics["di_plus14"] > metrics["di_minus14"]
            else -strength if metrics["di_minus14"] > metrics["di_plus14"]
            else 0.0
        )
    momentum = metrics.get("premium_momentum_5_pct")
    if momentum is not None:
        directions["momentum"] = 1.0 if momentum > 0 else -1.0 if momentum < 0 else 0.0
    volume_ratio = metrics.get("volume_ratio20")
    if volume_ratio is not None and momentum is not None:
        directions["volume_confirmation"] = (
            1.0 if volume_ratio >= 1.1 and momentum > 0
            else -1.0 if volume_ratio >= 1.1 and momentum < 0
            else 0.0
        )

    # Correlated trend and momentum indicators each contribute only one family vote.
    family_components = {
        "trend": ("ema_trend", "supertrend", "adx_direction"),
        "momentum": ("macd", "momentum"),
        "value": ("vwap",),
        "oscillator": ("rsi",),
        "participation": ("volume_confirmation",),
    }
    families = {
        family: _family_score([directions[key] for key in keys if key in directions])
        if any(key in directions for key in keys)
        else None
        for family, keys in family_components.items()
    }
    available_families = [value for value in families.values() if value is not None]
    technical_score = (
        round(50 + 50 * (sum(available_families) / len(available_families)))
        if available_families
        else None
    )
    complete = not reasons
    if not complete:
        status = "DATA UNAVAILABLE" if len(candles) < MIN_OPTION_CANDLES or last_at is None or (age is not None and (age > MAX_OPTION_CANDLE_AGE_SECONDS or age < -5)) else "INCOMPLETE"
        entry_ok = False
    else:
        status = "READY"
        entry_ok = bool(
            technical_score is not None
            and technical_score >= MIN_OPTION_TECHNICAL_SCORE
            and momentum is not None
            and momentum > 0
        )
        if not entry_ok:
            if momentum is not None and momentum <= 0:
                reasons.append("Option premium momentum is not positive over the last five candles.")
            if technical_score is not None and technical_score < MIN_OPTION_TECHNICAL_SCORE:
                reasons.append(
                    f"Option technical score {technical_score}/100 is below the {MIN_OPTION_TECHNICAL_SCORE} minimum."
                )

    quality_metrics = {
        **metrics,
        "volume_acceleration_pct": (
            (metrics.get("volume_ratio20") - 1.0) * 100.0
            if metrics.get("volume_ratio20") is not None
            else None
        ),
    }
    indicator_quality = build_technical_quality(
        quality_metrics,
        candle_count=len(candles),
        last_updated=metrics.get("last_candle_at"),
        age_seconds=age,
        api_error=api_error,
        calculation_error=calculation_error,
    )
    if calculation_error:
        data_quality_status = "CALCULATION ERROR"
    elif not candles:
        data_quality_status = "API ERROR" if api_error else "WAITING FOR DATA"
    elif age is None or age < -5 or age > MAX_OPTION_CANDLE_AGE_SECONDS:
        data_quality_status = "STALE DATA"
    elif len(candles) < MIN_OPTION_CANDLES:
        data_quality_status = "INSUFFICIENT HISTORY"
    elif any(item["status"] != "CALCULATED" for item in indicator_quality.values()):
        data_quality_status = next(
            item["status"] for item in indicator_quality.values()
            if item["status"] != "CALCULATED"
        )
    else:
        data_quality_status = "CALCULATED"

    return {
        "status": status,
        "data_quality_status": data_quality_status,
        "data_source": "angel_one_historical_candles" if candles else None,
        "source": "angel_one",
        "interval": "FIVE_MINUTE",
        "freshness_threshold_seconds": MAX_OPTION_CANDLE_AGE_SECONDS,
        "continuity": continuity,
        "candle_count": len(candles),
        "last_candle_at": metrics.get("last_candle_at"),
        "age_seconds": round(age, 1) if age is not None else None,
        "candle_open_age_seconds": round(open_age, 1) if open_age is not None else None,
        "age_basis": "newest candle completion (open + 300s)",
        "technical_score": technical_score,
        "technical_score_kind": "technical alignment score; not a win probability",
        "entry_technical_ok": entry_ok,
        "family_alignment": families,
        "signals": directions,
        "indicators": {
            "supertrend_10_3": metrics.get("supertrend_10_3"),
            "ema7": metrics.get("ema7"),
            "ema21": metrics.get("ema21"),
            "vwap": metrics.get("vwap"),
            "macd": metrics.get("macd"),
            "macd_signal": metrics.get("macd_signal"),
            "macd_histogram": metrics.get("macd_histogram"),
            "rsi14": metrics.get("rsi14"),
            "adx14": metrics.get("adx14"),
            "di_plus14": metrics.get("di_plus14"),
            "di_minus14": metrics.get("di_minus14"),
            "volume": metrics.get("volume"),
            "volume_sma20": metrics.get("volume_sma20"),
            "volume_ratio20": metrics.get("volume_ratio20"),
            "volume_acceleration_pct": (volume_ratio - 1.0) * 100.0 if volume_ratio is not None else None,
            "premium_momentum_5_pct": momentum,
            "support_20": metrics.get("support_20"),
            "resistance_20": metrics.get("resistance_20"),
            "breakout_20": metrics.get("breakout_20"),
            # Angel One SmartAPI quotes/stream do not supply these fields here.
            "implied_volatility": None,
            "theta": None,
        },
        "indicator_quality": indicator_quality,
        "unavailable_fields": [
            f"{name}: {item['status']} — {item['reason']}"
            for name, item in indicator_quality.items()
            if item["status"] != "CALCULATED"
        ],
        "reasons": reasons,
    }


__all__ = [
    "CANDLE_INTERVAL_SECONDS",
    "MAX_OPTION_CANDLE_AGE_SECONDS",
    "MIN_OPTION_CANDLES",
    "candle_completion_age_seconds",
    "MIN_OPTION_TECHNICAL_SCORE",
    "TECHNICAL_INDICATOR_MIN_CANDLES",
    "assess_contract_candles",
    "build_technical_quality",
]
