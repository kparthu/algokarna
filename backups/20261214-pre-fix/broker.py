"""Angel One broker configuration and SmartAPI session service.

Security invariants:
* plaintext API key, PIN and TOTP seed never enter PostgreSQL, logs or responses;
* only the official ``smartapi-python`` SDK is used for authentication;
* a session is marked CONNECTED only after the SDK has verified the profile;
* API/network failures are recorded as failures, never as fabricated success.
"""

from __future__ import annotations

import base64
import email.utils
import functools
import heapq
import json
import logging
import random
import re
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from concurrent.futures import Future
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

import pyotp
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..config import settings
from ..models import AgentActivityLog, AngelApiCredential, AngelSession, SystemLog
from ..schemas import BrokerActionResult, BrokerStatusOut
from .credential_vault import (
    CredentialCipherError,
    CredentialKeyError,
    decrypt_secret,
    encrypt_secret,
    key_is_available,
)

logger = logging.getLogger("karna.broker")

# Rate-limit diagnostics survive a restart: they are appended to this bounded
# JSON file under the backend logs directory. No credential or session token is
# ever written here.
RATE_DIAGNOSTIC_PATH = (
    Path(settings.rate_diagnostic_path)
    if settings.rate_diagnostic_path
    else Path(__file__).resolve().parents[2] / "logs" / "smartapi_rate_diagnostics.json"
)
RATE_DIAGNOSTIC_LIMIT = 200
_rate_diagnostic_lock = threading.Lock()


