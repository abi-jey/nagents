"""Same-origin HTTP/WS routes for the lifecycle-owned, single-Harness web service."""

import asyncio
import copy
import logging
import secrets
import sqlite3
from collections.abc import AsyncIterator
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING
from typing import Annotated
from typing import Literal

import anyio
from fastapi import FastAPI
from fastapi import HTTPException
from fastapi import Path as PathParameter
from fastapi import Query
from fastapi import WebSocket
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel
from pydantic import ConfigDict
from pydantic import Field
from starlette.requests import Request
from starlette.responses import FileResponse
from starlette.responses import JSONResponse
from starlette.staticfiles import StaticFiles

from nagents.agent import Agent
from nagents.harness import Harness
from nagents.harness.providers.model_bindings import ModelBinding
from nagents.harness.providers.registry import ProviderProfile
from nagents.harness.providers.registry import validate_request_timeout
from nagents.provider import OpenAIProvider
from nagents.provider.codex._catalog import catalog_logging
from nagents.provider.context import validate_context_window
from nagents.provider.context import validate_model_context_windows

from .. import built_assets
from .. import is_loopback_host
from .. import local_authority
from .._async import finish_on_cancel
from .._async import join_owned as _join
from ..channels.catalog import ChannelRevision
from ..channels.catalog import ConnectionInput
from ..execution.service import WebState as WebState
from ..live import instructions as live_instructions
from ..live.bridge import MainAgentBridge
from ..live.context import LiveSeed
from ..live.context import read_seed
from ..live.context import with_summary
from ..live.routes import create_agent as create_live_agent
from ..live.routes import create_login_config
from ..live.routes import register as register_live
from ..live.runtime import LiveService
from ..live.settings import LiveSettings
from ..live.summary import VoiceContextSummarizer
from ..sessions import agents as session_agents
from ..sessions import empty as empty_sessions
from ..sessions.actions import register_session_actions
from ..sessions.deletion import delete_session
from ..sessions.groups import SessionGroups
from ..sessions.groups import register_session_groups
from ..settings import agents as agent_settings
from ..settings import skills
from ..settings.preferences import SettingsInput
from ..settings.preferences import SettingsRevision
from ..settings.preferences import WebSettings
from ..settings.provider_login import ProviderLogin
from ..settings.provider_setup import provider_setup
from ..settings.tools import register as register_tool_settings
from ..shells import register as register_shells
from .oidc import OidcOrigins
from .security import SECURITY_HEADERS
from .security import LocalOnly

if TYPE_CHECKING:
    from nagents.harness.config import HarnessConfig

    from ..live.login import LoginVoiceConfig
    from .oidc import OidcConfig

APPROVAL_TIMEOUT = 300
logger = logging.getLogger("uvicorn.error")
RootId = Annotated[str, PathParameter(min_length=1, max_length=80, pattern=r"^ngn-[a-zA-Z0-9-]+$")]
ChannelId = Annotated[str, PathParameter(min_length=1, max_length=64, pattern=r"^[A-Za-z_][A-Za-z0-9_.-]*$")]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class SessionInput(Input):
    session_id: str = Field(min_length=1, max_length=80, pattern=r"^ngn-[a-zA-Z0-9-]+$")


class DeleteSessionInput(Input):
    permanent: bool = False


class TrashGenerationInput(Input):
    deletion_id: str = Field(min_length=1, max_length=128)


class TrashSettingsInput(Input):
    revision: str = Field(min_length=1, max_length=128)
    retention_days: int = Field(ge=1, le=365)


class MessageInput(SessionInput):
    prompt: str = Field(default="", max_length=32000)
    attachments: list[str] = Field(default_factory=list, max_length=3)
    message_id: str = Field(pattern=r"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$")
    command: Literal["", "compact", "skill"] = ""
    delivery: Literal["steer", "queue"] | None = None


class RunInput(Input):
    run_id: str = Field(min_length=1, max_length=80)


class DecisionInput(RunInput):
    approval_id: str = Field(min_length=1, max_length=80)
    call_id: str = Field(min_length=1, max_length=200)
    decision: Literal["allow", "allow_tool", "deny"]


class ProviderInput(Input):
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    profile: dict[str, object]


class ProviderRevision(Input):
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")


class LoginCancel(Input):
    id: str = Field(min_length=1, max_length=128)


