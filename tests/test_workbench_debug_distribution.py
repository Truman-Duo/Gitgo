"""No downloads. Exercise the same identities that gate adapter staging and launch."""
import hashlib
from pathlib import Path
import zipfile

import pytest

from backend.core.workbench import python_adapter as adapter
from scripts import provision_ci_debugpy as provision
from scripts import stage_workbench_debug as stage


def test_unverified_build_does_not_fetch_or_stage_a_debugger(tmp_path_factory, monkeypatch):
    root = tmp_path_factory
    monkeypatch.setattr(provision, "fetch_verified", lambda *a, **kw: pytest.fail("unexpected network"))
    with pytest.raises(ValueError, match="No pinned"):
        provision.provision(root, (3, 14, 8))
    with pytest.raises(ValueError, match="fresh Host"):
        stage.stage(root, root)
    internal = root / "_internal"
    internal.mkdir()
    (internal / "python314.dll").write_bytes(b"different runtime")
    (root / stage.WHEEL["314"][0]).write_bytes(b"not the approved wheel")
    with pytest.raises(ValueError, match="digest"):
        stage.stage(root, root)
    assert not (internal / "python.exe").exists()


def test_supported_abi_and_release_identities_agree():
    assert set(stage.PYTHON) == set(stage.WHEEL) == set(adapter.LAUNCH_IMAGES) == set(adapter.EMBEDDED)
    for abi, (filename, digest) in stage.WHEEL.items():
        assert filename == f"debugpy-{adapter.VERSION}-cp{abi}-cp{abi}-win_amd64.whl"
        assert len(bytes.fromhex(digest)) == 32
        assert f"python{abi}.zip".encode() in adapter.python_paths(abi)
        assert f"python{abi}.dll" in adapter.EMBEDDED[abi]
        assert b"import site" not in adapter.python_paths(abi)
    workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/ci.yml").read_text(encoding="utf8")
    job = workflow.split("\n  windows-package:", 1)[1].split("\n  managed-update", 1)[0]
    version = job.split("python-version: '", 1)[1].split("'", 1)[0]
    assert f"python-{version}-embed-amd64.zip" in [row[0] for row in stage.PYTHON.values()]
    assert job.index("scripts/provision_ci_debugpy.py") < job.index("packaging/build_windows.ps1")


def test_launch_rechecks_path_configuration_and_runtime_files(tmp_path_factory, monkeypatch):
    root = tmp_path_factory
    parts = {"python.exe": b"binary", "python314.dll": b"library", "python314.zip": b"stdlib"}
    for name, data in parts.items():
        (root / name).write_bytes(data)
    monkeypatch.setitem(adapter.EMBEDDED, "314", {k: hashlib.sha256(v).hexdigest() for k, v in parts.items()})
    (root / "python._pth").write_bytes(adapter.python_paths("314"))
    assert adapter.embedded_python(root, abi="314") == root / "python.exe"
    for name in (*parts, "python._pth"):
        path = root / name
        original = path.read_bytes()
        path.write_bytes(original + b"x")
        with pytest.raises(ValueError, match="verified image"):
            adapter.embedded_python(root, abi="314")
        path.write_bytes(original)
    (root / "python314._pth").write_text("import site\n", encoding="ascii")
    with pytest.raises(ValueError, match="override"):
        adapter.embedded_python(root, abi="314")


def test_cached_archives_must_match_even_when_both_exist(tmp_path_factory, monkeypatch):
    root = tmp_path_factory
    seen = []

    def build(spec):
        filename = spec[0]
        path = root / filename
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("probe", b"isolated")
        return filename, hashlib.sha256(path.read_bytes()).hexdigest()

    for specs in (stage.PYTHON, stage.WHEEL):
        monkeypatch.setitem(specs, "314", build(specs["314"]))
    monkeypatch.setattr(provision, "fetch_verified", lambda *args, **kw: seen.append(args))
    provision.provision(root, (3, 14, 7))
    (root / stage.PYTHON["314"][0]).write_bytes(b"overwritten")
    with pytest.raises(ValueError, match="digest"):
        provision.provision(root, (3, 14, 7))
    assert seen == []


