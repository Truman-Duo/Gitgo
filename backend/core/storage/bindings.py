"""Bounded process-owned storage facades and confirmed retirement.

A failed close keeps the original runtime in its cache slot. Retiring entries
are unavailable to callers and still consume capacity until close confirms
completion. Caller-injected runtimes remain caller-owned.
"""
from __future__ import annotations

import atexit
from collections import OrderedDict
from dataclasses import dataclass, field
import os
from pathlib import Path
import sys
import threading
import weakref

from .models import StorageBlocked
from .runtime import StorageRuntime


_MAX_OWNED_RUNTIMES = 16
_OPEN_WAIT_SECONDS = 30.0
_lock = threading.RLock()
_pid = os.getpid()
_bound: weakref.WeakValueDictionary[str, StorageRuntime] = weakref.WeakValueDictionary()


@dataclass(eq=False)
class _Eviction:
    owner: int = field(default_factory=threading.get_ident)
    ready: threading.Event = field(default_factory=threading.Event)
    failure: BaseException | None = None


@dataclass(eq=False)
class _Entry:
    runtime: StorageRuntime | None = None
    creating: bool = True
    retiring: bool = False
    closer: object | None = None
    creator: int = field(default_factory=threading.get_ident)
    ready: threading.Event = field(default_factory=threading.Event)
    failure: BaseException | None = None


_owned: OrderedDict[str, _Entry] = OrderedDict()
_bindings: dict[str, object] = {}


def _key(workspace: str | Path) -> str:
    _require_process()
    return str(Path(workspace).resolve()).casefold()


def _require_process() -> None:
    if os.getpid() != _pid:
        raise StorageBlocked("STORAGE_BINDING_PROCESS_CHANGED")


def _available(runtime: StorageRuntime) -> bool:
    return not (getattr(runtime, "_closed", False) or getattr(runtime, "_close_started", False))


def _retire(key: str, entry: _Entry, *, for_capacity: bool = False) -> None:
    # Slot pressure can occur before the new key even has a creating entry.
    # Only competing cache misses may join that eviction. Explicit close,
    # bind, and reentrant operations keep their original fail-closed barrier.
    attempt = _Eviction() if for_capacity else object()
    pending = None
    try:
        with _lock:
            if _owned.get(key) is not entry:
                return
            if entry.creating:
                raise StorageBlocked("STORAGE_BINDING_BUSY")
            if entry.closer is not None:
                if (not for_capacity or not isinstance(entry.closer, _Eviction)
                        or entry.closer.owner == threading.get_ident()):
                    raise StorageBlocked("STORAGE_BINDING_BUSY")
                pending = entry.closer
            else:
                entry.retiring = True
                entry.closer = attempt
        if pending is not None:
            if not pending.ready.wait(_OPEN_WAIT_SECONDS):
                raise StorageBlocked("STORAGE_BINDING_BUSY")
            if pending.failure is not None:
                raise pending.failure
            return
        entry.runtime.close()
        with _lock:
            if _owned.get(key) is entry:
                del _owned[key]
    except BaseException as error:
        if isinstance(attempt, _Eviction):
            attempt.failure = error
        raise
    finally:
        with _lock:
            if entry.closer is attempt:
                entry.closer = None
        if isinstance(attempt, _Eviction):
            attempt.ready.set()


def bind_storage(workspace: str | Path, runtime: StorageRuntime) -> None:
    """Publish the caller's facade only after any old owned facade is closed."""
    key = _key(workspace)
    attempt = object()
    try:
        with _lock:
            if key in _bindings:
                raise StorageBlocked("STORAGE_BINDING_BUSY")
            if not _available(runtime):
                raise StorageBlocked("STORAGE_BINDING_UNAVAILABLE")
            _bindings[key] = attempt
            stale = _owned.get(key)
            if stale is not None and stale.runtime is runtime:
                if stale.creating or stale.retiring or stale.closer is not None:
                    raise StorageBlocked("STORAGE_BINDING_RETIRING")
                # The caller now owns this exact facade. Install its weak
                # binding before dropping the pool's strong ownership.
                _bound[key] = runtime
                del _owned[key]
                return
        if stale is not None:
            _retire(key, stale)
        with _lock:
            if not _available(runtime):
                raise StorageBlocked("STORAGE_BINDING_UNAVAILABLE")
            _bound[key] = runtime
    finally:
        with _lock:
            if _bindings.get(key) is attempt:
                del _bindings[key]


def unbind_storage(workspace: str | Path, runtime: StorageRuntime) -> None:
    key = _key(workspace)
    with _lock:
        if key in _bindings:
            raise StorageBlocked("STORAGE_BINDING_BUSY")
        if _bound.get(key) is runtime:
            _bound.pop(key, None)


