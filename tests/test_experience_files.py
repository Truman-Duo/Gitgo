from types import SimpleNamespace

import pytest

from backend.core.knowledge.experience_bindings import model_materials
from backend.core.llm_config import LLMConfigManager
from backend.core.loop.experience_delivery import run_delivery_check
from backend.core.loop.provider_context import ContextSections
from backend.core.loop.session import AgentSession
from backend.core.storage import get_storage
from backend.core.storage.models import ExperienceError
from tests.test_experience_transfers import assert_error, call_as, projects


def _file(root, path, text):
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding="utf-8")
    return file


def test_scoped_conventions_topic_versions_and_historical_file_case(projects):
    app, scopes, root = projects
    workspace = root / "A"
    _file(workspace, "AGENTS.md", "Root guidance")
    guide = _file(workspace, "reports/CLAUDE.md", "Report guidance VERSION ONE")
    _file(workspace, "unrelated/AGENTS.md", "Sibling instructions")
    _file(workspace, "reports/.claude/memory/MEMORY.md", """[A topic](figures.md#facts)
[Outside](../../../../outside.md) [External](https://example.org/secret.md)
""")
    _file(workspace, "reports/.claude/memory/figures.md", "Detailed example")
    request = {"directory": "reports"}
    catalog = call_as(app, scopes, "A", "files.list", **request)["files"]
    assert [item["path"] for item in catalog] == [
        "reports/CLAUDE.md", "reports/.claude/memory/MEMORY.md", "AGENTS.md",
    ]
    assert catalog[1]["topics"] == ["reports/.claude/memory/figures.md"]
    topic = call_as(app, scopes, "A", "files.open", path=catalog[1]["topics"][0], **request)
    assert topic["kind"] == "memory_topic" and topic["text"] == "Detailed example"
    assert_error("EXPERIENCE_FILE_NOT_FOUND", lambda: call_as(
        app, scopes, "A", "files.open", path="unrelated/AGENTS.md", **request,
    ))
    assert_error("EXPERIENCE_FILE_PATH_INVALID", lambda: call_as(
        app, scopes, "A", "files.open", path="../B/AGENTS.md", **request,
    ))
    selection = {key: catalog[0][key] for key in ("path", "version")}
    case = call_as(app, scopes, "A", "files.capture", reason="Retain one guideline version", **selection, **request)
    assert call_as(app, scopes, "A", "files.capture", reason="Retry", **selection, **request) == case
    assert case["source"]["document"]["version"] == selection["version"]
    assert app.invoke("experience.open", {"project": "A", "case_id": case["case_id"]})["source"] == case["source"]
    guide.write_text("Report guidance VERSION TWO", encoding="utf-8")
    assert_error("EXPERIENCE_FILE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "files.open", **selection, **request,
    ))
    assert call_as(app, scopes, "A", "files.open", path=selection["path"], **request)["version"] != selection["version"]
    draft = call_as(app, scopes, "A", "share.prepare", request_id="historical-guide", case_id=case["case_id"],
                    case_version=case["version"], title="Earlier report guidance", originals=[{"seq": 1, "source": 1}],
                    audience=[{"project": "B", "project_id": scopes["B"]["expected_project_id"], "access": "original"}])
    share = call_as(app, scopes, "A", "pending.resolve", pending_id=draft["pending_id"],
                    version=draft["version"], action="accept")["share"]
    reference = {key: share[key] for key in ("share_id", "version")}
    older = call_as(app, scopes, "B", "shared.source", seq=1, source=1, **reference)
    assert older["text"] == "Report guidance VERSION ONE"
    assert call_as(app, scopes, "B", "files.list")["files"] == []
    assert call_as(app, scopes, "A", "replay", case_id=case["case_id"], version=case["version"])["actions"] == []


