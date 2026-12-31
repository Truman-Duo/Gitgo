"""Explicit project-local handoff of pinned native observations, never a lesson."""
import hashlib
import json

from .sheets import _text

_NAMESPACE = "workbench.v1"


def _encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def _digest(value):
    return hashlib.sha256(_encode(value)).hexdigest()


def _key(share_id):
    return f"native_share/{share_id}"


def share(sheets, sources, chosen, sheet_id, revision, project, task_id, purpose):
    _text(purpose, "material purpose", 2000)
    if sources is None:
        raise ValueError("Sharing a native inventory requires its original registered tool result")
    for cell in chosen:
        sources.native_record(cell)
    # The sheet and CAS already retain the body. Persist only the exact
    # version and a digest for each selected, validated source binding.
    material = {"sheet_id": sheet_id, "revision": revision, "owner": sheets.owner,
                "selected": {c["id"]: _digest(c["metadata"]["gitgo"]) for c in chosen}}
    digest = _digest(material)
    envelope = {"project": _digest(project), "task": _digest(task_id), "material": material}
    payload = _encode(envelope)
    share_id = "ns_" + hashlib.sha256(payload).hexdigest()
    storage = sheets.storage
    ref = storage.put_blob(payload, media_type="application/json")
    if ref != "sha256:" + share_id[3:]:
        raise ValueError("Unexpected workbench sharing object identity")
    if not storage.compare_state_ref(_NAMESPACE, _key(share_id), ref, expected_ref=None):
        if storage.get_state_ref(_NAMESPACE, _key(share_id)) != ref:
            raise ValueError("The workbench share could not be confirmed")
    return {"sheet_id": sheet_id, "revision": revision, "material_digest": digest,
            "share_id": share_id, "state": "shared",
            "native_material_refs": [{"share_id": share_id, "material_digest": digest, "cell_id": c["id"]}
                                     for c in chosen]}


def resolve(storage, project, reference):
    from .sources import SourceUnavailable
    share_id = reference["share_id"]
    ref = storage.get_state_ref(_NAMESPACE, _key(share_id))
    if not project or ref != "sha256:" + share_id[3:]:
        raise SourceUnavailable("The native share is not registered in this workspace")
    try:
        payload = storage.read_blob(ref)
        if hashlib.sha256(payload).hexdigest() != share_id[3:]:
            raise ValueError("Native share identity mismatch")
        record = json.loads(payload)
        material = record["material"]
        if (record["project"] != _digest(project) or _digest(material) != reference["material_digest"]
                or reference["cell_id"] not in material["selected"]):
            raise ValueError("Reference mismatch")
        return material
    except (KeyError, ValueError, TypeError, OSError) as exc:
        raise SourceUnavailable("The selected native inventory was not shared here under that reference") from exc


def matches(material, cell):
    return material["selected"].get(cell["id"]) == _digest(cell["metadata"]["gitgo"])
