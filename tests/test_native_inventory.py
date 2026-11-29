"""Static fixtures and workbench provenance, without running the target."""

from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import struct

import pytest

from backend.core.loop.context_store import ContextObjectStore
from backend.core.loop.protocol_tools.workbench import invoke
from backend.core.loop.tool_pipeline import _maybe_truncate
from backend.core.storage import StorageRuntime
from backend.core.tools import native_inventory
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


def test_workbench_compares_owned_pinned_versions(tmp_path_factory, monkeypatch):
    root = tmp_path_factory / "work"
    root.mkdir()
    path = root / "program.dll"

    @contextmanager
    def fixture_read(approved_root, relative):
        assert approved_root == root and relative == "program.dll"
        with BytesIO(path.read_bytes()) as stream:
            stream.read_bytes = stream.read
            yield stream

    monkeypatch.setattr(native_inventory, "open_planned_read", fixture_read)
    tool = build_workspace_tools(root)["inspect_native"]
    assert tool.execution_contract.file_action == "read_existing_file"
    with StorageRuntime(root, state_home=tmp_path_factory / "state") as storage:
        sheets = SheetStore(storage, session_id="session", process_id="process", owner_scope="main_session")
        sources = SourceWorkbench(sheets, ContextObjectStore(root))
        sheet = sheets.create("Compare builds", [])
        before_ref, after_ref = {}, {}
        for names, cell, ref in [(["entry"], "before", before_ref),
                                  (["entry", "sum"], "after", after_ref)]:
            data = build_pe(names)
            path.write_bytes(data)
            record = native_inventory.inspect_native({"_workspace": str(root), "path": path.name})
            assert record["target"]["sha256"] == sha256(data).hexdigest()
            view, _, _, spill = _maybe_truncate(tool.name, record, str(root), storage=storage,
                process_id=sheets.process_id, task_id="task", model_result=tool.model_result)
            assert "\"named_exports\"" not in view
            sheet = sources.import_result(sheet["sheet_id"], sheet["revision"],
                                          cell_id=cell, locator=spill["locator"])
            ref.update(sheet_id=sheet["sheet_id"], revision=sheet["revision"], cell_id=cell)
        result = invoke({"operation": "compare_native", "native_inputs": {"before": before_ref, "after": after_ref}},
                        sheets, sources)
        assert result["before_target_recheck"] and result["bytes_differ"]
        assert result["before_count"] == 1 and result["after_count"] == 2
        assert result["added"] == ["sum"] and result["removed"] == []
        assert result["before"]["cell"] == before_ref

        fake = storage.put_tool_result('{"kind":"gitgo.native_inventory.v1"}',
                                       process_id=sheets.process_id, task_id="task", tool_name="another_tool")
        sheet = sources.import_result(sheet["sheet_id"], sheet["revision"], cell_id="fake", locator=fake["locator"])
        fake_ref = {**after_ref, "revision": sheet["revision"], "cell_id": "fake"}
        rejected = invoke({"operation": "compare_native", "native_inputs": {"before": before_ref, "after": fake_ref}},
                          sheets, sources)
        assert rejected["error"] == "WORKBENCH_SOURCE_UNAVAILABLE"
