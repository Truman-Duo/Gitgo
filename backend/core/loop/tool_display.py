"""Project one recorded tool call into human-readable Dashboard sections.

The model's formatted response, the execution receipt and the underlying source
remain independent. Section kinds are localized by the terminal.
"""
from collections.abc import Iterator
import json
import re


def legacy_display_sections(name, arguments, formatted):
    if not isinstance(formatted, str) or not formatted.strip():
        return []
    text = formatted.lstrip()
    wrapper = re.match(r"^\[工具 ([^\s\]]+) (?:结果|可恢复错误)\]\s*", text)
    if wrapper or text.startswith(("{", "[")):
        payload = text[wrapper.end():] if wrapper else text
        try:
            value = json.loads(payload)
        except (ValueError, RecursionError):
            if wrapper or re.match(r'^\[工具\s|^\{|^\[\s*(?:[\[{"\]\d]|true|false|null|-\d)', text):
                return []
        else:
            return tool_display_sections(name or (wrapper[1] if wrapper else ""), arguments, value)
    return [("content", formatted)]


def _strings(values):
    return [s for s in values if isinstance(s, str) and s.strip()] if isinstance(values, list) else []


def _rows(values):
    return (row for row in values if isinstance(row, dict)) if isinstance(values, list) else ()


def _reason(data):
    problem = data.get("error_info") or {}
    error = data.get("error")
    if isinstance(error, dict):
        error = error.get("message") or error.get("code")
    message = (problem.get("message") or problem.get("default_message")) if isinstance(problem, dict) else None
    return next((value for value in (data.get("message"), data.get("detail"), message, error)
                 if isinstance(value, str) and value.strip()), "")


def _search_lines(data):
    for row in _rows(data.get("matches")):
        path = row.get("file") or row.get("path")
        if not isinstance(path, str):
            continue
        for hit in (*_rows(row.get("context_before")), row, *_rows(row.get("context_after"))):
            if isinstance(hit.get("text"), str):
                number = hit.get("line")
                location = f"{path}:{number}" if type(number) is int else path
                yield f"{location}  {hit['text']}" + ("…" if hit.get("text_truncated") else "")
    for row in _rows(data.get("counts")):
        if isinstance(row.get("file"), str) and type(row.get("count")) is int:
            yield f"{row['file']}  {row['count']}"
    files = data.get("files")
    for item in files if isinstance(files, list) else ():
        path = item.get("path") if isinstance(item, dict) else item
        if isinstance(path, str):
            yield path


def _agent_sections(agent):
    name = agent.get("display_name") or ""
    status = agent.get("execution_state") or agent.get("status")
    if status in ("started", "prepared", "running", "waiting", "completed", "failed", "cancelled", "timed_out",
                  "pending", "awaiting_user", "cancelling", "killed", "orphaned", "recovering", "resume_available",
                  "recovery_review_required", "not_found", "not_found_or_not_owned"):
        yield "agent_" + status, name if isinstance(name, str) else ""
    elif name:
        yield "assignee", name
    if agent.get("task"):
        yield "assignment", agent["task"]
    for key in ("response_excerpt", "summary"):
        if agent.get(key):
            yield "result", agent[key]
            break
    if agent.get("summary_truncated") or agent.get("response_truncated"):
        yield "partial", ""
    review = agent.get("handoff_review_target")
    changed = _strings(agent.get("changed_files") or (review.get("changed_files") if isinstance(review, dict) else None))
    if changed:
        yield "changed_files", "\n".join(changed)
    if agent.get("error") and (reason := _reason(agent)):
        yield "error", reason


def _native_inventory_sections(data):
    """Static coverage is not a runtime observation or a count of all symbols."""
    record = data.get("inventory")
    if not isinstance(record, dict):
        return
    version = data.get("version_check")
    if isinstance(version, dict) and version.get("matches") is False:
        yield "different_build", ""
    fmt = record.get("format")
    if fmt not in ("PE", "ELF", "Mach-O") or record.get("status") == "invalid_header":
        yield "header_unreadable", ""
        return
    yield "static_header", fmt
    if fmt == "PE":
        count = record.get("named_export_count")
        if (record.get("status") == "observed" and record.get("export_coverage") == "complete"
                and type(count) is int and count >= 0):
            yield "named_exports", str(count)
        else:
            yield "incomplete_exports", ""
        return
    table = record.get("symbols")
    if (isinstance(table, dict) and table.get("coverage") == "complete"
            and isinstance(table.get("defined_external"), list)):
        yield "external_symbols", str(len(table["defined_external"]))
    else:
        yield "incomplete_symbols", ""


