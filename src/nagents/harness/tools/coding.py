"""Bounded coding tools and the final, post-plugin approval gate.

File tools reject all symlinks (including in-workspace symlinks), multi-link
files, special files, common credential paths, and traversal. POSIX directory
descriptors keep file operations anchored during path changes. Storage directory
identities also block filesystem aliases such as case-insensitive names. This is
not an OS sandbox: approved shell commands and trusted Python have full user access.

Default discovery supports nested .gitignore files, !negation, /anchoring,
directory patterns and fnmatch globs. Opt-in native discovery shares the
legacy Rust host's bounded Git matcher. Always-pruned directories stay pruned.
Skill frontmatter uses the shared text-only name/description parser; other
metadata has no executable effect. General YAML and multiline scalars are unsupported.
"""

import asyncio
import copy
import difflib
import fnmatch
import hashlib
import inspect
import json
import math
import os
import stat
import time
import uuid
from collections.abc import Callable
from collections.abc import Iterator
from contextlib import contextmanager
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from types import MethodType
from typing import TYPE_CHECKING
from typing import cast

from nagents._async import finish_on_cancel
from nagents.events import ToolResultEvent
from nagents.skills import SkillLoadResult
from nagents.skills import parse_skill_metadata
from nagents.tools import ToolExecutor
from nagents.types import JsonSchema
from nagents.types import JsonSchemaProperty
from nagents.types import JsonValue
from nagents.types import ToolCall
from nagents.types import ToolDefinition

from .execution import _execution_for
from .execution import _mask_delivery_authority
from .timing import invocation

try:
    import nagents_native
except ModuleNotFoundError as error:
    if error.name != "nagents_native":
        raise
    nagents_native = None

READ_ONLY_TOOLS = frozenset(
    {
        "read_file",
        "list_files",
        "find",
        "search",
        "skill",
        "schedule_wakeup",
        "compact_history",
        "subagent_configuration",
        "agent_status",
    }
)
MODIFYING_TOOLS = frozenset({"edit", "write", "shell", "remote_agent_configure"})

if TYPE_CHECKING:
    from ..runtime.core import Harness
    from .execution import ExecutionBridge

_PRUNED = {".git", ".venv", "venv", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache"}
_BLOCKED_PREFIXES = (".env", "credentials.", "client_secret")
_BLOCKED_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".tfstate")
_CREDENTIALS = {
    ".ssh",
    ".aws",
    ".azure",
    ".gnupg",
    ".kube",
    ".docker",
    ".netrc",
    "_netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    "credentials",
    "credentials.json",
    "credentials.toml",
    "auth.json",
    "secrets",
    "secrets.json",
    "secrets.toml",
    "secrets.yaml",
    "secrets.yml",
    "kubeconfig",
    "service-account.json",
    "service_account.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "application_default_credentials.json",
    "serviceaccount.json",
    ".gcloud",
}


def _validate(value: JsonValue, schema: JsonSchema | JsonSchemaProperty, label: str = "arguments") -> None:
    kind = schema.get("type", "object")
    types: dict[str, tuple[type, ...]] = {
        "string": (str,),
        "integer": (int,),
        "number": (int, float),
        "boolean": (bool,),
        "object": (dict,),
        "array": (list,),
        "null": (type(None),),
    }
    if kind not in types or type(value) not in types[kind]:
        raise ValueError(f"{label} must be {kind}")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"{label} must be finite")
    property_schema = cast("JsonSchemaProperty", schema)
    if "enum" in property_schema and value not in property_schema["enum"]:
        raise ValueError(f"{label} must be one of {property_schema['enum']}")
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        missing = set(schema.get("required", [])) - value.keys()
        if missing:
            raise ValueError(f"{label}: missing {', '.join(sorted(missing))}")
        if (label == "arguments" or properties) and value.keys() - properties.keys():
            raise ValueError(f"{label}: unexpected arguments {', '.join(sorted(value.keys() - properties.keys()))}")
        for key, item in value.items():
            if key in properties:
                _validate(item, properties[key], f"{label}.{key}")
    if isinstance(value, list) and "items" in property_schema:
        for item in value:
            _validate(item, property_schema["items"], label)


def _argument_failure(tool: ToolDefinition, error: Exception) -> str:
    required = set(tool.parameters.get("required", []))
    parameters = [
        f"{name[:80]}: {value.get('type', 'value')[:32]} ({'required' if name in required else 'optional'})"
        for name, value in list(tool.parameters.get("properties", {}).items())[:16]
    ]
    return (
        f"Invalid arguments for {tool.name[:128]}: {str(error)[:500]}. "
        f"Expected parameters: {', '.join(parameters) or 'none'}. No tool was executed."
    )


