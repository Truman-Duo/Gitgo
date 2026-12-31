"""Registered, reproducible test evidence for completion hard gates."""

from __future__ import annotations

import json
import hashlib
import sys
import errno
import hashlib
import os
import tempfile
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path


MANIFEST_PATH = ".gitgo/test_manifest.json"


_MANIFEST_LOCKS_GUARD = threading.Lock()
_MANIFEST_LOCKS: dict[str, threading.RLock] = {}


def _manifest_lock(path: Path) -> threading.RLock:
    key = os.path.normcase(str(path.resolve()))
    with _MANIFEST_LOCKS_GUARD:
        return _MANIFEST_LOCKS.setdefault(key, threading.RLock())


def _replace_with_windows_retry(source: str, destination: Path) -> None:
    """Commit an atomic JSON snapshot despite transient Windows sharing locks.

    Defender, indexers, and a concurrent reader may briefly open the existing
    destination without delete sharing.  A bounded retry preserves the atomic
    replacement contract; it never falls back to truncating the live manifest.
    """
    delays = (0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.0, 1.0, 1.0, 1.0)
    for attempt in range(len(delays) + 1):
        try:
            os.replace(source, destination)
            return
        except OSError as exc:
            retryable = (
                isinstance(exc, PermissionError)
                or getattr(exc, "winerror", None) in {5, 32, 33}
                or exc.errno in {errno.EACCES, errno.EPERM}
            )
            if not retryable or attempt >= len(delays):
                raise
            time.sleep(delays[attempt])


_DECLARED_TEST_ID_PATTERNS = (
    re.compile(
        r"(?i)\btest[_ -]?id\s*(?:(?:=|:)\s*|\s+)"
        r"[\"']?([A-Za-z0-9_.-]+:[A-Za-z0-9_.:/-]+)"
    ),
    re.compile(
        r"(?i)\brequired_test_ids?\s*(?:=|:)\s*"
        r"[\"']?([A-Za-z0-9_.-]+:[A-Za-z0-9_.:/-]+)"
    ),
)


def extract_declared_test_ids(text: str) -> list[str]:
    """Extract only explicitly labelled test ids from task text.

    This is a deterministic admission shortcut, not semantic guessing.  It
    lets a UI or user state ``test_id foo:bar`` without forcing an A Agent to
    copy the identifier into every child contract.
    """
    found: list[str] = []
    for pattern in _DECLARED_TEST_ID_PATTERNS:
        for match in pattern.finditer(str(text or "")):
            value = match.group(1).rstrip(".,;)]}")
            if value and value not in found:
                found.append(value)
    return found


@dataclass(frozen=True)
class SeedResult:
    seed: int
    exit_code: int
    duration_ms: float
    output_tail: str

    def to_dict(self) -> dict:
        return {
            "seed": self.seed,
            "exit_code": self.exit_code,
            "duration_ms": self.duration_ms,
            "output_tail": self.output_tail,
        }


@dataclass
class TestRecord:
    __test__ = False
    test_id: str
    target: str
    seeds: list[int] = field(default_factory=list)
    results: list[SeedResult] = field(default_factory=list)
    last_run_at: str = ""
    validation_version: dict | None = None

    @property
    def passed(self) -> bool:
        return bool(self.results) and all(r.exit_code == 0 for r in self.results)

    def to_dict(self) -> dict:
        return {
            "test_id": self.test_id,
            "target": self.target,
            "seeds": list(self.seeds),
            "results": [r.to_dict() for r in self.results],
            "passed": self.passed,
            "last_run_at": self.last_run_at,
            "validation_version": self.validation_version,
        }

    @classmethod
    def from_dict(cls, raw: dict) -> "TestRecord":
        return cls(
            test_id=str(raw.get("test_id", "")),
            target=str(raw.get("target", "")),
            seeds=[int(s) for s in raw.get("seeds", [])],
            results=[SeedResult(
                seed=int(item.get("seed", 0)),
                exit_code=int(item.get("exit_code", -1)),
                duration_ms=float(item.get("duration_ms", 0)),
                output_tail=str(item.get("output_tail", "")),
            ) for item in raw.get("results", [])],
            last_run_at=str(raw.get("last_run_at", "")),
            validation_version=raw.get("validation_version"),
        )


