"""Actual Mac programs and frozen public launchers in disposable installations."""
import json
import os
import subprocess
import sys
from contextlib import contextmanager, nullcontext

import pytest

from backend.core.update import handoff, deferred
from backend.core.update.health import frozen_health_check
from backend.core.update.tree import tree_digest
from tests.test_update_manifest import signing
from tests.test_update_transaction import Crash
from tests.test_update_two_frozen_versions import actual_lab, version_panel, ProfileRoundTrip

pytestmark = pytest.mark.skipif(sys.platform != "darwin" or not os.environ.get("GITGO_UPDATE_PREVIOUS_STAGE")
    or not os.environ.get("GITGO_UPDATE_CANDIDATE_STAGE"), reason="Requires two fresh actual macOS bundles")


def request(store, selected):
    return {"schema_version": 1, "installation_id": store.registration["installation_id"],
        "nonce": "a" * 32, "current": store._ledger()["current"], "channel": "preview", "candidate_id": selected}


def test_actual_quiescent_mac_upgrade_and_retained_rollback(actual_lab):
    store, prepare, boot, before, old, new, env = actual_lab
    profile = ProfileRoundTrip(env)
    _, selected = prepare()
    assert handoff.strategy(store) == "immediate"
    # No running old app was launched beyond bounded --version. This is an
    # explicit engine laboratory, not the production handoff/reboot wrapper.
    assert handoff._perform_request(store, request(store, selected)).status == "committed"
    boot(new)
    profile.work_after_upgrade()
    water = store._ledger()["watermarks"]
    previous = store.rollback_selection()
    assert store._rollback(previous["rollback_id"], health_check=frozen_health_check).status == "rolled_back"
    boot(old)
    profile.verify_retained()
    assert tree_digest(store.root / "active") == before and store._ledger()["watermarks"] == water


def test_signed_but_broken_mac_frontend_restores_real_old_program(actual_lab):
    store, prepare, boot, before, old, _, _ = actual_lab
    _, selected = prepare(broken=True)
    result = handoff._perform_request(store, request(store, selected))
    assert result.status == "rolled_back" and result.error_code == "UPDATE_HEALTH_FAILED"
    boot(old)
    assert tree_digest(store.root / "active") == before


