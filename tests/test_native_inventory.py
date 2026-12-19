"""Static fixtures and workbench provenance, without running the target."""

from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import json
import struct

import pytest

from backend.core.loop.context_store import ContextObjectStore
from backend.core.loop.protocol_tools.workbench import invoke
from backend.core.loop.tool_pipeline import _maybe_truncate
from backend.core.sandbox_read import ObjectIdentity
from backend.core.storage import StorageRuntime
from backend.core.tools import native_inventory
from backend.core.tools import native_symbols
from backend.core.tools.catalog import build_workspace_tools
from backend.core.workbench.sheets import SheetStore
from backend.core.workbench.sources import SourceWorkbench


def build_pe(names):
    image = bytearray(1024)
    image[:2] = b"MZ"
    struct.pack_into("<I", image, 0x3C, 0x80)
    image[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", image, 0x84, 0x8664, 1, 0, 0, 0, 0xF0, 0)
    struct.pack_into("<H", image, 0x98, 0x20B)
    struct.pack_into("<III", image, 0x104, 16, 0x1000, 0x100)
    struct.pack_into("<IIII", image, 0x190, 512, 0x1000, 512, 0x200)
    struct.pack_into("<IIIIII", image, 0x210, 1, len(names), len(names), 0x1030, 0x1040, 0x1080)
    for index, name in enumerate(names):
        rva = 0x10A0 + 0x20 * index
        struct.pack_into("<I", image, 0x240 + 4 * index, rva)
        struct.pack_into("<H", image, 0x280 + 2 * index, index)
        offset = 0x200 + rva - 0x1000
        image[offset:offset + len(name)] = name.encode()
    return bytes(image)


def build_elf(name, *, bits=64, endian="<", dynamic=False):
    image = bytearray(1024)
    image[:7] = b"\x7fELF" + bytes((1 if bits == 32 else 2, 1 if endian == "<" else 2, 1))
    section = struct.Struct(endian + ("IIQQQQIIQQ" if bits == 64 else "IIIIIIIIII"))
    symbol = struct.Struct(endian + ("IBBHQQ" if bits == 64 else "IIIBBH"))
    struct.pack_into(endian + ("Q" if bits == 64 else "I"), image, 40 if bits == 64 else 32, 0x200)
    struct.pack_into(endian + "HH", image, 58 if bits == 64 else 46, section.size, 4)
    names = b"\0" + name.encode() + b"\0undefined\0local\0"
    image[0x180:0x180 + len(names)] = names
    for index, attributes in enumerate(((0,) * 10,
            (0, 11 if dynamic else 2, 0, 0, 0x80, 4 * symbol.size, 2, 1, 1, symbol.size),
            (0, 3, 0, 0, 0x180, len(names), 0, 0, 1, 0),
            (0, 1, 0, 0, 0x100, 1, 0, 0, 1, 0))):
        section.pack_into(image, 0x200 + index * section.size, *attributes)
    for index, (name_index, binding, defined) in enumerate(
            ((1, 0x12, 3), (len(name) + 2, 0x12, 0), (len(name) + 12, 0x02, 3)), 1):
        fields = (name_index, binding, 0, defined, 0, 1) if bits == 64 else (name_index, 0, 1, binding, 0, defined)
        symbol.pack_into(image, 0x80 + index * symbol.size, *fields)
    return bytes(image)


def build_macho(name, *, bits=64, endian="<"):
    image = bytearray(512)
    start = 32 if bits == 64 else 28
    stride = 16 if bits == 64 else 12
    struct.pack_into(endian + "I", image, 0, 0xfeedfacf if bits == 64 else 0xfeedface)
    struct.pack_into(endian + "II", image, 16, 1, 24)
    names = b"\0" + name.encode() + b"\0_undefined\0_private\0"
    image[0x100:0x100 + len(names)] = names
    struct.pack_into(endian + "6I", image, start, 2, 24, 0x80, 3, 0x100, len(names))
    for index, (name_index, flags, section) in enumerate(
            ((1, 0x0f, 1), (len(name) + 2, 1, 0), (len(name) + 13, 0x1f, 1))):
        struct.pack_into(endian + "IBB", image, 0x80 + index * stride, name_index, flags, section)
    return bytes(image)


def test_pe_inventory_preserves_offsets_and_partial_prefix():
    image = build_pe(["entry", "sum"])
    result = native_inventory._inventory(image)
    assert result["export_coverage"] == "complete"
    assert result["named_export_count"] == 2
    assert result["named_exports"] == [{"name": "entry", "ordinal": 1, "file_offset": 0x2A0},
                                       {"name": "sum", "ordinal": 2, "file_offset": 0x2C0}]
    damaged = bytearray(image)
    struct.pack_into("<I", damaged, 0x244, 0x7777)
    result = native_inventory._inventory(bytes(damaged))
    assert result["export_coverage"] == "prefix"
    assert result["named_exports"] == [{"name": "entry", "ordinal": 1, "file_offset": 0x2A0}]


@pytest.mark.parametrize("data, fmt, status", [
    (b"source", "unrecognized", "unsupported_format"),
    (b"MZ", "PE", "invalid_header"),
    (b"\x7fELF\x02\x01\x01" + bytes(57), "ELF", "header_only"),
    (b"\xcf\xfa\xed\xfe" + bytes(28), "Mach-O", "header_only"),
])
def test_format_detection_distinguishes_coverage(data, fmt, status):
    result = native_inventory._inventory(data)
    assert (result["format"], result["status"]) == (fmt, status)


@pytest.mark.parametrize("bits, endian", [(32, ">"), (64, "<")])
@pytest.mark.parametrize("build, table, name", [(build_elf, "elf.symtab", "twice"),
                                               (build_macho, "macho.symtab", "_twice")])
def test_only_defined_external_symbols_and_byte_locations_are_reported(build, table, name, bits, endian):
    image = build(name, bits=bits, endian=endian)
    inventory = native_inventory._inventory(image)
    symbols = inventory["symbols"]
    assert inventory["status"] == "observed" and symbols["coverage"] == "complete"
    assert symbols["table"] == table and symbols["scanned_rows"] == symbols["declared_rows"]
    row, = symbols["defined_external"]
    offset = row["name_offset"]
    assert row["name"] == name and image[offset:offset + len(name)] == name.encode()
    assert int.from_bytes(image[row["entry_offset"]:row["entry_offset"] + 4],
                          "big" if endian == ">" else "little") == 1


def test_symbol_limit_keeps_observed_prefix_and_header(monkeypatch):
    monkeypatch.setattr(native_symbols, "MAX_SYMBOL_SCAN", 2)
    inventory = native_inventory._inventory(build_elf("one", dynamic=True))
    symbols = inventory["symbols"]
    assert inventory["status"] == "partial" and symbols["coverage"] == "prefix"
    assert symbols["table"] == "elf.dynsym"
    assert symbols["declared_rows"] == 4 and symbols["scanned_rows"] == 2
    assert [row["name"] for row in symbols["defined_external"]] == ["one"]


def test_workbench_compares_owned_pinned_versions(tmp_path_factory, monkeypatch):
    root = tmp_path_factory / "work"
    root.mkdir()
    path = root / "program.dll"

    @contextmanager
    def fixture_read(approved_root, relative):
        assert approved_root == root
        objects = {"program.dll": 1, "PROGRAM.DLL": 1, "Program.dll": 2}
        with BytesIO(path.read_bytes()) as stream:
            stream.read_bytes = stream.read
            stream.identity = ObjectIdentity("fixture", 10, objects[relative])
            yield stream

    monkeypatch.setattr(native_inventory, "open_planned_read", fixture_read)
    tool = build_workspace_tools(root)["inspect_native"]
    assert tool.execution_contract.file_action == "read_existing_file"
    with StorageRuntime(root, state_home=tmp_path_factory / "state") as storage:
        sheets = SheetStore(storage, session_id="session", process_id="process", owner_scope="main_session")
        sources = SourceWorkbench(sheets, ContextObjectStore(root))
        sheet = sheets.create("Compare builds", [])
        def observe(data, cell, *, label="program.dll", legacy=False):
            nonlocal sheet
            path.write_bytes(data)
            record = native_inventory.inspect_native({"_workspace": str(root), "path": label})
            assert record["target"]["sha256"] == sha256(data).hexdigest()
            if legacy:
                del record["target"]["object_sha256"]
            view, _, _, spill = _maybe_truncate(tool.name, record, str(root), storage=storage,
                process_id=sheets.process_id, task_id="task", model_result=tool.model_result)
            assert "\"named_exports\"" not in view
            sheet = sources.import_result(sheet["sheet_id"], sheet["revision"],
                                          cell_id=cell, locator=spill["locator"])
            return {"sheet_id": sheet["sheet_id"], "revision": sheet["revision"], "cell_id": cell}

        before_ref = observe(build_pe(["entry"]), "before")
        after_ref = observe(build_pe(["entry", "sum"]), "after")
        result = invoke({"operation": "compare_native", "native_inputs": {"before": before_ref, "after": after_ref}},
                        sheets, sources)
        assert result["before_target_recheck"] and result["bytes_differ"]
        assert result["before_count"] == 1 and result["after_count"] == 2
        assert result["added"] == ["sum"] and result["removed"] == []
        assert result["before"]["cell"] == before_ref
        assert result["header_comparison"]["changed_fields"] == []
        assert result["header_comparison"]["before"]["header_offset"] == 0x80

        # Alias spellings can name either one object or two case-distinct files.
        modified = build_pe(["changed"])
        alias = observe(modified, "alias", label="PROGRAM.DLL")
        neighbor = observe(modified, "neighbor", label="Program.dll")
        assert sources.compare_native(before_ref, alias)["before_target_recheck"]
        assert not sources.compare_native(before_ref, neighbor)["before_target_recheck"]
        legacy = observe(build_pe(["older"]), "legacy", legacy=True)
        assert sources.compare_native(before_ref, legacy)["before_target_recheck"]
        assert not sources.compare_native(alias, legacy)["before_target_recheck"]
        other_legacy = observe(modified, "other_legacy", label="Program.dll", legacy=True)
        assert not sources.compare_native(legacy, other_legacy)["before_target_recheck"]

        elf = bytearray(b"\x7fELF\x02\x01\x01" + bytes(57))
        struct.pack_into("<H", elf, 18, 62)
        elf_x64 = observe(elf, "elf_x64")
        struct.pack_into("<H", elf, 18, 183)
        elf_arm64 = observe(elf, "elf_arm64")
        header = sources.compare_native(elf_x64, elf_arm64)["header_comparison"]
        assert header["status"] == "compared"
        assert header["changed_fields"] == ["machine"]
        assert (header["before"]["machine"], header["after"]["machine"]) == (62, 183)
        mixed = sources.compare_native(before_ref, elf_x64)
        assert mixed["comparison"] == "unavailable"
        assert mixed["header_comparison"]["compared_fields"] == ["format", "bits"]
        assert mixed["header_comparison"]["changed_fields"] == ["format"]

        elf_a = observe(build_elf("previous"), "elf_a")
        elf_b = observe(build_elf("next"), "elf_b")
        elf_dynamic = observe(build_elf("next", dynamic=True), "elf_dynamic")
        compared = sources.compare_native(elf_a, elf_b)
        assert compared["symbol_comparison"] == {"status": "defined_external_name_sets", "table": "elf.symtab",
            "before_coverage": "complete", "after_coverage": "complete",
            "before_count": 1, "after_count": 1, "added": ["next"], "removed": ["previous"]}
        assert compared["comparison"] == "unavailable" and compared["before_target_recheck"]
        assert sources.compare_native(elf_a, elf_dynamic)["symbol_comparison"]["status"] == "unavailable"
        assert sources.compare_native(elf_x64, elf_a)["symbol_comparison"]["status"] == "unavailable"
        assert sources.compare_native(elf_x64, elf_a)["header_comparison"]["status"] == "compared"

        partial_pe = bytearray(build_pe(["entry", "sum"]))
        struct.pack_into("<I", partial_pe, 0x244, 0x7777)
        partial = sources.compare_native(before_ref, observe(partial_pe, "partial"))
        assert partial["comparison"] == "unavailable"
        assert partial["header_comparison"]["status"] == "compared"
        assert partial["header_comparison"]["changed_fields"] == []

        invalid = observe(b"MZ", "truncated")
        header = sources.compare_native(elf_x64, invalid)["header_comparison"]
        assert header == {"status": "unavailable", "before": mixed["header_comparison"]["after"]}

        fake = storage.put_tool_result('{"kind":"gitgo.native_inventory.v1"}',
                                       process_id=sheets.process_id, task_id="task", tool_name="another_tool")
        sheet = sources.import_result(sheet["sheet_id"], sheet["revision"], cell_id="fake", locator=fake["locator"])
        fake_ref = {**after_ref, "revision": sheet["revision"], "cell_id": "fake"}
        rejected = invoke({"operation": "compare_native", "native_inputs": {"before": before_ref, "after": fake_ref}},
                          sheets, sources)
        assert rejected["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"


def test_separate_sessions_require_exact_shared_native_material(tmp_path_factory):
    workspace = tmp_path_factory / "project"
    other_workspace = tmp_path_factory / "other"
    workspace.mkdir()
    other_workspace.mkdir()
    home = tmp_path_factory / "state"
    with StorageRuntime(workspace, state_home=home) as storage, StorageRuntime(other_workspace, state_home=home) as other:
        def session(runtime, root, name):
            sheets = SheetStore(runtime, session_id=name, process_id=name, owner_scope="main_session")
            sources = SourceWorkbench(sheets, ContextObjectStore(root))
            def call(op, project="P", **args):
                context = {"project": project, "task_id": name, "context": {"project_name": project}}
                return invoke({"operation": op, **args}, sheets, sources, context)
            return call
        origin = session(storage, workspace, "source")
        receiver = session(storage, workspace, "receiver")
        foreign = session(other, other_workspace, "foreign")
        head = origin("create_sheet", title="Inventory")
        for name, tool in [("selected", "inspect_native"), ("neighbor", "inspect_native"), ("pretender", "read_file")]:
            raw = json.dumps({"kind": native_inventory.RECORD_KIND, "engine": native_inventory.ENGINE,
                              "inventory": {"named_exports": [{"name": name}]}})
            loc = storage.put_tool_result(raw, process_id="source", task_id="source", tool_name=tool)
            head = origin("import_result", sheet_id=head["sheet_id"], expected_revision=head["revision"],
                          cell_id=name, locator=loc["locator"])
        publish = {"sheet_id": head["sheet_id"], "revision": head["revision"], "cell_ids": ["selected"], "purpose": "Review exports"}
        private = origin("submit_material", **publish)
        assert "native_material_refs" not in private
        bad = origin("submit_material", **{**publish, "cell_ids": ["pretender"]}, share_native=True)
        assert bad["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
        shared = origin("submit_material", **publish, share_native=True)
        handoff, = shared["native_material_refs"]
        dest = receiver("create_sheet", title="Receiver's inventory")
        def receive(call, dest, ref, project="P"):
            return call("import_native_material", project=project, sheet_id=dest["sheet_id"], expected_revision=dest["revision"],
                        material_ref=ref, cell_id="received")
        for ref in [{**handoff, "signal_id": private["signal_id"], "material_digest": private["material_digest"]},
                    {**handoff, "signal_id": "hs_" + "0"*24}, {**handoff, "material_digest": "0"*64},
                    {**handoff, "cell_id": "neighbor"}]:
            assert receive(receiver, dest, ref)["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
        assert receive(receiver, dest, handoff, project="Q")["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
        foreign_sheet = foreign("create_sheet", title="Different project with same display name")
        assert receive(foreign, foreign_sheet, handoff)["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
        assert receiver("open_sheet", sheet_id=head["sheet_id"])["error"] == "WORKBENCH_INVALID_INPUT"
        copied = receive(receiver, dest, handoff)
        assert copied["source_cell"] == {"sheet_id": head["sheet_id"], "revision": head["revision"], "cell_id": "selected"}
        cell, = receiver("open_sheet", sheet_id=dest["sheet_id"])["cells"]
        assert cell["metadata"]["gitgo"]["material_ref"] == handoff and "neighbor" not in cell["source"]
        # Even another valid revision and digest from this project cannot be
        # substituted into the original submission's persisted event.
        record, = storage.load_harvest_signal_records(signal_id=handoff["signal_id"], with_version=True)
        record["detail"]["material"]["source_bindings"] = []
        from backend.core.workbench.materials import _digest
        replaced = _digest(record["detail"]["material"])
        record["detail"]["material_digest"] = replaced
        assert storage.save_harvest_signal_records([record]) == 1
        assert receive(receiver, copied, {**handoff, "material_digest": replaced})["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"


def test_large_selected_inventory_uses_its_pinned_revision_for_handoff(tmp_path_factory):
    workspace = tmp_path_factory / "workspace"
    workspace.mkdir()
    with StorageRuntime(workspace, state_home=tmp_path_factory / "state") as storage:
        def session(name):
            sheets = SheetStore(storage, session_id=name, process_id=name, owner_scope="main_session")
            sources = SourceWorkbench(sheets, ContextObjectStore(workspace))

            def call(op, **args):
                return invoke({"operation": op, **args}, sheets, sources, {"project": "Arithmetic", "task_id": name, "context": {}})
            return call

        source = session("author")
        head = source("create_sheet", title="Arithmetic", notes=[{"id": "private", "text": "private note"}])
        exports = [{"name": f"sum_{i:03}_increment_by_constant", "ordinal": i + 1, "file_offset": i * 32}
                   for i in range(256)]
        raw = json.dumps({"kind": native_inventory.RECORD_KIND, "engine": native_inventory.ENGINE,
                          "inventory": {"format": "PE", "status": "partial", "named_export_count": 257,
                                        "named_exports": exports, "export_coverage": "prefix"}})
        assert len(raw.encode()) > 16_000
        result = storage.put_tool_result(raw, process_id="author", task_id="author", tool_name="inspect_native")
        pinned = source("import_result", sheet_id=head["sheet_id"], expected_revision=head["revision"],
                        cell_id="exports", locator=result["locator"])
        selection = {"sheet_id": head["sheet_id"], "revision": pinned["revision"],
                     "cell_ids": ["exports"], "purpose": "Review the retained export prefix"}
        assert source("submit_material", **selection)["error"] == "WORKBENCH_INVALID_INPUT"
        shared = source("submit_material", **selection, share_native=True)
        ref, = shared["native_material_refs"]
        assert source("submit_material", **selection, share_native=True)["signal_id"] == ref["signal_id"]
        event, = storage.load_harvest_signal_records(signal_id=ref["signal_id"])
        material = event["detail"]["material"]
        assert material["cell_storage"] == "pinned_sheet_revision" and "cells" not in material
        assert material["cell_ids"] == ["exports"] and len(json.dumps(material).encode()) < 16_000
        assert "sum_000" not in json.dumps(material) and "private note" not in json.dumps(material)
        next_head = source("revise_sheet", sheet_id=head["sheet_id"], expected_revision=pinned["revision"], notes=[])
        assert next_head["revision"] != pinned["revision"]

        receive = session("receiver")
        dest = receive("create_sheet", title="Review")
        target = {"sheet_id": dest["sheet_id"], "expected_revision": dest["revision"], "cell_id": "received"}
        assert receive("import_native_material", **target, material_ref={**ref, "cell_id": "private"})["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
        copy = receive("import_native_material", **target, material_ref=ref)
        assert copy["source_ref"] == result["locator"]
        assert copy["source_cell"] == {"sheet_id": head["sheet_id"], "revision": pinned["revision"], "cell_id": "exports"}
        cell, = receive("open_sheet", sheet_id=dest["sheet_id"])["cells"]
        assert json.loads(cell["source"]) == json.loads(raw)
