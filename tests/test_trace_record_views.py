"""Saved tool text uses the same bounded Unicode observation contract."""
from types import SimpleNamespace
import json

import pytest

from backend.core.loop.trace_record import read_record_view
from backend.core.loop.tool_display import display_preview, tool_display_sections
from backend.core.loop.tool_summary import tool_argument_preview


@pytest.mark.parametrize("name,args,data,expected", [
    ("code_dossier", {"target_files": ["shelf.py", "unread.py"]},
     {"pinned":"private-locator", "digest":"secret", "file_count":1, "truncated":True,
      "instruction":"model guidance", "producer":"private"},
     [("dossier_files","1"), ("requested_files","shelf.py\nunread.py"), ("partial","")]),
    ("code_dossier", {}, {"file_count":0}, [("dossier_files","0")]),
    ("dependency_query", {}, {"path":"shelf.py", "dependents":[
        {"dependent":"catalog.py", "evidence":[{"signal":"language_reference","detail":"private"}, {"signal":"git_cochange"}]},
        {"dependent":"test_release.py", "evidence":[{"signal":"git_cochange"}]},
        {"dependent":"helper.py", "evidence":[{"signal":"other"}]},
        {"dependent":"old.py", "dismissed":True, "dismissal_reason":"internal"},
     ]}, [("dependency_target","shelf.py"), ("reference_candidates","catalog.py"),
          ("cochanged_only","test_release.py"), ("related_candidates","helper.py"), ("dismissed_links","old.py")]),
    ("dependency_query", {"path":"check.py"}, {"dependents":[]},
     [("dependency_target","check.py"), ("no_matches","")]),
    ("declare_task_contract", {"goal": "Check the fallback", "deliverables": [{"path": "booking.ts"}]},
     {"accepted": True, "host_validated": True, "routing_advice": {"reason": "private routing"}},
     [("goal", "Check the fallback"), ("deliverables", "booking.ts")]),
    ("request_self_execute", {"intended_actions": ["Change one return value"]},
     {"granted": True, "lease_id": "lease-123"}, [("self_authorized", "Change one return value")]),
    ("delegate_task", {"task_description": "Check the two entry points", "target_files": ["booking.ts"]},
     {"delegated": True, "execution_state": "prepared", "status": "running", "display_name": "Reviewer",
      "process_id": "opaque-id"}, [("agent_prepared", "Reviewer"), ("assignment", "Check the two entry points"),
                                   ("scope", "booking.ts")]),
    ("delegate_task", {"task_description": "Check the two entry points"},
     {"delegated": False, "error": "Task could not start"},
     [("requested_assignment", "Check the two entry points"), ("error", "Task could not start")]),
    ("wait_agents", {}, {"agents": {"opaque-id": {"status":"completed", "display_name":"Reviewer",
      "response_excerpt":"Both entry points agree", "response_truncated":True, "delivery_call":{"tool":"internal"}}}},
     [("agent_completed","Reviewer"), ("result","Both entry points agree"), ("partial","")]),
    ("run_subagent", {"tasks":[{"task":"Check booking"}, {"task":"Check cancellation"}]},
     {"results":[{"status":"completed","summary":"Booking passed"}, {"status":"failed","error":"Unavailable"}]},
     [("assignment","Check booking"),("agent_completed",""),("result","Booking passed"),
      ("assignment","Check cancellation"),("agent_failed",""),("error","Unavailable")]),
    ("promote_agent_changes", {}, {"promoted":True, "changed_files":["booking.ts"], "snapshot_commit":"opaque",
      "review":{"verdict":"approved","summary":"Both entry points verified."}},
     [("review_approved","Both entry points verified."),("delivered_files","booking.ts")]),
    ("read_file", {}, {"content": '{"lease_id":"literal file content"}'}, [("content",'{"lease_id":"literal file content"}')]),
    ("exec_command", {}, {"stdout":"compiled", "stderr":"missing input", "exit_code":1, "invocation_id":"wire"},
     [("content","compiled"), ("stderr","missing input"), ("exit","1")]),
    ("search_text", {}, {"matches":[{"file":"booking.ts","line":7,"text":"  return plannedEnd;"}]},
     [("content","booking.ts:7    return plannedEnd;")]),
    ("list_files", {}, {"files":[], "exists":False, "path":"missing"}, [("missing_path","missing")]),
    ("internal_bookkeeping", {}, {"accepted":True, "session_id":"opaque-id"}, []),
])
def test_live_and_archived_dashboard_use_the_same_content_without_changing_evidence(name, args, data, expected):
    _assert_dashboard_views(name, args, data, expected)


