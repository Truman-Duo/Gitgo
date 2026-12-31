"""Preserve old readers while the portable updater accepts an executable feed."""
from datetime import datetime, timezone
import hashlib
import os
import shutil
from types import SimpleNamespace

import pytest

from backend.core.update import portable
from backend.core.update.portable import ExecutableVerifier, ready_candidate
from backend.core.update.validation import UpdateError
from tests.test_update_manifest import manifest_wire, signed, signing


def test_only_the_portable_reader_accepts_a_signed_executable(signing):
    raw, signature = signed(manifest_wire(platform="windows", architecture="x86_64",
                                          archive_format="exe"), signing)
    _, verifier = signing
    with pytest.raises(UpdateError, match="Unsupported archive format"):
        verifier.verify(raw, signature)
    assert ExecutableVerifier(verifier).verify(raw, signature).archive_format == "exe"
    archive, signature = signed(manifest_wire(platform="windows", architecture="x86_64",
                                              archive_format="zip"), signing)
    with pytest.raises(UpdateError, match="Unsupported archive format"):
        ExecutableVerifier(verifier).verify(archive, signature)


def test_portable_refuses_updates_that_need_data_migration(monkeypatch):
    old = object()
    updated = SimpleNamespace(data_compatibility=object())
    monkeypatch.setattr("backend.core.update.portable.check_for_update",
                        lambda *args, **kwargs: SimpleNamespace(candidate=updated))
    with pytest.raises(UpdateError, match="data compatibility contract"):
        ready_candidate(SimpleNamespace(data_compatibility=old), None, None,
                        SimpleNamespace(fetch_bytes=None))


def test_health_check_preserves_short_extraction_root_and_isolates_profile(monkeypatch, tmp_path_factory):
    profile = tmp_path_factory / "health-profile"
    candidate = tmp_path_factory / "candidate.exe"
    monkeypatch.setattr(portable.ntfs, "create_private_directory", lambda path: path.mkdir())
    monkeypatch.setattr(portable.tempfile, "gettempdir", lambda: str(tmp_path_factory))

    def start(argv, *, cwd, env, **_):
        assert argv == [str(candidate), "--version"]
        assert cwd == profile
        assert env["TMP"] == env["TEMP"] == str(tmp_path_factory)
        assert env["GITGO_STATE_HOME"] == str(profile / "state")
        return SimpleNamespace(returncode=0, stdout="Gitgo 1.0.0-alpha.3.2\n")

    monkeypatch.setattr(portable.subprocess, "run", start)
    portable._health_check(candidate, profile, "1.0.0-alpha.3.2")
    assert not profile.exists()


def test_no_replacement_keeps_launcher_responsible_for_cleanup(tmp_path_factory, monkeypatch):
    target = tmp_path_factory / "portable.exe"

    def release():
        pytest.fail("no executable to swap")

    current = SimpleNamespace(version="1.0.0")
    monkeypatch.setattr(portable, "ready_candidate", lambda *_: SimpleNamespace(candidate=None, status="current"))
    assert portable.apply(target, tmp_path_factory, None, current, None, None, None,
                          release_launcher=release) == ("current", "1.0.0")
    with pytest.raises(UpdateError, match="UPDATE_ROLLBACK_UNAVAILABLE"):
        portable.rollback(target, tmp_path_factory, ("0" * 64, 12), release_launcher=release)


@pytest.mark.parametrize("mode", ["round_trip", "wrong_bytes", "changed_candidate", "changed_backup"])
def test_verified_bytes_are_rechecked_across_launcher_exit(tmp_path_factory, monkeypatch, mode):
    target = tmp_path_factory / "portable.exe"
    target.write_bytes(b"old")
    state = tmp_path_factory / "state"
    state.mkdir()
    controls, events = {}, []

    def fact(path):
        data = path.read_bytes()
        return hashlib.sha256(data).hexdigest(), len(data)

    def receive(_, size, stream, **kw):
        events.append("receive")
        stream.write(b"bad" if mode == "wrong_bytes" else b"new")

    old = fact(target)
    candidate = SimpleNamespace(version="2.0.0", url="unused", bytes=3, sha256=hashlib.sha256(b"new").hexdigest())
    result = SimpleNamespace(candidate=candidate, watermark=SimpleNamespace(published_at=datetime.now(timezone.utc)))
    monkeypatch.setattr(portable, "ready_candidate", lambda *_: result)
    monkeypatch.setattr(portable, "executable_fact", fact)
    monkeypatch.setattr(portable.ntfs, "open_file", lambda p, **_: os.open(p, os.O_WRONLY | os.O_EXCL | os.O_CREAT))
    monkeypatch.setattr(portable.ntfs, "durable_copy", shutil.copyfile)
    monkeypatch.setattr(portable.ntfs, "move", lambda src, dst, **_: src.replace(dst))

    def write_control(path, value):
        path.touch()
        controls[path] = value

    monkeypatch.setattr(portable, "atomic_control", write_control)
    monkeypatch.setattr(portable, "read_control", controls.__getitem__)
    backup = state / (old[0] + ".previous.exe")

    def release():
        assert fact(backup) == old
        events.append("release")
        if mode == "changed_candidate":
            next(p for p in state.glob("*.exe") if p != backup).write_bytes(b"bad")

    def update():
        return portable.apply(target, state, old, SimpleNamespace(version="1.0.0"), None, None,
                              SimpleNamespace(receive=receive), release_launcher=release,
                              health_check=lambda *_: events.append("health"))

    if mode in ("wrong_bytes", "changed_candidate"):
        expected = "UPDATE_PACKAGE_DIGEST" if mode == "wrong_bytes" else "UPDATE_SELECTION_STALE"
        with pytest.raises(UpdateError, match=expected):
            update()
        assert events == (["receive"] if mode == "wrong_bytes" else ["receive", "health", "release"])
        assert fact(target) == old and not controls
        return
    assert update() == ("committed", "2.0.0")
    assert events == ["receive", "health", "release"] and target.read_bytes() == b"new"
    if mode == "changed_backup":
        with pytest.raises(UpdateError, match="UPDATE_SELECTION_STALE"):
            portable.rollback(target, state, fact(target), release_launcher=lambda: backup.write_bytes(b"bad"))
        assert target.read_bytes() == b"new"
    else:
        assert portable.rollback(target, state, fact(target), release_launcher=release) == ("rolled_back", "1.0.0")
        assert fact(target) == old and events.count("release") == 2
