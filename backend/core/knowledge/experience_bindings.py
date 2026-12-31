"""Project-owned material and check registrations selected by a user for a task."""
from __future__ import annotations

import json
from pathlib import PurePosixPath
import re

from backend.core.llm_config import LLMConfigManager
from backend.core.storage.models import ExperienceError
from backend.core.storage.redaction import redact_for_persistence
from .experience_files import list_documents, relative_name, selected_document


_NAMESPACE = "experience.phase_bindings"
_MAX_MODEL_BYTES = 48 * 1024


def _active_provider() -> tuple[str, str]:
    config = LLMConfigManager.load()
    provider_id = config.get("active_provider", "")
    provider = next((entry for entry in config["providers"] if entry["id"] == provider_id), None)
    return (provider_id, LLMConfigManager.revision(provider)) if provider is not None else ("", "")


def _identifier(value: str, label: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._:-]{1,120}", value):
        raise ExperienceError("EXPERIENCE_BINDING_INVALID", f"Select a stable {label}.")
    return value


def _target(value) -> str:
    if not isinstance(value, str) or len(value) > 850:
        raise ExperienceError("EXPERIENCE_BINDING_INVALID", "Select a pytest file or test node in the project.")
    path, marker, node = value.partition("::")
    path = relative_name(path)
    if path.startswith("-") or PurePosixPath(path).suffix != ".py" or (marker and (
            not node or any(ch in node for ch in "\x00\r\n\\/"))):
        raise ExperienceError("EXPERIENCE_BINDING_INVALID", "Select a pytest file or test node in the project.")
    return path + marker + node


def register_binding(storage, binding_id: str, target_path: str, expected_version: str | None = None,
                     sample_path: str | None = None, check: dict | None = None,
                     experience_sources: list[dict] | None = None) -> dict:
    key = _identifier(binding_id, "binding ID")
    target_path = relative_name(target_path)
    workspace = storage.paths.workspace
    value = {"binding_id": key, "target_path": target_path}
    if experience_sources is not None:
        from backend.core.application.experience_recall import binding_references
        value["experience_sources"] = binding_references(experience_sources)
    if sample_path is not None:
        sample = selected_document(workspace, sample_path, "sample")
        value["sample"] = sample.metadata()
    if check is not None:
        if not isinstance(check, dict) or not {"test_id", "target"} <= check.keys() or check.keys() - {
                "test_id", "target", "support_files"}:
            raise ExperienceError("EXPERIENCE_BINDING_INVALID", "Select the exact test ID and pytest target.")
        target = _target(check["target"])
        test_path = target.partition("::")[0]
        files = check.get("support_files", [])
        if not isinstance(files, list) or len(files) > 8:
            raise ExperienceError("EXPERIENCE_BINDING_INVALID", "Select up to eight test support files.")
        from backend.core.loop.test_manifest import pytest_configuration
        files = sorted({relative_name(path) for path in files} | {test_path}
                       | set(pytest_configuration(workspace, test_path)))
        if target_path in files:
            raise ExperienceError("EXPERIENCE_BINDING_INVALID", "The delivery artifact and test recipe must be separate files.")
        recipe = [selected_document(workspace, path, "test_recipe").metadata() for path in files]
        value["check"] = {"test_id": _identifier(check["test_id"], "test ID"), "target": target, "recipe": recipe}
    body = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    version = storage.put_blob(body, media_type="application/vnd.gitgo.experience-binding+json")
    if storage.get_state_ref(_NAMESPACE, key) != version and not storage.compare_state_ref(
        _NAMESPACE, key, version, expected_ref=expected_version,
    ):
        raise ExperienceError("EXPERIENCE_BINDING_VERSION_CHANGED", "Read and confirm the current binding version.")
    return {**value, "version": version}


def list_bindings(storage, after: str = "", limit: int = 30) -> dict:
    if not isinstance(after, str) or type(limit) is not int or not 1 <= limit <= 100:
        raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Choose a valid binding page.")
    rows = storage.list_state_refs(_NAMESPACE, prefix="", after=after, limit=limit)
    return {"items": [{**json.loads(storage.read_blob(row["value_ref"], repair=False)),
                       "version": row["value_ref"]} for row in rows],
            "next_after": rows[-1]["key"] if len(rows) == limit else None}