class TestManifest:
    __test__ = False
    SCHEMA_VERSION = 1

    def __init__(self, workspace_path: str | Path):
        self.workspace = Path(workspace_path).resolve()
        self.path = self.workspace / MANIFEST_PATH
        self.records: dict[str, TestRecord] = {}

    @classmethod
    def load(cls, workspace_path: str | Path) -> "TestManifest":
        manifest = cls(workspace_path)
        from backend.core import macos_broker_client
        if sys.platform == 'darwin' and macos_broker_client.active():
            from backend.core.storage.metadata_files import read_metadata_bytes
            data = read_metadata_bytes(manifest.workspace, 'test_manifest.json', max_bytes=1024*1024)
            manifest._loaded_sha256 = hashlib.sha256(data).hexdigest() if data is not None else ''
            if data is not None:
                from backend.core.macos_worktree_runtime import records
                manifest.records = {r.test_id:r for r in records(data)}
            return manifest
        if not manifest.path.exists():
            return manifest
        try:
            raw = json.loads(manifest.path.read_text(encoding="utf-8"))
            for item in raw.get("tests", []):
                record = TestRecord.from_dict(item)
                if record.test_id:
                    manifest.records[record.test_id] = record
        except (OSError, json.JSONDecodeError, ValueError):
            return cls(workspace_path)
        return manifest

    def _save_unlocked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "schema_version": self.SCHEMA_VERSION,
            "updated_at": datetime.now().isoformat(),
            "tests": [self.records[key].to_dict() for key in sorted(self.records)],
        }
        from backend.core import macos_broker_client
        if sys.platform == 'darwin' and macos_broker_client.active():
            from backend.core.storage.metadata_files import write_metadata_bytes
            self._loaded_sha256 = write_metadata_bytes(self.workspace, 'test_manifest.json',
                json.dumps(payload,ensure_ascii=False,indent=2,allow_nan=False).encode(),
                expected_sha256=getattr(self,'_loaded_sha256',''),max_bytes=1024*1024)
            return
        fd, tmp_name = tempfile.mkstemp(
            prefix="test_manifest.", suffix=".tmp", dir=str(self.path.parent),
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            _replace_with_windows_retry(tmp_name, self.path)
        finally:
            try:
                Path(tmp_name).unlink(missing_ok=True)
            except OSError:
                pass

    def save(self) -> None:
        with _manifest_lock(self.path):
            self._save_unlocked()

    def register(self, record: TestRecord) -> None:
        self.register_many([record])

    def register_many(self, records: list[TestRecord]) -> None:
        """Merge records and persist one atomic snapshot.

        Reloading inside the path-scoped critical section prevents two Agent
        lifecycle operations in this Host from overwriting each other's seed
        evidence with stale in-memory manifests.
        """
        if not records:
            return
        for record in records:
            if not record.test_id.strip():
                raise ValueError("test_id is required")
        with _manifest_lock(self.path):
            latest = type(self).load(self.workspace)
            self.records = latest.records
            if hasattr(latest,"_loaded_sha256"):self._loaded_sha256=latest._loaded_sha256
            for record in records:
                self._merge_record(record)
            self._save_unlocked()

    def _merge_record(self, record: TestRecord) -> None:
        if not record.test_id.strip():
            raise ValueError("test_id is required")
        previous = self.records.get(record.test_id)
        if (previous is not None and previous.target == record.target
                and previous.validation_version == record.validation_version):
            # Separate invocations for different deterministic seeds must not
            # erase earlier evidence.  Keep the latest result for each seed,
            # preserving first-seen seed order for stable, reviewable output.
            by_seed = {item.seed: item for item in previous.results}
            by_seed.update({item.seed: item for item in record.results})
            merged_seeds = list(dict.fromkeys(previous.seeds + record.seeds))
            record = TestRecord(
                test_id=record.test_id,
                target=record.target,
                seeds=merged_seeds,
                results=[by_seed[seed] for seed in merged_seeds if seed in by_seed],
                last_run_at=record.last_run_at,
                validation_version=record.validation_version,
            )
        self.records[record.test_id] = record

    def evaluate_required(self, required_ids: list[str], *, validation_cache=None) -> tuple[bool, list[str]]:
        validation_cache = {} if validation_cache is None else validation_cache
        failures = []
        for test_id in required_ids:
            record = self.records.get(test_id)
            if record is None:
                failures.append(f"{test_id}:not_registered")
            elif not record.passed:
                failures.append(f"{test_id}:not_passing")
            else:
                from .validation_evidence import assess_version
                assessment = assess_version(record.validation_version, self.workspace, cache=validation_cache)
                if assessment["state"] != "current":
                    changed = assessment.get("changed_files") or []
                    suffix = " [" + ", ".join(changed[:10]) + "]" if changed else ""
                    failures.append(f"{test_id}:" + assessment["reason"] + suffix)
        return not failures, failures


def _test_ids_for_target(manifest: TestManifest, target: str, required_ids, retained_targets) -> list[str]:
    def key(value):
        path, separator, node = value.partition("::")
        return os.path.normcase(os.path.abspath(manifest.workspace / path)), separator, node

    expected = key(target)
    matches = {record.test_id for record in manifest.records.values() if key(record.target) == expected}
    matches.update(test_id for test_id, recorded_target in retained_targets
                   if test_id in required_ids and test_id not in manifest.records and key(recorded_target) == expected)
    matches = sorted(matches)
    return ([test_id for test_id in matches if test_id in required_ids]
            or [test_id for test_id in matches if not test_id.startswith("pytest:auto:")]
            or matches)


def pytest_configuration(workspace: Path, target: str) -> list[str]:
    from backend.core.sandbox_read import relative_parts
    config_names = ('pytest.toml', '.pytest.toml', 'pytest.ini', '.pytest.ini',
                    'pyproject.toml', 'tox.ini', 'setup.cfg', 'conftest.py')
    return [(folder / name).as_posix() for folder in Path(*relative_parts(target)).parents for name in config_names
            if (workspace / folder / name).is_file()]


def run_registered_test(workspace_path: str | Path, args: dict, *, execute, before_record=None,
                        required_test_ids=(), retained_targets=()) -> dict:
    """Record results from an explicit trusted executor, never choose a fallback."""
    from backend.core.errors import error_payload
    workspace = Path(workspace_path).resolve()
    test_id = str(args.get("test_id", "")).strip()
    target = str(args.get("target", "")).strip()
    seeds = args.get("seeds", [42]) or [42]
    if not isinstance(seeds, list) or not 1 <= len(seeds) <= 20 or any(type(seed) is not int for seed in seeds):
        return {"error": "seeds must contain between 1 and 20 integer values"}
    seeds = list(dict.fromkeys(seeds))
    timeout = max(1, min(int(args.get("timeout", 120)), 900))
    if not target or target.startswith("-"):
        return {"error": "target must be a pytest file/node target"}
    target_path_text = target.split("::", 1)[0]
    target_path = (workspace / target_path_text).resolve()
    try:
        target_path.relative_to(workspace)
    except ValueError:
        return {"error": "test target escapes workspace"}
    if not target_path.exists() or not target_path.is_file():
        return {"error": f"test target not found: {target_path_text}"}
    suffix = target[len(target_path_text):]
    canonical_path = target_path.relative_to(workspace).as_posix()
    canonical_target = canonical_path + suffix
    inferred = not test_id
    if inferred:
        manifest = TestManifest.load(workspace)
        candidates = _test_ids_for_target(manifest, canonical_target, required_test_ids, retained_targets)
        if len(candidates) > 1:
            return {**error_payload("INVALID_TOOL_ARGUMENTS",
                message="This target is registered under multiple test IDs. Choose the intended test_id.",
                details={"target": canonical_target, "test_ids": candidates[:32]}),
                "effect_state": "not_committed", "execution_state": "not_started"}
        if candidates:
            test_id = candidates[0]
        else:
            target_key = os.path.normcase(canonical_path) + suffix
            test_id = "pytest:auto:" + hashlib.sha256(target_key.encode()).hexdigest()[:24]
            if test_id in required_test_ids or test_id in manifest.records:
                return {**error_payload("INVALID_TOOL_ARGUMENTS",
                    message="Select an explicit test_id for this target.",
                    details={"target": canonical_target}), "effect_state": "not_committed",
                    "execution_state": "not_started"}

    from .validation_evidence import MAX_FILES, workspace_version, version_summary
    declared = args.get("input_files")
    if declared is not None:
        if not isinstance(declared, list) or not all(isinstance(p, str) and p for p in declared):
            return {"error": "input_files must be an explicit list of workspace files"}
        declared = list(dict.fromkeys([*declared, target_path.relative_to(workspace).as_posix()]))
    execution_files = args.get("execution_files")
    if execution_files is not None:
        from backend.core.sandbox_read import relative_parts
        from backend.core.tools.file_operations import PROTECTED_METADATA_PARTS
        if not isinstance(execution_files, list) or len(execution_files) > MAX_FILES:
            return error_payload("TEST_EXECUTION_SCOPE_INVALID")
        selected = {}
        try:
            # Keep pytest's standard project configuration and ancestor hooks
            # in the private view. Imported helpers and test data are explicit.
            configuration = pytest_configuration(workspace, target_path_text)
            for name in [target_path_text, *execution_files, *(declared or []), *configuration]:
                parts = relative_parts(name)
                if any(part.casefold() in PROTECTED_METADATA_PARTS for part in parts):
                    raise ValueError("Execution inputs must be ordinary business files")
                relative = Path(*parts).as_posix()
                selected.setdefault(os.path.normcase(relative), relative)
        except (OSError, ValueError) as exc:
            return error_payload("TEST_EXECUTION_SCOPE_INVALID", message=str(exc))
        declared = list(selected.values())
    validation = workspace_version(workspace, input_files=declared)
    if execution_files is not None and validation.get("state") != "observed":
        return error_payload("TEST_EXECUTION_SCOPE_INVALID", message=validation.get("reason"))
    public = {"test_id": test_id, "target": canonical_target,
              "seeds": seeds, "timeout": timeout}
    if execution_files is not None:
        public["execution_files"] = declared
    executed = execute(workspace, public, validation)
    if not isinstance(executed, dict) or executed.get("error"):
        return executed if isinstance(executed, dict) else error_payload("TEST_PROTOCOL_INVALID")
    rows = executed.get("seed_results")
    import math
    if (not isinstance(rows, list) or len(rows) != len(seeds) or any(
            not isinstance(row, dict) or row.get("seed") != seed or type(row.get("exit_code")) is not int
            or not isinstance(row.get("duration_ms"), (int, float)) or not math.isfinite(row["duration_ms"])
            or row["duration_ms"] < 0 or not isinstance(row.get("output_tail"), str)
            for seed, row in zip(seeds, rows))):
        return error_payload("TEST_PROTOCOL_INVALID")
    results = [SeedResult(row["seed"], row["exit_code"], row["duration_ms"], row["output_tail"][-4000:]) for row in rows]

    after = workspace_version(workspace, input_files=declared)
    if validation != after:
        validation = {"state": "unavailable", "reason": "validation_inputs_changed_during_test"}
    # Persist the aggregate identity and coverage, not one repeated file/hash
    # map per test ID. Revalidation recomputes exactly that declared scope.
    validation = version_summary(validation)
    record = TestRecord(
        test_id=test_id,
        target=canonical_target if inferred else target,
        seeds=seeds,
        results=results,
        last_run_at=datetime.now().isoformat(),
        validation_version=validation,
    )
    manifest = TestManifest(workspace)
    with _manifest_lock(manifest.path):
        if inferred:
            current = TestManifest.load(workspace)
            current_ids = _test_ids_for_target(current, canonical_target, required_test_ids, retained_targets)
            if current_ids not in (candidates, [test_id]) or (test_id not in current_ids and test_id in current.records):
                return {**error_payload("VALIDATION_INPUT_CHANGED",
                    message="The test registration changed during execution. Select the current test again.",
                    details={"target": canonical_target, "test_ids": current_ids[:32]}),
                    "effect_state": "not_committed", "execution_state": "completed"}
            if test_id in current.records:
                record.target = current.records[test_id].target
        if before_record is not None:
            before_record()
        manifest.register(record)
    return {
        "test_id": test_id,
        "target": record.target,
        "passed": record.passed,
        "exit_code": 0 if record.passed else 1,
        "seed_results": [result.to_dict() for result in results],
        "manifest_path": str(manifest.path),
        "validation_version": validation,
        "verification_state": "current" if validation.get("state") == "observed" else "needs_recheck",
        **({"warnings": [{"code": "VALIDATION_INPUT_CHANGED", "message":
            "The test exit result is recorded, but its validation inputs are unknown or changed. Inspect validation_version and rerun with a valid bounded input_files scope."}]}
           if validation.get("state") != "observed" else {}),
    }
