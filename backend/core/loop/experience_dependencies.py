"""Recheck only the exact experience reads the Agent made plan dependencies.

Keep the selected coordinates with the task checkpoint. The rolling recall
window is for model input, not a lifetime or authorization of a dependency.
"""
from copy import deepcopy

from backend.core.storage import StorageOperationalError
from backend.core.storage.models import ExperienceError, StorageBlocked, StorageCommitUnknown
from .mechanism_catalog import digest


_UNAVAILABLE = "unavailable:experience"


def _revision(reader, request):
    if not request:
        return _UNAVAILABLE
    ref = request["reference"]
    if request["operation"] == "source":
        value = reader.source(ref)
    else:
        # The binding covers this material, never inferred leads or neighbours.
        value = reader.open(ref)
        if value.get("review", {}).get("status") == "needs_review":
            return _UNAVAILABLE
        # A case directory only describes the archived pages. Pin the selected
        # page itself so a correction to that observation can be detected.
        if "case_id" in ref and not ("use" in value or "evidence" in value):
            return _UNAVAILABLE
        if "share_id" in ref and not (value.get("excerpt") or value.get("claims")):
            return _UNAVAILABLE
        if "file_id" in ref:
            # MEMORY.md is stable when an unselected linked topic changes.
            value = {key: value[key] for key in ("file_id", "version", "offset")}
    # Phase, text and access may vary independently of the archived case ID.
    # Neither the body nor private review details belong in maintenance events.
    return digest([request["request_id"], value])


def revisions(process, state, *, tool_name=None):
    """Resolve a projection through the same project, route and grants as recall."""
    selected = {item["id"] for item in state.get("plan", {}).get("dependencies", ())
                if item["kind"] == "experience" and
                (not tool_name or not item.get("affected_tools") or tool_name in item["affected_tools"])}
    if not selected:
        return {}
    from backend.core.application.experience_recall import RecallReader
    from backend.core.knowledge.experience_bindings import current_task_binding

    result = {"experience:" + name: _UNAVAILABLE for name in sorted(selected)}
    try:
        reader = RecallReader(process.bound_storage, process.runtime_preferences.get("effective_provider_id", ""),
                              current_task_binding(process))
    except StorageCommitUnknown:
        raise
    except (ExperienceError, StorageBlocked, OSError, StorageOperationalError):
        return result
    reads = state.get("experience_reads", {})
    for name in selected:
        try:
            result["experience:" + name] = _revision(reader, reads.get(name))
        except StorageCommitUnknown:
            raise
        except (ExperienceError, StorageBlocked, OSError, StorageOperationalError):
            # Do not turn these snapshots into a way to probe denied material.
            continue
    return result


def bind_reads(process, state):
    """Called only for a proposed plan or an explicit retain decision."""
    selected = [item["id"] for item in state["plan"].get("dependencies", ()) if item["kind"] == "experience"]
    if not selected:
        state.pop("experience_reads", None)
        return
    if len(set(selected)) != len(selected):
        raise ValueError("Declare each experience request once with all affected tools.")
    from backend.core.application.experience_recall import requests_for_task

    reads = {item["request_id"]: item for item in requests_for_task(process)
             if item["operation"] in {"open", "source"}}
    reads.update(state.get("experience_reads", {}))
    if any(name not in reads for name in selected):
        raise ValueError("Use the request_id of a recent available experience_recall open or source in this task.")
    state["experience_reads"] = {name: deepcopy(reads[name]) for name in selected}
    baseline = state.setdefault("dependency_versions", {})
    for key, value in revisions(process, state).items():
        if value == _UNAVAILABLE:
            raise ValueError("The selected experience is unavailable, needs review or only lists sources. "
                             "Use a readable source page, replace the dependency or remove it.")
        # Never absorb a change to an existing baseline by re-submitting a plan.
        baseline.setdefault(key, value)


def changed(process, state, tool_name):
    """Read-only final check between a prompt refresh and delivery/child action."""
    baseline = state.get("dependency_versions", {})
    return any(value == _UNAVAILABLE or value != baseline.get(key)
               for key, value in revisions(process, state, tool_name=tool_name).items())
