from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.core.application.experience_recall import queue_request, requested_materials
from backend.core.llm_config import LLMConfigManager
from backend.core.loop.provider_context import ContextSections
from backend.core.loop.provider_route_runtime import ProviderRouteRuntime
from backend.core.storage import get_storage
from backend.core.storage.models import ExperienceError
from tests.test_experience_files import _file
from tests.test_experience_recall import _answer, _process, _provider
from tests.test_experience_transfers import assert_error, call_as, projects


def test_domain_folders_and_order(projects):
    app, scopes, root = projects
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    domains = call("domains.list")
    assert [d["domain_id"] for d in domains["items"]] == ["instance", "abstract"]
    local, shared = (Path(d["root"]) for d in domains["items"])
    assert local == root / "A" / ".gitgo" / "memory" / "instance"
    assert shared.is_relative_to(root / "state")
    assert call("files.list", domain_id="instance")["files"] == []
    for base, text in ((local, "Only A"), (shared, "User material")):
        _file(base, "notes.md", text)
    _file(local, "MEMORY.md", "[Finish](<topics/晚 到.md>)\n[Start](topics/alpha.md)\n")
    _file(local, "topics/晚 到.md", "First linked note")
    _file(local, "topics/alpha.md", "Second linked note")
    _file(local, "capture.txt", "outside the Markdown format")
    listing = call("files.list", domain_id="instance")
    assert [r["path"] for r in listing["files"]] == ["MEMORY.md", "topics/晚 到.md", "topics/alpha.md", "notes.md"]
    assert call_as(app, scopes, "B", "files.list", domain_id="instance")["files"] == []
    other = call_as(app, scopes, "B", "files.open", domain_id="abstract", path="notes.md")
    assert other["text"] == "User material"
    assert other["file_id"] != call("files.open", domain_id="abstract", path="notes.md")["file_id"]
    assert_error("EXPERIENCE_FILE_PATH_INVALID", lambda: call("files.open", domain_id="abstract", path="../notes.md"))
    assert_error("EXPERIENCE_FILE_PATH_INVALID", lambda: call("files.open", domain_id="instance", path="capture.txt"))
    ext = root / "outside" / "memories"
    _file(ext, "MEMORY.md", "external")
    for name, order in (("codex", 20), ("claude", 10)):
        rev = call("domains.list")["revision"]
        call("domains.register", domain_id=name, root=str(ext), order=order, expected_revision=rev)
    assert [d["domain_id"] for d in call("domains.list")["items"]] == ["instance", "claude", "codex", "abstract"]
    assert_error("EXPERIENCE_DOMAIN_NOT_FOUND", lambda: call_as(app, scopes, "B", "files.open", domain_id="claude", path="MEMORY.md"))
    assert_error("EXPERIENCE_DOMAIN_CHANGED", lambda: call("domains.revoke", domain_id="claude", expected_revision=None))