def _assert_dashboard_views(name, args, data, expected):
    raw = "[工具 " + name + " 结果]\n" + json.dumps(data)
    detail = {"tool_name":name, "arguments":args, "data":data, "formatted_result":raw}
    frozen = json.dumps(detail)
    read = lambda ref: {"legacy_detail": detail}
    sections = tool_display_sections(name, args, data)
    assert sections == expected
    assert display_preview(sections) == [{"kind":kind, "text":text} for kind,text in expected]
    view = read_record_view(read, "original", for_dashboard=True)
    assert view["dashboard"]
    pages = [(s["kind"], read_record_view(read, "original", source_index=s["source_index"], for_dashboard=True)["text"])
             for s in view["sources"]]
    assert pages == expected
    assert read_record_view(read, "original", source_index=0)["text"] == data.get("content", raw)
    assert json.dumps(detail) == frozen


def test_read_windows_keep_requested_titles_and_returned_lines_in_live_and_saved_views(tmp_path_factory):
    from backend.core.tools.workspace_tools import read_file

    (tmp_path_factory / "lines.txt").write_text("one\nnot requested\n三\nfour\n", encoding="utf-8")
    ranges = [{"offset": 2, "limit": 5}, {"offset": 0, "limit": 1}, {"offset": 8, "limit": 1}]
    arguments = {"path": "lines.txt", "ranges": ranges}
    data = read_file({"_workspace": str(tmp_path_factory), **arguments})
    assert [p["content"] for p in data["pages"]] == ["三\nfour", "one", ""]
    expected = [("read_range", "3–4"), ("content", "三\nfour"), ("read_range", "1–1"),
                ("content", "one"), ("empty_read", "9")]
    _assert_dashboard_views("read_file", arguments, data, expected)
    read = lambda _: {"tool_name": "read_file", "arguments": arguments, "data": data}
    view = read_record_view(read, "original", for_dashboard=True)
    assert view["argument_preview"] == {"version": 1, "path": "lines.txt", "ranges": ranges}
    assert "not requested" not in json.dumps(view)


def test_read_range_preview_only_projects_valid_numeric_fields():
    args = {"path": "file", "ranges": [{"offset": 3, "limit": 1, "unexpected": "NOT A TITLE"}]}
    assert tool_argument_preview(args, "read_file") == {"version": 1, "path": "file"}
    args["ranges"] = [{"offset": 1, "limit": 2}] * 9
    assert "ranges" not in tool_argument_preview(args, "read_file")
    args["ranges"] = [{"offset": 1, "limit": 2}]
    assert "ranges" not in tool_argument_preview(args, "write_file")
    assert "ranges" not in tool_argument_preview({**args, "offset": 4}, "read_file")
    assert "path" not in tool_argument_preview({**args, "path": "/private/path"}, "read_file")


def test_large_multi_range_read_keeps_original_pages_separate_and_bounded():
    text = "😀中" * 5000
    data = {"pages": [{"offset": 0, "returned_lines": 1, "content": text},
                      {"offset": 4, "returned_lines": 1, "content": "tail"}]}
    read = lambda _: {"tool_name": "read_file", "data": data}
    preview = display_preview(tool_display_sections("read_file", {}, data))
    assert len(preview[1]["text"]) < 1800 and "tail" not in json.dumps(preview)
    parts = [read_record_view(read, "original", source_index=1, offset=offset, for_dashboard=True)["text"]
             for offset in (0, 8192)]
    assert "".join(parts) == text
    assert read_record_view(read, "original", source_index=3, for_dashboard=True)["text"] == "tail"


