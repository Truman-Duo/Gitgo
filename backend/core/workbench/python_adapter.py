"""Optional read-only adapter image in the managed runtime. No PATH or IDE search."""
from hashlib import sha256
import os
from pathlib import Path
import sys
import stat

VERSION = "1.8.20"
# The earlier source-only distribution and x64 launch-only wheel subsets.
# The latter exclude the entire attach-to-process subtree.
_MANIFEST = "2048acd5db9f18c7f4d7f50f75cf3bfe91ca6f9da7ca73ca45ad05f3d4534dea"
ABI = f"{sys.version_info.major}{sys.version_info.minor}"
LINUX_IMAGE = "38a2a39ce18d7019c9eab936dfce4c4c71f4b17427375fb79afc29e44c279ddc"
# debugpy accepts only a single launcher executable. Keep all arguments as
# separate argv entries and use the same packaged Python role as Python tools.
LINUX_ENTRY = b'#!/bin/sh\nexec "${0%/*}/../../../../gitgo-host" --gitgo-internal-role python -B "$@"\n'
LAUNCH_IMAGES = {
    "312": "56399d7016b6aec70a887c26090f4624ba157715355e8e875a21c841b3645ed2",
    "314": "da4c0cffa10cfaebf59f12f92c5400369c0076efaf9b947605a80c9f39e33fd2",
}


def python_paths(abi):
    return f"python{abi}.zip\n.\nbackend/resources/python-debug\n".encode("ascii")


EMBEDDED = {
    "312": {
        "python.exe": "4d6f5f81a4bca11191c4c7c6b43632694d0a4ce74e068619d8fdc161d469859a",
        "python312.dll": "9a0e3435aaa680d868150f87ab3e388ad2eebc22f87e036155c7b4eda8cd2120",
        "python312.zip": "fb131c0ef7e35cc5250a74c8cd18744bf4115fb8163710711f3758d7df3d1f88",
    },
    "314": {
        "python.exe": "4942b86a6597e5aee0128daa00050ed79bc21f6e709a78eb19cbfeb0c2f39ac9",
        "python314.dll": "0f9857ffdfe010fe6b99328d58c2e3c7472ce75f336bf9c2ad9bd5bca3bce700",
        "python314.zip": "5a7a66daf1a2c2e3c8d7a4a0d095685ec301efc3ef28cc2419e3041bf5729b65",
    },
}


def _check(path):
    info = path.lstat()
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
            or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode))):
        raise ValueError("Managed adapter requires regular files and directories")


def embedded_python(internal, *, abi=ABI):
    # A DLL-named path configuration would take precedence over python._pth.
    if abi not in EMBEDDED or os.path.lexists(internal / f"python{abi}._pth"):
        raise ValueError("Unexpected interpreter path override")
    expected = {**EMBEDDED[abi], "python._pth": sha256(python_paths(abi)).hexdigest()}
    for name, digest in expected.items():
        path = internal / name
        _check(path)
        if sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Managed debug interpreter does not match the verified image")
    return internal / "python.exe"


def source_adapter(backend, abi=ABI):
    """One optional launch image per source interpreter in the native build output."""
    kind = "debug-linux" if sys.platform == "linux" else "debug"
    return backend / "native_runtime" / f"{kind}-cp{abi}" / "debugpy"


def linux_interpreter(root, host):
    entry = root.parent / "python"
    _check(entry)
    if (Path(host).absolute() != root.parents[4] / "gitgo-host"
            or entry.stat().st_size != len(LINUX_ENTRY) or entry.read_bytes() != LINUX_ENTRY
            or not os.access(entry, os.X_OK)):
        raise ValueError("Managed debug launcher does not match the frozen Linux Host")
    return entry


def adapter_root():
    from backend.core.child_process import is_frozen_runtime
    backend = Path(__file__).absolute().parents[2]
    root = source_adapter(backend)
    if not is_frozen_runtime() and os.path.lexists(root.parent):
        return root
    return backend / "resources" / "python-debug" / "debugpy"


def image():
    from backend.core.child_process import is_frozen_runtime
    linux = sys.platform == "linux" and ABI == "314"
    if sys.platform != "win32" and not linux:
        raise ValueError("No managed Python debug adapter has been verified for this runtime")
    root = adapter_root()
    if not root.is_dir():
        raise ValueError("Managed debugpy 1.8.20 is not provisioned in this runtime")
    frozen = is_frozen_runtime()
    if frozen and linux:
        linux_interpreter(root, sys.executable)
    elif frozen:
        embedded_python(root.parents[3])
    verify_image(root, allow_source=not frozen and not linux, portable=linux)
    return root


def verify_image(root, *, allow_source=False, abi=ABI, portable=False):
    for path in (root.parents[1], root.parent, root):
        _check(path)
    names = []
    for path in root.rglob("*"):
        _check(path)
        if path.is_file():
            names.append(path.relative_to(root).as_posix())
    digest = sha256()
    legacy = allow_source and not portable and len(names) == 303
    if len(names) != (203 if portable else 216) and not legacy:
        raise ValueError("Incomplete or unexpected managed debug adapter files")
    for name in sorted(names):
        digest.update(name.encode() + b"\0" + sha256((root / name).read_bytes()).digest())
    expected = _MANIFEST if legacy else LINUX_IMAGE if portable else LAUNCH_IMAGES.get(abi)
    if digest.hexdigest() != expected:
        raise ValueError("Managed debug adapter does not match the verified image")


def adapter_main(stage):
    """Run inside the existing job. Never create a client-facing TCP listener."""
    import atexit
    import secrets
    from backend.core.sandbox import prepare_child_environment

    root = image()
    prepare_child_environment(stage)
    from backend.core.child_process import is_frozen_runtime
    if is_frozen_runtime():
        # debugpy defaults both its launcher and debuggee to sys.executable.
        # This process serves only one stdio adapter. The frozen Host is not
        # a Python CLI. Bind the verified sibling interpreter in this child only.
        sys.executable = str(root.parent / "python" if sys.platform == "linux" else root.parents[3] / "python.exe")
    sys.dont_write_bytecode = True
    if sys.platform == "linux":
        os.environ.update(PYDEVD_USE_CYTHON="NO", PYDEVD_USE_FRAME_EVAL="NO")
    else:
        # AppContainer cannot open NUL. Keep the discard stream private.
        sink = Path(stage) / ".gitgo" / "sandbox" / "adapter.stream"
        sink.touch(exist_ok=False)
        os.devnull = str(sink)
    sys.path.insert(0, str(root.parent))
    import debugpy
    if Path(debugpy.__file__).absolute().parent != root or debugpy.__version__ != VERSION:
        raise ValueError("Unexpected adapter identity")
    from debugpy import adapter
    from debugpy.adapter import clients, servers, sessions
    adapter.access_token = secrets.token_hex(32)
    clients.listener = None
    clients.Client("stdio")
    atexit.register(servers.stop_serving)
    servers.wait_until_disconnected()
    sessions.wait_until_ended()


def refuse_single_request(_args):
    raise ValueError("A Runtime-owned debug channel is required")