def test_exact_domain_egress_change_and_retry(projects):
    app, scopes, root = projects
    route = _provider("remote")
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    external = root / "external-source"
    _file(external, "MEMORY.md", "[Output review](<notes/decision rules.md>)\n[Private](private.md)")
    path = "notes/decision rules.md"
    topic = _file(external, path, "PUBLIC PROOF V1")
    _file(external, "private.md", "UNAPPROVED_PRIVATE_BODY")
    def register(rev):
        return call("domains.register", domain_id="work-notes", root=str(external), expected_revision=rev)
    def authorize(document, allow=True):
        ref = {k: document[k] for k in ("domain_id", "path", "file_id", "version")}
        return call("domains.egress", **ref, **route, allow=allow, expected_revision=call("domains.list")["revision"])
    register(None)
    index = call("files.open", domain_id="work-notes", path="MEMORY.md")
    doc = call("files.open", domain_id="work-notes", path=path)
    proc = _process(get_storage(root / "A"))
    proc.runtime_preferences["effective_provider_id"] = route["provider_id"]
    assert _answer(proc, route, {"operation": "search", "scope": "files"})["status"] == "unavailable"
    authorize(index)
    matches = _answer(proc, route, {"operation": "search", "scope": "files"})["value"]["items"]
    assert [m["path"] for m in matches] == ["MEMORY.md"]
    hints = ["Prerequisites", "Recovery and reversal"]
    mixed = _answer(proc, route, {"operation": "search", "scope": "all", "query": "output review", "topics": hints})
    assert [(r["path"], r["match_basis"]) for r in mixed["value"]["items"]] == [("MEMORY.md", ["text"])]
    topic_only = _answer(proc, route, {"operation": "search", "scope": "all", "topics": hints})
    assert topic_only["value"]["items"] == []
    opened = _answer(proc, route, matches[0]["open_arguments"])["value"]
    assert opened["text"] == index["text"] and opened["topic_leads"] == []
    authorize(doc)
    opened = _answer(proc, route, matches[0]["open_arguments"])["value"]
    target = opened["topic_leads"][0]["open_arguments"]
    result = _answer(proc, route, target)
    assert result["value"]["text"] == "PUBLIC PROOF V1"
    assert _answer(proc, route, {**target, "operation": "source"}) == result
    assert "UNAPPROVED_PRIVATE_BODY" not in str(requested_materials(proc, route["provider_id"]))
    runtime = ProviderRouteRuntime(proc, proc.session, None, "", None, None)
    runtime.envelope = ContextSections("", {}, scope="task")
    assert "PUBLIC PROOF V1" in str(runtime.request_envelope(root / "A").transient)
    provider = LLMConfigManager.load()["providers"][0]
    client = SimpleNamespace(provider_id=provider["id"], _base=provider["base_url"].rstrip("/"), _model=provider["model_id"])
    runtime.verify_recall_input(client)
    topic.write_text("PRIVATE V2 pending user review", encoding="utf-8")
    with pytest.raises(ExperienceError, match="authorization changed"):
        runtime.verify_recall_input(client)
    assert_error("EXPERIENCE_FILE_VERSION_CHANGED", lambda: call("files.open", domain_id="work-notes", path=path, version=doc["version"]))
    deliveries = str(requested_materials(proc, route["provider_id"]))
    assert "PUBLIC PROOF V1" not in deliveries and "PRIVATE V2 pending" not in deliveries
    replacement = call("files.open", domain_id="work-notes", path=path)
    authorize(replacement)
    assert _answer(proc, route, {**target, "version": replacement["version"]})["value"]["text"].startswith("PRIVATE V2")
    authorize(replacement, allow=False)
    assert call("files.open", domain_id="work-notes", path=path)["version"] == replacement["version"]
    assert "PRIVATE V2 pending" not in str(requested_materials(proc, route["provider_id"]))
    assert _answer(proc, route, {**target, "operation": "source", "version": replacement["version"]})["status"] == "unavailable"
    rev = call("domains.list")["revision"]
    call("domains.revoke", domain_id="work-notes", expected_revision=rev)
    assert_error("EXPERIENCE_DOMAIN_NOT_FOUND", lambda: call("files.open", domain_id="work-notes", path="MEMORY.md"))
    assert "decision rules.md" not in str(requested_materials(proc, route["provider_id"]))
    register(call("domains.list")["revision"])
    assert call("files.open", domain_id="work-notes", path=path)["file_id"] != doc["file_id"]
    assert _answer(proc, route, target)["status"] == "unavailable"
    assert_error("EXPERIENCE_DOMAIN_CHANGED", lambda: authorize(replacement))


def test_replaced_directory_and_unbound_provider_cannot_reuse_approval(projects):
    app, scopes, root = projects
    route = _provider("remote")
    ext = root / "origin"
    _file(ext, "MEMORY.md", "Original")
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    made = call("domains.register", domain_id="archive", root=str(ext), expected_revision=None)
    item = call("files.open", domain_id="archive", path="MEMORY.md")
    grant = {k: item[k] for k in ("domain_id", "file_id", "path", "version")}
    call("domains.egress", **grant, **route, expected_revision=made["revision"], allow=True)
    proc = _process(get_storage(root / "A"))
    args = {"operation": "open", "file_id": item["file_id"], "version": item["version"]}
    assert _answer(proc, route, args)["value"]["text"] == "Original"
    config = LLMConfigManager.load()
    config["providers"][0]["model_id"] = "changed-model"
    LLMConfigManager.save(config)
    assert _answer(proc, route, args)["status"] == "unavailable"
    ext.rename(root / "moved-origin")
    _file(ext, "MEMORY.md", "Original")
    assert_error("EXPERIENCE_DOMAIN_CHANGED", lambda: call("files.open", domain_id="archive", path="MEMORY.md"))