def test_bounded_tool_preview_preserves_the_full_saved_command_output():
    output = "tool stdout\n" * 1600 + "LAST LINE"
    data = {"stdout":output, "exit_code":0}
    read = lambda ref: {"tool_name":"exec_command", "data":data}
    preview = display_preview(tool_display_sections("exec_command", {}, data))
    assert preview[0]["text"] and "LAST LINE" not in preview[0]["text"]
    pieces = [read_record_view(read, "original", source_index=0, offset=i, for_dashboard=True)["text"]
              for i in range(0, len(output), 8192)]
    assert "".join(pieces) == output
    assert read_record_view(read, "original", source_index=1, for_dashboard=True)["text"] == "0"


@pytest.mark.parametrize("formatted, expected", [
    ('[工具 read_file 结果]\n{"path":"old.json","content":"[1,2]"}', "[1,2]"),
    ('[INFO] verified the file', "[INFO] verified the file"),
    ('[工具 internal 结果]\n{"lease_id":"opaque"}', None),
    ('[工具 internal 结果]\n{"lease_id":', None),
])
def test_early_trace_with_only_formatted_output(formatted, expected):
    read = lambda _: {"formatted_result": formatted}
    view = read_record_view(read, "original", for_dashboard=True)
    if expected is None:
        assert not view["sources"]
    else:
        assert read_record_view(read, "original", for_dashboard=True, source_index=0)["text"] == expected


def test_metadata_omits_long_file_and_arguments_but_pages_preserve_every_codepoint():
    content=("const 原文 = '👩‍💻e\u0301';\n"*20000)+"ORIGINAL FILE END"
    original={"arguments":{"path":"old.py","content":"x"*200000},
              "data":{"content":content,"truncated":True,"warnings":[{"message":"RECORDED WARNING"}]},
              "formatted_result":json.dumps({"content":content})}
    read=lambda ref: {"legacy_detail":original}
    metadata=read_record_view(read,"immutable")
    assert len(json.dumps(metadata))<1000 and metadata["file_excerpt"]
    assert metadata["sources"][0]["total_chars"]==len(content)
    parts=[]
    for offset in range(0,len(content),8192):
        page=read_record_view(read,"immutable",source_index=0,offset=offset)
        assert len(page["text"])<=8192 and len(page["before"])<=64 and len(page["after"])<=64
        parts.append(page["text"])
    assert "".join(parts)==content
    assert read_record_view(read,"immutable",source_index=1)["text"]=="RECORDED WARNING"
    for index,offset in [(True,0),(-1,0),(2,0),(0,True),(0,-1),(0,len(content)+1)]:
        with pytest.raises(ValueError):
            read_record_view(read,"immutable",source_index=index,offset=offset)


def test_tool_record_views_use_the_formal_project_scoped_native_boundary(monkeypatch,tmp_path_factory):
    from backend.core.native_host import NativeHost
    from backend.core.loop import trace
    host=NativeHost.__new__(NativeHost)
    host.services=SimpleNamespace(project_list=lambda:[{"name":"fixture","workspace":str(tmp_path_factory)}],
        project_list_archived=lambda:[])
    reads=[]
    def read(workspace,reference):
        reads.append((workspace,reference))
        return {"data":{"content":"ORIGINAL FILE"},"formatted_result":"transport wrapper"}
    monkeypatch.setattr(trace,"read_trace_detail",read)
    metadata=host._runtime_trace("fixture",{"action":"detail","ref":"saved","view":"record_sources"})
    assert metadata["detail"]["representation"]=="trace_record_sources"
    page=host._runtime_trace("fixture",{"action":"detail","ref":"saved","view":"record_source","source_index":0})
    assert page["detail"]["text"]=="ORIGINAL FILE"
    assert reads==[(tmp_path_factory.resolve(),"saved")]*2


