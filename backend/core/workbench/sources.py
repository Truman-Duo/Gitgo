"""Context-reference capture and derived values over immutable sheet inputs.

Version applicability delegates to the existing evidence graph; it never
certifies upstream completeness, semantic truth, or a natural-language answer.
"""
from __future__ import annotations
from copy import deepcopy
import json
import re
from decimal import Decimal

from backend.core.loop.evidence_applicability import EvidenceApplicability
from backend.core.tools.native_inventory import RECORD_KIND as NATIVE_INVENTORY
from .data import aggregate, aggregate_value, encode_json, parse_json, pointer, snapshot_json, text_digest
from backend.core.storage.redaction import redact_for_persistence
from .sheets import RevisionConflict, _identifier, _text


class SourceUnavailable(ValueError):
    pass


class InvalidData(ValueError):
    pass


SOURCE_KINDS = {"context_source", "provided_data", "tool_result_source"}
MAX_RESULT_DEPTH = 16
DEBUG_RECORD = "gitgo.workbench.debug.v1"
WORKBENCH_RECORDS = {"gitgo.workbench.python.v1", "gitgo.workbench.cloc.v1", DEBUG_RECORD}


def _compare_symbol_tables(before, after, same_method):
    result = {"status": "unavailable", "before_coverage": before.get("coverage", "unavailable"),
              "after_coverage": after.get("coverage", "unavailable")}
    table = before.get("table")
    if not (same_method and table and table == after.get("table")
            and result["before_coverage"] == result["after_coverage"] == "complete"):
        return result
    old = {row["name"] for row in before["defined_external"]}
    new = {row["name"] for row in after["defined_external"]}
    return {**result, "status": "defined_external_name_sets", "table": table,
            "before_count": len(old), "after_count": len(new),
            "added": sorted(new - old), "removed": sorted(old - new)}


def _compare_functions(before, after, same_method):
    result = {"status": "unavailable", "before_status": before.get("status", "not_requested"),
              "after_status": after.get("status", "not_requested")}
    if (not same_method or before.get("status") != "inferred" or after.get("status") != "inferred"
            or any(before.get(key) != after.get(key) for key in ("engine", "architecture", "symbol", "byte_limit"))):
        return result
    return {**result, "status": "compared", "symbol": before["symbol"], "engine": before["engine"],
            "before_offset": before["file_offset"], "after_offset": after["file_offset"],
            "observed_bytes_differ": before["observed_sha256"] != after["observed_sha256"],
            "expressions_differ": before["pseudocode"] != after["pseudocode"],
            "before_inference": before["pseudocode"], "after_inference": after["pseudocode"],
            "scope": "Selected register expressions in the recorded images only. Does not verify runtime behavior."}


def applicable_as_declared(assessment, basis):
    return assessment["state"] == "current" or (
        basis == "historical" and assessment["reason"] in {
            "source_version_changed", "native_target_requires_reinspection", "debug_observation_historical"})