def test_existing_domain_reports_unavailable_when_native_reader_is_missing(projects, monkeypatch):
    from backend.core.knowledge import experience_domains
    app, scopes, _ = projects
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    folder = Path(call("domains.list")["items"][0]["root"])
    folder.mkdir(parents=True)
    def missing_reader(path):
        raise FileNotFoundError("native reader library")
    monkeypatch.setattr(experience_domains, "ReadRoot", missing_reader)
    assert_error("EXPERIENCE_DOMAIN_UNAVAILABLE", lambda: call("files.list", domain_id="instance"))
    folder.rmdir()
    assert call("files.list", domain_id="instance")["coverage"]["state"] == "absent"


def test_long_memory_index_order_model_paging_and_project_capture(projects):
    app, scopes, root = projects
    route = _provider("remote")
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    locations = call("domains.list")["items"]
    local = Path(locations[0]["root"])
    outside = root / "outside"
    index = "[Last alphabetically](z.md)\n" + "说明" * 18000
    names = ["MEMORY.md", "z.md", *[f"entry-{n}.md" for n in range(7)]]
    for name in names:
        _file(local, name, index if name == "MEMORY.md" else name)
        doc = call("files.open", domain_id="instance", path=name)
        call("domains.egress", **{k: doc[k] for k in ("domain_id", "file_id", "path", "version")}, **route,
             expected_revision=call("domains.list")["revision"], allow=True)
    proc = _process(get_storage(root / "A"))
    first = _answer(proc, route, {"operation": "search", "scope": "files"})["value"]
    second = _answer(proc, route, first["next_page"])["value"]
    assert len(first["items"]) == 6 and not second.get("next_page")
    assert [r["path"] for r in first["items"] + second["items"]] == names
    ref = first["items"][0]["open_arguments"]
    page = _answer(proc, route, ref)["value"]
    assert len(page["text"]) == 4000 and page["topic_leads"][0]["path"] == "z.md"
    more = _answer(proc, route, page["next_page"])["value"]
    original = (local / "MEMORY.md").read_bytes().decode("utf-8")
    assert more["offset"] == 4000 and page["text"] + more["text"] == original[:8000]
    _file(outside, "MEMORY.md", index)
    stamp = call("domains.list")["revision"]
    call("domains.register", domain_id="codex", root=str(outside), expected_revision=stamp)
    saved = [call("files.capture", domain_id=d, path="MEMORY.md", version=ref["version"], reason="Retain this index")
             for d in ("instance", "codex")]
    assert saved[0]["case_id"] != saved[1]["case_id"]
    assert saved[1]["source"]["kind"] == "domain_file"
    call("domains.revoke", domain_id="codex", expected_revision=call("domains.list")["revision"])
    assert app.invoke("experience.open", {"project": "A", "case_id": saved[1]["case_id"]})["version"] == saved[1]["version"]
    assert call_as(app, scopes, "B", "domains.list")["model_grants"] == []


def test_workspace_tools_keep_managed_memory_on_approved_path(projects, monkeypatch):
    from backend.core.knowledge import experience_intake
    from backend.core.tools import workspace_search, workspace_tools
    app, scopes, root = projects
    ws = root / "A"
    folders = call_as(app, scopes, "A", "domains.list")["items"]
    local, user = [Path(row["root"]) for row in folders]
    for directory in (local, user):
        _file(directory, "sealed.md", "isolated-needle")
        _file(directory.parent, "visible.md", "isolated-needle")
    args = {"_workspace": str(ws), "_allowed_roots": [str(user.parent)],
            "literal": True, "include_hidden": True, "respect_ignore": False}
    for rg in (workspace_search.resolve_ripgrep(), None):
        monkeypatch.setattr(workspace_search, "resolve_ripgrep", lambda: rg)
        monkeypatch.setattr(experience_intake, "resolve_ripgrep", lambda: rg)
        for domain in ("instance", "abstract"):
            listing = call_as(app, scopes, "A", "files.list", domain_id=domain)
            assert [row["path"] for row in listing["files"]] == ["sealed.md"]
        for directory in (local, user):
            request = {**args, "path": str(directory / "sealed.md")}
            assert workspace_tools.read_file(request)["error"] == "READ_ACCESS_DENIED"
            assert workspace_tools.search_text({**request, "pattern": "isolated-needle"})["error"] == "READ_ACCESS_DENIED"
            listing = workspace_tools.list_files({**args, "path": str(directory.parent)})
            assert "visible.md" in str(listing["files"]) and "sealed.md" not in str(listing["files"])
            hits = workspace_tools.search_text({**args, "path": str(directory.parent), "pattern": "isolated-needle"})
            assert len(hits["matches"]) == 1 and hits["matches"][0]["file"].endswith("visible.md")