def test_memory_topic_links_keep_spaces_and_the_selected_file_version(projects):
    app, scopes, root = projects
    workspace = root / "A"
    _file(workspace, "MEMORY.md", '[Report](<Release.md notes.md#checks> "handoff")\n'
          '[Same](Release.md%20notes.md#other) [Remote](<https://example.org/Secret notes.md>)')
    _file(workspace, "Release.md", "Different file")
    topic = _file(workspace, "Release.md notes.md", "Approved project topic")
    index, = call_as(app, scopes, "A", "files.list", directory=".")["files"]
    assert index["topics"] == ["Release.md notes.md"]
    read = call_as(app, scopes, "A", "files.open", directory=".", path=index["topics"][0])
    assert read["text"] == "Approved project topic"
    assert_error("EXPERIENCE_FILE_NOT_FOUND", lambda: call_as(
        app, scopes, "A", "files.open", directory=".", path="Release.md"))
    topic.write_text("Updated topic", encoding="utf-8")
    assert_error("EXPERIENCE_FILE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "files.open", directory=".", path=read["path"], version=read["version"]))


def test_binding_is_project_version_route_and_task_scoped(projects):
    app, scopes, root = projects
    workspace = root / "A"
    guide = _file(workspace, "reports/AGENTS.md", "Scope A, current revision")
    sample = _file(workspace, "reference/style.md", "Sample body")
    _file(workspace, "tests/test_format.py", "def test_format(): pass\n")
    provider = {"id": "local", "name": "Local", "base_url": "http://127.0.0.1:1",
                "auth_mode": "none", "model_id": "model"}
    LLMConfigManager.save({"active_provider": provider["id"], "providers": [provider]})
    args = {"binding_id": "report", "target_path": "reports/final.md", "sample_path": "reference/style.md",
            "check": {"test_id": "project:format", "target": "tests/test_format.py::test_format"}}
    registered = call_as(app, scopes, "A", "binding.register", **args)
    assert call_as(app, scopes, "A", "binding.list")["items"] == [registered]
    select = {key: registered[key] for key in ("binding_id", "version")}
    state = app.experience.bind_task("A", scopes["A"]["expected_project_id"], select, "task-a")
    process = SimpleNamespace(runtime_preferences={"experience_binding": state},
                              active_task_id="task-a", session=AgentSession(), bound_storage=get_storage(workspace))
    materials = model_materials(process, workspace, provider_id="local")
    assert [item["text"] for item in materials["guidance"]] == ["Scope A, current revision"]
    assert materials["sample"]["text"] == "Sample body"
    process.session.host_ledger.append({"event": "experience_delivery_check_started", "binding": {"task_id": "task-a"}})
    assert model_materials(process, workspace, provider_id="local")["sample"] is None
    process.active_task_id = "other"
    assert model_materials(process, workspace, provider_id="elsewhere") is None
    process.active_task_id = "task-a"
    guide.write_text("Updated scoped guidance", encoding="utf-8")
    assert_error("EXPERIENCE_FILE_VERSION_CHANGED", lambda: app.invoke("experience.files.open", {
        **scopes["A"], "directory": "reports", "path": "reports/AGENTS.md", "version": state["guidance"][0]["version"],
    }))
    assert app.experience.bind_task("A", scopes["A"]["expected_project_id"], select, "new-task")["guidance"] != state["guidance"]
    sample.write_text("New sample", encoding="utf-8")
    assert_error("EXPERIENCE_BINDING_VERSION_CHANGED", lambda: call_as(app, scopes, "A", "binding.register", **args))
    replacement = call_as(app, scopes, "A", "binding.register", expected_version=registered["version"], **args)
    assert replacement["version"] != registered["version"]


def test_transient_materials_are_absent_from_the_history_and_context_cache():
    session = AgentSession()
    session.append_user("Prepare an answer")
    context = ContextSections("", {"runtime.example": "visible"}, scope="task",
                              transient=({"role": "user", "content": "EPHEMERAL_SAMPLE"},))
    assert session.to_provider_messages(dynamic_envelope=context)[-1]["content"] == "EPHEMERAL_SAMPLE"
    assert "EPHEMERAL_SAMPLE" not in str(session.messages)
    assert "EPHEMERAL_SAMPLE" not in str(session.provider_context_cache)
    assert "EPHEMERAL_SAMPLE" not in str(session.to_provider_messages(
        dynamic_envelope=ContextSections("", context.sections, scope="task")))


def test_uncertain_delivery_check_cannot_launch_again(projects):
    app, scopes, root = projects
    source = root / "A"
    _file(source, "tests/test_report.py", "def test_report(): pass\n")
    bound = call_as(app, scopes, "A", "binding.register", binding_id="report", target_path="report.md",
                    check={"test_id": "report:good", "target": "tests/test_report.py"})
    selection = {key: bound[key] for key in ("binding_id", "version")}
    state = app.experience.bind_task("A", scopes["A"]["expected_project_id"], selection, "report-task")
    process = SimpleNamespace(runtime_preferences={"experience_binding": state}, active_task_id="report-task",
                              session=AgentSession(), bound_storage=get_storage(source), tool_receipts=[])
    process.session.host_ledger.append({"event": "experience_delivery_check_started",
                                        "binding": {**selection, "task_id": state["task_id"]}})

    def unexpected(*args, **kwargs):
        pytest.fail("an uncertain bound check must not admit a second invocation")

    class NoToolLookup(dict):
        get = unexpected

    with pytest.raises(ExperienceError) as blocked:
        run_delivery_check(SimpleNamespace(process=process), NoToolLookup(), unexpected, unexpected)
    assert blocked.value.code == "EXPERIENCE_CHECK_OUTCOME_UNKNOWN"