class HarnessExecutor(ToolExecutor):
    def __init__(self, harness: "Harness", tools: "CodingTools") -> None:
        super().__init__(harness.agent.tool_registry)
        self.harness = harness
        self.tools = tools

    async def execute(self, tool_call: ToolCall) -> ToolResultEvent:
        bridge = _execution_for(self.harness)
        with _mask_delivery_authority(), invocation(self.harness, tool_call.id) as clock:
            result = await self._execute_guarded(tool_call, bridge)
            # One owning clock covers validation, custom gates, built-in internal
            # approvals, delivery and failures, regardless of inner executor timing.
            result.duration_ms = clock.elapsed() * 1000
            return result

    def _host_channel_send(self, tool: ToolDefinition | None, call: ToolCall, bridge: "ExecutionBridge | None") -> bool:
        """Only the host's original, bound send tool bypasses custom-tool approval."""
        if (
            call.name != "channel_send"
            or bridge is None
            or not bridge.live()
            or tool is None
            or tool is not self.harness._delivery_definition
            or self.harness._delivery_binding is None
            or self.harness._delivery_binding.func is not tool.func
            or self.harness._delivery_binding.parameters != tool.parameters
            or not isinstance(tool.func, MethodType)
        ):
            return False
        from nagents.web.channels.host import ChannelHost

        function = tool.func
        owner = function.__self__
        if type(owner) is not ChannelHost:
            return False
        run = owner.state.active
        return (
            function.__func__ is ChannelHost.channel_send
            and owner.state.running_harness is self.harness
            and owner.dispatcher is not None
            and any(saved is tool for saved in owner.tools)
            and run is not None
            and not run.background
            and not run.source
            and (not run.server_owned or owner.state.bus.listening(run.session_id))
        )

    def _host_channel_list(self, tool: ToolDefinition, call: ToolCall) -> bool:
        """Exempt only discovery installed and bound by the first-party host."""
        binding = self.harness._channel_list_binding
        if (
            call.name != "channel_list"
            or tool is not self.harness._channel_list_definition
            or binding is None
            or binding.func is not tool.func
            or binding.parameters != tool.parameters
            or not isinstance(tool.func, MethodType)
        ):
            return False
        from nagents.channels.dispatcher import ChannelDispatcher
        from nagents.web.channels.host import ChannelHost

        function = tool.func
        owner = function.__self__
        if type(owner) is ChannelHost:
            return (
                function.__func__ is ChannelHost.channel_list
                and owner.state.running_harness is self.harness
                and any(saved is tool for saved in owner.tools)
            )
        return type(owner) is ChannelDispatcher and function.__func__ is ChannelDispatcher.channel_list

    async def _execute_guarded(self, tool_call: ToolCall, bridge: "ExecutionBridge | None") -> ToolResultEvent:
        started = time.monotonic()
        call = copy.deepcopy(tool_call)
        token = self.tools.call_id.set(call.id)
        try:
            self.harness.refresh_tool_policy()
            if not self.harness.tool_enabled(call.name):
                raise PermissionError(
                    f"Tool {call.name} is disabled for this agent by its inherited tool policy or .ngn/tools.yaml"
                )
            tool = self.harness.resources.definition(call.name)
            builtin = tool is not None and tool.func == self.tools.builtins.get(call.name)
            if call.name == "to_agent" and not self.harness.can_delegate:
                raise PermissionError("Delegation is disabled at the configured subagent depth limit")
            if call.name == "subagent_configure" and (self.harness._is_subagent or self.harness.mode != "build"):
                raise PermissionError("Only the root build agent can propose shared subagent settings")
            if self.harness.config.demo and (
                not builtin or call.name not in READ_ONLY_TOOLS | {"demo_preview", "to_agent"}
            ):
                raise PermissionError("OFFLINE DEMO: writes, shell, and custom tools are disabled")
            if self.harness.mode == "reviewer" and (not builtin or call.name in MODIFYING_TOOLS):
                raise PermissionError("Read-only mode denies edits, shell, and custom tools")
            if self.harness._is_subagent and not builtin and not self.harness.supports_child_custom_tools:
                raise PermissionError("Subagents do not support custom plugin/tool execution")
            if tool is None or tool.func is None:
                # Preserve permission/depth denials above. An otherwise unknown
                # tool cannot execute, so it needs correction, not approval.
                return await self._execute_definition(call, tool)
            try:
                if self.harness.resources.is_mcp(tool):
                    # MCP schemas may use refs, unions and arbitrary JSON keys.
                    # The server validates its full schema; preserve the payload.
                    json.dumps(call.arguments, allow_nan=False)
                else:
                    _validate(call.arguments, tool.parameters)
                    inspect.signature(tool.func).bind(**call.arguments)
            except (TypeError, ValueError) as error:
                raise ValueError(_argument_failure(tool, error)) from None
            if not builtin:
                function = tool.func if tool is not None else None
                parameters = copy.deepcopy(tool.parameters) if tool is not None else {}
                if not (self._host_channel_list(tool, call) or self._host_channel_send(tool, call, bridge)):
                    await self.harness.approve(
                        call.name,
                        call.arguments,
                        "Custom tool: trusted code with full local access.",
                        json.dumps(call.arguments, indent=2, ensure_ascii=True),
                        call.id,
                    )
                if self.harness.config.demo or self.harness.mode == "reviewer":
                    raise PermissionError("Active profile no longer allows custom tools")
                # Approval applies to the validated definition, not a replacement registered while waiting.
                if not self.harness.resources.unchanged(call.name, tool) or (
                    tool is not None and (tool.func is not function or tool.parameters != parameters)
                ):
                    raise PermissionError("Tool definition changed during approval; retry the call for fresh approval")
            if (
                bridge is not None
                and tool is not None
                and tool is self.harness._delivery_definition
                and inspect.iscoroutinefunction(tool.func)
            ):
                with bridge.invoke(self, tool, tool_call, call):
                    result = await tool.func(**call.arguments)
                return ToolResultEvent(
                    id=call.id, name=call.name, result=result, duration_ms=(time.monotonic() - started) * 1000
                )
            return await self._execute_definition(call, tool)
        except Exception as exc:
            return ToolResultEvent(
                id=call.id, name=call.name, error=str(exc), duration_ms=(time.monotonic() - started) * 1000
            )
        finally:
            self.tools.call_id.reset(token)