def _provider_profile(fields: dict[str, object]) -> ProviderProfile:
    if set(fields) - set(ProviderProfile.__dataclass_fields__) or "kind" not in fields:
        raise HTTPException(422, "Invalid provider connection fields")
    try:

        def text(name: str, default: str = "") -> str:
            value = fields.get(name, default)
            if not isinstance(value, str):
                raise ValueError("Invalid provider field")
            return value

        profile = ProviderProfile(
            kind=text("kind"),
            auth=text("auth", "api-key"),
            base_url=text("base_url"),
            api=text("api", "auto"),
            api_key_env=text("api_key_env"),
            api_version=text("api_version"),
            scope=text("scope", "https://ai.azure.com/.default"),
            request_timeout=validate_request_timeout(fields.get("request_timeout", 120.0)),
            session_id_header=text("session_id_header"),
            context_window=validate_context_window(fields.get("context_window", 0)),
            model_context_windows=validate_model_context_windows(fields.get("model_context_windows", {})),
        )
        profile.validate()
        return profile
    except (TypeError, ValueError):
        raise HTTPException(422, "Invalid provider connection; check its fields and authentication mode") from None


def create_app(
    config: "HarnessConfig",
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    assets: Path | None = None,
    resume_session: str = "",
    continue_session: bool = False,
    harness_factory: Callable[["HarnessConfig"], Harness] = Harness,
    headless_routes: Callable[[FastAPI, Callable[[], WebState]], None] | None = None,
    oidc: "OidcConfig | None" = None,
) -> FastAPI:
    """Build one WebState lifespan. A headless caller supplies its own routes and security boundary."""
    service = "ngn serve" if headless_routes is None else "nagents engine"
    state: WebState
    live: LiveService
    live_settings: LiveSettings
    provider_login: ProviderLogin
    session_groups: SessionGroups

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        nonlocal state, live, live_settings, provider_login, session_groups
        harness = harness_factory(copy.deepcopy(config))
        harness.resources.logger = logger
        logger.info(
            "%s starting: workspace=%s state_dir=%s demo=%s",
            service,
            harness.workspace,
            harness.config.data_dir,
            config.demo,
        )
        state = WebState(harness)
        session_groups = SessionGroups(state.channels.store)
        state.executions.factory = harness_factory
        voice_summaries = VoiceContextSummarizer()
        live_settings = LiveSettings(
            harness.agent.session.db_path,
            demo=config.demo,
            active=lambda: live.active_session_id,
            providers=harness.provider_store,
            auth=harness.openai_auth,
            harness=harness,
            selected_agent=lambda: state.session_agents.target(state.selected_session_id)["agent"],
        )

        def voice_agent(voice: str) -> Agent:
            connection = live_settings.admitted()
            bridge = (
                MainAgentBridge(
                    state,
                    live_settings.admitted_session(),
                    voice_session_id=live.active_session_id,
                    report=live.delegation_reporter(live.active_session_id),
                )
                if connection.values.backend_mode == "assistant"
                else None
            )
            if bridge is not None:
                live.bind_bridge(live.active_session_id, bridge)
            return create_live_agent(
                connection,
                voice,
                demo=live_settings.demo,
                client_request_handler=bridge.handle_request if bridge is not None else None,
                client_request_observer=bridge.observe if bridge is not None else None,
            )

        def login_voice(voice: str) -> "LoginVoiceConfig | None":
            connection = live_settings.admitted()
            if connection.voice_auth != "chatgpt":
                return None
            bridge = MainAgentBridge(
                state,
                live_settings.admitted_session(),
                voice_session_id=live.active_session_id,
                report=live.delegation_reporter(live.active_session_id),
            )
            live.bind_bridge(live.active_session_id, bridge)
            return create_login_config(connection, voice, bridge.handle_request, observer=bridge.observe_native)

        async def voice_context(identifier: str) -> LiveSeed:
            connection = live_settings.admitted()
            if connection.values.backend_mode != "assistant":
                return LiveSeed(
                    chat_session_id=live_settings.admitted_session() or state.selected_session_id,
                    notice="Hosted voice has no access to saved chat context.",
                )
            root = live_settings.admitted_session()
            active = state.run_for(root)
            task_state = (
                "The main assistant already has an active run. Its final result is not yet confirmed."
                if active is not None and active.session_id == root
                else ""
            )
            seed = await read_seed(state.history.db_path, root, connection.values.context_mode, task_state=task_state)
            if seed.mode == "summary" and seed.summary_source:
                # Live admission already owns the configuration boundary.
                async with state.executions.auxiliary_provider(configuring=True) as provider:
                    brief = await voice_summaries.prepare(
                        source=seed.summary_source,
                        fingerprint=seed.fingerprint,
                        session_id=root,
                        provider=provider,
                    )
                seed = (
                    with_summary(seed, brief.text)
                    if brief.text
                    else replace(
                        seed,
                        notice="A fresh summary could not be prepared. Recent text and any existing summary were used instead.",
                    )
                )
            return seed

        live = LiveService(
            voice_agent,
            login_factory=login_voice,
            caption_factory=lambda identifier: state.bind_live_captions(
                live_settings.admitted_session() or state.selected_session_id, identifier
            ),
            context_factory=voice_context,
        )
        state.approval_timeout = lambda: APPROVAL_TIMEOUT
        app.state.web = state
        app.state.live = live
        app.state.live_settings = live_settings
        provider_login = ProviderLogin(state)
        app.state.provider_login = provider_login
        try:
            await harness.initialize(create_session=not (resume_session or continue_session))
            await live_settings.load()
            await state.history.initialize()
            await state.responses.initialize()
            await session_groups.initialize()
            state.tool_approvals.initialize()
            harness.agent.plugins.append(state.history.identity)
            state.settings = WebSettings(harness)
            await state.settings.load()
            await state.session_agents.initialize()
            registry = harness.provider_store.load()
            logger.info(
                "%s config: workspace=%s config_files=%s global_providers=%s workspace_providers=%s active=%s providers=%s",
                service,
                harness.workspace,
                [str(path) for path in harness.config.config_paths],
                harness.provider_store.path,
                harness.provider_store.workspace_store.path,
                registry.active or "(no named connection)",
                {name: profile.kind for name, profile in registry.providers.items()},
            )
            logger.info(
                "%s settings: session_db=%s workspace_settings_row=%s global_db=%s global_settings_row=%s "
                "workspace_provider_file=%s provider_selection=%s live_source=%s",
                service,
                harness.agent.session.db_path,
                state.settings.persisted,
                state.settings.global_path,
                state.settings.global_persisted,
                harness.provider_store.workspace_store.path,
                "workspace" if harness.provider_store.load_scope("workspace").active else "inherited global default",
                "provider connection" if registry.active else "workspace Live settings",
            )
            if resume_session:
                await harness.resume(resume_session)
            elif continue_session:
                await empty_sessions.continue_session(state)
            state.selected_session_id = harness.session_id
            await state.channels.start()
            # Finish task schema and prior-epoch input recovery before accepting
            # clients, rather than inside their bounded first snapshot.
            await state.tasks.store.initialize()
            state.wakeups.start()
            await state.trash.start()
            # Startup inbox recovery may already own a mutation. Draft cleanup
            # can wait for the next idle listing; it must not abort startup.
            if not state.mutating:
                with state.idle(allow_running=True):
                    await empty_sessions.prune(state, live.active_session_id)
            logger.info(
                "%s ready: session=%s provider=%s model=%s",
                service,
                harness.session_id,
                harness.config.provider or harness.config.provider_profile().kind,
                harness.agent.provider.model,
            )
            yield
        finally:
            logger.info("%s stopping: workspace=%s", service, harness.workspace)
            state.channels.closed = True
            state.channels.management.shutdown()
            state.wakeups.shutdown()
            state.trash.shutdown()

            async def close_host() -> None:
                try:
                    await state.executions.close()
                finally:
                    try:
                        await state.channels.close()
                    finally:
                        try:
                            await state.wakeups.close()
                        finally:
                            primary = state.harness
                            primary.agent.plugins[:] = [
                                plugin for plugin in primary.agent.plugins if plugin is not state.history.identity
                            ]
                            await primary.close()

            async def close_resources() -> None:
                try:
                    await state.remote_metadata_refresh.close()
                finally:
                    try:
                        await provider_login.close()
                    finally:
                        try:
                            await live_settings.shutdown()
                        finally:
                            try:
                                await live.shutdown()
                            finally:
                                try:
                                    await state.trash.close()
                                finally:
                                    await close_host()

            cleanup = asyncio.create_task(close_resources())
            try:
                await asyncio.wait({cleanup})
            finally:
                await _join(cleanup)
                logger.info("%s stopped: workspace=%s", service, harness.workspace)

    app = FastAPI(
        lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=headless_routes is None
    )
    if headless_routes is not None:
        if oidc is not None:
            raise ValueError("OIDC is only available on the browser web server.")
        headless_routes(app, lambda: state)
        return app

    authority = local_authority(host, port)
    directory = built_assets() if assets is None else assets
    token = secrets.token_urlsafe(32)
    # Browser storage needs a non-credential namespace, per login or local server.
    local_draft_scope = secrets.token_urlsafe(16)
    if oidc is not None:
        app.add_middleware(OidcOrigins, config=oidc, token=token)
    else:
        app.add_middleware(LocalOnly, authority=authority, token=token, enforce_authority=is_loopback_host(host))
    from .wire import WireLog
    from .wire import wire_enabled

    if wire_enabled():
        app.add_middleware(WireLog)
    register_tool_settings(app, lambda: state)
    register_shells(app, lambda: state)
    from ..tasks.routes import register as register_tasks

    register_tasks(app, lambda: state)
    skills.register(app, lambda: state)
    register_session_groups(app, lambda: session_groups)
    register_session_actions(app, lambda: state, lambda: live)
    session_agents.register(app, lambda: state)
    agent_settings.register(app, lambda: state)
    from ..settings.remote_agents import register as register_remote_agents

    register_remote_agents(app, lambda: state)
    from ..settings.agent_models import register as register_agent_models

    register_agent_models(app, lambda: state)
    register_live(app, lambda: live, lambda: live_settings, lambda: state)
    live_instructions.register(app, lambda: live_settings, lambda: state)
    from ..channels.local_delivery import register_assets

    register_assets(app, lambda: state)
    from ..sessions.artifacts import register_artifacts

    register_artifacts(app, lambda: state)
    from ..channels.uploads import register_uploads

    register_uploads(app, lambda: state)

    @app.exception_handler(RequestValidationError)
    async def invalid_input(request: Request, error: RequestValidationError) -> JSONResponse:
        return JSONResponse({"detail": "Invalid request fields or JSON body."}, status_code=422)

    @app.exception_handler(Exception)
    async def internal_error(request: Request, error: Exception) -> JSONResponse:
        return JSONResponse(
            {"detail": "Local operation failed. Check ngn configuration and reconnect."},
            status_code=500,
            headers=SECURITY_HEADERS,
        )

    @app.get("/api/bootstrap")
    async def bootstrap(request: Request) -> dict[str, object]:
        return {
            "schema_version": 1,
            "capabilities": {"chat": True},
            **({"oidc_login": True} if oidc is not None else {}),
            "draft_scope": request.scope["ngn.draft_scope"] if oidc is not None else local_draft_scope,
            "token": token,
            "workspace": str(state.harness.workspace),
            "provider": state.harness.config.provider_profile().kind,
            "model": state.harness.config.profile(state.settings.values.agent).model or state.settings.values.model,
            "agent": state.settings.values.agent,
            "demo": state.harness.config.demo,
            "provider_setup": provider_setup(state.harness),
            "active_run_id": state.active.id if state.active is not None else "",
            "active_session_id": state.active.session_id if state.active is not None else "",
            "active_run_background": state.active.background if state.active is not None else False,
            "active_runs": state.active_runs(),
        }

    @app.get("/api/dashboard")
    async def dashboard() -> dict[str, str]:
        from ..dashboard import dashboard_summary

        return dashboard_summary(state.harness.workspace)

    @app.websocket("/api/events")
    async def events(socket: WebSocket) -> None:
        await state.bus.serve(socket, state.snapshot, state.disconnected)

    @app.post("/api/messages")
    async def message(body: MessageInput) -> dict[str, str]:
        state.harness.refresh_agent_definitions()
        target = state.session_agents.identity(state.session_agents.selected(body.session_id))
        if not config.demo and not state.harness.config.provider and target["provider_kind"] != "a2a":
            raise HTTPException(409, "Select a named provider connection before sending a message.")
        if not body.prompt.strip() and not body.attachments:
            raise HTTPException(422, "Prompt must not be blank.")
        if body.command == "compact" and (body.prompt != "/compact" or body.attachments):
            raise HTTPException(422, "The compact command accepts no arguments or attachments.")
        if body.command == "skill" and body.attachments:
            raise HTTPException(422, "Skill commands do not accept attachments. Send them as a separate message.")

        async def accept() -> dict[str, str]:
            if body.command:
                session_id, _ = await state.queued_inputs.submit(
                    body.session_id, body.message_id, body.prompt, command=body.command, delivery=body.delivery or ""
                )
            elif body.attachments:
                media = await state.uploads.capabilities(body.session_id)
                session_id, _ = await state.queued_inputs.submit(
                    body.session_id,
                    body.message_id,
                    body.prompt,
                    tuple(body.attachments),
                    media,
                    delivery=body.delivery or "",
                )
            else:
                session_id, _ = await state.queued_inputs.submit(
                    body.session_id, body.message_id, body.prompt, delivery=body.delivery or ""
                )
            return {"session_id": session_id, "message_id": body.message_id, "status": "queued"}

        # Admission and the selected policy complete even if the HTTP caller
        # disconnects after commit. A retry only observes the existing message.
        result = await finish_on_cancel(accept())
        logger.info(
            "Message queued: session=%s message=%s chars=%d attachments=%d",
            result["session_id"],
            body.message_id,
            len(body.prompt),
            len(body.attachments),
        )
        return result

    @app.get("/api/channels")
    async def channels() -> dict[str, object]:
        return await state.channels.snapshot()

    @app.post("/api/channels/refresh")
    async def refresh_channels() -> dict[str, object]:
        with state.idle(allow_running=True):
            state.channels.catalog.discover(descriptors=True)
            result = await state.channels.snapshot()
            logger.info("Channel plugins refreshed: count=%d", len(state.channels.catalog.plugins))
            return result

    @app.put("/api/channels/{id}")
    async def save_channel(id: ChannelId, body: ConnectionInput) -> dict[str, object]:
        with state.idle(allow_running=True):
            with anyio.CancelScope(shield=True):
                result = await finish_on_cancel(state.channels.save(id, body))
            logger.info("Channel connection saved: id=%s plugin=%s enabled=%s", id, body.plugin, body.enabled)
            return result

    @app.delete("/api/channels/{id}")
    async def delete_channel(id: ChannelId, body: ChannelRevision) -> dict[str, object]:
        with state.idle(allow_running=True):
            with anyio.CancelScope(shield=True):
                result = await finish_on_cancel(state.channels.delete(id, body.revision))
            logger.info("Channel connection removed: id=%s", id)
            return result

    @app.get("/api/activity/{session_id}/{after}")
    async def activity(
        session_id: RootId, after: Annotated[int, PathParameter(ge=0, le=2**53 - 1)]
    ) -> dict[str, object]:
        if session_id not in {session.id for session in await state.harness.list_sessions()}:
            raise HTTPException(404, "Session not found in this workspace.")
        active = state.run_for(session_id)
        return state.wakeups.activity(
            session_id, after, active.id if active and active.session_id == session_id else ""
        )

    @app.get("/api/settings")
    async def settings() -> dict[str, object]:
        state.harness.refresh_agent_definitions()
        return state.settings.snapshot()

    @app.get("/api/reasoning-options")
    async def reasoning_options(
        scope: Literal["workspace", "global"] = "workspace",
        provider: Annotated[str, Query(max_length=64)] = "",
        model: Annotated[str, Query(max_length=200)] = "",
    ) -> dict[str, object]:
        try:
            return state.settings.reasoning_options(scope=scope, provider=provider, model=model)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/models")
    async def models() -> dict[str, object]:
        logger.info(
            "Model catalog requested: active=%s provider=%s",
            state.harness.config.provider or "(unconfigured)",
            state.harness.config.provider_profile().kind,
        )
        if state.harness.config.demo:
            raise HTTPException(501, "Model discovery is unavailable in offline demo mode. Enter a model ID manually.")
        try:
            async with state.executions.auxiliary_provider() as provider:
                with catalog_logging(logger):
                    model_ids = await provider.get_model_list()
                source = (
                    "codex"
                    if isinstance(provider, OpenAIProvider) and provider.uses_chatgpt_auth
                    else provider.provider_type.value
                )
        except HTTPException:
            raise
        except NotImplementedError:
            logger.info(
                "Model catalog unsupported: provider=%s",
                state.harness.config.provider or state.harness.config.provider_profile().kind,
            )
            raise HTTPException(
                501, "Model discovery is not supported by this connection. Enter a model ID manually."
            ) from None
        except Exception:
            logger.warning(
                "Model catalog failed: provider=%s",
                state.harness.config.provider or state.harness.config.provider_profile().kind,
            )
            raise HTTPException(
                502,
                "Model discovery failed. Check backend credentials and provider availability, or enter a model ID manually.",
            ) from None
        logger.info("Model catalog completed: source=%s count=%d", source, len(model_ids))
        return {"models": model_ids, "source": source}

    @app.get("/api/login/chatgpt")
    async def login_status() -> dict[str, object]:
        return dict(provider_login.snapshot())

    @app.post("/api/login/chatgpt")
    async def login_start(body: Input) -> dict[str, object]:
        return dict(await provider_login.start())

    @app.post("/api/login/chatgpt/cancel")
    async def login_cancel(body: LoginCancel) -> dict[str, object]:
        return dict(await provider_login.cancel(body.id))

    @app.get("/api/providers")
    async def workspace_providers() -> dict[str, object]:
        return state.harness.provider_store.snapshot("workspace")

    @app.get("/api/provider-scopes/{scope}/providers")
    async def providers(scope: Literal["workspace", "global"]) -> dict[str, object]:
        return state.harness.provider_store.snapshot(scope)

    @app.put("/api/provider-scopes/{scope}/providers/{name}")
    async def save_provider(
        scope: Literal["workspace", "global"],
        name: Annotated[str, PathParameter(pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        body: ProviderInput,
    ) -> dict[str, object]:
        async with state.configure():
            profile = _provider_profile(body.profile)
            try:
                await _join(asyncio.create_task(state.harness.save_provider(name, profile, body.revision, scope)))
            except ValueError:
                raise HTTPException(
                    409, "Provider connection changed or could not be applied. Reload providers."
                ) from None
            state.settings.sync_provider()
            logger.info("Provider connection saved: scope=%s name=%s kind=%s", scope, name, profile.kind)
            return state.harness.provider_store.snapshot(scope)

    @app.delete("/api/provider-scopes/{scope}/providers/{name}")
    async def delete_provider(
        scope: Literal["workspace", "global"],
        name: Annotated[str, PathParameter(pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        body: ProviderRevision,
    ) -> dict[str, object]:
        async with state.configure():
            try:
                await _join(asyncio.create_task(state.harness.delete_provider(name, body.revision, scope)))
            except ValueError:
                raise HTTPException(409, "Provider is active, bound to an agent, or configuration changed.") from None
            logger.info("Provider connection deleted: scope=%s name=%s", scope, name)
            return state.harness.provider_store.snapshot(scope)

    @app.post("/api/provider-scopes/{scope}/providers/{name}/activate")
    async def activate_provider(
        scope: Literal["workspace", "global"],
        name: Annotated[str, PathParameter(pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        body: ProviderRevision,
    ) -> dict[str, object]:
        async with state.configure():
            try:
                await _join(asyncio.create_task(state.harness.activate_provider(name, body.revision, scope)))
            except ValueError:
                raise HTTPException(
                    409, "Provider connection changed or could not be selected. Reload providers."
                ) from None
            state.settings.sync_provider()
            logger.info("Provider connection activated: scope=%s name=%s", scope, name)
            return state.harness.provider_store.snapshot(scope)

    @app.post("/api/providers/inherit")
    async def inherit_provider(body: ProviderRevision) -> dict[str, object]:
        async with state.configure():
            try:
                await _join(asyncio.create_task(state.harness.inherit_provider(body.revision)))
            except ValueError:
                raise HTTPException(409, "Provider selection changed. Reload providers.") from None
            state.settings.sync_provider()
            logger.info("Workspace provider selection reset to global default")
            return state.harness.provider_store.snapshot("workspace")

    @app.get("/api/providers/{name}/models")
    async def provider_models(
        name: Annotated[str, PathParameter(pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
    ) -> dict[str, object]:
        logger.info("Model catalog requested: connection=%s", name)
        if state.harness.config.demo:
            raise HTTPException(501, "Model discovery is unavailable in offline demo mode.")
        try:
            with catalog_logging(logger):
                models = await state.harness.provider_models(name)
        except NotImplementedError:
            logger.info("Model catalog unsupported: connection=%s", name)
            raise HTTPException(
                501, "This provider does not expose a model catalog; enter a model ID manually."
            ) from None
        except ValueError:
            logger.warning("Model catalog unavailable: connection=%s", name)
            raise HTTPException(422, "Provider connection is unavailable; check its environment and login.") from None
        except Exception:
            logger.warning("Model catalog failed: connection=%s", name)
            raise HTTPException(
                502, "Model discovery failed; check provider access or enter a model ID manually."
            ) from None
        logger.info("Model catalog completed: connection=%s count=%d", name, len(models))
        return {"models": models, "source": name}

    @app.get("/api/provider-scopes/{scope}/providers/{name}/models")
    async def scoped_provider_models(
        scope: Literal["workspace", "global"],
        name: Annotated[str, PathParameter(pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
    ) -> dict[str, object]:
        logger.info("Model catalog requested: scope=%s connection=%s", scope, name)
        if state.harness.config.demo:
            raise HTTPException(501, "Model discovery is unavailable in offline demo mode.")
        try:
            with catalog_logging(logger):
                catalog = await state.settings.model_catalog(name, scope=scope)
        except NotImplementedError:
            logger.info("Model catalog unsupported: scope=%s connection=%s", scope, name)
            raise HTTPException(
                501, "This provider does not expose a model catalog; enter a model ID manually."
            ) from None
        except ValueError:
            logger.warning("Model catalog unavailable: scope=%s connection=%s", scope, name)
            raise HTTPException(422, "Provider connection is unavailable; check its environment and login.") from None
        except Exception:
            logger.warning("Model catalog failed: scope=%s connection=%s", scope, name)
            raise HTTPException(
                502, "Model discovery failed; check provider access or enter a model ID manually."
            ) from None
        logger.info("Model catalog completed: scope=%s connection=%s count=%d", scope, name, len(catalog.models))
        return {"models": catalog.models, "metadata": catalog.metadata, "source": name, "scope": scope}

    @app.post("/api/settings")
    async def save_settings(body: SettingsInput) -> dict[str, object]:
        async with state.configure():
            await state.session_agents.initialize()
            await state.settings.change(
                body.revision,
                body.values,
                model_binding=body.model_binding.binding() if body.model_binding else ModelBinding(),
            )
            logger.info(
                "Workspace settings saved: provider=%s agent=%s model=%s",
                state.harness.config.provider or state.harness.config.provider_profile().kind,
                state.harness.config.agent,
                state.harness.config.model,
            )
            return state.settings.snapshot()

    @app.post("/api/settings/reset")
    async def reset_settings(body: SettingsRevision) -> dict[str, object]:
        async with state.configure():
            await state.session_agents.initialize()
            await state.settings.load_global()
            await state.settings.change(body.revision, state.settings.defaults, reset=True)
            logger.info("Workspace settings reset to inherited defaults")
            return state.settings.snapshot()

    @app.get("/api/settings/global")
    async def global_settings() -> dict[str, object]:
        state.harness.refresh_agent_definitions()
        await state.settings.load_global()
        return state.settings.global_snapshot()

    @app.post("/api/settings/global")
    async def save_global_settings(body: SettingsInput) -> dict[str, object]:
        async with state.configure():
            try:
                await finish_on_cancel(
                    state.settings.change_global(
                        body.revision,
                        body.values,
                        model_binding=body.model_binding.binding() if body.model_binding else ModelBinding(),
                    )
                )
            except ValueError:
                raise HTTPException(422, "Invalid global settings.") from None
            logger.info("Global settings saved: path=%s", state.settings.global_path)
            return state.settings.global_snapshot()

    @app.post("/api/settings/global/reset")
    async def reset_global_settings(body: SettingsRevision) -> dict[str, object]:
        async with state.configure():
            await finish_on_cancel(
                state.settings.change_global(body.revision, state.settings.startup_defaults, reset=True)
            )
            logger.info("Global settings reset: path=%s", state.settings.global_path)
            return state.settings.global_snapshot()

    @app.get("/api/sessions")
    async def sessions() -> dict[str, object]:
        if state.executions.runs:
            return await state.snapshot()
        async with state.queued_mutation():
            if not state.executions.runs:
                await empty_sessions.prune(state, live.active_session_id)
            return await state.snapshot()

    @app.get("/api/sessions/{session_id}")
    async def session_snapshot(session_id: RootId) -> dict[str, object]:
        return await state.snapshot(session_id)

    @app.get("/api/sessions/{session_id}/context")
    async def session_context(session_id: RootId) -> dict[str, object]:
        return await state.context_stats(session_id)

    @app.delete("/api/sessions/{session_id}")
    async def remove_session(session_id: RootId, body: DeleteSessionInput) -> dict[str, object]:
        result = await delete_session(state, session_id, permanent=body.permanent)
        logger.info("Session deleted: id=%s permanent=%s", session_id, body.permanent)
        return result

    @app.get("/api/trash")
    async def trash() -> dict[str, object]:
        return await state.trash.snapshot()

    @app.put("/api/trash/settings")
    async def trash_settings(body: TrashSettingsInput) -> dict[str, object]:
        return await state.trash.change(body.revision, body.retention_days)

    @app.post("/api/trash/{session_id}/restore")
    async def restore_session(session_id: RootId, body: TrashGenerationInput) -> dict[str, object]:
        return await state.trash.restore(session_id, body.deletion_id)

    @app.delete("/api/trash/{session_id}")
    async def purge_session(session_id: RootId, body: TrashGenerationInput) -> dict[str, object]:
        return await state.trash.purge(session_id, body.deletion_id)

    @app.post("/api/sessions/new")
    async def new_session(body: Input) -> dict[str, object]:
        async with state.queued_mutation():
            if live.active_session_id:
                await live.close(live.active_session_id)
            await empty_sessions.new_session(state, live.active_session_id)
            logger.info("Session ready: id=%s", state.selected_session_id)
            return await state.snapshot()

    @app.post("/api/sessions/resume")
    async def resume(body: SessionInput) -> dict[str, object]:
        async with state.queued_mutation():
            if body.session_id not in {session.id for session in await state.harness.list_sessions()}:
                raise HTTPException(404, "Session not found in this workspace.")
            if body.session_id != state.selected_session_id and live.active_session_id:
                await live.close(live.active_session_id)
            if not state.harness._busy and not state.executions.in_use(state.harness):
                await state.harness.resume(body.session_id)
            state.selected_session_id = body.session_id
            await empty_sessions.prune(state, live.active_session_id)
            return await state.snapshot()

    @app.post("/api/cancel")
    async def cancel(body: RunInput) -> dict[str, str]:
        active = state.run_by_id(body.run_id)
        if active is None or active.id != body.run_id:
            raise HTTPException(409, "This run is no longer active.")
        await state.stop(active)
        logger.info("Run cancelled: run=%s", body.run_id)
        return {"status": "cancelled"}

    @app.post("/api/approval")
    async def approve(body: DecisionInput) -> dict[str, str]:
        active = state.run_by_id(body.run_id)
        pending = active.pending if active is not None else None
        if (
            active is None
            or active.id != body.run_id
            or active.task.done()
            or active.task.cancelling()
            or pending is None
            or pending.id != body.approval_id
            or pending.call_id != body.call_id
            or pending.answer.done()
        ):
            raise HTTPException(409, "Approval is stale, unknown, or already decided.")
        if (active.server_owned or active.background) and not state.bus.listening(active.session_id):
            pending.answer.set_result(False)
            raise HTTPException(409, "A live subscriber to this session is required for approval.")
        if body.decision == "allow_tool":
            if pending.binding is None or pending.request is None or pending.harness is None:
                raise HTTPException(409, "This tool cannot be remembered. Allow this call once instead.")
            # Re-resolve the registered definition. A replacement must receive
            # its own approval and must never inherit the pending tool grant.
            if state.tool_approvals.requested_binding(pending.harness, pending.request) != pending.binding:
                raise HTTPException(409, "Tool definition or permissions changed. Deny this call and retry.")
            try:
                state.tool_approvals.grant(pending.binding)
            except sqlite3.Error:
                raise HTTPException(
                    503, "Could not save this tool permission. Nothing was approved; retry or allow once."
                ) from None
        pending.decision = body.decision
        pending.answer.set_result(body.decision in {"allow", "allow_tool"})
        logger.info("Approval decided: run=%s approval=%s decision=%s", body.run_id, body.approval_id, body.decision)
        return {"status": body.decision}

    @app.get("/")
    @app.get("/dashboard")
    async def index() -> FileResponse:
        return FileResponse(directory / "index.html")

    app.mount("/assets", StaticFiles(directory=directory / "assets", follow_symlink=False), name="assets")
    return app