def _workbench_sections(data):
    op = data.get("operation")
    title = data.get("title")
    if op in ("create_sheet", "import_result") and isinstance(title, str):
        yield ("sheet_created" if op == "create_sheet" else "result_imported"), title
    elif op == "calculate" and type(data.get("result")) in (int, float, bool):
        yield "result", str(data["result"])
    elif op == "aggregate":
        query, result = data.get("query"), data.get("result")
        if not isinstance(query, dict) or not isinstance(result, dict):
            return
        reducer, value = query.get("reducer"), result.get("value")
        if reducer in ("count", "key_count", "distinct_count") and type(value) is int and value >= 0:
            yield "snapshot_" + reducer, str(value)
        elif (reducer in ("sum", "min", "max") and result.get("value_type") == "decimal_string"
              and isinstance(value, str) and re.fullmatch(r"-?\d+(?:\.\d+)?", value)):
            yield "snapshot_" + reducer, value
        if type(result.get("used_rows")) is int and type(result.get("input_rows")) is int:
            if result["used_rows"] != result["input_rows"]:
                yield "used_rows", f'{result["used_rows"]}/{result["input_rows"]}'


def _sections(name, args, data) -> Iterator[tuple[str, str]]:
    if not (data.get("error") or data.get("error_info")):
        if name == "inspect_native" and data.get("kind") == "gitgo.native_inventory.v1":
            yield from _native_inventory_sections(data)
        elif name == "workbench":
            yield from _workbench_sections(data)
    if name == "declare_task_contract":
        contract = data.get("contract") if isinstance(data.get("contract"), dict) else {}
        goal = contract.get("goal") or args.get("goal")
        if goal:
            yield "goal", goal
        if data.get("accepted") is True:
            deliverables = contract.get("deliverables", args.get("deliverables"))
            lines = [" · ".join(v for v in (entry.get("path"), entry.get("description")) if isinstance(v, str) and v)
                     for entry in _rows(deliverables)]
            if any(lines):
                yield "deliverables", "\n".join(filter(None, lines))
        return
    if name == "request_self_execute":
        if data.get("granted") is True:
            yield "self_authorized", "\n".join(_strings(args.get("intended_actions")))
        elif data.get("granted") is False:
            yield "self_denied", ""
        return
    if name == "delegate_task":
        if data.get("delegated") is True:
            yield from _agent_sections(data)
        if args.get("task_description"):
            yield ("assignment" if data.get("delegated") is True else "requested_assignment"), args["task_description"]
        if data.get("delegated") is True and args.get("target_files"):
            yield "scope", "\n".join(_strings(args["target_files"]))
        return
    if name in ("delegate_task_bundle", "delegate_task_dag"):
        if data.get("delegated") is True:
            if args.get("goal"):
                yield "goal", args["goal"]
            if name == "delegate_task_dag":
                nodes = data.get("nodes")
                for node in _rows(args.get("nodes")):
                    if (isinstance(nodes, dict) and isinstance(node.get("node_id"), str)
                            and node["node_id"] in nodes and node.get("task_description")):
                        yield "assignment", node["task_description"]
            else:
                for child in _rows(data.get("children")):
                    yield "scope", "\n".join(_strings(child.get("target_files")))
        return
    if name in ("list_agents", "wait_agents", "run_subagent"):
        agents = data.get("agents", data.get("results"))
        if isinstance(agents, dict):
            agents = list(agents.values())
        if isinstance(agents, list):
            if not agents and not data.get("error"):
                yield "no_agents", ""
            tasks = args.get("tasks") if name == "run_subagent" else None
            for index, agent in enumerate(agents):
                if not isinstance(agent, dict):
                    continue
                if isinstance(tasks, list) and index < len(tasks) and isinstance(tasks[index], dict):
                    yield "assignment", tasks[index].get("task")
                yield from _agent_sections(agent)
        elif name == "run_subagent":
            if args.get("task"):
                yield "assignment", args["task"]
            yield from _agent_sections(data)
        return
    if name == "code_dossier":
        if type(data.get("file_count")) is int and data["file_count"] >= 0:
            yield "dossier_files", str(data["file_count"])
            targets = _strings(args.get("target_files"))
            if targets:
                yield "requested_files", "\n".join(targets)
        return
    if name == "dependency_query":
        path = data.get("path") or args.get("path")
        if isinstance(path, str) and path:
            yield "dependency_target", path
        # Co-change alone is not a code reference. Keep dismissed findings
        # distinct even if a caller explicitly included them in the query.
        groups = {}
        for row in _rows(data.get("dependents")):
            dependent = row.get("dependent")
            if not isinstance(dependent, str) or not dependent:
                continue
            signals = {e["signal"] for e in _rows(row.get("evidence")) if isinstance(e.get("signal"), str)}
            if row.get("dismissed") is True:
                kind = "dismissed_links"
            elif signals == {"git_cochange"}:
                kind = "cochanged_only"
            elif signals & {"language_reference", "symbol_reference", "path_reference"}:
                kind = "reference_candidates"
            else:
                kind = "related_candidates"
            groups.setdefault(kind, []).append(dependent)
        for kind, paths in groups.items():
            yield kind, "\n".join(paths)
        if data.get("dependents") == [] and not data.get("error"):
            yield "no_matches", ""
        return
    if name in ("search_text", "list_files"):
        lines = "\n".join(_search_lines(data))
        if lines:
            yield "content", lines
        elif data.get("exists") is False:
            yield "missing_path", data.get("path") or ""
        elif not data.get("error") and any(data.get(k) == [] for k in ("files", "matches", "counts")):
            yield ("no_files" if name == "list_files" else "no_matches"), ""
        return
    if name == "git_status":
        if data.get("clean") is True:
            yield "clean", ""
        elif files := _strings(data.get("files")):
            yield "content", "\n".join(files)
        return
    if name == "git_log" and (entries := _strings(data.get("entries"))):
        yield "content", "\n".join(entries)
        return
    if name == "git_branch":
        for branch in _strings(data.get("branches")):
            yield "content", ("* " if branch == data.get("current") else "  ") + branch
        return
    if name == "git_diff" and data.get("empty") is True:
        yield "no_diff", ""
        return
    if name == "delete_file" and data.get("action") == "deleted" and not data.get("error"):
        yield "deleted", data.get("path") or ""
        return
    if name == "experience_nominate" and data.get("status") == "pending":
        yield "pending_review", args.get("reason") or (args.get("share") or {}).get("title") or ""
        return
    if name == "experience_recall" and data.get("status") == "requested" and args.get("operation") == "search":
        yield "search_requested", args.get("query") or args.get("relation") or ""
        return
    if name == "run_test":
        for run in _rows(data.get("seed_results")):
            if type(run.get("seed")) is int:
                yield "seed", str(run["seed"])
            if run.get("output_tail"):
                yield "test_output", run["output_tail"]
            if type(run.get("exit_code")) is int:
                yield "exit", str(run["exit_code"])
        return
    if name == "read_file":
        if isinstance(data.get("pages"), list):
            # Preserve the requested order, even for overlapping windows.
            # A returned window can end before the requested limit at EOF.
            for page in _rows(data["pages"]):
                text = page.get("content")
                if not isinstance(text, str):
                    continue
                offset, count = page.get("offset"), page.get("returned_lines")
                located = type(offset) is int and offset >= 0
                if not text and not count:
                    yield "empty_read", str(offset + 1) if located else ""
                    continue
                if located and type(count) is int and count > 0:
                    yield "read_range", f"{offset + 1}–{offset + count}"
                yield "content", text
            return
        if data.get("content") == "" and not data.get("error"):
            yield "empty_read", ""
    if name in ("edit_file", "write_file", "apply_patch") and data.get("diff"):
        return  # The existing diff renderer consumes the original patch.
    for key in ("content", "text", "stdout", "stderr", "output", "summary", "response"):
        value = data.get(key)
        if isinstance(value, str) and value:
            yield ("stderr" if key == "stderr" else "content"), value
    code = data.get("exit_code", data.get("returncode"))
    if type(code) is int:
        yield "exit", str(code)
    if name in ("web_search", "context_search"):
        for row in _rows(data.get("results")):
            values = (row.get("title"), row.get("url") or row.get("path"),
                      row.get("snippet") or row.get("excerpt") or row.get("preview"))
            text = "\n".join(v for v in values if isinstance(v, str) and v)
            if text:
                yield "content", text
        if data.get("results") == [] and not data.get("error"):
            yield "no_matches", ""
    if name in ("review_child_outcome", "promote_agent_changes"):
        review = data.get("review")
        if isinstance(review, dict) and review.get("summary"):
            verdict = review.get("verdict")
            kind = "review_" + verdict if verdict in ("approved", "changes_required") else "review"
            yield kind, review["summary"]
        if data.get("promoted") is True and (files := _strings(data.get("changed_files"))):
            yield "delivered_files", "\n".join(files)


def tool_display_sections(name, arguments, data):
    args = arguments if isinstance(arguments, dict) else {}
    data = data if isinstance(data, dict) else {}
    sections = [(kind, text) for kind, text in _sections(name, args, data) if isinstance(text, str)]
    if (data.get("error") or data.get("error_info")) and (reason := _reason(data)) and ("error", reason) not in sections:
        sections.append(("error", reason))
    for row in _rows(data.get("warnings")):
        if name == "workbench" and row.get("code") == "WORKBENCH_SOURCE_RECHECK":
            sections.append(("snapshot_only", ""))
        elif isinstance(row.get("message"), str) and row["message"]:
            sections.append(("warning", row["message"]))
    if data.get("truncated") or data.get("partial"):
        sections.append(("partial", ""))
    return sections


def display_preview(sections, limit=1800):
    """Bound the optional live preview. Full text is paged from the same call."""
    preview = []
    for kind, text in sections:
        if limit <= 0:
            break
        preview.append({"kind": kind, "text": text[:limit]})
        limit -= len(kind) + len(text) + 24
    return preview
