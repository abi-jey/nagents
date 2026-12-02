"""Container web transport diagnostics. Never serialize raw requests or frames."""

import json
import logging
import secrets
from os import getenv
from time import monotonic
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.datastructures import MutableHeaders

if TYPE_CHECKING:
    from starlette.types import ASGIApp
    from starlette.types import Message
    from starlette.types import Receive
    from starlette.types import Scope
    from starlette.types import Send

logger = logging.getLogger("uvicorn.error")
_KNOWN_PATHS = frozenset(
    {
        "/",
        "/dashboard",
        "/healthz",
        "/api/bootstrap",
        "/api/messages",
        "/api/events",
        "/api/sessions/new",
        "/api/sessions/resume",
        "/remote-agent-login/callback",
        "/oauth2/callback",
        "/oauth2/logout",
        "/oauth2/signed-out",
    }
)
_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "CONNECT", "TRACE"})


def wire_enabled() -> bool:
    return getenv("NGN_WEB_WIRE_LOG", "").strip().lower() in {"1", "true", "on", "yes"}


def boundary(scope: "Scope", *, reason: str = "", origin: str = "", authority: str = "") -> None:
    record = scope.get("ngn.wire")
    if record is not None:
        if reason:
            record["reason"] = reason
        if origin:
            record["expected_origin"] = origin
        if authority:
            record["expected_host"] = authority


def _metadata(headers: Headers, key: str, allowed: frozenset[str]) -> str:
    values = headers.getlist(key)
    if not values:
        return "absent"
    if len(values) != 1:
        return "duplicate"
    return values[0] if values[0] in allowed else "other"


def _origin_state(headers: Headers, expected: str) -> str:
    values = headers.getlist("origin")
    if not values:
        return "absent"
    if len(values) != 1:
        return "duplicate"
    value = values[0]
    if value == expected:
        return "match"
    if value == "null":
        return "null"
    if len(value) > 300 or any(not char.isascii() or ord(char) <= 32 for char in value):
        return "invalid"
    try:
        actual = urlsplit(value)
        target = urlsplit(expected)
        if (
            not actual.hostname
            or actual.username is not None
            or actual.path
            or actual.query
            or actual.fragment
            or actual.scheme not in {"http", "https"}
        ):
            return "invalid"
        if not expected:
            return "present"
        differences = [
            name
            for name, changed in (
                ("scheme", actual.scheme != target.scheme),
                ("host", actual.hostname != target.hostname),
                ("port", actual.port != target.port and actual.hostname == target.hostname),
            )
            if changed
        ]
        return "+".join(differences) or "serialization"
    except ValueError:
        return "invalid"


class WireLog:
    """One HTTP completion record, or WebSocket handshake and completion records."""

    def __init__(self, app: "ASGIApp") -> None:
        self.app = app

    async def __call__(self, scope: "Scope", receive: "Receive", send: "Send") -> None:
        transport = scope["type"]
        if transport not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        rid = secrets.token_hex(12)
        record: dict[str, str] = {"request_id": rid}
        scope["ngn.wire"] = record
        response_status = close_code = 0
        sent_bytes = received_bytes = sent_frames = received_frames = 0
        started = monotonic()
        disconnected = accepted = False
        error = ""

        def emit(event: str) -> None:
            headers = Headers(scope=scope)
            route = getattr(scope.get("route"), "path", None)
            path = scope["path"]
            if route is None:
                route = path if path in _KNOWN_PATHS else "asset" if path.startswith("/assets/") else "unmatched"
            method = scope.get("method", "GET")
            hosts = headers.getlist("host")
            expected_host = record.get("expected_host")
            host_state = (
                "absent"
                if not hosts
                else "duplicate"
                if len(hosts) != 1
                else "present"
                if not expected_host
                else "match"
                if hosts[0] == expected_host
                else "mismatch"
            )
            entry = {
                "event": event,
                "request_id": rid,
                "transport": transport,
                "method": method if method in _METHODS else "OTHER",
                "route": route,
                "status": response_status or None,
                "duration_ms": round((monotonic() - started) * 1000, 2),
                "reason": record.get("reason"),
                "exception": error or None,
                "host": host_state,
                "origin": _origin_state(headers, record.get("expected_origin", "")),
                "fetch_site": _metadata(
                    headers, "sec-fetch-site", frozenset({"same-origin", "same-site", "cross-site", "none"})
                ),
                "fetch_mode": _metadata(
                    headers, "sec-fetch-mode", frozenset({"cors", "no-cors", "same-origin", "navigate", "websocket"})
                ),
                "fetch_dest": _metadata(
                    headers,
                    "sec-fetch-dest",
                    frozenset(
                        {
                            "empty",
                            "document",
                            "script",
                            "style",
                            "image",
                            "font",
                            "worker",
                            "audio",
                            "video",
                        }
                    ),
                ),
                "forwarded": any(
                    key in headers for key in ("forwarded", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-for")
                ),
                "received_bytes": received_bytes,
                "sent_bytes": sent_bytes,
                "disconnected": disconnected,
            }
            if transport == "websocket":
                entry.update(
                    received_frames=received_frames,
                    sent_frames=sent_frames,
                    accepted=accepted,
                    close_code=close_code or None,
                )
            logger.info("web_wire %s", json.dumps(entry, separators=(",", ":"), ensure_ascii=True))

        async def receive_wire() -> "Message":
            nonlocal received_bytes, received_frames, disconnected, close_code
            message = await receive()
            kind = message["type"]
            if kind == "http.request":
                received_bytes += len(message.get("body", b""))
            elif kind == "websocket.receive":
                received_frames += 1
                received_bytes += len(message.get("bytes") or (message.get("text") or "").encode("utf-8"))
            elif kind in {"http.disconnect", "websocket.disconnect"}:
                disconnected = True
                close_code = message.get("code", close_code)
            return message

        async def send_wire(message: "Message") -> None:
            nonlocal response_status, close_code, accepted, sent_frames, sent_bytes
            kind = message["type"]
            if kind in {"http.response.start", "websocket.http.response.start"}:
                response_status = message["status"]
                MutableHeaders(scope=message)["X-Ngn-Request-Id"] = rid
            elif kind in {"http.response.body", "websocket.http.response.body"}:
                sent_bytes += len(message.get("body", b""))
            elif kind == "websocket.accept":
                accepted = True
                response_status = 101
            elif kind == "websocket.send":
                sent_frames += 1
                sent_bytes += len(message.get("bytes") or (message.get("text") or "").encode("utf-8"))
            elif kind == "websocket.close":
                close_code = message.get("code", 1000)
                if not accepted:
                    response_status = 403
            await send(message)
            if kind == "websocket.accept":
                emit("handshake")

        try:
            await self.app(scope, receive_wire, send_wire)
        except BaseException as exc:
            error = type(exc).__name__
            raise
        finally:
            emit("complete")