@dataclass(frozen=True)
class _ReadPolicy:
    data_dir: Path
    auth_dir: Path
    max_file_bytes: int


class CodingTools:
    def __init__(self, harness: "Harness") -> None:
        self.harness = harness
        self.root = harness.workspace
        self.read_hashes: dict[str, str] = {}
        self.call_id: ContextVar[str] = ContextVar("harness_tool_call_id", default="")
        self.builtins: dict[str, Callable[..., object]] = {}
        self._limit_definitions: dict[str, ToolDefinition] = {}
        self.skills: dict[str, tuple[str, str]] = {}
        self.workspace_skills: dict[str, tuple[str, str]] = {}
        self.skill_diagnostics: tuple[str, ...] = ()
        self._storage_ids: dict[tuple[int, int], str] = {}
        self._discovery_policy: _ReadPolicy | None = None

    def _read_policy(self) -> _ReadPolicy:
        if self._discovery_policy is not None:
            return self._discovery_policy
        return _ReadPolicy(
            self.harness.config.data_dir,
            (Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "ngn/auth").expanduser(),
            self.harness.config.max_file_bytes,
        )

    def discovery_reader(self) -> "CodingTools":
        """Detach the read policy and writable scan state before worker I/O.

        The scanner uses only root, the frozen read policy, and its private
        storage-identity map. Runtime, registry and approval state stay on the
        event loop; discovery cannot run tools or load instructions.
        """
        reader = copy.copy(self)
        reader._discovery_policy = self._read_policy()
        reader._storage_ids = dict(self._storage_ids)
        reader.workspace_skills = {}
        reader.skills = {}
        reader.skill_diagnostics = ()
        return reader

    def retain_discovery_guards(self, reader: "CodingTools") -> None:
        """Keep observed protected inodes after a joined scan, including failures."""
        self._storage_ids.update(reader._storage_ids)

    def accept_discovery(self, reader: "CodingTools") -> bool:
        """Publish one complete scan only while its file policy is still current."""
        if self.root != reader.root or self._read_policy() != reader._discovery_policy:
            return False
        self.workspace_skills = reader.workspace_skills
        self.skills = reader.skills
        self.skill_diagnostics = reader.skill_diagnostics
        return True

    def register(self) -> None:
        for function in (
            self.read_file,
            self.list_files,
            self.find,
            self.search,
            self.edit,
            self.write,
            self.shell,
            self.skill,
            self.schedule_wakeup,
            self.compact_history,
        ):
            self.register_builtin(function)
        if self.harness.config.demo:
            self.register_builtin(self.demo_preview)

    def register_builtin(self, function: Callable[..., object], *, name: str = "") -> ToolDefinition:
        name = name or function.__name__
        definition = self.harness.agent.register_tool(function, name=name)
        self.builtins[name] = function
        if function == self.schedule_wakeup and name == "schedule_wakeup":
            definition.parameters["required"] = ["reason"]
        if name in {"read_file", "shell"}:
            self._limit_definitions[name] = definition
        return definition

    def refresh_limits(self) -> None:
        """Expose active limits to the model, including after settings/child setup."""
        config = self.harness.config
        descriptions = {
            "read_file": (
                "Read numbered UTF-8 lines; the SHA-256 snapshot is remembered internally for edit. "
                "Creating a new file does not require a preliminary read. "
                f"The entire file must fit within {config.max_file_bytes} bytes, including for slices. "
                f"Returned content is capped at {config.max_output} bytes. "
                "Displayed lines use LF; newline_style and newline_counts report original CR/LF terminators."
            ),
            "shell": (
                "Run a local POSIX shell in the workspace after approval. NOT SANDBOXED. "
                f"Default and maximum execution time: {config.shell_timeout:g} seconds. "
                f"Output is capped at {config.max_output} bytes; a timed-out command is killed."
            ),
        }
        parameters = {
            "read_file": {
                "start_line": "1-based first line; default 1.",
                "limit": "Line count, not ending line: 1..1000; default 200.",
            },
            "shell": {
                "command": "Nonblank POSIX shell command, at most 16384 characters and without NUL characters.",
                "timeout": (
                    f"Seconds: omit or use 0 for the configured default of {config.shell_timeout:g}. "
                    f"A positive value cannot exceed {config.shell_timeout:g}."
                ),
            },
        }
        for name, description in descriptions.items():
            tool = self.harness.agent.tool_registry.get(name)
            if tool is not None and tool is self._limit_definitions.get(name) and tool.func == self.builtins.get(name):
                tool.description = description
                for parameter, help_text in parameters[name].items():
                    property_schema = tool.parameters.get("properties", {}).get(parameter)
                    if property_schema is not None:
                        property_schema["description"] = help_text

    async def compact_history(self) -> dict[str, JsonValue]:
        """Request history compaction in this conversation before the next model round, after pending tool calls finish."""
        agent = self.harness.agent
        if self.harness._busy != "run" or not agent._active_runs:
            raise RuntimeError("History compaction requests require an active conversation")
        if agent.compaction_strategy is None:
            raise ValueError("No compaction strategy is configured for this agent")
        agent.trigger_compaction(self.harness.session_id)
        return {
            "status": "requested",
            "message": "History will be compacted before the next model round in this conversation.",
        }

    async def schedule_wakeup(
        self,
        seconds: float = 0,
        minutes: float = 0,
        hours: float = 0,
        days: float = 0,
        reason: str = "",
    ) -> dict[str, str]:
        """Schedule this conversation to resume later, without waiting here.
        Supply a required nonblank reason of 1 to 2000 characters. Delays are
        finite, nonnegative and additive; the total must be greater than zero
        and at most seven days (604800 seconds). Omitted delays default to zero.
        Requires a lifecycle-owned scheduler; timers and child handles are process-local,
        not restored after restart. Waking never grants tool approvals.

        Args:
            seconds: Optional nonnegative seconds to add to the total delay; defaults to zero.
            minutes: Optional nonnegative minutes to add to the total delay; defaults to zero.
            hours: Optional nonnegative hours to add to the total delay; defaults to zero.
            days: Optional nonnegative days to add to the total delay; defaults to zero.
            reason: Required nonblank reminder text, from 1 through 2000 characters.
        """
        values = (seconds, minutes, hours, days)
        for value in values:
            if type(value) not in (int, float) or not 0 <= value <= 604800 or not math.isfinite(value):
                raise ValueError("Delays must be finite nonnegative numbers totaling at most seven days")
        delay = math.fsum(value * scale for value, scale in zip(values, (1, 60, 3600, 86400), strict=True))
        if not 0 < delay <= 604800:
            raise ValueError("Total wake-up delay must be greater than zero and at most seven days")
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValueError("Wake-up reason must contain 1 to 2000 characters and not be blank")
        handler = self.harness.tasks.root.harness.wakeup_handler
        if handler is None:
            raise RuntimeError("Wake-up scheduler is unavailable in this client; no wake-up was scheduled")
        self.harness.tasks._check_active()
        try:
            result = await handler(self.harness._agent_session_id, delay, reason.strip())
        except Exception:
            raise RuntimeError("Wake-up could not be scheduled; no successful acknowledgement is available") from None
        # A callback swallowing cancellation must not restart the model loop.
        task = asyncio.current_task()
        if task is not None and task.cancelling():
            raise asyncio.CancelledError
        self.harness.tasks._check_active()
        return result

    def _check_storage(self, info: os.stat_result) -> None:
        policy = self._read_policy()
        for path, reason in (
            (policy.data_dir, "Harness session storage is not accessible to file tools"),
            (policy.auth_dir, "OAuth credential storage is not accessible to file tools"),
        ):
            try:
                storage = path.stat()
            except FileNotFoundError:
                continue
            # Retain observed identities if storage is renamed between inspection and open.
            self._storage_ids[storage.st_dev, storage.st_ino] = reason
        if message := self._storage_ids.get((info.st_dev, info.st_ino)):
            raise PermissionError(message)

    def relative(self, path: str) -> Path:
        if not path or "\x00" in path:
            raise ValueError("Path must not be empty or contain NUL")
        supplied = Path(path)
        if ".." in supplied.parts:
            raise PermissionError("Path traversal is not allowed")
        absolute = supplied if supplied.is_absolute() else self.root / supplied
        try:
            relative = absolute.relative_to(self.root)
        except ValueError as exc:
            raise PermissionError("Path is outside the workspace") from exc
        for part in relative.parts:
            name = part.lower()
            if (
                name == ".git"
                or name in _CREDENTIALS
                or name.startswith(_BLOCKED_PREFIXES)
                or name.endswith(_BLOCKED_SUFFIXES)
            ):
                raise PermissionError(f"Protected path component: {part}")
        policy = self._read_policy()
        if absolute.is_relative_to(policy.data_dir):
            raise PermissionError("Harness session storage is not accessible to file tools")
        if absolute.is_relative_to(policy.auth_dir.resolve()):
            raise PermissionError("OAuth credential storage is not accessible to file tools")
        for ancestor in self.root.parents:
            self._check_storage(ancestor.stat())
        current = self.root
        for part in ("", *relative.parts):
            current = current / part
            try:
                info = current.lstat()
            except FileNotFoundError:
                break
            if stat.S_ISLNK(info.st_mode):
                raise PermissionError("Symlinks are not allowed by workspace file tools")
            self._check_storage(info)
        if not absolute.resolve().is_relative_to(self.root):
            raise PermissionError("Resolved path is outside the workspace")
        return relative

    @contextmanager
    def directory(self, relative: Path) -> Iterator[int]:
        if os.name != "posix":
            raise OSError("Guarded workspace file tools currently require POSIX")
        relative = self.relative(str(relative))
        descriptor = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            self._check_storage(os.fstat(descriptor))
            for part in relative.parts:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
                os.close(descriptor)
                descriptor = child
                self._check_storage(os.fstat(descriptor))
            yield descriptor
        finally:
            os.close(descriptor)

    def snapshot(self, path: str) -> tuple[bytes, int]:
        relative = self.relative(path)
        with self.directory(relative.parent) as parent:
            fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise PermissionError("Only regular, single-link files are allowed")
                limit = self._read_policy().max_file_bytes
                data = source.read(limit + 1)
                if len(data) > limit:
                    raise ValueError(
                        f"File exceeds {limit} byte limit. "
                        "The limit applies to the entire file; requesting fewer lines will not reduce its size."
                    )
                if b"\x00" in data:
                    raise ValueError("Binary files are not supported")
                data.decode("utf-8")
                return data, stat.S_IMODE(info.st_mode)

    def instructions(self, relative: Path, *, directory: bool = False) -> str:
        parent = relative if directory else relative.parent
        folders = [Path(), *reversed(parent.parents), parent]
        sections: list[str] = []
        updates: dict[str, str] = {}
        for folder in dict.fromkeys(folders):
            path = folder / "AGENTS.md"
            try:
                content = self.snapshot(str(path))[0].decode("utf-8")
            except FileNotFoundError:
                self.harness.instructions.pop(str(path), None)
                continue
            sections.append(f"## Workspace instructions: {path}\n{content}")
            updates[str(path)] = content
        if sum(len(section.encode("utf-8")) for section in sections) > self.harness.config.max_output:
            raise ValueError(
                "Applicable AGENTS.md instructions exceed max_output; shorten them or increase the trusted limit"
            )
        self.harness.instructions.update(updates)
        self.harness.refresh_instructions()
        return "\n\n".join(sections)

    async def read_file(self, path: str, start_line: int = 1, limit: int = 200) -> dict[str, JsonValue]:
        """Read numbered UTF-8 text, a SHA-256 snapshot and original CR/LF newline metadata for exact edits."""
        if not 1 <= limit <= 1000 or start_line < 1:
            raise ValueError("start_line must be >= 1 and limit must be 1..1000")
        relative = self.relative(path)
        try:
            self.instructions(relative)
            data, _ = self.snapshot(path)
        except FileNotFoundError as exc:
            raise FileNotFoundError(
                exc.errno,
                f"{exc.strerror}. For an existing file, use list_files on its parent (or an existing ancestor), "
                "or broaden the find glob to check spelling and extensions. Resolve the intended path from "
                "available context; ask the user only if ambiguity remains.",
                exc.filename,
            ) from None
        digest = hashlib.sha256(data).hexdigest()
        self.read_hashes[str(relative)] = digest
        crlf = data.count(b"\r\n")
        newline_counts: dict[str, JsonValue] = {
            "LF": data.count(b"\n") - crlf,
            "CRLF": crlf,
            "CR": data.count(b"\r") - crlf,
        }
        endings = [name for name, count in newline_counts.items() if count]
        newline_style = "none" if not endings else endings[0] if len(endings) == 1 else "mixed"
        lines = data.decode("utf-8").splitlines()
        text = "\n".join(
            f"{index}: {line}" for index, line in enumerate(lines[start_line - 1 : start_line - 1 + limit], start_line)
        )
        bounded = text.encode("utf-8")[: self.harness.config.max_output].decode("utf-8", errors="ignore")
        return {
            "path": str(relative),
            "sha256": digest,
            "content": bounded,
            "newline_style": newline_style,
            "newline_counts": newline_counts,
            "total_lines": len(lines),
            "truncated": len(bounded) < len(text) or start_line - 1 + limit < len(lines),
        }

    def walk(self, path: str, *, recursive: bool = True, filename: str = "") -> Iterator[tuple[str, bool]]:
        relative = self.relative(path)
        visited = 0

        def visit(folder: Path, inherited: list[tuple[Path, str]]) -> Iterator[tuple[str, bool]]:
            nonlocal visited
            rules = list(inherited)
            with self.directory(folder) as fd, os.scandir(fd) as entries:
                names: list[tuple[str, bool]] = []
                has_ignore = False
                for entry in entries:
                    visited += 1
                    if visited > 20000:
                        raise ValueError("Discovery scan limit reached (20000 entries); narrow the path")
                    if entry.name == ".gitignore":
                        has_ignore = True
                    if entry.name in _PRUNED or entry.is_symlink():
                        continue
                    # Count every entry, but avoid a guarded path walk for each
                    # unrelated asset in an installed skill's references tree.
                    directory = entry.is_dir(follow_symlinks=False)
                    if directory or not filename or entry.name == filename:
                        names.append((entry.name, directory))
            if has_ignore:
                try:
                    ignore = self.snapshot(str(folder / ".gitignore"))[0].decode("utf-8")
                    rules.extend(
                        (folder, line.strip())
                        for line in ignore.splitlines()
                        if line.strip() and not line.startswith("#")
                    )
                except FileNotFoundError:
                    pass
            for name, is_directory in sorted(names):
                child = folder / name
                try:
                    self.relative(str(child))
                except PermissionError:
                    continue
                ignored = False
                for origin, rule in rules:
                    negate = rule.startswith("!")
                    pattern = rule[1:] if negate else rule
                    directory_only = pattern.endswith("/")
                    pattern = pattern.rstrip("/")
                    anchored = pattern.startswith("/")
                    pattern = pattern.lstrip("/")
                    # Origins are ancestor folders from this walk. Most ignore
                    # rules match only the basename; avoid constructing relative
                    # Paths (and scanning their parents) for every rule/entry.
                    target = "/".join(child.parts[len(origin.parts) :]) if anchored or "/" in pattern else name
                    match = fnmatch.fnmatchcase(target, pattern)
                    if match and (not directory_only or is_directory):
                        ignored = not negate
                if ignored:
                    continue
                yield child.as_posix(), is_directory
                if is_directory and recursive:
                    yield from visit(child, rules)

        # Ancestor ignore rules apply even when searching a nested directory.
        ancestors: list[tuple[Path, str]] = []
        for parent in reversed(relative.parents):
            try:
                ignore = self.snapshot(str(parent / ".gitignore"))[0].decode("utf-8")
                ancestors.extend(
                    (parent, line.strip()) for line in ignore.splitlines() if line.strip() and not line.startswith("#")
                )
            except FileNotFoundError:
                pass
        yield from visit(relative, ancestors)

    @staticmethod
    def _uses_native_discovery() -> bool:
        return os.name == "posix" and os.environ.get("NGN_NATIVE_DISCOVERY") == "1"

    def _scan_native(self, operation: str, relative: Path, parameters: tuple[object, ...]) -> object:
        scan = getattr(nagents_native, operation, None)
        if scan is None:
            raise ValueError("Native discovery requires a nagents-native wheel with workspace discovery support")
        policy = self._read_policy()
        blocked = [
            path.relative_to(self.root).as_posix()
            for path in {policy.data_dir, policy.data_dir.resolve(), policy.auth_dir.resolve()}
            if path.is_relative_to(self.root)
        ]
        with self.directory(Path()) as fd:
            info = os.fstat(fd)
            identities = tuple(self._storage_ids)
            entries = scan(
                os.fsencode(self.root),
                (info.st_dev, info.st_ino),
                (blocked, identities),
                (sorted(_CREDENTIALS | _PRUNED | {".ngn"}), _BLOCKED_PREFIXES, _BLOCKED_SUFFIXES),
                relative.as_posix(),
                parameters,
            )
            self._check_storage(info)
            if tuple(self._storage_ids) != identities:
                raise PermissionError("Internal storage changed during workspace discovery")
        return entries

    async def _native_request(self, operation: str, relative: Path, parameters: tuple[object, ...]) -> object:
        reader = self.discovery_reader()
        try:
            # The worker owns its directory handles until the bounded scan
            # finishes, even when the calling run is cancelled.
            result = await finish_on_cancel(asyncio.to_thread(reader._scan_native, operation, relative, parameters))
            if self.root != reader.root or self._read_policy() != reader._discovery_policy:
                raise PermissionError("Workspace discovery policy changed during the scan")
            return result
        finally:
            self.retain_discovery_guards(reader)

    async def list_files(self, path: str = ".", limit: int = 200) -> dict[str, JsonValue]:
        """List immediate workspace children, excluding dependencies, credentials and ignored files."""
        return await self._find("*", path, limit, recursive=False)

    async def find(self, pattern: str = "**/*", path: str = ".", limit: int = 200) -> dict[str, JsonValue]:
        """Find unknown paths by glob, relative to path; results are bounded.
        For existing-file inspection or editing, read_file directly when a path is supplied.
        A new target file does not require a preliminary read.
        Use **/*.py for recursive Python files; broaden the glob if an exact filename has no match.
        """
        return await self._find(pattern, path, limit, recursive=True)

    async def _find(self, pattern: str, path: str, limit: int, *, recursive: bool) -> dict[str, JsonValue]:
        if not 1 <= limit <= 1000 or not pattern or len(pattern) > 1000:
            raise ValueError("limit must be 1..1000 and pattern must be 1..1000 characters")
        relative = self.relative(path)
        found: list[str] = []
        size = 0
        basename_only = "/" not in pattern and pattern != "."
        native = self._uses_native_discovery()
        entries, truncated = (
            cast(
                "tuple[list[tuple[str, bool]], bool]",
                await self._native_request(
                    "workspace_paths", relative, (recursive, False, self._read_policy().max_file_bytes)
                ),
            )
            if native
            else (self.walk(path, recursive=recursive), False)
        )
        for index, (item, is_directory) in enumerate(entries):
            if not native or index % 64 == 0:
                await asyncio.sleep(0)
            if pattern == "**/*":
                matched = True
            elif basename_only:
                matched = fnmatch.fnmatchcase(item.rsplit("/", 1)[-1], pattern)
            else:
                local = Path(item).relative_to(relative)
                matched = local.match(pattern) or (pattern.startswith("**/") and local.match(pattern[3:]))
            if matched:
                size += len(item.encode("utf-8")) + 2
                if len(found) == limit or size > self.harness.config.max_output:
                    truncated = True
                    break
                found.append(item + ("/" if is_directory else ""))
        return {"paths": found, "truncated": truncated}

    async def search(self, query: str, path: str = ".", limit: int = 100) -> dict[str, JsonValue]:
        """Case-sensitive literal search in a workspace file or directory, not regex.
        Skips binary/oversized files and ignored paths. Direct file targets also respect ignored parent directories.

        Args:
            query: Literal search text, from 1 through 1000 characters.
            path: Workspace file or directory to search; defaults to the workspace root.
            limit: Maximum matching lines to return, from 1 through 1000; defaults to 100.
        """
        if not query or len(query) > 1000 or not 1 <= limit <= 1000:
            raise ValueError("query must be 1..1000 characters and limit must be 1..1000")
        relative = self.relative(path)
        with self.directory(relative.parent) as parent_fd:
            directory_target = stat.S_ISDIR(
                os.stat(relative.name or ".", dir_fd=parent_fd, follow_symlinks=False).st_mode
            )
        if self._uses_native_discovery():
            return await self._search_native(relative, query, limit, directory_target=directory_target)
        if directory_target:
            self.instructions(relative, directory=True)
            entries = self.walk(path)
        else:

            def file_entries() -> Iterator[tuple[str, bool]]:
                parent = Path()
                for part in relative.parts:
                    target = parent / part
                    if not any(item == target.as_posix() for item, _ in self.walk(str(parent), recursive=False)):
                        return
                    parent = target
                self.instructions(relative)
                yield relative.as_posix(), False

            entries = file_entries()
        matches: list[str] = []
        size = 0
        skipped = 0
        for item, is_directory in entries:
            await asyncio.sleep(0)
            if is_directory:
                continue
            try:
                text = self.snapshot(item)[0].decode("utf-8")
            except (OSError, ValueError):
                skipped += 1
                continue
            for number, line in enumerate(text.splitlines(), 1):
                if query not in line:
                    continue
                match = f"{item}:{number}: {line[:1000]}"
                match_size = len(match.encode("utf-8")) + 1
                if len(matches) == limit or size + match_size > self.harness.config.max_output:
                    return {"matches": matches, "truncated": True, "skipped_files": skipped}
                self.instructions(Path(item))
                matches.append(match)
                size += match_size
        return {"matches": matches, "truncated": False, "skipped_files": skipped}

    async def _search_native(
        self, relative: Path, query: str, limit: int, *, directory_target: bool
    ) -> dict[str, JsonValue]:
        output = self.harness.config.max_output
        matches, truncated, skipped, included = cast(
            "tuple[list[tuple[str, int, str]], bool, int, bool]",
            await self._native_request(
                "workspace_search",
                relative,
                (query, limit, self._read_policy().max_file_bytes, output, not directory_target),
            ),
        )
        if output != self.harness.config.max_output:
            raise PermissionError("Workspace output policy changed during the scan")
        if directory_target or included:
            self.instructions(relative, directory=directory_target)
        for path in dict.fromkeys(path for path, _, _ in matches):
            self.instructions(Path(path))
        return {
            "matches": [f"{path}:{line}: {text}" for path, line, text in matches],
            "truncated": truncated,
            "skipped_files": skipped,
        }

    def diff(self, path: str, old: str, new: str, *, creating: bool = False) -> str:
        if nagents_native is not None:
            # Only render a preview of existing snapshots. The Python executor
            # still owns path checks, the approval nonce, and atomic commit.
            return cast(
                "str", nagents_native.diff_preview(path, None if creating else old, new, self.harness.config.max_output)
            )
        parts = difflib.unified_diff(
            old.splitlines(keepends=True),
            new.splitlines(keepends=True),
            fromfile="/dev/null" if creating else f"a/{path}",
            tofile=f"b/{path}",
        )
        text = "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in parts)
        if len(text.encode("utf-8")) > self.harness.config.max_output:
            raise ValueError("Diff exceeds approval preview limit; make a smaller edit")
        return text

    def commit(self, path: str, old: bytes | None, new: bytes, mode: int) -> None:
        relative = self.relative(path)
        with self.directory(relative.parent) as parent:
            temporary = f".ngn-{uuid.uuid4().hex}.tmp"
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
            try:
                with os.fdopen(descriptor, "wb") as output:
                    output.write(new)
                    os.fchmod(output.fileno(), mode)
                    output.flush()
                    os.fsync(output.fileno())
                # No awaits between this final snapshot check and the atomic commit.
                if old is not None:
                    if self.snapshot(path) != (old, mode):
                        raise ValueError("File changed during approval; read it again before editing")
                    os.replace(temporary, relative.name, src_dir_fd=parent, dst_dir_fd=parent)
                else:
                    # link, unlike replace, cannot clobber a concurrently created file.
                    os.link(temporary, relative.name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
                os.fsync(parent)
            finally:
                with suppress(FileNotFoundError):
                    os.unlink(temporary, dir_fd=parent)

    def writable(self) -> None:
        if self.harness.config.demo:
            raise PermissionError("OFFLINE DEMO: no workspace writes or shell execution")
        if self.harness.mode == "reviewer":
            raise PermissionError("reviewer profile is read-only; edits and shell are denied")

    async def edit(self, path: str, old: str, new: str) -> dict[str, JsonValue]:
        r"""Edit an existing file after read, conflict check, diff preview and approval.

        Args:
            path: Existing workspace file, already read with read_file.
            old: Unique nonempty literal without displayed line numbers. Preserve original CR/LF (JSON \r\n for CRLF, \r for CR); use a unique single-line match when mixed terminators are unknown.
            new: Literal replacement; empty deletes the match. Preserve original line endings unless changing them intentionally.
        """
        self.writable()
        relative = self.relative(path)
        known = dict(self.harness.instructions)
        instructions = self.instructions(relative)
        if self.harness.instructions != known:
            raise ValueError(f"Applicable instructions changed; read them before retrying edit:\n{instructions}")
        data, mode = self.snapshot(path)
        if self.read_hashes.get(str(relative)) != hashlib.sha256(data).hexdigest():
            raise ValueError("File was not read or has changed since read; read it again before editing")
        text = data.decode("utf-8")
        if not old or text.count(old) != 1:
            crlf = data.count(b"\r\n")
            endings = [
                name
                for name, count in (("LF", data.count(b"\n") - crlf), ("CRLF", crlf), ("CR", data.count(b"\r") - crlf))
                if count
            ]
            style = "none" if not endings else endings[0] if len(endings) == 1 else "mixed"
            if style == "mixed":
                guidance = (
                    "Mixed CR/LF terminators have no single separator to substitute. Match the exact original "
                    "terminators in old, or use a unique snippet within one line."
                )
            else:
                escape = {"LF": "\\n", "CRLF": "\\r\\n", "CR": "\\r"}.get(style)
                guidance = (
                    f"Use JSON {escape} for exact {style} boundaries in old."
                    if escape
                    else "The file contains no CR or LF terminators."
                )
            raise ValueError(
                "old must be nonempty and match exactly once; include more context. "
                f"Original CR/LF newline style: {style}. read_file displays LF separators and line-number "
                f"prefixes; those prefixes are not file content. {guidance} "
                "No newline conversion is performed; new is applied literally. No edit was made."
            )
        replacement = text.replace(old, new, 1)
        encoded = replacement.encode("utf-8")
        if len(encoded) > self.harness.config.max_file_bytes or b"\x00" in encoded:
            raise ValueError("Replacement is binary or exceeds file size limit")
        preview = self.diff(str(relative), text, replacement)
        if not preview:
            return {"path": str(relative), "diff": "", "changed": False}
        await self.harness.approve(
            "edit", {"path": path, "old": old, "new": new}, f"Edit {relative}", preview, self.call_id.get()
        )
        self.writable()
        known = dict(self.harness.instructions)
        self.instructions(relative)
        if self.harness.instructions != known:
            raise ValueError("Applicable instructions changed during approval; review them and retry")
        self.commit(path, data, encoded, mode)
        self.read_hashes[str(relative)] = hashlib.sha256(encoded).hexdigest()
        return {"path": str(relative), "diff": preview, "changed": True}

    async def write(self, path: str, content: str) -> dict[str, JsonValue]:
        """Create a new UTF-8 file in an existing directory, after diff approval. Never overwrite a file."""
        self.writable()
        relative = self.relative(path)
        known = dict(self.harness.instructions)
        instructions = self.instructions(relative)
        if self.harness.instructions != known:
            raise ValueError(f"Read newly discovered applicable instructions before retrying write:\n{instructions}")
        with self.directory(relative.parent) as parent:
            try:
                os.stat(relative.name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise FileExistsError("File exists; use read and edit instead")
        data = content.encode("utf-8")
        if len(data) > self.harness.config.max_file_bytes or b"\x00" in data:
            raise ValueError("Content is binary or exceeds file size limit")
        preview = self.diff(str(relative), "", content, creating=True) or f"Create empty file: {relative}\n"
        await self.harness.approve(
            "write", {"path": path, "content": content}, f"Create {relative}", preview, self.call_id.get()
        )
        self.writable()
        known = dict(self.harness.instructions)
        self.instructions(relative)
        if self.harness.instructions != known:
            raise ValueError("Applicable instructions changed during approval; review them and retry")
        self.commit(path, None, data, 0o644)
        self.read_hashes[str(relative)] = hashlib.sha256(data).hexdigest()
        return {"path": str(relative), "diff": preview, "changed": True}

    async def shell(self, command: str, timeout: float = 0.0, background: bool = False) -> dict[str, JsonValue]:
        """Run a local POSIX shell after approval. NOT SANDBOXED; optional managed background execution."""
        return await self.harness.shells.execute(command, timeout, background)

    def discover_skills(self) -> None:
        discovered: dict[str, tuple[str, str]] = {}
        diagnostics: list[str] = []
        for root in (".ngn/skills", ".agents/skills"):
            if not (self.root / root).exists():
                continue
            try:
                paths = list(self.walk(root, filename="SKILL.md"))
            except (OSError, ValueError) as error:
                diagnostics.append(f"Skill discovery skipped {root}: {type(error).__name__}")
                continue
            for path, is_directory in paths:
                if is_directory:
                    continue
                try:
                    name, description = self._skill_metadata(path)
                except (OSError, ValueError) as error:
                    if len(diagnostics) < 50:
                        diagnostics.append(f"Skill discovery skipped {path}: {type(error).__name__}")
                    continue
                if name in discovered:
                    raise ValueError(f"Duplicate skill name {name!r} at {path}")
                discovered[name] = (path, description)
        self.workspace_skills = discovered
        self.skills = dict(discovered)
        self.skill_diagnostics = tuple(diagnostics)

    def _skill_metadata(self, path: str) -> tuple[str, str]:
        text = self.snapshot(path)[0].decode("utf-8")
        skill = parse_skill_metadata(text, path, Path(path).parent.name)
        return skill.name, skill.description

    async def skill(self, name: str) -> SkillLoadResult:
        """Load a discovered SKILL.md as text only. Never execute its scripts."""
        return await self.harness.agent.load_skill(name)

    async def demo_preview(self) -> dict[str, JsonValue]:
        """OFFLINE DEMO: request approval for a sample diff; never change any file."""
        if not self.harness.config.demo:
            raise PermissionError("Preview tool is available only in offline demo")
        preview = "--- a/example.py\n+++ b/example.py\n@@ -1 +1 @@\n-print('hello')\n+print('hello, world')\n"
        try:
            await self.harness.approve(
                "demo_preview",
                {},
                "OFFLINE DEMO: sample diff, preview only. No files will be changed.",
                preview,
                self.call_id.get(),
            )
            accepted = True
        except PermissionError:
            accepted = False
        return {
            "approved": accepted,
            "preview_only": True,
            "diff": preview,
            "message": "OFFLINE DEMO: approval recorded for preview only; no file was written.",
        }