def test_source_provisioning_scoped_per_abi_and_never_overwrites(tmp_path_factory, monkeypatch):
    from types import SimpleNamespace

    root = tmp_path_factory
    backend = root / "backend"
    backend.mkdir()
    monkeypatch.setattr(stage, "sys", SimpleNamespace(platform="win32", maxsize=2**63 - 1))
    monkeypatch.setattr(stage.platform, "machine", lambda: "AMD64")
    monkeypatch.setattr(adapter, "ABI", "314")
    wheel = root / "fixture.whl"
    with zipfile.ZipFile(wheel, "w") as z:
        z.writestr("debugpy/__init__.py", b"fixture")
        z.writestr("debugpy/_vendored/pydevd_attach_to_process/unwanted", b"excluded")
        z.writestr(f"debugpy-{adapter.VERSION}.dist-info/licenses/LICENSE", b"fixture license")
    monkeypatch.setitem(stage.WHEEL, "314", (wheel.name, hashlib.sha256(wheel.read_bytes()).hexdigest()))
    target = adapter.source_adapter(backend, "314")
    with pytest.raises(ValueError, match="Incomplete"):
        stage.stage_source(root, backend)
    assert not target.parent.exists()
    def verify(path, *, abi, portable=False):
        # A subtree of TemporaryDirectory would retain its private Windows
        # ACL after rename and make the installed backend unreadable to Dev.
        assert path.parent.parent == target.parent.parent
        assert not portable and abi == "314" and list(path.iterdir()) == [path / "__init__.py"]
        assert (path.parent / "LICENSE.debugpy.txt").is_file()
        if (path / "__init__.py").read_bytes() != b"fixture":
            raise ValueError("changed")
    monkeypatch.setattr(adapter, "verify_image", verify)
    assert stage.stage_source(root, backend) == stage.stage_source(root, backend) == target
    assert not adapter.source_adapter(backend, "312").exists()
    (target / "__init__.py").write_bytes(b"old data")
    with pytest.raises(ValueError, match="changed"):
        stage.stage_source(root, backend)
    assert (target / "__init__.py").read_bytes() == b"old data"


def test_portable_image_excludes_build_sources_and_attach_helpers(tmp_path_factory, monkeypatch):
    path = tmp_path_factory / "portable.whl"
    with zipfile.ZipFile(path, "w") as z:
        for name in ("__init__.py", "windows.pyd", "file.h", "build.c", "frame.pyx", "other.pxd",
                     ".gitignore", "pydevd_attach_to_process/inject.py", "ThirdPartyNotices.txt"):
            z.writestr("debugpy/" + name, b"sample")
        z.writestr(f"debugpy-{adapter.VERSION}.dist-info/licenses/LICENSE", b"license")
    monkeypatch.setattr(provision, "LINUX_WHEEL", (path.name, hashlib.sha256(path.read_bytes()).hexdigest()))
    monkeypatch.setattr(provision, "fetch_verified", lambda *a, **kw: pytest.fail("unexpected network"))
    provision.provision(tmp_path_factory, (3, 14, 7), system="linux")
    for system in ("darwin", "linux"):
        with pytest.raises(ValueError, match="No pinned"):
            provision.provision(tmp_path_factory, (3, 13, 9), system=system)
    output = tmp_path_factory / "adapter"
    with zipfile.ZipFile(path) as wheel, pytest.raises(ValueError, match="Incomplete"):
        stage._stage_wheel(wheel, output, "314", portable=True)
    assert sorted(p.name for p in (output / "debugpy").iterdir()) == ["ThirdPartyNotices.txt", "__init__.py"]
    assert (output / "LICENSE.debugpy.txt").read_bytes() == b"license"


def test_linux_launcher_checks_entry_and_host_before_use(tmp_path_factory, monkeypatch):
    from types import SimpleNamespace
    directory = tmp_path_factory / "_internal/backend/resources/python-debug"
    root = directory / "debugpy"
    root.mkdir(parents=True)
    entry = directory / "python"
    entry.write_bytes(adapter.LINUX_ENTRY)
    monkeypatch.setattr(adapter, "os", SimpleNamespace(X_OK=1, access=lambda path, mode: path == entry))
    host = tmp_path_factory / "gitgo-host"
    assert adapter.linux_interpreter(root, host) == entry
    with pytest.raises(ValueError, match="frozen Linux Host"):
        adapter.linux_interpreter(root, tmp_path_factory / "other" / "gitgo-host")
    entry.write_bytes(adapter.LINUX_ENTRY.replace(b"python", b"other!"))
    with pytest.raises(ValueError, match="frozen Linux Host"):
        adapter.linux_interpreter(root, host)
