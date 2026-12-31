"""Stage an offline, verified debugpy launch image for a Host or source tree."""
import argparse
import os
import platform
import shutil
from hashlib import sha256
from io import BytesIO
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.core.workbench import python_adapter as adapter

WHEEL = {
    "312": ("debugpy-1.8.20-cp312-cp312-win_amd64.whl",
            "a1a8f851e7cf171330679ef6997e9c579ef6dd33c9098458bd9986a0f4ca52e3"),
    "314": ("debugpy-1.8.20-cp314-cp314-win_amd64.whl",
            "a98eec61135465b062846112e5ecf2eebb855305acc1dfbae43b72903b8ab5be"),
}
PYTHON = {
    "312": ("python-3.12.10-embed-amd64.zip",
            "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"),
    "314": ("python-3.14.7-embed-amd64.zip",
            "d297e5ff019966817ad8502465176139f2d3d840fa4ed84b13bed399a6ab1f15"),
}
LINUX_WHEEL = ("debugpy-1.8.20-py2.py3-none-any.whl",
               "5be9bed9ae3be00665a06acaa48f8329d2b9632f15fd09f6a9a8c8d9907e54d7")


def archive(bundle, spec):
    name, digest = spec
    path = bundle / name
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
            or info.st_size > 16 * 1024 * 1024):
        raise ValueError("Expected an ordinary pinned archive")
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f"Unexpected digest for {name}")
    return zipfile.ZipFile(BytesIO(raw))


def _create(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as stream:
        stream.write(data)


def _stage_wheel(wheel, runtime, abi, *, portable=False):
    _create(runtime / "LICENSE.debugpy.txt", wheel.read(f"debugpy-{adapter.VERSION}.dist-info/licenses/LICENSE"))
    for entry in wheel.infolist():
        name = PurePosixPath(entry.filename)
        if entry.is_dir() or not name.is_relative_to("debugpy") or "pydevd_attach_to_process" in name.parts:
            continue
        if ".." in name.parts or ":" in entry.filename or "\\" in entry.filename:
            raise ValueError("Invalid adapter path")
        if portable and (name.suffix in {".pyd", ".c", ".pyx", ".pxd", ".h"} or name.name == ".gitignore"):
            continue
        _create(runtime / name, wheel.read(entry))
    adapter.verify_image(runtime / "debugpy", abi=abi, portable=portable)


def stage_linux(bundle, destination):
    host_dir = destination.resolve(strict=True)
    host = host_dir / "gitgo-host"
    runtime = host_dir / "_internal/backend/resources/python-debug"
    if (adapter.ABI != "314" or not host.is_file() or not os.access(host, os.X_OK)
            or not runtime.parent.is_dir() or os.path.lexists(runtime)):
        raise ValueError("Select a fresh frozen Linux Host with CPython 3.14")
    with archive(bundle, LINUX_WHEEL) as wheel:
        _stage_wheel(wheel, runtime, adapter.ABI, portable=True)
    entry = runtime / "python"
    _create(entry, adapter.LINUX_ENTRY)
    entry.chmod(0o755)
    adapter.linux_interpreter(runtime / "debugpy", host)
    result = subprocess.run([entry, "-c", "import sys;print(sys.implementation.cache_tag)"],
                            cwd=host_dir, input=b"", capture_output=True, timeout=20, check=False)
    if result.returncode or result.stdout.strip() != b"cpython-314":
        raise ValueError("Managed debug launcher failed its packaged Python role check")


def stage_source(bundle, backend):
    """Opt-in and offline. Never write into project state or replace an existing image."""
    abi = adapter.ABI
    portable = sys.platform == "linux" and abi == "314"
    windows = sys.platform == "win32" and platform.machine().lower() in {"amd64", "x86_64"} and abi in WHEEL
    if sys.maxsize <= 2**32 or not (windows or portable):
        raise ValueError("No pinned source debugging image for this interpreter")
    target = adapter.source_adapter(backend, abi)
    adapter._check(backend)
    parent = target.parents[1]
    parent.mkdir(exist_ok=True)
    adapter._check(parent)
    with archive(bundle, LINUX_WHEEL if portable else WHEEL[abi]) as wheel:
        if not os.path.lexists(target.parent):
            # Renaming a child of TemporaryDirectory on NTFS also retains
            # its private 0700 ACL. Stage as a sibling so the verified files
            # inherit the same access as the other source runtime libraries.
            runtime = parent / (".stage-debug-" + os.urandom(16).hex())
            runtime.mkdir()
            try:
                _stage_wheel(wheel, runtime, abi, portable=portable)
                runtime.rename(target.parent)
            except BaseException:
                shutil.rmtree(runtime)
                raise
        adapter.verify_image(target, abi=abi, portable=portable)
    return target


def stage(bundle, destination):
    internal = destination.resolve(strict=True) / "_internal"
    runtime = internal / "backend/resources/python-debug"
    versions = [v for v in PYTHON if (internal / f"python{v}.dll").is_file()]
    if runtime.exists() or len(versions) != 1:
        raise ValueError("Select a fresh Host with one supported CPython runtime")
    abi = versions[0]
    dll = f"python{abi}.dll"
    with archive(bundle, WHEEL[abi]) as wheel, archive(bundle, PYTHON[abi]) as python:
        # Reuse the frozen Host's DLLs, including its own checked SQLite.
        # Do not ship a second Python library tree, pip, or an attach helper.
        if sha256((internal / dll).read_bytes()).hexdigest() != adapter.EMBEDDED[abi][dll]:
            raise ValueError("Host and debug interpreter require the same Python runtime")
        for name in ("python.exe", f"python{abi}.zip"):
            _create(internal / name, python.read(name))
        _create(internal / "python._pth", adapter.python_paths(abi))
        _create(runtime / "LICENSE.python.txt", python.read("LICENSE.txt"))
        _stage_wheel(wheel, runtime, abi)
    interpreter = adapter.embedded_python(internal, abi=abi)
    probe = (
        "import sys, debugpy, debugpy.launcher, debugpy.server.cli; "
        "from pathlib import Path; "
        "ok = sys.flags.isolated and sys.flags.no_site and sys.flags.ignore_environment; "
        "ok = ok and Path(debugpy.__file__).resolve().parent == Path(sys.argv[1]).resolve(); "
        "print(debugpy.__version__ if ok else 'invalid')"
    )
    result = subprocess.run([interpreter, "-I", "-B", "-c", probe, runtime / "debugpy"],
                            cwd=internal, input=b"", capture_output=True, timeout=20, check=False)
    if result.returncode or result.stdout.strip() != adapter.VERSION.encode("ascii"):
        raise ValueError("Managed debug runtime failed its import probe: " +
                         result.stderr.decode("utf8", errors="replace")[-800:])
    adapter.verify_image(runtime / "debugpy", abi=abi)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--destination", type=Path, help="Fresh frozen Host directory")
    mode.add_argument("--source", action="store_true", help="Prepare this checkout for the current Python ABI")
    options = parser.parse_args()
    if options.source:
        print(stage_source(options.bundle, Path(__file__).resolve().parents[1] / "backend"))
    elif sys.platform == "linux":
        stage_linux(options.bundle, options.destination)
    else:
        stage(options.bundle, options.destination)