def test_reviewed_domain_snapshot_can_supply_a_shared_method(projects):
    from tests.test_experience_use import _case, _publish, _save, _select, _tool_result
    app, scopes, root = projects
    outside = root / "source-material"
    note = _file(outside, "ledger.md", "Only use the handed-back row after both signatures are present.")
    def owner(op, **args):
        return call_as(app, scopes, "A", op, **args)
    owner("domains.register", domain_id="ledger", root=str(outside), expected_revision=None)
    source = owner("files.open", domain_id="ledger", path="ledger.md")
    case = owner("files.capture", domain_id="ledger", path="ledger.md", version=source["version"],
                 reason="The handback used two independent signatures.")
    assert owner("domains.list")["model_grants"] == []
    note.write_text("Current local file is different.", encoding="utf-8")
    owner("domains.revoke", domain_id="ledger", expected_revision=owner("domains.list")["revision"])
    a_source = {"seq": 1, "source": 1}
    a_share = _publish(app, scopes, "A", "B", "reviewed-ledger", case, originals=[a_source])
    assert call_as(app, scopes, "B", "shared.source", **a_share, **a_source)["text"] == source["text"]
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "C", "shared.open", **a_share))
    seq = _tool_result(root, "B", "check-in")
    pending = _select(app, scopes, "B", "check-in", {**a_share, "original": a_source})
    origin = pending["candidate"]["sources"][0]["id"]
    adapted = {"id": "two-checks", "kind": "judgment", "text": "Ask for two independent confirmations at handover.",
               "inspiration": [origin]}
    b = _save(app, scopes, "B", pending, seq, [adapted])["case"]
    assert call_as(app, scopes, "B", "use.read", **_case(b))["claims"][0]["text"] == adapted["text"]
    b_share = _publish(app, scopes, "B", "C", "handover-method", b, claim_ids=[adapted["id"]])
    view = call_as(app, scopes, "C", "shared.open", **b_share)
    assert view["claims"][0]["text"] == adapted["text"] and source["text"] not in str(view)
    owner("share.revoke", **a_share)
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "B", "shared.source", **a_share, **a_source))
    assert call_as(app, scopes, "C", "shared.open", **b_share)["claims"][0]["has_inspiration"]


def test_on_device_agent_uses_registered_files_without_a_remote_grant(projects):
    app, scopes, root = projects
    local_route = _provider("local")
    outside = root / "registered-memory"
    _file(outside, "MEMORY.md", "[Handoff](handover.md)")
    topic = _file(outside, "handover.md", "On-device version one")
    def call(op, **args):
        return call_as(app, scopes, "A", op, **args)
    call("domains.register", domain_id="codex", root=str(outside), expected_revision=None)
    proc = _process(get_storage(root / "A"))
    hits = _answer(proc, local_route, {"operation": "search", "scope": "files"})["value"]["items"]
    assert [r["path"] for r in hits] == ["MEMORY.md", "handover.md"]
    index = _answer(proc, local_route, hits[0]["open_arguments"])["value"]
    first = index["topic_leads"][0]["open_arguments"]
    assert _answer(proc, local_route, first)["value"]["text"] == "On-device version one"
    assert call("domains.list")["model_grants"] == []
    topic.write_text("Updated local version", encoding="utf-8")
    assert _answer(proc, local_route, first)["status"] == "unavailable"
    index = _answer(proc, local_route, hits[0]["open_arguments"])["value"]
    new = index["topic_leads"][0]["open_arguments"]
    assert _answer(proc, local_route, new)["value"]["text"] == "Updated local version"
    remote = _provider("remote")  # same id and loopback URL, different route classification
    assert _answer(proc, remote, new)["status"] == "unavailable"
    assert "Updated local version" not in str(requested_materials(proc, remote["provider_id"]))
    local_route = _provider("local")
    other = _process(get_storage(root / "B"))
    assert _answer(other, local_route, new)["status"] == "unavailable"
    call("domains.revoke", domain_id="codex", expected_revision=call("domains.list")["revision"])
    assert _answer(proc, local_route, new)["status"] == "unavailable"
