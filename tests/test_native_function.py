"""Source, coverage, revision and real read-boundary checks for owned test images."""
import hashlib
import os
import json
import struct

import pytest

from backend.core.loop.context_store import ContextObjectStore
from backend.core.loop.protocol_tools.workbench import invoke
from backend.core.storage import StorageRuntime
from backend.core.tools.native_arithmetic import describe_leaf
from backend.core.tools.native_inventory import observe_image, model_inventory
from backend.core.workbench.sheets import SheetStore
from backend.core.workbench.sources import InvalidData, SourceWorkbench
from tests.test_native_inventory import build_elf, build_macho, build_pe
from tests.native_source_runtime import workspace_native_launcher  # noqa: F401
from tests.test_native_sandbox import isolated_python  # noqa: F401


def _pe(code, *, machine=0x8664, slot=0x1100, flags=0x60000020, names=("adjust",)):
    data = bytearray(build_pe(names))
    struct.pack_into("<H", data, 0x84, machine)
    struct.pack_into("<I", data, 0x188 + 36, flags)
    struct.pack_into("<I", data, 0x230, slot)
    data[0x300:0x300 + len(code)] = code
    return bytes(data)


def _record(data, **kwargs):
    return observe_image(data, "sample.dll", "image", function="adjust", **kwargs)


def test_one_version_one_named_function():
    data = _pe(bytes.fromhex("8d444902 c3"))
    record = _record(data, expected=hashlib.sha256(data).hexdigest())
    fn = record["function"]
    assert record["version_check"]["matches"]
    assert fn["file_offset"] == 0x300
    assert fn["definition"]["file_offset"] == 0x2a0
    assert fn["observed_sha256"] == hashlib.sha256(data[0x300:0x305]).hexdigest()
    assert fn["pseudocode"] == "return u32(3 * ecx + 2);"
    preview = model_inventory({}, record)
    assert "instructions" not in preview["function"]
    assert [step["file_offset"] for step in fn["instructions"]] == [0x300, 0x304]
    assert "pseudocode" in preview["function"]
    newer = _record(data, expected="f" * 64)
    assert newer["function"]["status"] == "version_changed"
    assert newer["inventory"] == record["inventory"]


@pytest.mark.parametrize("data,status", [
    (b"hello", "unsupported_format"), (b"MZ", "invalid_header"),
    (_pe(b"", machine=0x14c), "engine_unavailable"),
    (_pe(b"", slot=0x1010), "location_unavailable"), (_pe(b"", slot=0), "location_unavailable"),
    (_pe(b"", flags=0x40000040), "location_unavailable"),
    (_pe(b"", names=("adjust", "adjust")), "ambiguous_symbol"),
    (_pe(b"", names=("other",)), "name_not_observed"),
    (_pe(b"\x89\xc8\xe8"), "partial"), (_pe(b"\x8b\x01"), "unsupported_instruction"),
    (_pe(b"\x90" * 25 + b"\xc3"), "partial"),
])
def test_unverified_paths_never_emit_pseudocode(data, status):
    record = _record(data)
    assert record["function"]["status"] == status
    assert "pseudocode" not in record["function"] and "inventory" in record


@pytest.mark.parametrize("hex_code,expected", [
    ("89 c8 83 c0 01 c3", "ecx + 1"), ("89 c8 29 d0 c3", "ecx - edx"),
    ("6b c1 fd c3", "-3 * ecx"), ("b8 ff ff ff ff c3", "-1"),
    ("31 c0 c3", "0"), ("89 c8 c1 e0 01 c3", "2 * ecx"),
])
def test_register_semantics_and_truncation(hex_code, expected):
    code = bytes.fromhex(hex_code)
    assert describe_leaf(code, 0, "x86_64", "PE")["pseudocode"] == f"return u32({expected});"
    for index in range(len(code)):
        assert "pseudocode" not in describe_leaf(code[:index], 0, "x86_64", "PE")


def test_elf_code_cannot_run_past_the_declared_function():
    image = bytearray(build_elf("adjust"))
    struct.pack_into("<HH", image, 16, 3, 62)
    struct.pack_into("<QQ", image, 0x80 + 24 + 8, 0x5000, 4)
    struct.pack_into("<QQQQ", image, 0x200 + 3 * 64 + 8, 6, 0x5000, 0x100, 12)
    image[0x100:0x104] = bytes.fromhex("8d 47 01 c3")
    fn = _record(bytes(image))["function"]
    assert (fn["file_offset"], fn["pseudocode"]) == (0x100, "return u32(edi + 1);")
    struct.pack_into("<Q", image, 0x80 + 24 + 16, 3)
    assert _record(bytes(image))["function"]["status"] == "partial"