def test_journal_delivers_live_display_without_copying_it_into_the_archived_result(tmp_path_factory):
    from backend.core.loop.trace import TraceJournal
    from backend.core.storage import StorageRuntime
    workspace = tmp_path_factory / "fixture"
    workspace.mkdir()
    with StorageRuntime(workspace, state_home=tmp_path_factory / "state") as storage:
        journal = TraceJournal(workspace, "turn", storage=storage)
        data = {"granted":True, "lease_id":"opaque"}
        args = {"intended_actions":["Edit booking.ts"]}
        preview = display_preview(tool_display_sections("request_self_execute", args, data))
        live = journal.append({"event":"tool_result", "tool_name":"request_self_execute", "display_preview":preview},
                              detail={"tool_name":"request_self_execute", "arguments":args, "data":data})
        assert live["display_preview"] == preview
        archived, = journal.read()["events"]
        assert "display_preview" not in archived
        assert storage.read_trace_detail(archived["detail_ref"])["data"] == data
        assert read_record_view(storage.read_trace_detail, archived["detail_ref"], for_dashboard=True, source_index=0)["text"] == "Edit booking.ts"


def test_workbench_and_inventory_expose_observations_without_receipt_internals():
    name = "inspect_native"
    original = {"kind": "gitgo.native_inventory.v1", "target": {"sha256": "private-id"}}
    assert tool_argument_preview({"path": "module.dll"}, name) == {"version": 1, "path": "module.dll"}
    assert tool_argument_preview({"path": "C:/private/module.dll"}, name) == {"version": 1}
    for state, coverage, count, result in [
        ("observed", "complete", 3, ("named_exports", "3")),
        ("observed", "complete", 0, ("named_exports", "0")),
        ("partial", "prefix", 1000, ("incomplete_exports", "")),
        ("partial", "unavailable", None, ("incomplete_exports", "")),
    ]:
        data = {**original, "inventory": {"format": "PE", "status": state,
                "export_coverage": coverage, "named_export_count": count}}
        _assert_dashboard_views(name, {}, data, [("static_header", "PE"), result])
    _assert_dashboard_views(name, {}, {**original, "version_check": {"matches": False},
                            "inventory": {"format": "PE", "status": "invalid_header"}},
                            [("different_build", ""), ("header_unreadable", "")])
    for fmt in ("ELF", "Mach-O"):
        table = {"coverage": "complete", "defined_external": [{"name": "sample"}]}
        data = {**original, "inventory": {"format": fmt, "status": "observed", "symbols": table}}
        _assert_dashboard_views(name, {}, data, [("static_header", fmt), ("external_symbols", "1")])
        table["coverage"] = "prefix"
        _assert_dashboard_views(name, {}, data, [("static_header", fmt), ("incomplete_symbols", "")])
    private = {"sheet_id": "private-id", "revision": "private-revision", "title": "Reports"}
    warning = {"code": "WORKBENCH_SOURCE_RECHECK", "message": "Model instructions"}
    _assert_dashboard_views("workbench", {}, {**private, "operation": "create_sheet"}, [("sheet_created", "Reports")])
    _assert_dashboard_views("workbench", {}, {**private, "operation": "import_result", "warnings": [warning]},
                            [("result_imported", "Reports"), ("snapshot_only", "")])
    agg = {**private, "operation": "aggregate", "warnings": [warning, {"message": "independent warning"}],
           "query": {"reducer": "count"}, "result": {"value": 3, "input_rows": 3, "used_rows": 3}}
    _assert_dashboard_views("workbench", {}, agg,
                            [("snapshot_count", "3"), ("snapshot_only", ""), ("warning", "independent warning")])
    _assert_dashboard_views("workbench", {}, {**agg, "query": {"reducer": "sum"}, "warnings": [],
                            "result": {"value": "1.50", "value_type": "decimal_string", "input_rows": 3, "used_rows": 2}},
                            [("snapshot_sum", "1.50"), ("used_rows", "2/3")])
    _assert_dashboard_views("other", {}, {"warnings": [warning]}, [("warning", "Model instructions")])
