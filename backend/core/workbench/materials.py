"""Select workbench evidence and resolve historic material bindings."""
from __future__ import annotations
from copy import deepcopy
import hashlib
import json

from backend.core.storage.redaction import redact_for_persistence

from .sheets import _text


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
        separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()


def submit_material(sheets, sources, *, sheet_id, revision, cell_ids, purpose,
                    project, task_id, share_native=False):
    if not project or not task_id:
        raise ValueError("Material submission requires the current Runtime-bound project and user task")
    sheets._revision_key(sheet_id, revision)
    document, selected, _ = sheets._load(sheet_id, revision)
    if (not isinstance(cell_ids, list) or not 1 <= len(cell_ids) <= 12 or
            not all(isinstance(i, str) for i in cell_ids) or len(set(cell_ids)) != len(cell_ids)):
        raise ValueError("Select 1..12 distinct cell ids")
    chosen = [deepcopy(c) for c in document["cells"] if c["id"] in cell_ids]
    if len(chosen) != len(cell_ids):
        raise ValueError("A selected material cell is missing")
    if type(share_native) is not bool:
        raise ValueError("share_native must be a boolean")
    if share_native:
        from .native_shares import share
        return share(sheets, sources, chosen, sheet_id, selected, project, task_id, purpose)
    source_ids = set(cell_ids)
    source_ids.update(c["metadata"]["gitgo"].get("input_cell_id") for c in chosen
                      if c["metadata"]["gitgo"]["kind"] == "computed_value"
                      and not c["metadata"]["gitgo"].get("input_result_ref"))
    bindings = [deepcopy(c["metadata"]["gitgo"]) for c in document["cells"]
                if c["id"] in source_ids and c["metadata"]["gitgo"]["kind"] in {"context_source", "tool_result_source"}]
    if sources is not None:
        cells = {c["id"]: c for c in document["cells"]}
        documents = {}
        for cell in chosen:
            meta = cell["metadata"]["gitgo"]
            if meta["kind"] != "computed_value" or not meta.get("input_result_ref"):
                continue
            try:
                source, _, _ = sources._lineage(cell, cells, documents)
            except (KeyError, ValueError, OSError):
                continue
            if source["kind"] in {"context_source", "tool_result_source"} and source not in bindings:
                bindings.append(deepcopy(source))
    material = redact_for_persistence({
                "sheet_id": sheet_id, "revision": selected, "owner": sheets.owner,
                "cell_ids": sorted(cell_ids), "cells": chosen, "source_bindings": bindings,
                "authority": "unconfirmed working material"})
    if len(json.dumps(material, ensure_ascii=False).encode("utf-8")) > 16_000:
        raise ValueError("Selected material exceeds 16000 bytes; select fewer meaningful cells or a result with its provenance")
    applicability = sources.assessments(document) if sources else {}
    return {"sheet_id": sheet_id, "revision": selected, "material_digest": _digest(material),
            "state": "selected", "purpose": redact_for_persistence(_text(purpose, "material purpose", 2000)),
            "material": material, "cell_applicability": {k: v for k, v in applicability.items() if k in source_ids}}


def captured_bindings(workspace, signal):
    """Only the committed observation can supply material evidence, not prompt prose."""
    if signal.get("signal_type") != "workbench_material":
        return []
    from backend.core.storage import get_storage
    storage = get_storage(workspace)
    record = next((r for r in storage.load_harvest_signal_records()
                   if r["signal_id"] == signal.get("signal_id") and r["signal_type"] == "workbench_material"), None)
    if record is None:
        return [{"state": "unresolved", "signal_id": signal.get("signal_id")}]
    detail = record["detail"]
    material = detail.get("material") or {}
    ref = material.get("revision", "")
    key = f"{material.get('owner', '')}/revision/{material.get('sheet_id', '')}/{ref}"
    if _digest(material) != detail.get("material_digest") or storage.get_state_ref("workbench.v1", key) != ref:
        return [{"state": "unresolved", "signal_id": signal.get("signal_id")}]
    return [{"state": "bound", "signal_id": record["signal_id"],
             "material_digest": detail["material_digest"], "sheet_id": material["sheet_id"],
             "owner": material["owner"],
             "revision": ref, "cell_ids": material["cell_ids"],
             "source_bindings": deepcopy(material["source_bindings"]),
             "authority": "Selected working material only; source identity is not semantic proof"}]


def assess_bindings(workspace, bindings):
    from backend.core.loop.context_store import ContextObjectStore
    from .sources import SourceWorkbench
    for binding in bindings:
        if binding.get("state") != "bound":
            return {"state": "needs_recheck", "reason": "workbench_material_unresolved"}
        # Recover authority from the committed observation, not from mutable
        # lesson metadata. Never discover another session by scanning sheets.
        canonical = captured_bindings(workspace, {"signal_type": "workbench_material",
                                                "signal_id": binding.get("signal_id")})
        if (not canonical or canonical[0].get("state") != "bound"
                or canonical[0].get("material_digest") != binding.get("material_digest")):
            return {"state": "needs_recheck", "reason": "workbench_material_unresolved"}
        from backend.core.storage import get_storage
        from .sheets import SheetStore
        sheets = SheetStore._for_material_read(get_storage(workspace), canonical[0]["owner"])
        service = SourceWorkbench(sheets, ContextObjectStore(workspace))
        sources = canonical[0].get("source_bindings") or []
        if not sources:
            return {"state": "needs_recheck", "reason": "workbench_material_has_no_independent_source"}
        for source in sources:
            assessment = service._assess_source(source)
            if assessment["state"] != "current":
                return {**assessment, "reason": "workbench_" + assessment["reason"]}
    return {"state": "current", "reason": "workbench_source_identity_matches"}
