import json
from typing import TYPE_CHECKING
from typing import Any

from fastapi import FastAPI
from fastapi import Request
from fastapi import WebSocket
from fastapi.testclient import TestClient

from nagents.web.http.security import LocalOnly
from nagents.web.http.wire import WireLog
from nagents.web.http.wire import wire_enabled

if TYPE_CHECKING:
    from pytest import LogCaptureFixture
    from pytest import MonkeyPatch


def _events(caplog: "LogCaptureFixture") -> list[dict[str, Any]]:
    return [json.loads(msg.removeprefix("web_wire ")) for msg in caplog.messages if msg.startswith("web_wire ")]


def _client() -> TestClient:
    app = FastAPI()

    @app.post("/api/messages")
    async def test_post(request: Request) -> dict[str, Any]:
        return {"echo": await request.json()}

    @app.websocket("/api/events")
    async def test_ws(socket: WebSocket) -> None:
        await socket.accept(subprotocol="ngn.events.v1")
        await socket.send_text(await socket.receive_text())
        await socket.close()

    app.add_middleware(LocalOnly, authority="ngn.example", origin="https://ngn.example", token="test-wire-token")
    app.add_middleware(WireLog)
    return TestClient(app, base_url="https://ngn.example")


def test_http_wire_reasons_safe_metadata_and_correlation(caplog: "LogCaptureFixture") -> None:
    caplog.set_level("INFO", logger="uvicorn.error")
    with _client() as client:
        other_site = client.post(
            "/api/messages?credential=private-query-marker",
            headers={
                "origin": "https://private-host-marker.example",
                "sec-fetch-site": "cross-site",
                "cookie": "session=private-cookie-marker",
                "authorization": "Bearer private-bearer-marker",
            },
        )
        other_origin = client.post("/api/messages", headers={"origin": "null", "sec-fetch-site": "same-origin"})
        success = client.post(
            "/api/messages",
            headers={
                "origin": "https://ngn.example",
                "sec-fetch-site": "same-origin",
                "x-ngn-token": "test-wire-token",
            },
            json={"prompt": "private-prompt-marker"},
        )
    assert [other_site.status_code, other_origin.status_code, success.status_code] == [403, 403, 200]
    assert other_site.json() == other_origin.json()
    first, second, third = _events(caplog)
    assert (first["route"], first["reason"], first["origin"], first["fetch_site"]) == (
        "/api/messages",
        "fetch_site_rejected",
        "host",
        "cross-site",
    )
    assert (second["reason"], second["origin"]) == ("origin_mismatch", "null")
    assert third["origin"] == "match"
    assert third["received_bytes"] > 0 and third["sent_bytes"] > 0
    assert third["request_id"] == success.headers["x-ngn-request-id"]
    assert "private-" not in caplog.text
    assert "test-wire-token" not in caplog.text


def test_websocket_wire_correlates_without_payload(caplog: "LogCaptureFixture") -> None:
    caplog.set_level("INFO", logger="uvicorn.error")
    with (
        _client() as client,
        client.websocket_connect(
            "wss://ngn.example/api/events",
            headers={"origin": "https://ngn.example"},
            subprotocols=["ngn.events.v1", "ngn.token.test-wire-token"],
        ) as socket,
    ):
        socket.send_text("private-frame-marker")
        assert socket.receive_text() == "private-frame-marker"
    handshake, complete = _events(caplog)
    assert handshake["event"] == "handshake" and handshake["status"] == 101
    assert handshake["request_id"] == complete["request_id"]
    assert complete["sent_frames"] == complete["received_frames"] == 1
    assert complete["sent_bytes"] == complete["received_bytes"] == len("private-frame-marker")
    assert "private-frame-marker" not in caplog.text


def test_wire_logging_env(monkeypatch: "MonkeyPatch") -> None:
    monkeypatch.delenv("NGN_WEB_WIRE_LOG", raising=False)
    assert not wire_enabled()
    monkeypatch.setenv("NGN_WEB_WIRE_LOG", "1")
    assert wire_enabled()
    monkeypatch.setenv("NGN_WEB_WIRE_LOG", "0")
    assert not wire_enabled()
