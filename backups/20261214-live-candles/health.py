"""Component health checks used by the API and the UI.

Each check reports an honest state. Nothing is reported as online unless it was
actually contacted in this request.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone

import httpx
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from ..config import settings
from ..models import Notification
from ..schemas import ComponentHealth
from . import agent as agent_service
from . import broker as broker_service
from . import market as market_service
from . import scheduler as scheduler_service


def _component(name: str, status: str, detail: str, latency_ms: int | None = None) -> ComponentHealth:
    return ComponentHealth(
        name=name,
        status=status,
        detail=detail,
        checked_at=datetime.now(timezone.utc),
        latency_ms=latency_ms,
    )


def check_database(db: Session) -> ComponentHealth:
    started = time.perf_counter()
    try:
        db.execute(text("SELECT 1"))
        latency = int((time.perf_counter() - started) * 1000)
        return _component("PostgreSQL", "online", "Connection established.", latency)
    except Exception as exc:  # noqa: BLE001 - health checks must not crash the API
        db.rollback()
        return _component("PostgreSQL", "offline", f"Connection failed: {type(exc).__name__}.")


def check_ollama() -> ComponentHealth:
    url = f"{settings.ollama_url.rstrip('/')}/api/tags"
    started = time.perf_counter()
    try:
        response = httpx.get(url, timeout=settings.ollama_timeout_seconds)
        latency = int((time.perf_counter() - started) * 1000)
        if response.status_code != 200:
            return _component("Ollama (local AI)", "offline", f"HTTP {response.status_code}.", latency)
        models = response.json().get("models", [])
        return _component(
            "Ollama (local AI)",
            "online",
            f"{len(models)} local model(s) available.",
            latency,
        )
    except Exception as exc:  # noqa: BLE001
        return _component(
            "Ollama (local AI)",
            "offline",
            f"Not reachable at {settings.ollama_url} ({type(exc).__name__}).",
        )


def check_broker(db: Session) -> ComponentHealth:
    try:
        status = broker_service.get_status(db)
    except Exception:  # noqa: BLE001
        db.rollback()
        return _component("Angel One SmartAPI", "offline", "Could not read broker session state.")

    if not status.configured:
        return _component(
            "Angel One SmartAPI",
            "not_configured",
            "No Angel One credentials configured. Add them in Settings → Broker Configuration.",
        )
    if not status.encryption_ready:
        return _component(
            "Angel One SmartAPI",
            "configured",
            "Credentials are stored, but the server encryption key is unavailable.",
        )
    if status.state == broker_service.STATE_CONNECTED:
        expiry = status.session_expires_at.isoformat() if status.session_expires_at else "unknown"
        return _component(
            "Angel One SmartAPI",
            "online",
            f"Verified session active (expires {expiry}).",
        )
    if status.state == broker_service.STATE_SESSION_EXPIRED:
        return _component(
            "Angel One SmartAPI",
            "session_expired",
            "Angel One session expired. Re-authenticate in Settings.",
        )
    if status.state == broker_service.STATE_CONNECTION_FAILED:
        return _component(
            "Angel One SmartAPI",
            "connection_failed",
            status.error or "Angel One authentication failed.",
        )
    return _component(
        "Angel One SmartAPI",
        "configured",
        "Credentials are encrypted. No verified session is active.",
    )


def check_market_feed(db: Session) -> ComponentHealth:
    """Report the real streaming state, including how old the last tick is."""
    try:
        feed = market_service.feed_status(db)
    except Exception:  # noqa: BLE001
        db.rollback()
        return _component("NIFTY market feed", "offline", "Could not read feed state.")

    detail = feed["reason"]
    if feed["last_tick_at"] is not None:
        detail = f"{detail} Last tick at {feed['last_tick_at'].isoformat()}."
    if feed["last_price"] is not None:
        detail = f"{detail} NIFTY {feed['last_price']:,.2f}."

    mapping = {
        market_service.STATE_LIVE: "online",
        market_service.STATE_DELAYED: "degraded",
        market_service.STATE_STALE: "degraded",
        market_service.STATE_CONNECTING: "connecting",
        market_service.STATE_CLOSED: "closed",
        market_service.STATE_DISCONNECTED: "disconnected",
    }
    return _component("NIFTY market feed", mapping.get(feed["state"], "disconnected"), detail)


def check_background_components() -> list[ComponentHealth]:
    mode = settings.trading_mode.strip().lower()
    paper_mode = mode == "paper"
    live_enabled = settings.live_trading_enabled and mode == "live"
    trading_name = "Paper trading engine" if paper_mode else "Trading engine"
    trading_status = "online" if paper_mode or live_enabled else "not_started"
    trading_detail = (
        "Paper trading is ready. Submitted orders are simulated; the autonomous AI scheduler is separate."
        if paper_mode
        else "Live execution is enabled; arming still requires LIVE TRADE confirmation and all checks."
        if live_enabled
        else "Live execution is disabled. Set KARNA_LIVE_TRADING_ENABLED=true and KARNA_TRADING_MODE=live to enable it."
    )
    scheduler = scheduler_service.status()
    if scheduler["running"] and scheduler["enabled"]:
        scheduler_status = "online"
        scheduler_detail = f"Session scheduler is running. {scheduler['window_reason']}"
    elif scheduler["enabled"]:
        scheduler_status = "not_started"
        scheduler_detail = "Session scheduler is enabled but its worker thread is not running."
    else:
        scheduler_status = "disabled"
        scheduler_detail = "Session scheduler is disabled by configuration."

    worker = agent_service.worker_status()
    worker_status = "online" if worker["running"] else "not_started"
    worker_detail = (
        f"Decision worker is running (tick {worker['tick_seconds']}s); missing or stale live data blocks entries."
        if worker["running"]
        else "Decision worker is not running."
    )
    return [
        _component(
            "Session scheduler",
            scheduler_status,
            scheduler_detail,
        ),
        _component(
            "Trading decision worker",
            worker_status,
            worker_detail,
        ),
        _component(
            "Notification agent",
            "configured",
            "Windows toasts are relayed by the tray controller; queued events stay in PostgreSQL.",
        ),
        _component(
            trading_name,
            trading_status,
            trading_detail,
        ),
    ]


def collect(db: Session) -> list[ComponentHealth]:
    return [
        _component("K.A.R.N.A. backend", "online", "API process is serving this request."),
        check_database(db),
        check_ollama(),
        check_broker(db),
        check_market_feed(db),
        *check_background_components(),
    ]


def overall_status(components: list[ComponentHealth]) -> str:
    by_name = {component.name: component.status for component in components}
    if by_name.get("K.A.R.N.A. backend") != "online" or by_name.get("PostgreSQL") != "online":
        return "degraded"
    if by_name.get("Ollama (local AI)") != "online":
        return "degraded"
    return "online"


def unread_notifications(db: Session) -> int:
    from sqlalchemy import func

    return int(db.scalar(select(func.count(Notification.id)).where(Notification.read_at.is_(None))) or 0)