def test_macho_arm64_section_address_and_registers():
    image = bytearray(build_macho("adjust"))
    struct.pack_into("<I", image, 4, 0x100000c)
    struct.pack_into("<II", image, 16, 2, 24 + 152)
    struct.pack_into("<I", image, 32 + 8, 0x140)
    image[0x140:0x170] = image[0x80:0xb0]
    image[56:208] = bytes(152)
    struct.pack_into("<II", image, 56, 0x19, 152)
    struct.pack_into("<II", image, 56 + 60, 5, 1)
    struct.pack_into("<QQI", image, 128 + 32, 0x7000, 16, 0x180)
    struct.pack_into("<I", image, 128 + 64, 0x80000000)
    struct.pack_into("<Q", image, 0x148, 0x7000)
    struct.pack_into("<III", image, 0x180, 0x0b000400, 0x11000400, 0xd65f03c0)
    fn = _record(bytes(image))["function"]
    assert (fn["file_offset"], fn["pseudocode"]) == (0x180, "return u32(3 * w0 + 1);")
    struct.pack_into("<I", image, 56 + 60, 1)
    assert _record(bytes(image))["function"]["status"] == "location_unavailable"


def test_compared_function_versions_and_fragment_scope(tmp_path_factory):
    root = tmp_path_factory / "app"
    root.mkdir()
    with StorageRuntime(root, state_home=tmp_path_factory / "state") as storage:
        sheets = SheetStore(storage, session_id="s", process_id="p", owner_scope="main_session")
        sources = SourceWorkbench(sheets, ContextObjectStore(root))
        sheet = sheets.create("Functions", [])

        def add(name, hex_code, selector=""):
            nonlocal sheet
            record = _record(_pe(bytes.fromhex(hex_code)))
            stored = storage.put_tool_result(json.dumps(record), process_id="p", task_id="t", tool_name="inspect_native")
            sheet = invoke({"operation": "import_result", "sheet_id": sheet["sheet_id"],
                            "expected_revision": sheet["revision"], "locator": stored["locator"],
                            "cell_id": name, "selector": selector}, sheets, sources)
            return {k: sheet[k] for k in ("sheet_id", "revision", "cell_id")}

        first = add("first", "8d444902 c3")
        second = add("second", "8d444901 c3")
        comparison = sources.compare_native(first, second)
        assert comparison["added"] == comparison["removed"] == []
        assert comparison["before_target_recheck"]
        fn = comparison["function_comparison"]
        assert fn["observed_bytes_differ"] and fn["expressions_differ"]
        third = add("third", "8d444901 e8")
        assert sources.compare_native(second, third)["function_comparison"]["status"] == "unavailable"
        limited = add("limited", "8d444901 e8", "/function/instructions")
        _, meta = sources.compute_input(limited)
        assert meta["applicability"]["incomplete_native_input"]
        fragment = add("fragment", "8d444902 c3", "/function")
        value, meta = sources.compute_input(fragment)
        assert json.loads(value)["pseudocode"] == fn["before_inference"]
        assert meta["applicability"]["native_function"]["basis"] == "static_only"
        with pytest.raises(InvalidData, match="complete inventory"):
            sources.compare_native(fragment, second)


def test_next_export_is_a_hard_stop():
    image = bytearray(_pe(bytes.fromhex("89c8 c3"), names=("adjust", "other")))
    struct.pack_into("<I", image, 0x234, 0x1102)
    fn = _record(bytes(image))["function"]
    assert fn["status"] == "partial" and fn["stop_offset"] == 0x302
    assert "pseudocode" not in fn


@pytest.mark.skipif(os.name != "nt", reason="Actual Windows file view and retirement")
def test_sandboxed_follow_up_keeps_approved_file_and_requires_matching_digest(tmp_path_factory, workspace_native_launcher):
    from tests.test_native_read_runtime import execute, setup

    root = tmp_path_factory / "owned"
    process, ctx, tools = setup(root)
    original = _pe(bytes.fromhex("8d444902 c3"))
    other = _pe(bytes.fromhex("8d444901 c3"))
    args = {"path": "app.dll", "function": "adjust", "expected_sha256": hashlib.sha256(original).hexdigest()}
    with StorageRuntime(root, state_home=tmp_path_factory / "state") as storage:
        ctx.storage = storage
        for data, status in [(original, "inferred"), (other, "version_changed")]:
            (root / "app.dll").write_bytes(data)
            result = execute(ctx, tools["inspect_native"], args)
            assert not result.is_error, (result.error, result.diagnostics)
            assert result.receipt["sandbox_preparation"]["phase"] == "retired"
            assert result.receipt["runtime_cleanup"]["complete"] is True
            raw = SourceWorkbench._read_result(storage, result.receipt["tool_result_locator"],
                                               process.process_id, tool_name="inspect_native")
            saved = json.loads(raw)
            assert saved["target"]["sha256"] == hashlib.sha256(data).hexdigest()
            assert saved["function"]["status"] == status
