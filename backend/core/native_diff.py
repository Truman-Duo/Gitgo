"""Optional, process-local Rust accelerator for exact line matches.

Only dense equality IDs cross this ABI. Never pass text, paths or sandbox
operations to the matching library. The staged file is selected by the Host.
"""
from __future__ import annotations

from array import array
import ctypes as C
import logging
from pathlib import Path
import sys
import threading

from .native_sandbox import _pinned_image

MAX_LINES = 131_072
_lock = threading.Lock()
_loaded = None
_failed_loads = []
_disabled = False


def installed_path() -> Path:
    name = {"win32": "gitgo_diff.dll", "darwin": "libgitgo_diff.dylib", "linux": "libgitgo_diff.so"}
    return Path(__file__).absolute().parents[1] / "native_runtime" / name[sys.platform]


class DiffLibrary:
    """Pinned separately from the sandbox, with an independently versioned symbol."""

    def __init__(self, path: Path):
        if array("I").itemsize != 4:
            raise OSError("Diff requires 32-bit unsigned integers")
        with _pinned_image(path, _failed_loads) as (self._library, self._pins, digest, size):
            fn = self._library.gitgo_diff_blocks_v1
            fn.argtypes = [C.c_void_p, C.c_size_t] * 3
            fn.restype = C.c_size_t
            self._blocks = fn
            self.identity = {"name": "gitgo-diff", "abi_version": 1, "path": str(path),
                             "sha256": digest, "size": size}

    def matches(self, left, right):
        m, n = len(left), len(right)
        if not (0 < m <= MAX_LINES and 0 < n <= MAX_LINES):
            raise ValueError("Diff input outside the supported range")
        ids = {}
        a = array("I", (ids.setdefault(line, len(ids)) for line in left))
        b = array("I", (ids.setdefault(line, len(ids)) for line in right))
        capacity = min(m, n) + 1
        out = (C.c_uint32 * (3 * capacity))()
        count = self._blocks(*a.buffer_info(), *b.buffer_info(), out, len(out))
        if not 1 <= count <= capacity:
            raise ValueError("Invalid native match count")
        end = 3 * (count - 1)
        if out[end:end + 3] != [m, n, 0]:
            raise ValueError("Missing native match sentinel")
        matches = []
        prev_a = prev_b = 0
        for offset in range(0, end, 3):
            x, y, size = out[offset:offset + 3]
            if (not size or x < prev_a or y < prev_b or x + size > m or y + size > n
                    or a[x:x + size] != b[y:y + size]):
                raise ValueError("Invalid native matching block")
            matches.append((x, y, size))
            prev_a, prev_b = x + size, y + size
        matches.append((m, n, 0))
        return matches


def _library():
    global _loaded, _disabled
    with _lock:
        if _loaded is None and not _disabled:
            try:
                _loaded = DiffLibrary(installed_path())
            except (AttributeError, KeyError, OSError, ValueError, C.ArgumentError) as error:
                _disabled = True
                logging.getLogger(__name__).debug("Standard diff only (%s)", type(error).__name__)
        return _loaded


def implementation_identity():
    """Bind the same pinned image to this process's tool approvals."""
    library = _library()
    return dict(library.identity) if library is not None else None


def matching_blocks(left, right):
    global _disabled
    library = _library()
    if _disabled or library is None:
        return None
    try:
        return library.matches(left, right)
    except (OSError, ValueError, OverflowError, C.ArgumentError) as error:
        with _lock:
            _disabled = True
        logging.getLogger(__name__).debug("Using standard diff (%s)", type(error).__name__)
        return None