def peek_storage(
    workspace: str | Path, *, wait: bool = True, touch: bool = False, injected_only: bool = False,
) -> StorageRuntime | None:
    """Look up a facade without opening one.

    Status readers touch a live owner but leave cold opens (including joins
    of an in-flight open) to their background worker. Passive probes keep
    their original wait semantics and do not change eviction order.
    Only an explicitly injected facade can override the default path
    resolver for read-only project lists. A pool entry carries no override.
    """
    key = _key(workspace)
    while True:
        pending = None
        with _lock:
            if key in _bindings:
                raise StorageBlocked("STORAGE_BINDING_BUSY")
            entry = None if injected_only else _owned.get(key)
            if entry is not None:
                if entry.creating:
                    if not wait:
                        return None
                    if entry.creator == threading.get_ident():
                        raise StorageBlocked("STORAGE_BINDING_BUSY")
                    pending = entry
                elif entry.retiring:
                    raise StorageBlocked("STORAGE_BINDING_RETIRING")
                elif _available(entry.runtime):
                    if touch:
                        _owned.move_to_end(key)
                    return entry.runtime
                elif not wait and getattr(entry.runtime, "_closed", False):
                    # A caller may already have closed an owned facade. Let
                    # get_storage retire it before opening its replacement.
                    return None
                else:
                    raise StorageBlocked("STORAGE_BINDING_UNAVAILABLE")
            else:
                runtime = _bound.get(key)
                if runtime is not None and not _available(runtime):
                    raise StorageBlocked("STORAGE_BINDING_UNAVAILABLE")
                return runtime
        if not pending.ready.wait(_OPEN_WAIT_SECONDS):
            raise StorageBlocked("STORAGE_BINDING_BUSY")
        if pending.failure is not None:
            raise pending.failure


def get_storage(workspace: str | Path) -> StorageRuntime:
    """Get the canonical project facade from the shared bounded ownership pool."""
    return _get_owned(_key(workspace), lambda: StorageRuntime(Path(workspace).resolve()))


def _get_owned(key: str, factory) -> StorageRuntime:
    """Share one bounded open attempt; never publish a partial facade."""
    _require_process()
    entry = None
    try:
        while True:
            pending = None
            with _lock:
                if key in _bindings:
                    raise StorageBlocked("STORAGE_BINDING_BUSY")
                cached = _owned.get(key)
                if cached is not None:
                    if cached.creating:
                        if cached.creator == threading.get_ident():
                            raise StorageBlocked("STORAGE_BINDING_BUSY")
                        pending = cached
                    elif cached.retiring:
                        raise StorageBlocked("STORAGE_BINDING_RETIRING")
                    elif _available(cached.runtime):
                        _owned.move_to_end(key)
                        return cached.runtime
                    else:
                        victim = (key, cached)
                else:
                    injected = _bound.get(key)
                    if injected is not None:
                        if not _available(injected):
                            raise StorageBlocked("STORAGE_BINDING_UNAVAILABLE")
                        return injected
                    if len(_owned) >= _MAX_OWNED_RUNTIMES:
                        victim = next(iter(_owned.items()))
                    else:
                        entry = _Entry()
                        _owned[key] = entry
                        break
            if pending is not None:
                # Status projections and task admission can open the same
                # project concurrently. Wait outside the pool mutex for that
                # exact attempt, rather than failing a valid cold start or
                # constructing a second owner. Retirement remains fail-closed.
                if not pending.ready.wait(_OPEN_WAIT_SECONDS):
                    raise StorageBlocked("STORAGE_BINDING_BUSY")
                if pending.failure is not None:
                    raise pending.failure
                continue
            # A failed eviction does not mint a replacement or free capacity.
            _retire(*victim, for_capacity=victim[0] != key)
        entry.runtime = factory()
        with _lock:
            entry.creating = False
            if entry.retiring:
                raise StorageBlocked("STORAGE_BINDING_RETIRING")
            return entry.runtime
    except BaseException as error:
        if entry is None:
            raise
        with _lock:
            entry.failure = error
            if entry.runtime is None:
                if _owned.get(key) is entry:
                    del _owned[key]
            else:
                entry.creating = False
                entry.retiring = True
        raise
    finally:
        if entry is not None:
            entry.ready.set()


def release_storage(workspace: str | Path) -> None:
    """Close/retry the exact fallback; never close an injected facade."""
    key = _key(workspace)
    with _lock:
        if key in _bindings:
            raise StorageBlocked("STORAGE_BINDING_BUSY")
        entry = _owned.get(key)
    if entry is not None:
        _retire(key, entry)


def get_shared_knowledge_storage(state_home: str | Path, *, create: bool = False) -> StorageRuntime | None:
    """Use the same creation, capacity and confirmed-retirement protocol as projects."""
    _require_process()
    home = Path(state_home).resolve()
    key = "shared-knowledge:" + str(home).casefold()
    with _lock:
        known = key in _owned
    if not known and not create and not (home / "shared" / "knowledge" / "state.sqlite3").is_file():
        return None
    return _get_owned(key, lambda: StorageRuntime(home, state_home=home, shared_knowledge=True))



def close_owned_storage() -> None:
    """Close all current owned facades; retain and report incomplete cleanup."""
    _require_process()
    with _lock:
        entries = list(_owned.items())
        for _, entry in entries:
            entry.retiring = True
    errors = []
    for key, entry in entries:
        try:
            _retire(key, entry)
        except Exception as error:
            errors.append(error)
    if errors:
        raise errors[0]


def _close_at_exit() -> None:
    if os.getpid() != _pid:
        return
    try:
        close_owned_storage()
    except Exception:
        # Explicit shutdown callers receive the failure; interpreter exit can
        # only report it. Never erase retained entries to make shutdown green.
        sys.stderr.write("Gitgo storage cleanup incomplete at process exit\n")


atexit.register(_close_at_exit)