def _read_binding(storage, binding_id, version) -> dict:
    selected = storage.get_state_ref(_NAMESPACE, _identifier(binding_id, "binding ID"))
    if selected is None or selected != version:
        raise ExperienceError("EXPERIENCE_BINDING_VERSION_CHANGED", "Select a registered, current binding.")
    return json.loads(storage.read_blob(selected, repair=False))


def select_for_task(storage, selection: dict, task_id: str) -> dict:
    basic = {"binding_id", "version"}
    with_provider = basic | {"provider_id", "provider_revision"}
    if not isinstance(selection, dict) or selection.keys() not in (basic, with_provider):
        raise ExperienceError("EXPERIENCE_BINDING_INVALID", "Select a binding ID and exact version for this task.")
    value = _read_binding(storage, selection["binding_id"], selection["version"])
    parent = PurePosixPath(value["target_path"]).parent.as_posix()
    files = list_documents(storage.paths.workspace, parent)["files"]
    guidance = [item for item in files if item["kind"] == "guidance"]
    if value.get("sample"):
        sample = value["sample"]
        selected_document(storage.paths.workspace, sample["path"], "sample", sample["version"])
    if sum(item["bytes"] for item in guidance) + value.get("sample", {}).get("bytes", 0) > _MAX_MODEL_BYTES:
        raise ExperienceError("EXPERIENCE_BINDING_TOO_LARGE", "Reduce the selected material and scoped guidance to 48 KiB.")
    # The application user selected which active route may consume these local
    # materials. Later dispatches resolve the latest route and file identities.
    provider_id, provider_revision = _active_provider()
    if value.get("experience_sources") or selection.keys() == with_provider:
        if (not provider_id or selection.get("provider_id") != provider_id
                or selection.get("provider_revision") != provider_revision):
            raise ExperienceError("EXPERIENCE_BINDING_PROVIDER_CHANGED",
                                  "Confirm the exact model route for the selected experience sources.")
    return {**value, **selection, "task_id": task_id, "project_id": storage.paths.project_id,
            "guidance": guidance,
            "memory_indexes": [item for item in files if item["kind"] == "memory_index"],
            "provider_id": provider_id, "provider_revision": provider_revision}


def current_task_binding(process) -> dict | None:
    value = process.runtime_preferences.get("experience_binding")
    if isinstance(value, dict) and value.get("task_id") == (process.active_task_id or process.process_id):
        return value
    return None


def require_current(storage, binding: dict) -> None:
    if storage is None or storage.paths.project_id != binding["project_id"]:
        raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "The bound project identity changed.")
    _read_binding(storage, binding["binding_id"], binding["version"])


def require_model_route(binding: dict, provider_id: str) -> None:
    current_id, current_revision = _active_provider()
    if (not current_id or current_id != provider_id or current_id != binding["provider_id"]
            or current_revision != binding["provider_revision"]):
        raise ExperienceError("EXPERIENCE_BINDING_PROVIDER_CHANGED",
                              "Select the task binding again for the current model route.")


def model_materials(process, workspace, *, provider_id: str) -> dict | None:
    binding = current_task_binding(process)
    if not binding:
        return None
    require_current(process.bound_storage, binding)
    require_model_route(binding, provider_id)
    items = list(binding["guidance"])
    delivering = any(entry.get("event") == "experience_delivery_check_started"
                     and (entry.get("binding") or {}).get("task_id") == binding["task_id"]
                     for entry in process.session.host_ledger)
    if binding.get("sample") and not delivering:
        items.append(binding["sample"])
    documents = []
    for metadata in items:
        document = selected_document(workspace, metadata["path"], metadata["kind"], metadata["version"])
        documents.append({**metadata, "text": redact_for_persistence(document.text)})
    check = binding.get("check")
    return {
        "binding_id": binding["binding_id"], "version": binding["version"], "target_path": binding["target_path"],
        "guidance": [item for item in documents if item["kind"] == "guidance"],
        "sample": next((item for item in documents if item["kind"] == "sample"), None),
        "memory_indexes": binding["memory_indexes"],
        "delivery_check": {"test_id": check["test_id"], "phase": "delivery"} if check else None,
    }
