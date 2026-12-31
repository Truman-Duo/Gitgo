"""Startup keeps optional tools off the path to a usable conversation."""
from pathlib import Path
import subprocess
import sys

import pytest

from backend.core import terminal_launcher as terminals
from backend.core.application import ApplicationServices, OperationError
from backend.core.config import ConfigManager


def test_daemon_registers_publish_tools_without_loading_remote_clients():
    # A fresh process avoids test collection imports hiding eager dependencies.
    check = """
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
before = set(sys.modules)
from backend.core.tools.publish_service import build_publish_tools
tools = build_publish_tools(SimpleNamespace(name="test", workspace_path=sys.argv[1]))
assert tools["publish_diff"].read_only
assert tools["publish_release"].approval_per_invocation
assert "publish_release_run" not in tools
assert not ({"backend.core.publish.service", "backend.remote.github", "httpx"} & (set(sys.modules) - before))
"""
    subprocess.run([sys.executable, "-B", "-c", check, str(Path(__file__).resolve().parents[1])], check=True)


@pytest.mark.parametrize("launcher,attached,configured", [
    ({"terminal": "current"}, False, True),
    ({"terminal": "git_bash", "configured": True}, True, True),
    ({"terminal": "auto"}, False, False),
    ({"terminal": "git_bash", "configured": False}, False, False),
])
def test_staying_or_first_run_does_not_probe_other_terminals(monkeypatch, launcher, attached, configured):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(terminals, "terminal_inventory", lambda *_: pytest.fail("unexpected executable discovery"))
    result = terminals.startup_terminal_inventory(launcher, attached=attached)
    assert result["discovery"] == "deferred"
    assert result["selected"] == launcher["terminal"]
    assert result["configured"] is configured
    assert result["effective"]["id"] == "current"
    assert all(not option.get("identity") and not option["command"] for option in result["options"])


@pytest.mark.parametrize("terminal", ["auto", "git_bash", "windows_terminal", "custom", "missing"])
def test_new_configured_launch_keeps_full_verification(monkeypatch, terminal):
    monkeypatch.setattr(sys, "platform", "win32")
    launcher = {"terminal": terminal, "configured": True}
    calls = []
    expected = {"effective": {"id": "current"}, "warnings": ["unverified fixture rejected"]}
    monkeypatch.setattr(terminals, "terminal_inventory", lambda value: calls.append(value) or expected)
    assert terminals.startup_terminal_inventory(launcher) is expected
    assert calls == [launcher]


@pytest.mark.parametrize("platform", ["linux", "darwin"])
def test_other_platform_startup_retains_existing_discovery(monkeypatch, platform):
    monkeypatch.setattr(sys, "platform", platform)
    expected = object()
    monkeypatch.setattr(terminals, "terminal_inventory", lambda _: expected)
    assert terminals.startup_terminal_inventory({"terminal": "current"}, attached=True) is expected


def test_application_default_catalog_and_startup_use_distinct_read_paths(monkeypatch):
    from backend.core import terminal_metrics
    launcher = {"terminal": "current"}
    monkeypatch.setattr(ConfigManager, "load", lambda: type("Configuration", (), {"launcher": launcher})())
    monkeypatch.setattr(terminals, "terminal_inventory", lambda value: {"source": "full", "launcher": value})
    monkeypatch.setattr(terminals, "startup_terminal_inventory", lambda value, attached: {"source": "startup", "attached": attached})
    metrics = {"kind": "windows_console", "codepoint_widths": {"183": 2}}
    monkeypatch.setattr(terminal_metrics, "console_display_metrics", lambda: metrics)
    services = ApplicationServices.__new__(ApplicationServices)
    assert services.config_terminals() == {"source": "full", "launcher": launcher, "display_metrics": metrics}
    assert services.config_terminals(startup=True, attached=True) == {"source": "startup", "attached": True, "display_metrics": metrics}
    with pytest.raises(OperationError):
        services.config_terminals(startup="true")


def test_windows_terminal_does_not_use_classic_console_metrics(monkeypatch):
    from backend.core.terminal_metrics import console_display_metrics

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("WT_SESSION", "dashboard-test")
    assert console_display_metrics() is None