def test_actual_mac_bootstrap_recovers_an_interrupted_engine(actual_lab, monkeypatch):
    store, prepare, boot, before, old, _, env = actual_lab
    _, selected = prepare()
    save = store._save
    def crash(ledger, state=None, **kwargs):
        result = save(ledger, state, **kwargs)
        if state == "CHECK_NEW": raise Crash()
        return result
    monkeypatch.setattr(store, "_save", crash)
    with pytest.raises(Crash): handoff._perform_request(store, request(store, selected))
    result = subprocess.run([str(store.root / "bootstrap/gitgo-host/gitgo-host"),
        "--gitgo-internal-role", "managed-recover"], env=env, capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["status"] == "rolled_back"
    boot(old)
    assert tree_digest(store.root / "active") == before


@contextmanager
def detached_process(store, keep_lease):
    import select

    with store.runtime_lease() as (_, lease):
        child = subprocess.Popen([sys.executable, "-c",
            "import os, sys, time; fd = int(sys.argv[1]); "
            "os.close(fd) if sys.argv[2] == 'close' else os.fstat(fd); "
            "print('ready', flush=True); time.sleep(180)",
            str(lease), "keep" if keep_lease else "close"],
            pass_fds=(lease,), start_new_session=True, stdout=subprocess.PIPE)
    try:
        assert select.select([child.stdout], [], [], 10)[0]
        assert child.stdout.readline() == b"ready\n"
        yield
        assert child.poll() is None
    finally:
        child.terminate()
        child.wait(timeout=10)
        child.stdout.close()


def confirm_with_actual_ui(store, env, expected_status, *, automatic=False, detached_lease=None):
    """Hidden PTY process/input evidence, not formal visible terminal QA."""
    import fcntl
    import pty
    import select
    import struct
    import termios
    import time
    from pathlib import Path
    from backend.core.update.installation import open_managed
    from tests.terminal_screen import TerminalScreen, activate_menu_item, settle_screen
    Path(env["GITGO_CONFIG_PATH"]).write_text(json.dumps({"projects": [], "language": "en",
        "launcher": {"terminal": "current", "configured": True}}))
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    terminal_env = {**env, "TERM": "xterm-256color", "FORCE_COLOR": "3"}
    terminal_env.pop("NO_COLOR", None)
    proc = subprocess.Popen([str(store.root / "gitgo")], stdin=slave, stdout=slave, stderr=slave,
        env=terminal_env, start_new_session=True)
    os.close(slave)
    output = bytearray()
    screen = TerminalScreen()
    def wait_for(text, *, after=0):
        end = time.monotonic() + 90
        while text not in screen.transcript() or len(output) <= after:
            assert time.monotonic() < end, f"Actual Mac UI did not reach {text!r}: {screen.transcript()[-1200:]}"
            pump()
    def pump():
        if select.select([master], [], [], .1)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                chunk = b""
            assert chunk, f"Actual Mac UI closed: {screen.transcript()[-1200:]}"
            output.extend(chunk); screen.feed(chunk)
            assert len(output) < 4 * 1024**2
        else:
            assert proc.poll() is None, "Actual Mac UI exited before confirmation"
    def send(value):
        settle_screen(screen, pump)
        os.write(master, value.encode())
    try:
        wait_for("Providers")
        screen.forget_history()
        start = len(output); send("\x1b"); wait_for("No projects yet.", after=start)
        if expected_status is None:
            return
        # The version command can be outside the initial visible menu.
        command, title = version_panel(store._ledger()["current"]["version"])
        screen.forget_history()
        start = len(output); send("/"); wait_for("/archive", after=start)
        prefix = "/"
        for letter in ("quit" if automatic else command):
            start = len(output); send(letter); prefix += letter
            wait_for(prefix, after=start)
        assert not termios.tcgetattr(master)[0] & termios.ICRNL, "Mac PTY still translates Enter to newline"
        start = len(output); send("\r")
        if automatic:
            wait_for("Quit Gitgo", after=start)
        else:
            wait_for(title, after=start)
            wait_for("Downloaded and verified")
            activate_menu_item(screen, "Review restart / update", send, pump)
            wait_for("attempt the selected update?")
        with detached_process(store, detached_lease) if detached_lease is not None else nullcontext():
            start = len(output); send("\r")
            wait_for(f'"update_status": "{expected_status}"', after=start)
            proc.wait(timeout=30)
            assert proc.returncode == (2 if expected_status == "blocked" and not automatic else 0)
        assert deferred.pending_status(store) is None
        assert b"restart_required" not in output
        if expected_status == "blocked":
            assert b"UPDATE_BUSY" in output
    finally:
        if os.environ.get("GITGO_UPDATE_LAB_LOG"):
            try:
                fd = os.open(os.environ["GITGO_UPDATE_LAB_LOG"], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as handle: handle.write(output)
            except OSError: pass
        # Only a directly owned disposable launcher. No PID/PGID snapshots.
        if proc.poll() is None:
            try: os.write(master, b"\x03"); proc.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                proc.terminate()
                try: proc.wait(timeout=10)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=5)
        os.close(master)
        end = time.monotonic() + 10
        while open_managed(store.root).recover().status == "busy" and time.monotonic() < end:
            time.sleep(.1)
        assert open_managed(store.root).recover().status != "busy"


@pytest.mark.parametrize("fault", ["upgrade-1", "upgrade-2", "upgrade-3", "startup-failure", "startup-timeout"])
def test_actual_mac_launcher_updates_after_exit_in_same_boot(actual_lab, fault):
    store, prepare, boot, before, old, new, env = actual_lab
    broken = fault.startswith("startup-")
    prepare(broken=fault == "startup-failure", startup_timeout=fault == "startup-timeout")
    boot_id = deferred.boot_session()
    confirm_with_actual_ui(store, env, "rolled_back" if broken else "committed",
                           detached_lease=None if broken else False)
    transaction = store._ledger()["transaction"]
    assert transaction["state"] == ("ROLLED_BACK" if broken else "COMMITTED")
    assert transaction["failure_code"] == ("UPDATE_HEALTH_FAILED" if broken else None)
    if broken:
        from backend.core.update.persistence import read_control
        detail = read_control(store.root / "transactions" / transaction["id"] / "health-failure.json")
        assert detail["stage"] == "CHECK_NEW" and detail["probe"] == "dashboard-version"
        assert detail["reason"] == ("collect_timeout" if fault == "startup-timeout" else "exit_code")
        assert detail["elapsed_ms"] >= (30_000 if fault == "startup-timeout" else 0)
    boot(old if broken else new)
    confirm_with_actual_ui(store, env, None)
    assert deferred.boot_session() == boot_id
    assert (tree_digest(store.root / "active") == before) is broken


def test_actual_mac_automatic_update_on_clean_exit(actual_lab):
    store, prepare, boot, _, _, new, env = actual_lab
    prepare()
    boot_id = deferred.boot_session()
    confirm_with_actual_ui(store, env, "committed", automatic=True)
    boot(new)
    assert deferred.boot_session() == boot_id


def test_actual_mac_other_runtime_lease_blocks_replacement(actual_lab):
    store, prepare, boot, before, old, new, env = actual_lab
    prepare()
    confirm_with_actual_ui(store, env, "blocked", detached_lease=True)
    assert store._ledger()["transaction"] is None
    # Disarm ordinary-quit installation before using the launcher as a probe.
    from backend.core.update.preparation_service import UpdatePreparationService
    UpdatePreparationService(store_loader=lambda: store).configure("preview", True, True, False, 0)
    boot(old)
    assert tree_digest(store.root / "active") == before