class SourceWorkbench:
    def __init__(self, sheets, contexts, current_context=lambda: {}):
        self.sheets = sheets
        self.contexts = contexts
        self.current_context = current_context

    def _storage(self):
        if self.sheets is not None:
            return self.sheets.storage
        from backend.core.storage import get_storage
        return get_storage(self.contexts.workspace)

    def _prepare(self, sheet_id, expected_revision):
        self.sheets._revision_key(sheet_id, expected_revision)
        document, revision, head = self.sheets._load(sheet_id, expected_revision)
        if revision != head:
            raise RevisionConflict(head)
        return document

    @staticmethod
    def _append(document, cell):
        _identifier(cell["id"])
        if any(c["id"] == cell["id"] for c in document["cells"]):
            raise ValueError("cell_id already exists; use a distinct id to preserve prior material")
        document["cells"].append(cell)

    def import_context(self, sheet_id, expected_revision, *, cell_id, source_ref):
        document = self._prepare(sheet_id, expected_revision)
        try:
            item = self.contexts.resolve(source_ref)
            info = self.contexts.reference_info(item.ref)
        except (OSError, KeyError, ValueError) as exc:
            raise SourceUnavailable("The context reference could not be resolved with its integrity intact") from exc
        if item.media_type != "application/json":
            raise InvalidData("This operation imports application/json context records only")
        try:
            snapshot, redacted = snapshot_json(item.content)
        except ValueError as exc:
            raise InvalidData(str(exc)) from exc
        meta = {"kind": "context_source", "ref": item.ref,
                "logical_name": item.logical_name, "origin_digest": item.digest,
                "snapshot_sha256": text_digest(snapshot), "redacted": redacted,
                "dependency_metadata_state": info["dependency_metadata_state"],
                "producer": info["producer"], "depends_on": info["depends_on"],
                "scope": {"workspace_path": str(self.contexts.workspace)},
                "coverage": "Imported context record only; its existence and identity do not certify upstream truth or completeness."}
        if redact_for_persistence(meta) != meta:
            raise InvalidData("Reference metadata requires privacy filtering that would change the source binding")
        self._append(document, {"id": cell_id, "cell_type": "raw",
                               "metadata": {"gitgo": meta}, "source": snapshot})
        committed = self.sheets.commit(sheet_id, document, expected_revision)
        return {**committed, "cell_id": cell_id, "source_ref": item.ref,
                "snapshot_sha256": meta["snapshot_sha256"], "redacted": redacted,
                "applicability": self._assess_source(meta)}

    def add_data(self, sheet_id, expected_revision, *, cell_id, json_text, description):
        document = self._prepare(sheet_id, expected_revision)
        try:
            snapshot, redacted = snapshot_json(json_text)
        except ValueError as exc:
            raise InvalidData(str(exc)) from exc
        meta = {"kind": "provided_data", "snapshot_sha256": text_digest(snapshot),
                "description": _text(description, "data description", 2000), "redacted": redacted,
                "origin": "model_assembled; may transcribe user data, but fidelity is not independently established"}
        self._append(document, {"id": cell_id, "cell_type": "raw",
                              "metadata": {"gitgo": meta}, "source": snapshot})
        committed = self.sheets.commit(sheet_id, document, expected_revision)
        return {**committed, "cell_id": cell_id, "applicability": self._assess_source(meta)}

    @staticmethod
    def _read_result(storage, locator, process_id, *, tool_name=""):
        chunks, offset = [], 0
        while True:
            page = storage.read_tool_result(locator, offset=offset, max_chars=24000,
                                            owner_process_id=process_id,
                                            **({"owner_tool_name": tool_name} if tool_name else {}))
            if page["media_type"] != "application/json" or page["total_chars"] > 120000:
                raise ValueError("Imported tool result must be bounded JSON, not an oversized or textual result")
            chunks.append(page["content"])
            following = page["next_offset"]
            if following is None:
                break
            if following <= offset:
                raise ValueError("tool result pagination did not advance")
            offset = following
        text = "".join(chunks)
        if locator != "tool-result:sha256:" + text_digest(text):
            raise ValueError("tool result integrity failed")
        return text

    def import_result(self, sheet_id, expected_revision, *, cell_id, locator, selector=""):
        document = self._prepare(sheet_id, expected_revision)
        try:
            raw = self._read_result(self.sheets.storage, locator, self.sheets.process_id)
        except (KeyError, ValueError, OSError) as exc:
            raise SourceUnavailable("The registered JSON tool result is unavailable in this process or failed its bounds/integrity") from exc
        try:
            snapshot, redacted = snapshot_json(raw)
        except ValueError as exc:
            raise InvalidData(str(exc)) from exc
        if selector != "":
            # A selected fragment may be used as data, never to share or
            # compare a wider record under the fragment's authority.
            if redacted or not isinstance(selector, str):
                raise InvalidData("Selected imports require an unredacted native record and a JSON Pointer")
            self._native_record({"kind": "tool_result_source", "ref": locator,
                                 "owner_process_id": self.sheets.process_id,
                                 "redacted": False, "origin_digest": text_digest(raw)})
            snapshot = encode_json(pointer(parse_json(snapshot), selector))
        meta = {"kind": "tool_result_source", "ref": locator,
                **({"native_selector": selector} if selector else {}),
                "owner_process_id": self.sheets.process_id,
                "snapshot_sha256": text_digest(snapshot), "origin_digest": text_digest(raw),
                "redacted": redacted, "scope": {"workspace_path": str(self.contexts.workspace)},
                "origin": "registered immutable tool output; not evidence of present external state"}
        parsed = parse_json(snapshot)
        if not selector and isinstance(parsed, dict) and isinstance(parsed.get("kind"), str) and parsed["kind"] in WORKBENCH_RECORDS:
            meta["workbench_record"] = True
        self._append(document, {"id": cell_id, "cell_type": "raw",
                              "metadata": {"gitgo": meta}, "source": snapshot})
        committed = self.sheets.commit(sheet_id, document, expected_revision)
        return {**committed, "cell_id": cell_id, "source_ref": locator, "applicability": self._assess_source(meta)}

    def native_record(self, cell):
        return self._native_record(cell["metadata"]["gitgo"])

    def _native_record(self, source):
        if source.get("native_selector"):
            raise InvalidData("Import the complete inventory to compare or share it")
        if source["kind"] != "tool_result_source" or source["redacted"]:
            raise InvalidData("An unredacted, imported inspect_native result is required")
        try:
            raw = self._read_result(self._storage(), source["ref"], source["owner_process_id"],
                                    tool_name="inspect_native")
            record = json.loads(raw)
        except (KeyError, OSError, ValueError) as exc:
            raise SourceUnavailable("The original inspect_native result is unavailable") from exc
        if not isinstance(record, dict) or record.get("kind") != NATIVE_INVENTORY or text_digest(raw) != source["origin_digest"]:
            raise InvalidData("Binary inventory provenance does not match the imported cell")
        return record, source["ref"]

    def import_native_material(self, sheet_id, expected_revision, *, cell_id, material_ref, project):
        from .native_shares import matches, resolve
        from .sheets import SheetStore
        document = self._prepare(sheet_id, expected_revision)
        if (not isinstance(material_ref, dict) or set(material_ref) != {"share_id", "material_digest", "cell_id"}
                or not isinstance(material_ref["share_id"], str) or not re.fullmatch(r"ns_[0-9a-f]{64}", material_ref["share_id"])
                or not isinstance(material_ref["material_digest"], str) or not re.fullmatch(r"[0-9a-f]{64}", material_ref["material_digest"])):
            raise InvalidData("Use one complete reference returned by submit_material with share_native")
        source_id = _identifier(material_ref["cell_id"])
        storage = self._storage()
        binding = resolve(storage, project, material_ref)
        origin = SheetStore._for_material_read(storage, binding["owner"])
        historical, _, _ = origin._load(binding["sheet_id"], binding["revision"])
        cell = next((c for c in historical["cells"] if c["id"] == source_id), None)
        if cell is None or not matches(binding, cell):
            raise SourceUnavailable("The shared inventory does not match its pinned source binding")
        _, locator = self.native_record(cell)
        origin_ref = {"sheet_id": binding["sheet_id"], "revision": binding["revision"], "cell_id": source_id}
        meta = {**cell["metadata"]["gitgo"], "material_ref": dict(material_ref), "source_cell": origin_ref}
        self._append(document, {**cell, "id": cell_id, "metadata": {"gitgo": meta}})
        committed = self.sheets.commit(sheet_id, document, expected_revision)
        return {**committed, "cell_id": cell_id, "source_ref": locator, "material_ref": dict(material_ref),
                "source_cell": origin_ref}

    def compare_native(self, before_ref, after_ref):
        documents = {}

        def resolve(ref):
            cells = self._pinned_cells(ref, documents)
            cell = cells.get(ref["cell_id"])
            if cell is None:
                raise SourceUnavailable("Binary inventory cell is unavailable")
            return self.native_record(cell)

        before, before_locator = resolve(before_ref)
        after, after_locator = resolve(after_ref)
        old, new = before["inventory"], after["inventory"]
        same_path = before["target"]["path"] == after["target"]["path"]
        object_digest = before["target"].get("object_sha256")
        same_object = object_digest is not None and object_digest == after["target"].get("object_sha256")
        changed = before["target"]["sha256"] != after["target"]["sha256"]
        result = {
            "before": {"cell": before_ref, "locator": before_locator, "target": before["target"],
                       "engine": before["engine"], "coverage": old.get("export_coverage", "unavailable")},
            "after": {"cell": after_ref, "locator": after_locator, "target": after["target"],
                      "engine": after["engine"], "coverage": new.get("export_coverage", "unavailable")},
            "bytes_differ": changed,
            "before_target_recheck": changed and (same_path or same_object),
            "basis": "Two recorded file versions. Reinspect to establish present state.",
        }
        same_engine = before["engine"] == after["engine"]
        same_method = same_engine and before["options"] == after["options"]
        headers = {}
        header_fields = ("format", "bits", "machine", "header_offset")
        for side, inventory in (("before", old), ("after", new)):
            if inventory.get("status") in {"observed", "partial", "header_only"} and all(
                    field in inventory for field in header_fields):
                headers[side] = {field: inventory[field] for field in header_fields}
        header_comparison = {"status": "unavailable", **headers}
        if same_engine and len(headers) == 2:
            # Each file format defines its own machine-code namespace.
            fields = ["format", "bits"]
            if old["format"] == new["format"]:
                fields.append("machine")
            header_comparison.update(status="compared", compared_fields=fields,
                                     changed_fields=[field for field in fields if old[field] != new[field]])
        result["header_comparison"] = header_comparison
        if "function" in before or "function" in after:
            result["function_comparison"] = _compare_functions(
                before.get("function", {}), after.get("function", {}),
                same_method and old.get("format") == new.get("format")
                and old.get("symbols", {}).get("table") == new.get("symbols", {}).get("table"))
        if "symbols" in old or "symbols" in new:
            result["symbol_comparison"] = _compare_symbol_tables(old.get("symbols", {}),
                                                                  new.get("symbols", {}), same_method)
        if not same_method or old.get("export_coverage") != "complete" or new.get("export_coverage") != "complete":
            return {**result, "comparison": "unavailable"}
        old_names = {item["name"] for item in old["named_exports"]}
        new_names = {item["name"] for item in new["named_exports"]}
        return {**result, "comparison": "named_export_sets",
                "before_count": len(old_names), "after_count": len(new_names),
                "added": sorted(new_names - old_names), "removed": sorted(old_names - new_names)}

    def _assess_source(self, meta, *, selector="", context=None, reference_cache=None, depth=0, budget=None):
        if meta.get("kind") == "provided_data":
            return {"state": "needs_recheck", "reason": "model_assembled_data",
                    "scope_note": "Exact calculation is conditional on this supplied data; transcription, classification and completeness were not independently checked."}
        if meta.get("kind") == "tool_result_source":
            storage = self._storage()
            try:
                raw = self._read_result(storage, meta["ref"], meta["owner_process_id"])
                if text_digest(raw) == meta["origin_digest"]:
                    if meta.get("workbench_record") or NATIVE_INVENTORY in raw:
                        if meta.get("native_selector"):
                            selector = meta["native_selector"] + (selector or "")
                        return self.assess_record(parse_json(raw), context=context, selector=selector,
                                                  locator=meta["ref"],
                                                  owner_process_id=meta["owner_process_id"], depth=depth, budget=budget)
            except (KeyError, ValueError, OSError):
                return {"state": "needs_recheck", "reason": "tool_result_unavailable"}
            return {"state": "current" if text_digest(raw) == meta["origin_digest"] else "needs_recheck",
                    "reason": "stored_tool_result_identity",
                    "scope_note": "Immutable recorded output identity only; not re-execution, current external state or semantic verification."}
        if meta.get("dependency_metadata_state") != "matching_ref":
            return {"state": "needs_recheck", "reason": "historical_dependency_metadata_unavailable"}
        try:
            cache = reference_cache if reference_cache is not None else {}
            if meta["ref"] not in cache:
                cache[meta["ref"]] = self.contexts.reference_info(meta["ref"])
            info = cache[meta["ref"]]
        except (OSError, KeyError, ValueError):
            return {"state": "needs_recheck", "reason": "source_unavailable"}
        context = deepcopy(self.current_context() or {}) if context is None else deepcopy(context)
        # The bound context-store workspace is Runtime supplied. Imported
        # metadata does not choose the current project or elevate its scope.
        context["workspace_path"] = str(self.contexts.workspace)
        key = "context:" + meta["logical_name"]
        current_sources = dict(context.get("evidence_sources") or {})
        current_sources[key] = {"digest": info["current_digest"],
                                "depends_on": info["depends_on"]}
        context["evidence_sources"] = current_sources
        evidence = {"scope": meta["scope"],
                    "depends_on": {**meta.get("depends_on", {}), key: meta["origin_digest"]}}
        assessment = EvidenceApplicability.assess(evidence, context)
        if assessment["state"] == "current" and (
                info["dependency_metadata_state"] != "matching_ref" or
                info["depends_on"] != meta["depends_on"] or info["producer"] != meta["producer"]):
            assessment = {"state": "needs_recheck", "reason": "source_metadata_changed"}
        return {**assessment, "scope_note": "Version/dependency applicability only; not semantic verification or proof of source freshness in the external world."}

    def _assess_native_source(self, locator, owner, selector):
        if not locator or not owner:
            return {"state": "needs_recheck", "reason": "tool_result_unavailable"}
        try:
            raw = self._read_result(self._storage(), locator, owner, tool_name="inspect_native")
            record = json.loads(raw)
            inventory = record["inventory"]
        except (KeyError, ValueError, OSError):
            return {"state": "needs_recheck", "reason": "tool_result_unavailable"}
        assessment = {"state": "needs_recheck", "reason": "native_target_requires_reinspection",
                      "scope_note": "Observation of the bytes read by inspect_native. Reinspect to check the current file."}
        export_coverage = inventory.get("export_coverage")
        if export_coverage:
            assessment["native_exports"] = {"coverage": inventory["export_coverage"],
                                           "observed_count": len(inventory.get("named_exports", []))}
            if "named_export_count" in inventory:
                assessment["native_exports"]["declared_count"] = inventory["named_export_count"]
        symbols = inventory.get("symbols")
        if symbols:
            assessment["native_symbols"] = {key: symbols[key] for key in ("table", "coverage", "declared_rows", "scanned_rows")
                                            if key in symbols}
        coverage = symbols["coverage"] if symbols else export_coverage
        if selector == "/function" or (selector or "").startswith("/function/") or (
                not selector and "function" in record):
            status = record.get("function", {}).get("status", "not_requested")
            assessment["native_function"] = {"status": status, "basis": "static_only"}
            assessment["scope_note"] = "Static function evidence only. Runtime behavior requires independent observations."
            if status != "inferred" and selector not in {"/function/status", "/function/detail"}:
                assessment["incomplete_native_input"] = True
        elif coverage and coverage != "complete":
            independent_fields = {"/engine", "/kind", "/scope", "/target", "/options",
                                  "/inventory/format", "/inventory/header_offset", "/inventory/bits",
                                  "/inventory/machine"}
            independent = isinstance(selector, str) and (
                selector in independent_fields or selector.startswith(("/target/", "/options/")))
            if not independent:
                assessment["incomplete_native_input"] = True
        return assessment

    def assess_record(self, record, *, context=None, selector="", locator=None, owner_process_id=None, depth=0, budget=None):
        current = {"state": "current", "reason": "stored_tool_result_identity",
                   "scope_note": "Recorded output and declared inputs only. Source semantics and completeness are separate."}
        if not isinstance(record, dict) or not isinstance(record.get("kind"), str):
            return current
        if record["kind"] == NATIVE_INVENTORY:
            return self._assess_native_source(locator, owner_process_id, selector)
        if record["kind"] not in WORKBENCH_RECORDS:
            return current
        budget = [64] if budget is None else budget
        budget[0] -= 1
        if (depth >= MAX_RESULT_DEPTH or budget[0] < 0
                or record.get("snapshot_state") not in ("stable", "recorded")):
            return {"state": "needs_recheck", "reason": "workbench_input_limited"}
        context = self.current_context() if context is None else context
        if record["kind"] == DEBUG_RECORD:
            try:
                if not locator or not owner_process_id:
                    raise SourceUnavailable("Missing debug source identity")
                raw = self._read_result(self._storage(), locator, owner_process_id, tool_name="workbench_compute")
                if parse_json(raw) != record:
                    raise SourceUnavailable("Debug source mismatch")
            except (KeyError, ValueError, OSError):
                return {"state": "needs_recheck", "reason": "tool_result_unavailable"}
            return {"state": "needs_recheck", "reason": "debug_observation_historical",
                    "scope_note": "Recorded displays from one program version and pause. No claim of current state, total hits or test success."}
        if record["kind"] == "gitgo.workbench.cloc.v1":
            from .code_size import SCAN_VERSIONS
            scope, digest = record.get("scope_key"), record.get("snapshot_sha256")
            if not isinstance(scope, str) or not isinstance(digest, str):
                return {"state": "needs_recheck", "reason": "workbench_input_unavailable"}
            latest = (context.get(SCAN_VERSIONS) or {}).get(scope)
            if latest and latest["digest"] != digest:
                return {"state": "needs_recheck", "reason": "source_version_changed"}
            if latest and latest["state"] != "stable":
                return {"state": "needs_recheck", "reason": "workbench_input_limited"}
            return current
        native_observation = None
        try:
            for evidence in record["inputs"].values():
                if evidence["redacted"]:
                    return {"state": "needs_recheck", "reason": "workbench_input_limited"}
                if "cell" in evidence:
                    _, resolved = self.compute_input(evidence["cell"], evidence["selector"],
                                                     context=context, depth=depth + 1, budget=budget)
                    assessment = resolved["applicability"]
                else:
                    owner = owner_process_id or (self.sheets.process_id if self.sheets else None)
                    if not owner:
                        raise SourceUnavailable("tool result owner is unavailable")
                    raw = self._read_result(self._storage(), evidence["locator"], owner)
                    assessment = self.assess_record(parse_json(raw), context=context, selector=evidence.get("selector", ""),
                                                    locator=evidence["locator"], owner_process_id=owner,
                                                    depth=depth + 1, budget=budget)
                if not applicable_as_declared(assessment, evidence.get("basis", "current")):
                    return assessment
                if assessment["reason"] in {"native_target_requires_reinspection", "debug_observation_historical"}:
                    if native_observation is None or assessment.get("incomplete_native_input"):
                        native_observation = assessment
        except (AttributeError, KeyError, TypeError, ValueError, OSError):
            return {"state": "needs_recheck", "reason": "workbench_input_unavailable"}
        return native_observation or current

    def _pinned_cells(self, ref, documents):
        if not isinstance(ref, dict) or set(ref) != {"sheet_id", "revision", "cell_id"}:
            raise InvalidData("a result reference requires sheet_id, revision and cell_id")
        _identifier(ref["cell_id"])
        sheet_id, revision = ref["sheet_id"], ref["revision"]
        key = (sheet_id, revision)
        self.sheets._revision_key(*key)
        if key not in documents:
            document, _, _ = self.sheets._load(*key)
            documents[key] = {cell["id"]: cell for cell in document["cells"]}
        return documents[key]

    def _lineage(self, cell, cells, documents):
        dependencies = []
        first_calculation = None
        while cell["metadata"]["gitgo"]["kind"] == "computed_value":
            if len(dependencies) >= MAX_RESULT_DEPTH:
                raise InvalidData("calculation dependency depth exceeds 16")
            meta = cell["metadata"]["gitgo"]
            first_calculation = cell
            ref = meta.get("input_result_ref")
            if ref:
                if ref in dependencies:
                    raise InvalidData("calculation dependency cycle")
                dependencies.append(ref)
                cells = self._pinned_cells(ref, documents)
            else:
                # Older computations identify an observed input in this document.
                dependencies.append({"sheet_id": meta["input_sheet_id"],
                                     "revision": meta["input_revision"], "cell_id": meta["input_cell_id"]})
            cell = cells.get(meta["input_cell_id"])
            if cell is None or text_digest(cell["source"]) != meta["input_sha256"]:
                raise SourceUnavailable("calculation_input_not_present")
            if not ref and cell["metadata"]["gitgo"]["kind"] not in SOURCE_KINDS:
                raise SourceUnavailable("calculation_input_not_present")
        source = cell["metadata"]["gitgo"]
        if source["kind"] not in SOURCE_KINDS:
            raise InvalidData("calculation inputs must be observed data or computed values, not model notes")
        # The last step traversed is the first calculation to read the source.
        query = json.loads(first_calculation["source"]).get("query", {}) if first_calculation else {}
        return source, dependencies, query.get("selector", "") if first_calculation else None

    def read_result(self, ref, *, context=None):
        """Resolve a pinned computed cell within the Runtime-bound owner scope."""
        documents = {}
        cells = self._pinned_cells(ref, documents)
        cell = cells.get(ref["cell_id"])
        if cell is not None and cell["metadata"]["gitgo"]["kind"] == "tool_result_source":
            raise SourceUnavailable("Imported source. Use open_sheet at this revision or tool_result_open on the original locator")
        if cell is None or cell["metadata"]["gitgo"]["kind"] != "computed_value":
            raise SourceUnavailable("result reference does not select a computed value")
        source, dependencies, root_selector = self._lineage(cell, cells, documents)
        return {**json.loads(cell["source"]), "result_ref": dict(ref),
                "dependencies": deepcopy(dependencies), "source": deepcopy(source),
                "applicability": self._assess_source(source, selector=root_selector, context=context)}

    def compute_input(self, ref, selector="", *, context=None, depth=0, budget=None):
        documents = {}
        cells = self._pinned_cells(ref, documents)
        cell = cells.get(ref["cell_id"])
        if cell is None:
            raise SourceUnavailable("calculation input is missing")
        source, dependencies, root_selector = self._lineage(cell, cells, documents)
        if cell["metadata"]["gitgo"]["kind"] == "computed_value":
            result = json.loads(cell["source"])["result"]
            value = (parse_json(result["value"]) if result["value_type"] == "scalar_set_json"
                     else Decimal(result["value"]))
        else:
            value = parse_json(cell["source"])
        encoded = encode_json(pointer(value, selector))
        return encoded, {"cell": dict(ref), "selector": selector, "sha256": text_digest(encoded),
                         "dependencies": dependencies, "redacted": source["redacted"],
                         "applicability": self._assess_source(source, selector=selector if root_selector is None else root_selector,
                                                              context=context, depth=depth, budget=budget)}

    def assessments(self, document):
        cells = {c["id"]: c for c in document["cells"]}
        context = deepcopy(self.current_context() or {})
        reference_cache, documents, result = {}, {}, {}
        for cell_id, cell in cells.items():
            if cell["metadata"]["gitgo"]["kind"] not in SOURCE_KINDS | {"computed_value"}:
                continue
            try:
                source, _, root_selector = self._lineage(cell, cells, documents)
            except (KeyError, ValueError, OSError):
                result[cell_id] = {"state": "needs_recheck", "reason": "calculation_input_not_present"}
            else:
                result[cell_id] = self._assess_source(source, selector=root_selector or "",
                                                       context=context, reference_cache=reference_cache)
        return result

    def check(self, sheet_id, revision=None):
        document, selected, head = self.sheets._load(sheet_id, revision)
        return {"sheet_id": sheet_id, "revision": selected, "current_revision": head,
                "cell_applicability": self.assessments(document),
                "meaning": "Status is recomputed from current reference/dependency state; the historical document is not modified."}

    def project_open(self, opened):
        # Assess all inputs, even when only one page of cells was requested.
        return {**opened, "cell_applicability": self.check(opened["sheet_id"], opened["revision"])["cell_applicability"]}

    def aggregate(self, sheet_id, expected_revision, *, cell_id, selector, reducer,
                  source_cell_id=None, source_result=None, field="", null_policy="reject"):
        document = self._prepare(sheet_id, expected_revision)
        if bool(source_cell_id) == bool(source_result):
            raise InvalidData("choose exactly one of source_cell_id and source_result")
        ref = source_result or {"sheet_id": sheet_id, "revision": expected_revision, "cell_id": source_cell_id}
        documents = {(sheet_id, expected_revision): {c["id"]: c for c in document["cells"]}}
        cells = self._pinned_cells(ref, documents)
        source = cells.get(ref["cell_id"])
        if source is None:
            raise SourceUnavailable("calculation input is missing")
        source_meta, dependencies, root_selector = self._lineage(source, cells, documents)
        if len(dependencies) >= MAX_RESULT_DEPTH:
            raise InvalidData("calculation dependency depth exceeds 16")
        kind = source["metadata"]["gitgo"]["kind"]
        if source_result and kind != "computed_value":
            raise InvalidData("source_result must select a computed value")
        query = {"selector": selector, "reducer": reducer, "field": field, "null_policy": null_policy}
        try:
            if kind == "computed_value":
                previous = json.loads(source["source"])["result"]
                if previous["value_type"] == "scalar_set_json":
                    values = parse_json(previous["value"])
                else:
                    # Existing numeric reducers accept a collection. Treat one
                    # derived number as a one-row input without float conversion.
                    values = [Decimal(previous["value"])]
                result = aggregate_value(values, **query)
            else:
                result = aggregate(source["source"], **query)
        except ValueError as exc:
            raise InvalidData(str(exc)) from exc
        payload = {"algorithm": "gitgo.json-aggregate.v1", "query": query, "result": result}
        meta = {"kind": "computed_value", "input_cell_id": ref["cell_id"],
                "input_sha256": text_digest(source["source"]),
                "input_sheet_id": ref["sheet_id"], "input_revision": ref["revision"],
                "source_ref": source_meta.get("ref"), "origin": kind, "algorithm": payload["algorithm"]}
        if kind == "computed_value":
            meta["input_result_ref"] = dict(ref)
        encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True)
        meta["payload_sha256"] = text_digest(encoded)
        self._append(document, {"id": cell_id, "cell_type": "raw", "metadata": {"gitgo": meta},
                               "source": encoded})
        committed = self.sheets.commit(sheet_id, document, expected_revision)
        return {**committed, "cell_id": cell_id, **payload,
                "result_ref": {"sheet_id": sheet_id, "revision": committed["revision"], "cell_id": cell_id},
                "input": {**ref, "sha256": meta["input_sha256"],
                          "source_ref": meta["source_ref"], "redacted": source_meta["redacted"]},
                "applicability": self._assess_source(source_meta, selector=selector if root_selector is None else root_selector)}
