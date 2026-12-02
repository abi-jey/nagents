"""Same-origin loopback boundary. This is not authentication against local users."""

import re
import secrets
from typing import TYPE_CHECKING
from urllib.parse import parse_qsl

from starlette.datastructures import Headers
from starlette.responses import JSONResponse

from .wire import boundary

if TYPE_CHECKING:
    from starlette.types import ASGIApp
    from starlette.types import Message
    from starlette.types import Receive
    from starlette.types import Scope
    from starlette.types import Send

MAX_BODY = 64 * 1024
SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "microphone=(self), camera=()",
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; "
        "media-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; font-src 'self'; "
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    ),
}


class LocalOnly:
    def __init__(
        self, app: "ASGIApp", *, authority: str, token: str, enforce_authority: bool = True, origin: str = ""
    ) -> None:
        self.app = app
        self.authority = authority
        self.origin = origin or f"http://{authority}"
        self.token = token
        # A non-loopback bind has no single trusted authority to compare against,
        # so the exact Host/Origin checks are skipped. The per-process token,
        # same-origin fetch metadata, query, method, and path checks still apply.
        self.enforce_authority = enforce_authority

    async def __call__(self, scope: "Scope", receive: "Receive", send: "Send") -> None:
        if self.enforce_authority:
            boundary(scope, origin=self.origin, authority=self.authority)
        if scope["type"] == "websocket":
            headers = Headers(scope=scope)
            protocols = [
                part.strip() for value in headers.getlist("sec-websocket-protocol") for part in value.split(",")
            ]
            tokens = [
                protocol.removeprefix("ngn.token.") for protocol in protocols if protocol.startswith("ngn.token.")
            ]
            path = scope["path"]
            expected = (
                "ngn.events.v1"
                if path == "/api/events"
                else "ngn.live.v2"
                if re.fullmatch(r"/api/live/sessions/[A-Za-z0-9_-]{1,128}/audio", path)
                else ""
            )
            checks = (
                (not expected, "websocket_route"),
                (bool(scope["query_string"]), "query_not_allowed"),
                (self.enforce_authority and headers.getlist("host") != [self.authority], "host_mismatch"),
                (self.enforce_authority and headers.getlist("origin") != [self.origin], "origin_required_or_mismatch"),
                (headers.get("sec-fetch-site", "") not in {"", "none", "same-origin"}, "fetch_site_rejected"),
                (len(protocols) != 2 or protocols.count(expected) != 1, "websocket_protocol"),
                (len(tokens) != 1 or not secrets.compare_digest(tokens[0].encode(), self.token.encode()), "web_token"),
            )
            reason = next((reason for failed, reason in checks if failed), "")
            if reason:
                boundary(scope, reason=reason)
                await send({"type": "websocket.close", "code": 1008})
                return
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def secure_send(message: "Message") -> None:
            if message["type"] == "http.response.start":
                headers = {key.lower().encode(): value.encode() for key, value in SECURITY_HEADERS.items()}
                message["headers"] = [(k, v) for k, v in message.get("headers", []) if k not in headers]
                message["headers"].extend(headers.items())
            await send(message)

        async def reject(status: int, detail: str, reason: str) -> None:
            boundary(scope, reason=reason)
            await JSONResponse({"detail": detail}, status_code=status)(scope, receive, secure_send)

        headers = Headers(scope=scope)
        remote_callback = False
        if scope["path"] == "/remote-agent-login/callback" and scope["method"] == "GET":
            raw_query = scope["query_string"]
            scope["query_string"] = b""  # Never log an OAuth authorization code in the access URL.
            try:
                if len(raw_query) > 16384:
                    raise ValueError
                pairs = parse_qsl(
                    raw_query.decode("ascii"), keep_blank_values=True, strict_parsing=True, max_num_fields=4
                )
                values = dict(pairs)
                if (
                    len(values) != len(pairs)
                    or set(values) - {"state", "code", "error", "error_description"}
                    or not re.fullmatch(r"[A-Za-z0-9_-]{40,128}", values.get("state", ""))
                    or bool(values.get("code")) == bool(values.get("error"))
                ):
                    raise ValueError
                scope["ngn.remote_callback"] = values
                remote_callback = True
            except (ValueError, UnicodeError):
                await reject(400, "Invalid remote sign-in callback", "remote_callback_invalid")
                return
        # External links and OAuth redirect chains enter from another site.
        # Only the static top-level document is safe to navigate into; APIs,
        # bootstrap, embedded documents and WebSockets keep their boundary.
        browser_navigation = remote_callback or (
            scope["method"] == "GET"
            and scope["path"] in {"/", "/dashboard"}
            and headers.getlist("sec-fetch-mode") == ["navigate"]
            and headers.getlist("sec-fetch-dest") == ["document"]
        )
        origin = self.origin
        if self.enforce_authority and headers.getlist("host") != [self.authority]:
            await reject(403, "Untrusted Host. Open the exact loopback URL printed by ngn serve.", "host_mismatch")
            return
        if not browser_navigation and headers.get("sec-fetch-site", "") not in {"", "none", "same-origin"}:
            await reject(403, "Same-origin requests only.", "fetch_site_rejected")
            return
        if (
            not browser_navigation
            and self.enforce_authority
            and headers.getlist("origin")
            and headers.getlist("origin") != [origin]
        ):
            await reject(403, "Same-origin requests only.", "origin_mismatch")
            return
        path = scope["path"]
        if "\\" in path or any(part in {".", ".."} for part in path.split("/")):
            await reject(404, "Not found.", "invalid_path")
            return
        # Only bounded, non-secret cursor, delegation, settings and skill root selectors are accepted.
        # Other queries (including duplicate parameters and tokens) remain rejected.
        live_cursor = (
            scope["method"] == "GET"
            and re.fullmatch(r"/api/live/sessions/[A-Za-z0-9_-]{1,128}", path) is not None
            and re.fullmatch(rb"after=[0-9]{1,16}", scope["query_string"]) is not None
        )
        voice_scope = (
            scope["method"] == "GET"
            and path in {"/api/live/settings", "/api/live/instructions"}
            and (
                scope["query_string"] in {b"scope=global", b"scope=workspace"}
                or re.fullmatch(
                    rb"(?:scope=agent&agent=[A-Za-z0-9_-]{1,128}|agent=[A-Za-z0-9_-]{1,128}&scope=agent)",
                    scope["query_string"],
                )
                is not None
            )
        )
        skill_scope = (
            scope["method"] == "GET"
            and path == "/api/skills"
            and re.fullmatch(rb"session_id=ngn-[A-Za-z0-9-]{1,76}", scope["query_string"]) is not None
        )
        agent_settings_query = (
            scope["method"] == "GET"
            and path == "/api/agent-settings"
            and re.fullmatch(
                rb"(?:scope=(?:global|workspace|agent)(?:&agent=[A-Za-z0-9_-]{1,128})?|"
                rb"agent=[A-Za-z0-9_-]{1,128}(?:&scope=(?:global|workspace|agent))?)",
                scope["query_string"],
            )
            is not None
        )
        task_history_query = False
        if (
            scope["method"] == "GET"
            and re.fullmatch(r"/api/sessions/ngn-[A-Za-z0-9-]{1,76}/tasks/[A-Za-z0-9_-]{1,128}", path)
            and len(scope["query_string"]) <= 80
        ):
            try:
                pairs = parse_qsl(
                    scope["query_string"].decode("ascii"), keep_blank_values=True, strict_parsing=True, max_num_fields=2
                )
                task_history_query = (
                    bool(pairs)
                    and len({key for key, _ in pairs}) == len(pairs)
                    and all(
                        (key == "limit" and value.isascii() and value.isdigit() and 1 <= int(value) <= 200)
                        or (key == "before" and value.isascii() and value.isdigit() and 0 <= int(value) <= 2**63 - 1)
                        for key, value in pairs
                    )
                )
            except (ValueError, UnicodeError):
                pass
        delegation_query = False
        if (
            scope["method"] == "GET"
            and len(scope["query_string"]) <= 4096
            and re.fullmatch(r"/api/live/sessions/[A-Za-z0-9_-]{1,128}/delegation-details", path)
        ):
            try:
                query = scope["query_string"].decode("ascii")
                if re.search(r"%(?![0-9a-fA-F]{2})", query):
                    raise ValueError("Invalid query encoding")
                pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True, max_num_fields=1, errors="strict")
                delegation_query = (
                    len(pairs) == 1
                    and pairs[0][0] == "delegation_id"
                    and 0 < len(pairs[0][1]) <= 256
                    and bool(pairs[0][1].strip())
                )
            except (ValueError, UnicodeError):
                pass
        reasoning_query = False
        if scope["method"] == "GET" and path == "/api/reasoning-options" and len(scope["query_string"]) <= 4096:
            try:
                query = scope["query_string"].decode("ascii")
                if re.search(r"%(?![0-9a-fA-F]{2})", query):
                    raise ValueError("Invalid query encoding")
                pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True, max_num_fields=3, errors="strict")
                reasoning_query = (
                    bool(pairs)
                    and len({key for key, _ in pairs}) == len(pairs)
                    and all(
                        key in {"scope", "provider", "model"} and (not value or value.isprintable())
                        for key, value in pairs
                    )
                )
            except (ValueError, UnicodeError):
                pass
        if scope["query_string"] and not (
            live_cursor
            or voice_scope
            or agent_settings_query
            or skill_scope
            or delegation_query
            or task_history_query
            or reasoning_query
        ):
            await reject(400, "Query parameters are not supported. Do not put tokens in URLs.", "query_not_allowed")
            return
        method = scope["method"]
        if path.startswith("/api/") and not (path == "/api/bootstrap" and method == "GET"):
            tokens = headers.getlist("x-ngn-token")
            if len(tokens) != 1 or not secrets.compare_digest(tokens[0].encode(), self.token.encode()):
                await reject(403, "Invalid web token. Reconnect to this ngn serve instance.", "web_token")
                return
        if method not in {"GET", "HEAD", "POST", "PUT", "DELETE"}:
            await reject(405, "Method not allowed.", "method_not_allowed")
            return
        if method in {"POST", "PUT", "DELETE"}:
            if self.enforce_authority and headers.getlist("origin") != [origin]:
                await reject(403, "An exact same-origin Origin header is required.", "origin_required_or_mismatch")
                return
            parts = path.split("/")
            if method == "POST" and len(parts) == 6 and parts[1:3] == ["api", "sessions"] and parts[4] == "uploads":
                # Authentication precedes streaming. The dedicated route enforces
                # MIME, actual byte counts, concurrency and a read deadline.
                await self.app(scope, receive, secure_send)
                return
            if headers.get("content-type", "").lower() not in {"application/json", "application/json; charset=utf-8"}:
                await reject(415, "Use application/json.", "content_type")
                return
            body = bytearray()
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body.extend(message.get("body", b""))
                if len(body) > MAX_BODY:
                    await reject(413, "Request body exceeds 64 KiB.", "body_limit")
                    return
                if not message.get("more_body", False):
                    break
            delivered = False

            async def buffered_receive() -> "Message":
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": bytes(body), "more_body": False}
                return await receive()

            await self.app(scope, buffered_receive, secure_send)
        else:
            await self.app(scope, receive, secure_send)
