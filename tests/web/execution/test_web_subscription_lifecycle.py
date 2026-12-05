"""Consistent checkpoints and responsive, bounded subscription ownership."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from contextlib import suppress
from threading import Event as ThreadEvent
from typing import TYPE_CHECKING
from typing import TypeVar
from typing import cast

import aiosqlite
import pytest
from fastapi import HTTPException
from starlette.websockets import WebSocket

from nagents.web.execution import subscriptions
from nagents.web.execution.subscriptions import EventBus
from tests.support.channels import site
from tests.support.hang_guard import HANG_GUARD

if TYPE_CHECKING:
    from collections.abc import Awaitable
    from collections.abc import Callable
    from pathlib import Path

    from starlette.types import Message

    from tests.support.channels import Site

pytestmark = pytest.mark.requires_posix
T = TypeVar("T")


class Peer:
    """Real Starlette WebSocket with explicit ASGI input/output and no network."""

    def __init__(self) -> None:
        self.incoming: asyncio.Queue[Message] = asyncio.Queue()
        self.outgoing: asyncio.Queue[Message] = asyncio.Queue()
        self.incoming.put_nowait({"type": "websocket.connect"})
        self.socket = WebSocket({"type": "websocket"}, self.incoming.get, self.outgoing.put)

    def subscribe(self, root: str, **position: object) -> None:
        self.input({"type": "subscribe", "session_id": root, **position})

    def input(self, body: dict[str, object]) -> None:
        self.incoming.put_nowait({"type": "websocket.receive", "text": json.dumps(body)})

    def disconnect(self) -> None:
        self.incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})

    async def message(self) -> Message:
        return await asyncio.wait_for(self.outgoing.get(), HANG_GUARD)

    async def frame(self) -> dict[str, object]:
        message = await self.message()
        assert message["type"] == "websocket.send", message
        return cast("dict[str, object]", json.loads(message["text"]))

    async def start(
        self, bus: EventBus, snapshot: Callable[[str], Awaitable[dict[str, object]]], disconnected: Callable[[], None]
    ) -> asyncio.Task[None]:
        task = asyncio.create_task(bus.serve(self.socket, snapshot, disconnected))
        assert (await self.message())["type"] == "websocket.accept"
        return task


async def until(predicate: Callable[[], bool]) -> None:
    async with asyncio.timeout(HANG_GUARD):
        while not predicate():
            await asyncio.sleep(0.001)


async def delayed_read(release: asyncio.Event, cancelled: asyncio.Event) -> None:
    """An adapter that finishes I/O even after cancellation, then returns late."""
    while not release.is_set():
        try:
            await release.wait()
        except asyncio.CancelledError:
            cancelled.set()


def stop_poller(app: Site) -> None:
    async def stop() -> None:
        task = app.state.channels.tasks[1]
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert app.client.portal is not None
    app.client.portal.call(stop)


@pytest.mark.parametrize("mode", ["http", "initial", "recovery"])
def test_history_read_racing_complete_run_has_consistent_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    with site(tmp_path, monkeypatch) as app:
        stop_poller(app)
        assert app.client.portal is not None
        with app.socket() as socket:
            if mode == "recovery":
                socket.send_json({"type": "subscribe", "session_id": app.main, "after": 0})
                assert socket.receive_json()["type"] == "snapshot"
            reached = ThreadEvent()
            release = app.client.portal.call(asyncio.Event)
            original = app.state.history.snapshot
            reads = 0

            async def read(root: str) -> list[dict[str, object]]:
                nonlocal reads
                rows = await original(root)
                reads += 1
                if reads == 1:
                    reached.set()
                    await release.wait()
                return rows

            monkeypatch.setattr(app.state.history, "snapshot", read)
            if mode == "http":
                response = app.client.portal.start_task_soon(app.state.snapshot, app.main)
            else:
                socket.send_json({"type": "subscribe", "session_id": app.main, "after": 0})
            try:
                assert reached.wait(HANG_GUARD)
                accepted = app.submit("complete during hydration")
                app.idle()  # Hydration must not block the model or the durable worker.
            finally:
                app.client.portal.call(release.set)
                if mode == "http":
                    # Also join on a failed gate/model assertion: an HTTP read
                    # must not outlive the test and overlap lifespan teardown.
                    snapshot = response.result(timeout=HANG_GUARD)
            if mode != "http":
                frame = socket.receive_json()
                assert frame["type"] == "snapshot"
                snapshot = frame["snapshot"]
                cursor = frame["cursor"]
                notice: dict[str, object] = {
                    "root_session_id": app.main,
                    "event": "notice",
                    "text": "after checkpoint",
                }
                app.client.portal.call(app.state.bus.event, notice)
                event = socket.receive_json()
                assert event["cursor"] > cursor and event["record"]["text"] == "after checkpoint"
            history = cast("list[dict[str, object]]", snapshot["history"])
            assert [row["content"] for row in history] == ["complete during hydration", "answer"]
            assert history[0]["message_id"] == accepted["message_id"]
            assert snapshot["active_run"] is None and reads >= 2


def test_replay_during_hydration_delivers_each_event_then_live_handoff() -> None:
    async def scenario() -> None:
        bus = EventBus()
        peer = Peer()
        reached = asyncio.Event()
        release = asyncio.Event()
        reads = 0

        async def snapshot(root: str) -> dict[str, object]:
            nonlocal reads
            reads += 1
            data: dict[str, object] = {"session_id": root, "history": []}
            if reads == 2:
                reached.set()
                await release.wait()
            return data

        task = await peer.start(bus, snapshot, lambda: None)
        try:
            peer.subscribe("ngn-root")
            initial = await peer.frame()
            peer.subscribe("ngn-root", after=initial["cursor"], epoch=initial["epoch"])
            await reached.wait()
            for index in range(3):
                bus.event({"root_session_id": "ngn-root", "event": "notice", "text": str(index)})
            release.set()
            frames = [await peer.frame() for _ in range(3)]
            assert [cast("dict[str, object]", frame["record"])["text"] for frame in frames] == ["0", "1", "2"]
            assert [frame["cursor"] for frame in frames] == [1, 2, 3]
            bus.event({"root_session_id": "ngn-root", "event": "notice", "text": "live"})
            assert (await peer.frame())["cursor"] == 4
            assert reads >= 3 and peer.outgoing.empty()
        finally:
            release.set()
            peer.disconnect()
            await asyncio.wait_for(task, HANG_GUARD)

    asyncio.run(scenario())


@pytest.mark.parametrize("reader", ["snapshot", "poll"])
@pytest.mark.parametrize("repeated", [False, True])
def test_catalog_cancellation_joins_unread_cursor_before_writer_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reader: str, repeated: bool
) -> None:
    with site(tmp_path, monkeypatch) as app:
        stop_poller(app)
        assert app.client.portal is not None

        async def scenario() -> None:
            reached = asyncio.Event()
            release = asyncio.Event()
            interrupted = asyncio.Event()
            execute = cast("Callable[..., Awaitable[object]]", aiosqlite.Connection._execute)

            async def gated_execute(
                connection: aiosqlite.Connection, operation: Callable[..., T], *args: object, **kwargs: object
            ) -> T:
                result = cast("T", await execute(connection, operation, *args, **kwargs))
                if args and isinstance(args[0], str) and args[0].startswith("SELECT h.id, h.title"):
                    # SQLite has produced a real, unread cursor. Cancel its owner
                    # before Harness.list_sessions can consume/finalize it.
                    reached.set()
                    try:
                        await release.wait()
                    except asyncio.CancelledError:
                        interrupted.set()
                        raise
                return result

            monkeypatch.setattr(aiosqlite.Connection, "_execute", gated_execute)

            async def read() -> None:
                if reader == "snapshot":
                    await app.state.snapshot(app.main)
                else:
                    await app.state.channels.poll()

            task = asyncio.create_task(read())
            try:
                await asyncio.wait_for(reached.wait(), HANG_GUARD)
                task.cancel()
                await asyncio.sleep(0)
                if repeated:
                    task.cancel()
                assert not task.done()
            finally:
                release.set()
                result = await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), HANG_GUARD)

            def write() -> None:
                db = sqlite3.connect(app.state.history.db_path, timeout=0.1)
                try:
                    db.execute("UPDATE harness_sessions SET title = 'Synthetic title' WHERE id = ?", (app.main,))
                    db.commit()
                finally:
                    db.close()

            # Keep the cancelled task alive and do not consume task.result(): a
            # retained cancellation traceback must not pin a SQLite reader lock.
            try:
                await asyncio.to_thread(write)
                assert isinstance(result[0], asyncio.CancelledError) and not interrupted.is_set()
                assert not app.providers[0].requests
            finally:
                # If this regresses, release the original traceback after the
                # write assertion so teardown cannot mask the reader-lock failure.
                with suppress(asyncio.CancelledError):
                    task.result()

        app.client.portal.call(scenario)


@pytest.mark.parametrize("departure", ["disconnect", "unsubscribe", "switch", "invalidate"])
@pytest.mark.usefixtures("human_approvals")
def test_hydration_departure_retains_pending_decision_but_cannot_authorize_without_subscriber(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, departure: str
) -> None:
    with site(tmp_path, monkeypatch) as app:
        app.configure()
        stop_poller(app)
        target = app.client.post("/api/sessions/new", headers=app.headers, json={}).json()["session_id"]
        assert app.client.portal is not None
        with app.socket() as socket:
            socket.send_json({"type": "subscribe", "session_id": app.main})
            socket.receive_json()
            app.submit("approval")
            while True:
                frame = socket.receive_json()
                if frame.get("record", {}).get("event") == "approval":
                    break
            approval = frame["record"]
            approval_cursor, epoch = frame["cursor"], frame["epoch"]
            run = app.state.active
            assert run is not None and run.pending is not None
            answer = run.pending.answer
            queued_notice: dict[str, object] = {
                "root_session_id": app.main,
                "event": "notice",
                "text": "queued before same-root hydration",
            }
            if departure == "switch":
                sent = ThreadEvent()
                original_send = WebSocket.send_text

                async def send_text(socket: WebSocket, data: str) -> None:
                    await original_send(socket, data)
                    if json.loads(data).get("record") == queued_notice:
                        sent.set()

                monkeypatch.setattr(WebSocket, "send_text", send_text)
                app.client.portal.call(app.state.bus.event, queued_notice)
                assert sent.wait(HANG_GUARD)
            reached = ThreadEvent()
            release = app.client.portal.call(asyncio.Event)
            cancelled = app.client.portal.call(asyncio.Event)
            original = app.state.history.snapshot

            async def read(root: str) -> list[dict[str, object]]:
                rows = await original(root)
                if root == app.main:
                    reached.set()
                    await delayed_read(release, cancelled)
                return rows

            monkeypatch.setattr(app.state.history, "snapshot", read)
            socket.send_json({"type": "subscribe", "session_id": app.main})
            try:
                assert reached.wait(HANG_GUARD)
                # Verified same-root hydration alone preserves the outstanding decision.
                assert app.state.bus.listening(app.main) and not answer.done()
                hydration_cursor = app.client.portal.call(lambda: app.state.bus.cursor)
                if departure == "disconnect":
                    socket.close()
                elif departure == "unsubscribe":
                    socket.send_json({"type": "unsubscribe", "session_id": app.main})
                elif departure == "switch":
                    socket.send_json({"type": "subscribe", "session_id": target})
                else:
                    app.client.portal.call(app.state.bus.invalidate_session, app.main)
                app.client.portal.call(until, lambda: not app.state.bus.listening(app.main))
                assert not answer.done() and not release.is_set()
                result = app.client.post(
                    "/api/approval",
                    headers=app.headers,
                    json={
                        "run_id": approval["run_id"],
                        "approval_id": approval["approval_id"],
                        "call_id": approval["id"],
                        "decision": "allow",
                    },
                )
                assert result.status_code == 409
                assert answer.result() is False
                app.idle()
                assert run.outcome == "completed" and not run.task.cancelled()
                assert not app.channels[0].deliveries
                app.client.portal.call(asyncio.wait_for, cancelled.wait(), 5)
                if departure == "switch":
                    # A sent frame survives the switch in the client buffer.
                    # Only pre-hydration events may precede the new snapshot;
                    # stale snapshots or later old-root events remain failures.
                    cursor = approval_cursor
                    notice_received = False
                    frame = socket.receive_json()
                    while frame["session_id"] == app.main:
                        assert frame["type"] == "event" and frame["epoch"] == epoch
                        assert cursor < frame["cursor"] <= hydration_cursor
                        cursor = frame["cursor"]
                        notice_received |= frame["record"] == queued_notice
                        frame = socket.receive_json()
                    assert notice_received
                    assert frame["type"] == "snapshot" and frame["session_id"] == target
                    assert frame["epoch"] == epoch and frame["cursor"] >= hydration_cursor
            finally:
                app.client.portal.call(release.set)


@pytest.mark.parametrize("late", ["snapshot", "forbidden"])
def test_superseded_noncooperative_hydration_cannot_publish_or_close_new_subscription(late: str) -> None:
    async def scenario() -> None:
        bus = EventBus()
        peer = Peer()
        reached = asyncio.Event()
        release = asyncio.Event()
        cancelled = asyncio.Event()
        returned = asyncio.Event()

        async def snapshot(root: str) -> dict[str, object]:
            if root == "ngn-old":
                reached.set()
                await delayed_read(release, cancelled)
                returned.set()
                if late == "forbidden":
                    raise HTTPException(404, "No longer a root")
            return {"session_id": root, "history": []}

        task = await peer.start(bus, snapshot, lambda: None)
        try:
            peer.subscribe("ngn-old")
            await reached.wait()
            assert not bus.listening("ngn-old")  # Not verified until snapshot succeeds.
            peer.subscribe("ngn-new")
            assert (await peer.frame())["session_id"] == "ngn-new"
            assert cancelled.is_set() and bus.listening("ngn-new")
            release.set()
            await returned.wait()
            await asyncio.sleep(0)
            assert not task.done() and not bus.listening("ngn-old") and peer.outgoing.empty()
            bus.event({"root_session_id": "ngn-new", "event": "notice", "text": "still live"})
            assert cast("dict[str, object]", (await peer.frame())["record"])["text"] == "still live"
        finally:
            release.set()
            peer.disconnect()
            await asyncio.wait_for(task, HANG_GUARD)

    asyncio.run(scenario())


@pytest.mark.parametrize("failure", ["missing", "wrong-root", "exception"])
def test_failed_membership_never_publishes_snapshot_or_replay(failure: str) -> None:
    async def scenario() -> None:
        bus = EventBus()
        peer = Peer()
        bus.event({"root_session_id": "ngn-hidden", "event": "notice", "text": "private evidence"})

        async def snapshot(root: str) -> dict[str, object]:
            if failure == "missing":
                raise HTTPException(404, "Not a root")
            if failure == "exception":
                raise RuntimeError("private database error")
            return {"session_id": "ngn-other", "history": ["private evidence"]}

        task = await peer.start(bus, snapshot, lambda: None)
        peer.subscribe("ngn-hidden", after=0, epoch=bus.epoch)
        close = await peer.message()
        assert close["type"] == "websocket.close"
        assert close["code"] == (1013 if failure == "exception" else 1008)
        await asyncio.wait_for(task, HANG_GUARD)
        assert not bus.listening("ngn-hidden") and peer.outgoing.empty()

    asyncio.run(scenario())


@pytest.mark.parametrize("ending", ["timeout", "invalidate", "capacity", "owner-cancel"])
def test_stubborn_hydration_is_bounded_revoked_and_joined(monkeypatch: pytest.MonkeyPatch, ending: str) -> None:
    async def scenario() -> None:
        bus = EventBus()
        peer = Peer()
        release = asyncio.Event()
        cancelled = asyncio.Event()
        started = 0
        finished = 0
        revocations = 0

        def disconnected() -> None:
            nonlocal revocations
            revocations += 1

        async def snapshot(root: str) -> dict[str, object]:
            nonlocal started, finished
            started += 1
            await delayed_read(release, cancelled)
            finished += 1
            return {"session_id": root, "history": []}

        if ending == "timeout":
            monkeypatch.setattr(subscriptions, "SNAPSHOT_TIMEOUT", 0.03)
        task = await peer.start(bus, snapshot, disconnected)
        peer.subscribe("ngn-root")
        await until(lambda: started == 1)
        before = revocations
        try:
            if ending == "invalidate":
                bus.invalidate_session("ngn-root")
                assert revocations > before
            elif ending == "capacity":
                for count in range(2, subscriptions.MAX_HYDRATIONS + 1):
                    peer.subscribe("ngn-root")

                    def all_started(count: int = count) -> bool:
                        return started == count

                    await until(all_started)
                peer.subscribe("ngn-root")
            elif ending == "owner-cancel":
                task.cancel()
                await cancelled.wait()
                # Repeated owner cancellation still joins the same bounded work.
                task.cancel()
            if ending != "owner-cancel":
                close = await peer.message()
                assert close["type"] == "websocket.close"
                assert close["code"] == (1008 if ending == "invalidate" else 1013)
            await cancelled.wait()
            assert not bus.listening("ngn-root") and revocations > before
            assert not task.done() and finished == 0 and started <= subscriptions.MAX_HYDRATIONS
        finally:
            release.set()
            result = await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), HANG_GUARD)
        assert finished == started and not bus.subscribers and peer.outgoing.empty()
        if ending == "owner-cancel":
            assert isinstance(result[0], asyncio.CancelledError)
        else:
            assert result[0] is None

    asyncio.run(scenario())


def test_checkpoint_timeout_does_not_starve_event_publisher(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        bus = EventBus()
        peer = Peer()

        async def snapshot(root: str) -> dict[str, object]:
            bus.event({"root_session_id": root, "event": "notice", "text": "concurrent write"})
            return {"session_id": root, "history": []}

        monkeypatch.setattr(subscriptions, "SNAPSHOT_TIMEOUT", 0.03)
        task = await peer.start(bus, snapshot, lambda: None)
        peer.subscribe("ngn-root")
        close = await peer.message()
        assert close["type"] == "websocket.close" and close["code"] == 1013
        await asyncio.wait_for(task, HANG_GUARD)
        assert bus.cursor > 1 and not bus.subscribers

    asyncio.run(scenario())


def test_closing_hydration_retains_connection_capacity_until_joined(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        monkeypatch.setattr(subscriptions, "MAX_SUBSCRIBERS", 1)
        bus = EventBus()
        peer = Peer()
        reached = asyncio.Event()
        release = asyncio.Event()
        cancelled = asyncio.Event()

        async def snapshot(root: str) -> dict[str, object]:
            reached.set()
            await delayed_read(release, cancelled)
            return {"session_id": root, "history": []}

        task = await peer.start(bus, snapshot, lambda: None)
        peer.subscribe("ngn-root")
        await reached.wait()
        peer.disconnect()
        try:
            await cancelled.wait()
            assert not bus.listening("ngn-root")
            other = Peer()
            refused = asyncio.create_task(bus.serve(other.socket, snapshot, lambda: None))
            close = await other.message()
            assert close["type"] == "websocket.close" and close["code"] == 1013
            await refused
            assert not task.done()
        finally:
            release.set()
            await asyncio.wait_for(task, HANG_GUARD)
        assert not bus.subscribers
        next_peer = Peer()
        next_task = await next_peer.start(bus, snapshot, lambda: None)
        next_peer.subscribe("ngn-root")
        assert (await next_peer.frame())["type"] == "snapshot"
        next_peer.disconnect()
        await asyncio.wait_for(next_task, HANG_GUARD)

    asyncio.run(scenario())