def _read_rate_diagnostics() -> list[dict[str, Any]]:
    try:
        if not RATE_DIAGNOSTIC_PATH.exists():
            return []
        data = json.loads(RATE_DIAGNOSTIC_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:  # noqa: BLE001 - diagnostics must never break trading
        return []


def _append_rate_diagnostic(event: dict[str, Any]) -> None:
    try:
        RATE_DIAGNOSTIC_PATH.parent.mkdir(parents=True, exist_ok=True)
        with _rate_diagnostic_lock:
            history = _read_rate_diagnostics()
            history.append(event)
            history = history[-RATE_DIAGNOSTIC_LIMIT:]
            RATE_DIAGNOSTIC_PATH.write_text(json.dumps(history, indent=2), encoding="utf-8")
    except Exception as exc:  # noqa: BLE001 - a log write failure is not a trade failure
        logger.debug("Rate-limit diagnostic write failed (%s).", type(exc).__name__)


def rate_diagnostic_history(limit: int = 100) -> list[dict[str, Any]]:
    """Persisted rate-limit events, oldest first."""
    with _rate_diagnostic_lock:
        history = _read_rate_diagnostics()
    return history[-max(1, min(int(limit), RATE_DIAGNOSTIC_LIMIT)):]

STATE_NOT_CONFIGURED = "not_configured"
STATE_CONFIGURED = "configured"
STATE_CONNECTED = "connected"
STATE_SESSION_EXPIRED = "session_expired"
STATE_CONNECTION_FAILED = "connection_failed"

_SESSION_CONNECTED = "connected"
_SESSION_FAILED = "failed"
_SESSION_EXPIRED = "expired"
_SESSION_LOGGED_OUT = "logged_out"
_SESSION_SUPERSEDED = "superseded"

_FALLBACK_SESSION_HOURS = 8
_TOTP_RE = re.compile(r"^[A-Z2-7]{16,128}$")
_CLIENT_RE = re.compile(r"^[A-Za-z0-9]{4,32}$")
_PIN_RE = re.compile(r"^\d{4,8}$")


class BrokerError(RuntimeError):
    """Base broker configuration error."""


class BrokerNotConfigured(BrokerError):
    pass


class BrokerAlreadyConfigured(BrokerError):
    pass


class BrokerValidationError(BrokerError):
    def __init__(self, message: str, field: str | None = None):
        super().__init__(message)
        self.field = field


class BrokerSdkUnavailable(BrokerError):
    pass


class BrokerAuthFailed(BrokerError):
    pass


class AngelRateLimited(BrokerError):
    """Angel One denied a request for exceeding its access rate."""


@dataclass(frozen=True)
class _ApiPolicy:
    group: str
    min_gap: float = 0.0
    windows: tuple[tuple[int, int], ...] = ()
    priority: int = 5


# Current SmartAPI limits are per client code. App budgets stay below Angel's
# published ceilings to leave room for other clients using the same account.
_API_POLICIES = {
    "historical": _ApiPolicy("historical", 1.5, ((60, 30), (3600, 1500)), 8),
    "quote": _ApiPolicy("quote", 1.05, ((1, 1), (60, 55), (3600, 4500)), 1),
    "option_greek": _ApiPolicy("option_greek", 1.05, ((1, 1),), 3),
    "rms": _ApiPolicy("rms", 0.55, ((1, 2),), 4),
    "login": _ApiPolicy("login", 1.05, ((1, 1),), 2),
    "token_refresh": _ApiPolicy("token_refresh", 1.05, ((1, 1), (3600, 900)), 2),
    "profile": _ApiPolicy("profile", 0.35, ((1, 3), (3600, 900)), 3),
    "logout": _ApiPolicy("logout", 1.05, ((1, 1),), 2),
    "place_order": _ApiPolicy("orders", 0.12, ((1, 8), (60, 450), (3600, 900)), 0),
    "modify_order": _ApiPolicy("orders", 0.12, ((1, 8), (60, 450), (3600, 900)), 0),
    "cancel_order": _ApiPolicy("orders", 0.12, ((1, 8), (60, 450), (3600, 900)), 0),
    "order_details": _ApiPolicy("order_details", 0.12, ((1, 8),), 1),
    "order_book": _ApiPolicy("order_book", 1.05, ((1, 1),), 2),
    "trade_book": _ApiPolicy("trade_book", 1.05, ((1, 1),), 2),
    "position": _ApiPolicy("position", 1.05, ((1, 1),), 2),
    "holding": _ApiPolicy("holding", 1.05, ((1, 1),), 2),
    "instrument_master": _ApiPolicy("instrument_master", 1.0, ((60, 2),), 8),
}


class AngelApiRateLimiter:
    """Thread-shared priority limiter with rolling windows and cooldowns."""

    def __init__(self, policies: dict[str, _ApiPolicy] | None = None):
        self.policies = policies or _API_POLICIES
        self._condition = threading.Condition()
        self._waiting: list[tuple[int, int, str]] = []
        self._sequence = 0
        self._calls: dict[str, deque[float]] = defaultdict(deque)
        self._endpoint_calls: dict[str, deque[float]] = defaultdict(deque)
        self._last_call: dict[str, float] = {}
        self._cooldown_until: dict[str, float] = {}
        self._backoff_step: dict[str, int] = defaultdict(int)
        self._requests: dict[str, int] = defaultdict(int)
        self._rate_errors: dict[str, int] = defaultdict(int)
        self._other_errors: dict[str, int] = defaultdict(int)
        self._last_success: dict[str, datetime] = {}
        self._last_success_monotonic: dict[str, float] = {}
        self._last_error_monotonic: dict[str, float] = {}
        self._last_error: dict[str, str] = {}

    def acquire(self, endpoint: str, *, priority: int | None = None) -> None:
        policy = self.policies.get(endpoint, _ApiPolicy(endpoint))
        with self._condition:
            self._sequence += 1
            ticket = (policy.priority if priority is None else priority, self._sequence, endpoint)
            heapq.heappush(self._waiting, ticket)
            while True:
                now = time.monotonic()
                group = policy.group
                due = max(self._last_call.get(group, 0.0) + policy.min_gap, self._cooldown_until.get(group, 0.0))
                group_policy = policy
                for queued in self._waiting:
                    queued_policy = self.policies.get(queued[2], _ApiPolicy(queued[2]))
                    if queued_policy.group == group:
                        group_policy = queued_policy
                        break
                queue = self._calls[group]
                longest_window = max((seconds for seconds, _ in group_policy.windows), default=1)
                while queue and now - queue[0] >= longest_window:
                    queue.popleft()
                for seconds, max_count in group_policy.windows:
                    matching = [stamp for stamp in queue if now - stamp < seconds]
                    if len(matching) >= max_count:
                        due = max(due, matching[0] + seconds)
                if self._waiting[0] == ticket and due <= now:
                    heapq.heappop(self._waiting)
                    self._last_call[group] = now
                    self._calls[group].append(now)
                    self._endpoint_calls[endpoint].append(now)
                    self._requests[endpoint] += 1
                    self._condition.notify_all()
                    return
                self._condition.wait(timeout=max(0.01, min(1.0, due - now)) if due > now else 0.1)

    def record_success(self, endpoint: str) -> None:
        policy = self.policies.get(endpoint, _ApiPolicy(endpoint))
        with self._condition:
            self._last_success[endpoint] = datetime.now(timezone.utc)
            self._last_success_monotonic[endpoint] = time.monotonic()
            self._backoff_step[policy.group] = 0
            self._cooldown_until.pop(policy.group, None)
            self._last_error.pop(endpoint, None)

    def record_error(self, endpoint: str, error: str, *, rate_limited: bool, retry_after: float | None = None) -> datetime | None:
        policy = self.policies.get(endpoint, _ApiPolicy(endpoint))
        with self._condition:
            self._last_error[endpoint] = error[:300]
            self._last_error_monotonic[endpoint] = time.monotonic()
            if not rate_limited:
                self._other_errors[endpoint] += 1
                return None
            self._rate_errors[endpoint] += 1
            step = min(6, self._backoff_step[policy.group])
            delay = min(120.0, 5.0 * (2 ** step))
            delay = max(delay, retry_after or 0.0)
            delay += random.uniform(0.0, min(5.0, delay * 0.2))
            self._backoff_step[policy.group] = step + 1
            self._cooldown_until[policy.group] = max(
                self._cooldown_until.get(policy.group, 0.0), time.monotonic() + delay
            )
            retry_at = datetime.now(timezone.utc) + timedelta(seconds=delay)
            self._condition.notify_all()
        last_success = self._last_success.get(endpoint)
        _append_rate_diagnostic(
            {
                "at": datetime.now(timezone.utc).isoformat(),
                "endpoint": endpoint,
                "request_type": policy.group,
                "response_status": "RATE_LIMITED",
                "classification": "rate_limited",
                "instrument_token": None,
                "retry_count": self._rate_errors[endpoint],
                "next_retry_at": retry_at.isoformat(),
                "last_success_at": last_success.isoformat() if last_success else None,
                "error": error[:300],
            }
        )
        return retry_at

    def status(self) -> dict[str, Any]:
        now = time.monotonic()
        current: dict[str, dict] = {}
        with self._condition:
            for endpoint, policy in self.policies.items():
                calls = self._endpoint_calls[endpoint]
                while calls and now - calls[0] >= 3600:
                    calls.popleft()
                recent = sum(1 for stamp in calls if now - stamp < 60)
                retry_at = self._cooldown_until.get(policy.group)
                status = "RATE LIMITED" if retry_at and retry_at > now else (
                    "FAILED" if self._last_error.get(endpoint) and self._last_error_monotonic.get(endpoint, 0) > self._last_success_monotonic.get(endpoint, 0)
                    else "HEALTHY" if self._requests[endpoint] else "UNKNOWN"
                )
                current[endpoint] = {
                    "status": status,
                    "requests_per_minute": recent,
                    "requests_total": self._requests[endpoint],
                    "rate_limit_errors": self._rate_errors[endpoint],
                    "retry_count": self._rate_errors[endpoint],
                    "other_errors": self._other_errors[endpoint],
                    "last_success_at": self._last_success[endpoint].isoformat() if endpoint in self._last_success else None,
                    "next_retry_at": (
                        (datetime.now(timezone.utc) + timedelta(seconds=max(0.0, retry_at - now))).isoformat()
                        if retry_at and retry_at > now else None
                    ),
                    "last_error": self._last_error.get(endpoint),
                }
            global_status = "RATE LIMITED" if any(v["status"] == "RATE LIMITED" for v in current.values()) else (
                "FAILED" if any(v["status"] == "FAILED" for v in current.values()) else (
                    "HEALTHY" if any(v["status"] == "HEALTHY" for v in current.values()) else "UNKNOWN"
                )
            )
        return {
            "status": global_status,
            "endpoints": current,
            "diagnostics": rate_diagnostic_history(50),
        }


_angel_rate_limiter = AngelApiRateLimiter()
_smartapi_flights_lock = threading.Lock()
_smartapi_flights: dict[tuple[str, str], Future] = {}


def _is_rate_limit_error(value: Any) -> bool:
    text = str(value or "").lower()
    return any(marker in text for marker in (
        "access denied because of exceeding access rate", "52812", "ab1021",
        "too many requests", "rate limit exceeded", "rate limit",
    ))


def _retry_after_seconds(error: BaseException) -> float | None:
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None)
    value = headers.get("Retry-After") if headers else None
    if value is None:
        match = re.search(r"retry[-_ ]after\s*[:=]?\s*(\d+(?:\.\d+)?)", str(error), re.IGNORECASE)
        return max(0.0, float(match.group(1))) if match else None
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        try:
            date_value = email.utils.parsedate_to_datetime(str(value))
            return max(0.0, (date_value - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def smartapi_call(
    endpoint: str,
    call,
    *,
    priority: int | None = None,
    dedupe_key: str | None = None,
) -> Any:
    """Schedule one outbound request through the process-wide Angel limiter."""
    flight_key = (endpoint, dedupe_key) if dedupe_key is not None else None
    leader = True
    future = None
    if flight_key:
        with _smartapi_flights_lock:
            future = _smartapi_flights.get(flight_key)
            if future is None:
                future = Future()
                _smartapi_flights[flight_key] = future
            else:
                leader = False
    if not leader:
        return future.result()
    try:
        _angel_rate_limiter.acquire(endpoint, priority=priority)
        try:
            result = call()
            error_text = (str(result.get("message") or "") + " " + str(result.get("errorcode", ""))) if isinstance(result, dict) else str(result)
            status_code = getattr(result, "status_code", None)
            response_headers = getattr(result, "headers", None)
            if status_code == 429 or _is_rate_limit_error(error_text):
                retry_after = None
                if response_headers:
                    retry_after = _retry_after_seconds(
                        type("RateLimitResponse", (), {
                            "response": type("Response", (), {"headers": response_headers})()
                        })()
                    )
                retry_at = _angel_rate_limiter.record_error(
                    endpoint, error_text or f"HTTP {status_code}",
                    rate_limited=True, retry_after=retry_after,
                )
                raise AngelRateLimited(
                    f"RATE_LIMITED: Angel One {endpoint} request denied; retry after {retry_at.isoformat() if retry_at else 'backoff'}"
                )
            if isinstance(result, dict) and result.get("status") is False:
                _angel_rate_limiter.record_error(
                    endpoint, error_text or "SmartAPI returned status=false", rate_limited=False
                )
            else:
                _angel_rate_limiter.record_success(endpoint)
            if flight_key:
                future.set_result(result)
            return result
        except AngelRateLimited:
            raise
        except Exception as exc:
            if _is_rate_limit_error(exc):
                retry_at = _angel_rate_limiter.record_error(
                    endpoint, str(exc), rate_limited=True,
                    retry_after=_retry_after_seconds(exc),
                )
                raise AngelRateLimited(
                    f"RATE_LIMITED: Angel One {endpoint} request denied; retry after {retry_at.isoformat() if retry_at else 'backoff'}"
                ) from exc
            _angel_rate_limiter.record_error(endpoint, str(exc), rate_limited=False)
            raise
    except BaseException as exc:
        if flight_key and future and not future.done():
            future.set_exception(exc)
            # Retrieve the exception on the leader Future to avoid an unobserved
            # Future warning when the leader is the only caller.
            try:
                future.exception()
            except BaseException:
                pass
        raise
    finally:
        if flight_key:
            with _smartapi_flights_lock:
                _smartapi_flights.pop(flight_key, None)


def smartapi_rate_status() -> dict[str, Any]:
    return _angel_rate_limiter.status()


@dataclass(frozen=True)
class BrokerStatus:
    configured: bool
    state: str
    client_id: str | None
    session_status: str | None
    session_expires_at: datetime | None
    last_connected_at: datetime | None
    last_verified_at: datetime | None
    error: str | None
    has_api_key: bool
    has_pin: bool
    has_totp: bool
    encryption_ready: bool

    def as_schema(self) -> BrokerStatusOut:
        return BrokerStatusOut(
            configured=self.configured,
            state=self.state,
            client_id=self.client_id,
            session_status=self.session_status,
            session_expires_at=self.session_expires_at,
            last_connected_at=self.last_connected_at,
            last_verified_at=self.last_verified_at,
            error=self.error,
            has_api_key=self.has_api_key,
            has_pin=self.has_pin,
            has_totp=self.has_totp,
            encryption_ready=self.encryption_ready,
        )


_sdk_class: Any | None = None
_last_live_balance: Decimal | None = None
_sdk_error: str | None = None
_sdk_lock = threading.Lock()

# Serialises every operation that mutates the broker session. The session
# scheduler and a manual Connect must never authenticate at the same time, so
# both take this guard. Re-entrant because refresh_session falls back to
# authenticate().
_session_lock = threading.RLock()


def session_guard():
    """Hold the broker-session lock across a read-then-act sequence."""
    return _session_lock


def _serialised(fn):
    """Run a session-mutating service call under the session lock."""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with _session_lock:
            return fn(*args, **kwargs)

    return wrapper


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _active_credentials(db: Session) -> AngelApiCredential | None:
    return db.scalar(
        select(AngelApiCredential)
        .where(AngelApiCredential.is_active.is_(True))
        .order_by(AngelApiCredential.id.desc())
        .limit(1)
    )


def _latest_session(db: Session, client_id: str) -> AngelSession | None:
    return db.scalar(
        select(AngelSession)
        .where(AngelSession.client_id == client_id)
        .order_by(AngelSession.created_at.desc(), AngelSession.id.desc())
        .limit(1)
    )


def _current_session(db: Session, client_id: str) -> AngelSession | None:
    """A still-valid connected session wins over a newer failed attempt.

    A failed re-authentication must not hide or invalidate the session that is
    already working; the failed attempt stays in history as evidence.
    """
    connected = db.scalar(
        select(AngelSession)
        .where(
            AngelSession.client_id == client_id,
            AngelSession.status == _SESSION_CONNECTED,
            AngelSession.expires_at.is_not(None),
            AngelSession.expires_at > _utcnow(),
        )
        .order_by(AngelSession.id.desc())
        .limit(1)
    )
    return connected or _latest_session(db, client_id)


def _last_successful_connection(db: Session, client_id: str) -> datetime | None:
    return db.scalar(
        select(func.max(AngelSession.last_connected_at)).where(
            AngelSession.client_id == client_id,
            AngelSession.last_connected_at.is_not(None),
        )
    )


def reconcile_expired_sessions(db: Session) -> int:
    """Mark elapsed broker sessions expired. No broker call is made here."""
    now = _utcnow()
    rows = db.scalars(
        select(AngelSession).where(
            AngelSession.status == _SESSION_CONNECTED,
            AngelSession.expires_at.is_not(None),
            AngelSession.expires_at <= now,
        )
    ).all()
    for row in rows:
        row.status = _SESSION_EXPIRED
        row.error = "Session expired."
        row.updated_at = now
    if rows:
        db.commit()
    return len(rows)


def get_status(db: Session) -> BrokerStatus:
    reconcile_expired_sessions(db)
    credential = _active_credentials(db)
    encryption_ready = key_is_available()
    if credential is None:
        return BrokerStatus(
            configured=False,
            state=STATE_NOT_CONFIGURED,
            client_id=None,
            session_status=None,
            session_expires_at=None,
            last_connected_at=None,
            last_verified_at=None,
            error=None,
            has_api_key=False,
            has_pin=False,
            has_totp=False,
            encryption_ready=encryption_ready,
        )

    latest = _current_session(db, credential.client_id)
    now = _utcnow()
    last_success = _last_successful_connection(db, credential.client_id)
    session_status = latest.status if latest is not None else None
    state = STATE_CONFIGURED
    error: str | None = None

    if latest is not None:
        if latest.status == _SESSION_CONNECTED:
            if latest.expires_at is not None and _as_utc(latest.expires_at) <= now:
                state = STATE_SESSION_EXPIRED
                error = "Session expired. Re-authenticate to continue."
            else:
                state = STATE_CONNECTED
        elif latest.status == _SESSION_EXPIRED:
            state = STATE_SESSION_EXPIRED
            error = latest.error or "Session expired. Re-authenticate to continue."
        elif latest.status == _SESSION_FAILED:
            state = STATE_CONNECTION_FAILED
            error = latest.error or "Angel One authentication failed."
        else:
            # logged_out / superseded: credentials remain usable.
            state = STATE_CONFIGURED

    return BrokerStatus(
        configured=True,
        state=state,
        client_id=credential.client_id,
        session_status=session_status,
        session_expires_at=latest.expires_at if latest else None,
        last_connected_at=last_success,
        last_verified_at=latest.last_verified_at if latest else None,
        error=error,
        has_api_key=bool(credential.api_key_encrypted),
        has_pin=bool(credential.pin_encrypted),
        has_totp=bool(credential.totp_secret_encrypted),
        encryption_ready=encryption_ready,
    )


def _normalise_optional(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise BrokerValidationError("Credential fields must be text.")
    value = value.strip()
    return value or None


def _validate_client_id(value: str | None) -> str:
    value = _normalise_optional(value)
    if not value or not _CLIENT_RE.fullmatch(value):
        raise BrokerValidationError("Client ID must be 4–32 letters or digits.", "client_id")
    return value


def _validate_api_key(value: str | None) -> str:
    value = _normalise_optional(value)
    if not value or not 8 <= len(value) <= 256:
        raise BrokerValidationError("API key must be between 8 and 256 characters.", "api_key")
    if any(ord(ch) < 33 or ord(ch) > 126 for ch in value):
        raise BrokerValidationError("API key contains unsupported characters.", "api_key")
    return value


def _validate_pin(value: str | None) -> str:
    value = _normalise_optional(value)
    if not value or not _PIN_RE.fullmatch(value):
        raise BrokerValidationError("PIN must be 4–8 digits.", "pin")
    return value


def _validate_totp_secret(value: str | None) -> str:
    value = _normalise_optional(value)
    if not value:
        raise BrokerValidationError("TOTP secret is required.", "totp_secret")
    normalised = re.sub(r"[\s-]", "", value).upper().rstrip("=")
    if not _TOTP_RE.fullmatch(normalised):
        raise BrokerValidationError("TOTP secret must be a valid Base32 seed.", "totp_secret")
    try:
        pyotp.TOTP(normalised).now()
    except Exception as exc:  # noqa: BLE001 - validation must not echo the seed
        raise BrokerValidationError("TOTP secret must be a valid Base32 seed.", "totp_secret") from exc
    return normalised


def _record_audit(
    db: Session,
    *,
    action: str,
    detail: str,
    level: str = "info",
    status: str = "info",
    actor_id: int | None = None,
) -> None:
    db.add(
        AgentActivityLog(
            agent="broker",
            action=action,
            status=status,
            detail=detail,
            context={"actor_id": actor_id} if actor_id else None,
        )
    )
    db.add(
        SystemLog(
            level=level,
            logger="broker",
            message=detail,
            context={"actor_id": actor_id} if actor_id else None,
        )
    )


def _invalidate_sessions(db: Session, client_ids: set[str], now: datetime) -> None:
    if not client_ids:
        return
    # Every existing session belongs to the previous credentials. This includes
    # failed/expired rows, otherwise an old failure would keep the UI in
    # CONNECTION FAILED after the operator has supplied corrected credentials.
    rows = db.scalars(
        select(AngelSession).where(AngelSession.client_id.in_(client_ids))
    ).all()
    for row in rows:
        row.status = _SESSION_SUPERSEDED
        row.error = "Superseded by a newer broker configuration."
        row.expires_at = now
        row.updated_at = now
        # Old session material is no longer useful once credentials change.
        row.jwt_encrypted = None
        row.refresh_token_encrypted = None
        row.feed_token_encrypted = None


@_serialised
def save_credentials(
    db: Session,
    *,
    client_id: str | None,
    api_key: str | None,
    pin: str | None,
    totp_secret: str | None,
    actor_id: int | None,
    update: bool,
) -> BrokerStatus:
    provided = {
        "api_key": _normalise_optional(api_key),
        "pin": _normalise_optional(pin),
        "totp_secret": _normalise_optional(totp_secret),
    }
    normalised_client = _normalise_optional(client_id)
    existing = _active_credentials(db)
    now = _utcnow()

    if update:
        if existing is None:
            raise BrokerNotConfigured("No Angel One credentials are configured.")
        if normalised_client is None:
            normalised_client = existing.client_id
        else:
            normalised_client = _validate_client_id(normalised_client)

        client_changed = normalised_client != existing.client_id
        if client_changed:
            # Stored secrets are bound to the old client ID and must not be
            # silently reused for a different Angel One account.
            missing = [name for name, value in provided.items() if not value]
            if missing:
                raise BrokerValidationError(
                    "Changing Client ID also requires API key, PIN and TOTP secret.",
                    "client_id",
                )
        if not client_changed and not any(provided.values()):
            raise BrokerValidationError("Provide at least one credential field to update.")

        encrypted: dict[str, str] = {}
        if provided["api_key"]:
            encrypted["api_key_encrypted"] = encrypt_secret(_validate_api_key(provided["api_key"]))
        if provided["pin"]:
            encrypted["pin_encrypted"] = encrypt_secret(_validate_pin(provided["pin"]))
        if provided["totp_secret"]:
            encrypted["totp_secret_encrypted"] = encrypt_secret(
                _validate_totp_secret(provided["totp_secret"])
            )

        old_client = existing.client_id
        for column, value in encrypted.items():
            setattr(existing, column, value)
        existing.client_id = normalised_client
        existing.key_version = "v1"
        existing.updated_at = now
        _invalidate_sessions(db, {old_client, normalised_client}, now)
        _record_audit(
            db,
            action="angel_one.credentials.update",
            detail="Angel One broker credentials updated.",
            actor_id=actor_id,
        )
    else:
        if existing is not None:
            raise BrokerAlreadyConfigured("Angel One credentials are already configured.")
        if not normalised_client or not provided["api_key"] or not provided["pin"] or not provided["totp_secret"]:
            raise BrokerValidationError(
                "Client ID, API key, PIN and TOTP secret are all required.",
            )
        normalised_client = _validate_client_id(normalised_client)
        credential = AngelApiCredential(
            client_id=normalised_client,
            api_key_encrypted=encrypt_secret(_validate_api_key(provided["api_key"])),
            pin_encrypted=encrypt_secret(_validate_pin(provided["pin"])),
            totp_secret_encrypted=encrypt_secret(_validate_totp_secret(provided["totp_secret"])),
            key_version="v1",
            is_active=True,
        )
        db.add(credential)
        _record_audit(
            db,
            action="angel_one.credentials.create",
            detail="Angel One broker credentials saved.",
            actor_id=actor_id,
        )

    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise BrokerAlreadyConfigured(
            "An active Angel One credential record already exists for that Client ID."
        ) from exc
    return get_status(db)


def _sdk() -> Any:
    """Load the official SDK lazily and silence its request logger.

    The SDK's error logger includes request parameters and headers, so it must
    never be allowed to emit an authentication request.
    """
    global _sdk_class, _sdk_error
    with _sdk_lock:
        if _sdk_class is not None:
            return _sdk_class
        if _sdk_error is not None:
            raise BrokerSdkUnavailable(
                "The official Angel One SmartAPI SDK is unavailable on the server."
            )
        try:
            from SmartApi import smartConnect as sdk_module
            from SmartApi import SmartConnect

            sdk_module.logger.disabled = True
            sdk_module.logger.setLevel(logging.CRITICAL + 1)
            _sdk_class = SmartConnect
            return _sdk_class
        except Exception as exc:  # noqa: BLE001
            _sdk_error = type(exc).__name__
            logger.error("Angel One SmartAPI SDK unavailable (%s).", _sdk_error)
            raise BrokerSdkUnavailable(
                "The official Angel One SmartAPI SDK is unavailable on the server."
            ) from exc


def _token_expiry(token: str | None) -> datetime | None:
    if not token:
        return None
    raw = token[7:] if token.startswith("Bearer ") else token
    parts = raw.split(".")
    if len(parts) < 2:
        return None
    try:
        payload = json.loads(
            base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)).decode("utf-8")
        )
        exp = int(payload["exp"])
        return datetime.fromtimestamp(exp, tz=timezone.utc)
    except (ValueError, KeyError, TypeError, json.JSONDecodeError):
        return None


def _sanitise_error(value: Any, secrets: list[str | None]) -> str:
    text = str(value or "").strip()
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[redacted]")
    text = " ".join(text.split())
    if not text:
        return "Angel One authentication failed."
    return text[:300]


def _response_message(response: Any, secrets: list[str | None]) -> str:
    if isinstance(response, dict):
        message = response.get("message") or response.get("error") or response.get("errorcode")
        if message:
            return _sanitise_error(message, secrets)
    return "Angel One authentication failed."


def _supersede_for_login(db: Session, client_id: str, now: datetime) -> None:
    rows = db.scalars(
        select(AngelSession).where(
            AngelSession.client_id == client_id,
            AngelSession.status.in_((_SESSION_CONNECTED, "refreshing")),
        )
    ).all()
    for row in rows:
        row.status = _SESSION_SUPERSEDED
        row.error = "Superseded by a newer verified session."
        row.expires_at = now
        row.updated_at = now
        row.jwt_encrypted = None
        row.refresh_token_encrypted = None
        row.feed_token_encrypted = None


def _store_connected_session(
    db: Session,
    *,
    client_id: str,
    jwt_token: str,
    refresh_token: str,
    feed_token: str | None,
    actor_id: int | None,
    message: str,
) -> BrokerActionResult:
    now = _utcnow()
    expires_at = _token_expiry(jwt_token) or (now + timedelta(hours=_FALLBACK_SESSION_HOURS))
    _supersede_for_login(db, client_id, now)
    db.add(
        AngelSession(
            client_id=client_id,
            jwt_encrypted=encrypt_secret(jwt_token),
            refresh_token_encrypted=encrypt_secret(refresh_token),
            feed_token_encrypted=encrypt_secret(feed_token) if feed_token else None,
            status=_SESSION_CONNECTED,
            error=None,
            expires_at=expires_at,
            last_connected_at=now,
            last_verified_at=now,
            updated_at=now,
        )
    )
    _record_audit(
        db,
        action="angel_one.auth.connect",
        detail="Angel One session authenticated and profile verified.",
        actor_id=actor_id,
    )
    db.commit()
    status = get_status(db)
    return BrokerActionResult(ok=True, state=status.state, message=message, status=status.as_schema())


def _record_failure(
    db: Session, *, client_id: str, message: str, actor_id: int | None
) -> BrokerActionResult:
    now = _utcnow()
    # Deliberately no supersede here: a failed attempt must leave any working
    # session in place. Only a successful login replaces the current session.
    db.add(
        AngelSession(
            client_id=client_id,
            status=_SESSION_FAILED,
            error=message,
            expires_at=now,
            last_verified_at=now,
            updated_at=now,
        )
    )
    _record_audit(
        db,
        action="angel_one.auth.failed",
        detail="Angel One authentication failed.",
        level="warning",
        status="error",
        actor_id=actor_id,
    )
    db.commit()
    status = get_status(db)
    return BrokerActionResult(
        ok=False,
        state=status.state,
        message=message,
        status=status.as_schema(),
    )


def _decrypt_credentials(credential: AngelApiCredential) -> tuple[str, str, str]:
    try:
        return (
            decrypt_secret(credential.api_key_encrypted),
            decrypt_secret(credential.pin_encrypted),
            decrypt_secret(credential.totp_secret_encrypted),
        )
    except CredentialCipherError as exc:
        raise CredentialCipherError("Stored broker credentials could not be decrypted.") from exc


@_serialised
def authenticate(db: Session, *, actor_id: int | None) -> BrokerActionResult:
    credential = _active_credentials(db)
    if credential is None:
        raise BrokerNotConfigured("Angel One credentials are not configured.")
    if not key_is_available():
        raise CredentialKeyError("Broker credential encryption is not configured.")

    api_key, pin, totp_secret = _decrypt_credentials(credential)
    secrets = [api_key, pin, totp_secret, credential.client_id]
    try:
        totp = pyotp.TOTP(totp_secret).now()
    except Exception as exc:  # noqa: BLE001
        message = "Stored TOTP secret is invalid."
        return _record_failure(db, client_id=credential.client_id, message=message, actor_id=actor_id)

    sdk_class = _sdk()  # availability errors are operational, not auth failures
    try:
        sdk = sdk_class(api_key)
        # The official SDK performs getProfile inside generateSession. Wrap it
        # too so that nested authentication traffic shares the common limiter.
        original_get_profile = sdk.getProfile
        sdk.getProfile = lambda token: smartapi_call(
            "profile", lambda: original_get_profile(token), priority=2
        )
        result = smartapi_call("login", lambda: sdk.generateSession(credential.client_id, pin, totp), priority=1)
        if not isinstance(result, dict) or result.get("status") is not True:
            raise BrokerAuthFailed(_response_message(result, secrets))

        jwt_token = getattr(sdk, "access_token", None) or (
            (result.get("data") or {}).get("jwtToken") if isinstance(result, dict) else None
        )
        refresh_token = getattr(sdk, "refresh_token", None) or (
            (result.get("data") or {}).get("refreshToken") if isinstance(result, dict) else None
        )
        feed_token = getattr(sdk, "feed_token", None) or (
            (result.get("data") or {}).get("feedToken") if isinstance(result, dict) else None
        )
        if not jwt_token or not refresh_token:
            raise BrokerAuthFailed("Angel One did not return a usable session.")
        secrets.extend([str(jwt_token), str(refresh_token), str(feed_token or "")])

        # generateSession returns the successful getProfile payload.
        if not isinstance(result.get("data"), dict) or not result["data"].get("clientcode"):
            raise BrokerAuthFailed("Angel One profile verification returned no client identity.")

        return _store_connected_session(
            db,
            client_id=credential.client_id,
            jwt_token=str(jwt_token).removeprefix("Bearer "),
            refresh_token=str(refresh_token),
            feed_token=str(feed_token) if feed_token else None,
            actor_id=actor_id,
            message="Angel One session authenticated and profile verified.",
        )
    except BrokerAuthFailed as exc:
        return _record_failure(
            db,
            client_id=credential.client_id,
            message=_sanitise_error(str(exc), secrets),
            actor_id=actor_id,
        )
    except AngelRateLimited as exc:
        return _record_failure(
            db, client_id=credential.client_id,
            message=str(exc), actor_id=actor_id,
        )
    except (CredentialKeyError, BrokerSdkUnavailable):
        raise
    except Exception as exc:  # noqa: BLE001 - never log or return the request payload
        logger.warning("Angel One authentication error (%s).", type(exc).__name__)
        return _record_failure(
            db,
            client_id=credential.client_id,
            message="Angel One authentication failed. Check credentials and network connectivity.",
            actor_id=actor_id,
        )


@_serialised
def refresh_session(db: Session, *, actor_id: int | None) -> BrokerActionResult:
    credential = _active_credentials(db)
    if credential is None:
        raise BrokerNotConfigured("Angel One credentials are not configured.")
    if not key_is_available():
        raise CredentialKeyError("Broker credential encryption is not configured.")

    latest = _latest_session(db, credential.client_id)
    if latest is None or not latest.refresh_token_encrypted:
        # No refresh material exists; a real TOTP login is the supported path.
        return authenticate(db, actor_id=actor_id)

    api_key, _, _ = _decrypt_credentials(credential)
    secrets = [api_key, credential.client_id]
    try:
        refresh_token = decrypt_secret(latest.refresh_token_encrypted)
        jwt_token = decrypt_secret(latest.jwt_encrypted) if latest.jwt_encrypted else None
        sdk_class = _sdk()
        sdk = sdk_class(api_key)
        sdk.setRefreshToken(refresh_token)
        if jwt_token:
            sdk.setAccessToken(jwt_token)
        response = smartapi_call(
            "token_refresh", lambda: sdk.generateToken(refresh_token), priority=1
        )
        if not isinstance(response, dict) or response.get("status") is not True:
            raise BrokerAuthFailed(_response_message(response, secrets))
        data = response.get("data") or {}
        new_jwt = data.get("jwtToken") or getattr(sdk, "access_token", None)
        new_feed = data.get("feedToken") or getattr(sdk, "feed_token", None)
        new_refresh = data.get("refreshToken") or refresh_token
        if not new_jwt:
            raise BrokerAuthFailed("Angel One did not return a refreshed token.")
        secrets.extend([str(new_jwt), str(new_feed or ""), str(new_refresh)])
        sdk.setAccessToken(str(new_jwt).removeprefix("Bearer "))
        profile = smartapi_call("profile", lambda: sdk.getProfile(new_refresh), priority=2)
        if not isinstance(profile, dict) or profile.get("status") is not True:
            raise BrokerAuthFailed(_response_message(profile, secrets))
        return _store_connected_session(
            db,
            client_id=credential.client_id,
            jwt_token=str(new_jwt).removeprefix("Bearer "),
            refresh_token=str(new_refresh),
            feed_token=str(new_feed) if new_feed else None,
            actor_id=actor_id,
            message="Angel One session refreshed and verified.",
        )
    except (BrokerSdkUnavailable, CredentialKeyError, CredentialCipherError, AngelRateLimited):
        raise
    except Exception as exc:  # noqa: BLE001
        logger.info("Angel One refresh failed (%s); attempting TOTP re-authentication.", type(exc).__name__)
        # SmartAPI refresh tokens can expire independently. A fresh TOTP login
        # is a real authentication, not a synthetic session.
        result = authenticate(db, actor_id=actor_id)
        if result.ok:
            result.message = "Angel One session recreated from stored credentials."
        return result


def sdk_client(api_key: str) -> Any:
    """Create a SmartAPI client for quote/candle calls.

    The SDK constructor performs no network call; callers must set the access
    token returned by :func:`session_material` before making a request.
    """
    return _sdk()(api_key)


def session_material(db: Session) -> dict[str, str] | None:
    """Decrypted material for a *verified, unexpired* session.

    Returns ``None`` when no usable session exists. This is the only way other
    services obtain broker tokens; the decryption path stays in one place.
    """
    reconcile_expired_sessions(db)
    credential = _active_credentials(db)
    if credential is None:
        return None
    latest = _latest_session(db, credential.client_id)
    if latest is None or latest.status != _SESSION_CONNECTED:
        return None
    if latest.expires_at is not None and _as_utc(latest.expires_at) <= _utcnow():
        return None
    if not latest.jwt_encrypted:
        return None
    try:
        return {
            "client_id": credential.client_id,
            "api_key": decrypt_secret(credential.api_key_encrypted),
            "jwt": decrypt_secret(latest.jwt_encrypted),
            "feed_token": decrypt_secret(latest.feed_token_encrypted)
            if latest.feed_token_encrypted
            else "",
        }
    except CredentialCipherError as exc:
        raise CredentialCipherError("Stored broker session could not be decrypted.") from exc


@_serialised
def logout_session(db: Session, *, actor_id: int | None) -> BrokerActionResult:
    credential = _active_credentials(db)
    if credential is None:
        raise BrokerNotConfigured("Angel One credentials are not configured.")

    latest = _latest_session(db, credential.client_id)
    now = _utcnow()
    if latest is None:
        # Record the operator's intent even with nothing to log out, so the
        # session scheduler does not sign them straight back in.
        db.add(
            AngelSession(
                client_id=credential.client_id,
                status=_SESSION_LOGGED_OUT,
                expires_at=now,
                updated_at=now,
            )
        )
        db.commit()
        status = get_status(db)
        return BrokerActionResult(
            ok=True,
            state=status.state,
            message="No broker session exists.",
            status=status.as_schema(),
        )

    remote_ok = False
    if latest.jwt_encrypted:
        try:
            api_key, _, _ = _decrypt_credentials(credential)
            jwt_token = decrypt_secret(latest.jwt_encrypted)
            sdk_class = _sdk()
            sdk = sdk_class(api_key)
            sdk.setAccessToken(jwt_token)
            response = smartapi_call(
                "logout", lambda: sdk.terminateSession(credential.client_id), priority=1
            )
            remote_ok = isinstance(response, dict) and response.get("status") is True
        except Exception as exc:  # noqa: BLE001
            logger.info("Angel One remote logout unavailable (%s); invalidating locally.", type(exc).__name__)

    now = _utcnow()
    rows = db.scalars(
        select(AngelSession).where(AngelSession.client_id == credential.client_id)
    ).all()
    for row in rows:
        if row.status in (_SESSION_CONNECTED, _SESSION_EXPIRED, "refreshing"):
            row.status = _SESSION_LOGGED_OUT
            row.error = None
            row.expires_at = now
            row.updated_at = now
        row.jwt_encrypted = None
        row.refresh_token_encrypted = None
        row.feed_token_encrypted = None

    # Explicit logout intent for this point in time, independent of which rows
    # happened to be invalidated above.
    db.add(
        AngelSession(
            client_id=credential.client_id,
            status=_SESSION_LOGGED_OUT,
            expires_at=now,
            updated_at=now,
        )
    )
    _record_audit(
        db,
        action="angel_one.session.logout",
        detail="Angel One broker session invalidated.",
        actor_id=actor_id,
    )
    db.commit()
    status = get_status(db)
    message = "Broker session ended." if remote_ok else "Broker session invalidated locally."
    return BrokerActionResult(ok=True, state=status.state, message=message, status=status.as_schema())


def get_rms(db: Session) -> dict[str, Any] | None:
    """Fetch Angel One RMS (risk management system) limits/balance.

    Returns the ``data`` dict from the broker response, or ``None`` when no
    usable session exists or the call fails. Used to show live capital.
    Retries once on transient failure.
    """
    material = session_material(db)
    if material is None:
        return None
    for attempt in range(2):
        try:
            sdk = sdk_client(material["api_key"])
            sdk.setAccessToken(material["jwt"])
            response = smartapi_call("rms", sdk.rmsLimit, priority=4)
        except Exception as exc:  # noqa: BLE001 - broker call must not crash callers
            logger.info("Angel One RMS call failed (%s).", type(exc).__name__)
            response = None
            if isinstance(exc, AngelRateLimited):
                break
        if isinstance(response, dict) and response.get("status") is True:
            data = response.get("data")
            if isinstance(data, dict):
                return data
        if attempt == 0:
            import time
            time.sleep(0.5)
    return None


def live_balance(db: Session) -> Decimal | None:
    """Best-effort current balance from Angel One RMS.

    Caches the last successful value so a transient RMS failure does not make
    the displayed capital flip back to the configured paper value.
    """
    global _last_live_balance
    data = get_rms(db)
    if data:
        for key in ("net", "availablecash", "availableCash", "available_cash"):
            value = data.get(key)
            if value is None:
                continue
            try:
                balance = Decimal(str(value))
                _last_live_balance = balance
                return balance
            except (TypeError, ValueError, ArithmeticError):
                continue
    return _last_live_balance


__all__ = [
    "BrokerAlreadyConfigured",
    "BrokerAuthFailed",
    "BrokerError",
    "AngelApiRateLimiter",
    "AngelRateLimited",
    "BrokerNotConfigured",
    "BrokerSdkUnavailable",
    "BrokerStatus",
    "BrokerValidationError",
    "authenticate",
    "get_status",
    "logout_session",
    "reconcile_expired_sessions",
    "refresh_session",
    "save_credentials",
    "sdk_client",
    "smartapi_call",
    "smartapi_rate_status",
    "session_guard",
    "session_material",
    "get_rms",
    "live_balance",
]
