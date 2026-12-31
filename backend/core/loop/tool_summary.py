"""Small, deterministic tool-result projections for the terminal timeline.

The full result remains in Trace/CAS and is available in verbose/detail views.
This module deliberately operates on structured Host data so the frontend
never has to truncate JSON or infer facts with regular expressions.
"""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any
from urllib.parse import urlsplit
from backend.core.storage.redaction import redact_for_persistence


_PATH_TOOLS = frozenset({"search_text", "list_files", "read_file", "write_file", "edit_file",
                         "apply_patch", "delete_file", "file_info", "document_open", "inspect_native"})
_PROGRAMS = frozenset({"git", "rg", "python", "python3", "node", "bun", "npm", "cargo", "go",
                       "pytest", "make", "ls", "dir"})
_GIT_ACTIONS = frozenset({"status", "add", "diff", "log", "show", "ls-files", "rev-parse"})
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")


def _preview_field(value: Any, maximum: int) -> str:
    if not isinstance(value, str) or len(value) > 4096 or _CONTROL.search(value):
        return ""
    safe = redact_for_persistence(value).strip()
    if safe != value.strip() or re.search(r"(?i)(?:token|password|secret|authorization|api[_-]?key)\s*[:=]", safe):
        return ""
    return safe if len(safe) <= maximum else safe[:maximum - 1] + "…"


def tool_argument_preview(arguments: dict, tool_name: str = "") -> dict:
    """Project allowed title fields; raw commands, prompts and scripts stay in the saved record."""
    preview = {"version": 1}
    if not isinstance(arguments, dict):
        return preview
    if tool_name in _PATH_TOOLS:
        path = arguments.get("path")
        if isinstance(path, str) and not (path.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", path)):
            if value := _preview_field(path, 256):
                preview["path"] = value
        if tool_name == "read_file":
            if "ranges" in arguments:
                from backend.core.tools.workspace_tools import file_read_ranges
                try:
                    ranges = file_read_ranges(arguments)
                except ValueError:
                    return preview  # Invalid calls still get a safe title.
                if all(offset + limit <= 2**53 - 1 for offset, limit in ranges):
                    preview["ranges"] = [{"offset": offset, "limit": limit} for offset, limit in ranges]
            else:
                preview.update({key: arguments[key] for key in ("offset", "limit") if type(arguments.get(key)) is int})
        if tool_name == "search_text":
            pattern = arguments.get("pattern")
            if isinstance(pattern, str) and len(pattern) <= 96 and (value := _preview_field(pattern, 96)):
                preview["query"] = value
            excludes = arguments.get("exclude")
            if isinstance(excludes, list):
                extra = ", ".join(item for part in excludes[:3] if (item := _preview_field(part, 48)))
                if extra:
                    preview["exclude"] = extra
    if tool_name in {"exec_command", "run_command"}:
        argv = arguments.get("argv")
        if isinstance(argv, list) and argv and isinstance(argv[0], str):
            program = argv[0].replace("\\", "/").rsplit("/", 1)[-1].lower().removesuffix(".exe")
            if program in _PROGRAMS:
                action = argv[1] if len(argv) > 1 and isinstance(argv[1], str) else ""
                preview["program"] = f"git {action}" if program == "git" and action in _GIT_ACTIONS else program
    if tool_name == "web_fetch" and (value := _preview_field(arguments.get("url"), 2048)):
        try:
            url = urlsplit(value)
            if url.scheme in {"http", "https"} and not url.username and not url.password and url.hostname:
                if origin := _preview_field(url.hostname, 80):
                    preview["origin"] = origin
        except ValueError:
            pass
    return preview


def compact_tool_summary(
    tool_name: str,
    data: dict | None,
    *,
    is_error: bool = False,
    error: str = "",
) -> str:
    payload = data if isinstance(data, dict) else {}
    if is_error:
        info = payload.get("error_info")
        if isinstance(info, dict):
            return str(info.get("code") or info.get("catalog_id") or "failed")[:120]
        return (str(error).strip().splitlines()[0] if error else "failed")[:120]

    if tool_name in {"search_text", "list_files"}:
        for key, noun in (("matches", "matches"), ("files", "files"), ("counts", "file counts")):
            if isinstance(payload.get(key), list):
                flags = []
                if payload.get("partial"):
                    flags.append("partial")
                elif payload.get("truncated"):
                    flags.append("more")
                if payload.get("degraded"):
                    flags.append("fallback")
                suffix = " · " + " · ".join(flags) if flags else ""
                return f"{len(payload[key])} {noun}{suffix}"

    for key, noun in (
        ("matches", "matches"),
        ("results", "results"),
        ("files", "files"),
        ("items", "items"),
        ("lessons", "lessons"),
        ("agents", "agents"),
    ):
        value = payload.get(key)
        if isinstance(value, (list, tuple)):
            return f"{len(value)} {noun}"

    for key, noun in (
        ("count", "results"),
        ("match_count", "matches"),
        ("file_count", "files"),
        ("passed", "passed"),
        ("failed", "failed"),
    ):
        value = payload.get(key)
        if isinstance(value, int) and not isinstance(value, bool):
            return f"{value} {noun}"

    if tool_name in {"write_file", "edit_file", "apply_patch"}:
        path = str(payload.get("path") or payload.get("file") or "").strip()
        return f"saved {Path(path).name}" if path else "saved"
    if tool_name == "delete_file":
        path = str(payload.get("path") or "").strip()
        return f"deleted {Path(path).name}" if path else "deleted"
    if tool_name in {"run_command", "shell", "bash", "run_test"}:
        code = payload.get("exit_code", payload.get("returncode"))
        return f"exit {code}" if isinstance(code, int) else "completed"
    if tool_name in {"read_file", "document_open", "tool_result_open"}:
        content: Any = payload.get("content", payload.get("text"))
        if isinstance(content, str):
            return f"{len(content)} chars"
    if payload.get("provider_reachable") is True:
        return "provider reachable"
    return "completed"
