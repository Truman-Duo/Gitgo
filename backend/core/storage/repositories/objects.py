"""Objects repository; uses the injected writer/transaction boundary."""
from __future__ import annotations
import hashlib
import json
import os
import sqlite3
import uuid
from ..transactions import authoritative_transaction
from ..models import StorageBlocked, StorageReferenceMissing
from ..redaction import redact_for_persistence
from .ports import ObjectsPort
from ..support import _utc_now

def put_state_ref(self: ObjectsPort, namespace: str, key: str, value_ref: str) -> None:
    """Store a small authoritative reference, never a large inline body."""
    self._ensure_open()
    if not namespace or not key or not value_ref:
        raise ValueError("namespace, key and value_ref are required")
    logical = len(namespace) + len(key) + len(value_ref)
    self._reserve_authoritative_write(logical)
    with self._state_lock:
        self._state.execute(
            """INSERT INTO storage_kv(namespace, key, value_ref, updated_at)
               VALUES(?, ?, ?, ?)
               ON CONFLICT(namespace, key) DO UPDATE SET
                   value_ref=excluded.value_ref,
                   updated_at=excluded.updated_at""",
            (namespace, key, value_ref, _utc_now()),
        )


def get_state_ref(self: ObjectsPort, namespace: str, key: str) -> str | None:
    self._ensure_open()
    with self._state_lock:
        row = self._state.execute(
            "SELECT value_ref FROM storage_kv WHERE namespace=? AND key=?",
            (namespace, key),
        ).fetchone()
    return str(row[0]) if row is not None else None



def release_state_ref(self: ObjectsPort, namespace: str, key: str, *, expected_ref: str) -> bool:
    """Release only the caller's exact GC root; never a replacement owner."""
    self._ensure_open()
    if not namespace or not key or not expected_ref:
        raise ValueError("namespace, key and expected_ref are required")
    self._reserve_authoritative_write(len(namespace) + len(key) + len(expected_ref))
    with self._state_lock:
        cursor = self._state.execute(
            "DELETE FROM storage_kv WHERE namespace=? AND key=? AND value_ref=?",
            (namespace, key, expected_ref))
        return cursor.rowcount == 1


def compare_state_ref(self: ObjectsPort, namespace: str, key: str,
                      value_ref: str, *, expected_ref: str | None) -> bool:
    """Advance one expected head without retaining every historic snapshot."""
    return _publish_state_head(self, namespace, key, value_ref,
                               expected_ref=expected_ref)


def commit_state_revision(self: ObjectsPort, namespace: str, key: str,
                          value_ref: str, *, expected_ref: str | None,
                          revision_key: str, related_refs: tuple[str, ...] = ()) -> bool:
    """Retain an immutable revision and advance its expected head atomically."""
    if not revision_key or key == revision_key:
        raise ValueError("distinct head and revision keys are required")
    return _publish_state_head(self, namespace, key, value_ref,
                               expected_ref=expected_ref, revision_key=revision_key, related_refs=related_refs)


def _publish_state_head(self, namespace, key, value_ref, *, expected_ref, revision_key=None, related_refs=()):
    self._ensure_open()
    if not namespace or not key:
        raise ValueError("namespace and key are required")
    self.read_blob(value_ref)
    if not isinstance(related_refs, tuple) or len(related_refs) > 65536:
        raise ValueError("bounded immutable state closure required")
    digests = set()
    for reference in related_refs:
        if (not isinstance(reference, str) or not reference.startswith('sha256:') or len(reference) != 71
                or any(c not in '0123456789abcdef' for c in reference[7:])):
            raise ValueError("exact state closure reference required")
        digests.add(reference[7:])
    self._reserve_authoritative_write(len(namespace) + len(key) + len(revision_key or "") + 2 * len(value_ref) + 256 * len(digests))
    with self._state_lock:
        with authoritative_transaction(self._state):
            row = self._state.execute(
                "SELECT value_ref FROM storage_kv WHERE namespace=? AND key=?",
                (namespace, key)).fetchone()
            current = str(row[0]) if row else None
            if current != expected_ref:
                return False
            for digest in digests:
                if self._state.execute('SELECT 1 FROM objects WHERE digest=?', (digest,)).fetchone() is None:
                    raise ValueError("state closure object is not registered")
            now = _utc_now()
            if revision_key is not None:
                prior = self._state.execute(
                    "SELECT value_ref FROM storage_kv WHERE namespace=? AND key=?",
                    (namespace, revision_key)).fetchone()
                if prior is not None and str(prior[0]) != value_ref:
                    raise ValueError("immutable revision key already exists")
                self._state.execute(
                    "INSERT OR IGNORE INTO storage_kv(namespace,key,value_ref,updated_at) VALUES(?,?,?,?)",
                    (namespace, revision_key, value_ref, now))
            for digest in digests:
                self._state.execute(
                    'INSERT OR IGNORE INTO object_refs(owner_type,owner_id,field_name,digest,created_at) VALUES(?,?,?,?,?)',
                    ('state_revision', value_ref, 'closure/' + digest, digest, now))
            self._state.execute(
                "INSERT INTO storage_kv(namespace,key,value_ref,updated_at) VALUES(?,?,?,?) "
                "ON CONFLICT(namespace,key) DO UPDATE SET value_ref=excluded.value_ref,updated_at=excluded.updated_at",
                (namespace, key, value_ref, now))
    return True


def commit_state_batch(self: ObjectsPort, namespace: str, updates: list[dict]) -> bool:
    """Publish related CAS heads and immutable revisions in one transaction.

    Compare every head before writing any. A conflict or storage failure leaves
    all authoritative roots unchanged; blob creation is not publication.
    """
    self._ensure_open()
    if not namespace or not isinstance(updates, list) or not 1 <= len(updates) <= 8:
        raise ValueError('bounded state publication required')
    keys = set()
    for update in updates:
        if (not isinstance(update, dict) or set(update) - {'key', 'value_ref', 'expected_ref', 'revision_key'}
                or not {'key', 'value_ref', 'expected_ref'}.issubset(update)):
            raise ValueError('exact state publication preconditions required')
        for key in [update['key'], *([update['revision_key']] if update.get('revision_key') else [])]:
            if not isinstance(key, str) or not key or key in keys:
                raise ValueError('distinct state publication keys required')
            keys.add(key)
        self.read_blob(update['value_ref'])
        if update['expected_ref'] is not None and not isinstance(update['expected_ref'], str):
            raise ValueError('invalid expected state reference')
    self._reserve_authoritative_write(len(namespace) * len(keys) + sum(map(len, keys)) + 512 * len(updates))
    with self._state_lock:
        with authoritative_transaction(self._state):
            for update in updates:
                row = self._state.execute('SELECT value_ref FROM storage_kv WHERE namespace=? AND key=?',
                    (namespace, update['key'])).fetchone()
                if (str(row[0]) if row else None) != update['expected_ref']:
                    return False
                if update.get('revision_key'):
                    prior = self._state.execute('SELECT value_ref FROM storage_kv WHERE namespace=? AND key=?',
                        (namespace, update['revision_key'])).fetchone()
                    if prior is not None and str(prior[0]) != update['value_ref']:
                        raise ValueError('immutable revision key already exists')
            now = _utc_now()
            for update in updates:
                if update.get('revision_key'):
                    self._state.execute('INSERT OR IGNORE INTO storage_kv(namespace,key,value_ref,updated_at) VALUES(?,?,?,?)',
                        (namespace, update['revision_key'], update['value_ref'], now))
                self._state.execute('INSERT INTO storage_kv(namespace,key,value_ref,updated_at) VALUES(?,?,?,?) '
                    'ON CONFLICT(namespace,key) DO UPDATE SET value_ref=excluded.value_ref,updated_at=excluded.updated_at',
                    (namespace, update['key'], update['value_ref'], now))
    return True



def list_state_refs(self: ObjectsPort, namespace: str, *, prefix: str,
                    after: str = "", limit: int = 50) -> list[dict]:
    """Bounded literal-prefix scan; keys can be used as continuation cursors."""
    self._ensure_open()
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("limit must be between 1 and 100")
    with self._state_lock:
        rows = self._state.execute(
            "SELECT key,value_ref FROM storage_kv WHERE namespace=? "
            "AND substr(key,1,?)=? AND key>? ORDER BY key LIMIT ?",
            (namespace, len(prefix), prefix, after, limit)).fetchall()
    return [{"key": str(row[0]), "value_ref": str(row[1])} for row in rows]


def _write_blob_file(
    self, data: bytes, *, media_type: str = "application/octet-stream"
) -> dict:
    """Write one immutable file without opening a SQLite transaction."""
    self._ensure_open()
    self._state.require_available()
    if len(data) > self.policy.max_cas_object_bytes:
        raise StorageBlocked("cas_object_too_large")
    digest = hashlib.sha256(data).hexdigest()
    target = self.paths.cas_dir / digest[:2] / digest[2:]
    with self._cas_lock:
        if not target.exists():
            health = self.check_health()
            if health.cas_bytes + len(data) > self.policy.cas_max_bytes:
                raise StorageBlocked("cas_capacity_exceeded")
            if health.total_bytes + len(data) > self.policy.total_max_bytes:
                raise StorageBlocked("project_storage_capacity_exceeded")
            target.parent.mkdir(parents=True, exist_ok=True)
            # A sibling temporary needs uniqueness, not the full 62-character
            # content hash again. Keep it inside Windows' supported path budget.
            temporary = target.with_name(f".{uuid.uuid4().hex}.tmp")
            try:
                with temporary.open("xb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                try:
                    os.replace(temporary, target)
                except PermissionError:
                    # Separate project runtimes have separate in-process CAS
                    # locks. Windows can refuse replace when another writer
                    # has just published/opened this same immutable object.
                    # Accept only exact bytes, never an arbitrary permission
                    # error, partial file, or conflicting content.
                    if not target.is_file() or target.read_bytes() != data:
                        raise
                with self._health_lock:
                    if self._cas_bytes_hint is not None:
                        self._cas_bytes_hint += len(data)
            finally:
                temporary.unlink(missing_ok=True)
    return {
        "digest": digest,
        "ref": f"sha256:{digest}",
        "byte_length": len(data),
        "media_type": media_type,
        "created_at": _utc_now(),
    }


def _encoded_object(value: object) -> bytes:
    return json.dumps(
        redact_for_persistence(value),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")


def _register_object(connection: sqlite3.Connection, descriptor: dict) -> None:
    connection.execute(
        """INSERT INTO objects(digest, byte_length, media_type, created_at)
           VALUES(?, ?, ?, ?) ON CONFLICT(digest) DO NOTHING""",
        (
            descriptor["digest"], descriptor["byte_length"],
            descriptor["media_type"], descriptor["created_at"],
        ),
    )


def put_blob(self: ObjectsPort, data: bytes, *, media_type: str = "application/octet-stream") -> str:
    """Write an immutable plaintext CAS object once and return its SHA-256 ref."""
    descriptor = self._write_blob_file(data, media_type=media_type)
    with self._state_lock:
        known = self._state.execute(
            "SELECT 1 FROM objects WHERE digest=?", (descriptor["digest"],)
        ).fetchone()
        if known is None:
            self._reserve_authoritative_write(256)
            self._register_object(self._state, descriptor)
    return str(descriptor["ref"])


def read_blob(self: ObjectsPort, ref: str, *, repair: bool = True) -> bytes:
    self._ensure_open()
    if not ref.startswith("sha256:"):
        raise ValueError("unsupported object reference")
    digest = ref.removeprefix("sha256:")
    if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
        raise ValueError("invalid SHA-256 object reference")
    path = self.paths.cas_dir / digest[:2] / digest[2:]
    try:
        if repair:
            return path.read_bytes()
        # Checkpoint lifecycle validation cannot create a missing object or
        # accept corrupt bytes under the old name. Native generation pinning
        # is a separate future CAS protocol requirement.
        with path.open("rb") as handle:
            data = handle.read(self.policy.max_cas_object_bytes + 1)
        if len(data) > self.policy.max_cas_object_bytes:
            raise StorageBlocked("cas_object_too_large")
        if hashlib.sha256(data).hexdigest() != digest:
            raise StorageBlocked("cas_object_digest_mismatch")
        return data
    except FileNotFoundError:
        restored = self._restore_canonical_blob(digest) if repair else None
        if restored is not None:
            return restored
        reason = f"missing:{digest}"
        with self._health_lock:
            self._cas_reference_reasons[digest] = reason
        raise StorageReferenceMissing(ref, str(path)) from None


def _restore_canonical_blob(self: ObjectsPort, digest: str) -> bytes | None:
    """Restore only tiny canonical JSON values proven by their digest.

    Empty split checkpoint components were historically shared by digest
    and could be collected by the old shallow GC.  Their bytes are fully
    determined by the hash, so restoring them is lossless.  Unknown content
    is never guessed.
    """
    candidates = (
        self._encoded_object({}), self._encoded_object([]),
        self._encoded_object(None), self._encoded_object(""),
        self._encoded_object(False), self._encoded_object(True),
    )
    data = next(
        (candidate for candidate in candidates
         if hashlib.sha256(candidate).hexdigest() == digest),
        None,
    )
    if data is None:
        return None
    target = self.paths.cas_dir / digest[:2] / digest[2:]
    with self._cas_lock:
        if target.exists():
            return target.read_bytes()
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(f".{uuid.uuid4().hex}.repair.tmp")
        try:
            with temporary.open("xb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, target)
            with self._health_lock:
                if self._cas_bytes_hint is not None:
                    self._cas_bytes_hint += len(data)
                self._cas_reference_reasons.pop(digest, None)
        finally:
            temporary.unlink(missing_ok=True)
    return data


def put_tool_result(
    self,
    content: str,
    *,
    process_id: str = "",
    task_id: str = "",
    tool_name: str = "",
    media_type: str = "application/json",
) -> dict:
    """Persist one oversized tool result as a content-addressed object.

    The locator is stable across retries and duplicate results. Ownership is
    recorded separately so deduplication never erases task/process lineage.
    """
    self._ensure_open()
    encoded = str(content).encode("utf-8")
    descriptor = self._write_blob_file(encoded, media_type=media_type)
    locator = f"tool-result:{descriptor['ref']}"
    now = _utc_now()
    self._reserve_authoritative_write(1024)
    with self._state_lock:
        with authoritative_transaction(self._state):
            self._register_object(self._state, descriptor)
            self._state.execute(
                """INSERT INTO tool_result_objects(
                       locator, content_ref, media_type, byte_length,
                       char_length, created_at
                   ) VALUES(?, ?, ?, ?, ?, ?)
                   ON CONFLICT(locator) DO NOTHING""",
                (
                    locator, descriptor["ref"], media_type,
                    len(encoded), len(str(content)), now,
                ),
            )
            self._state.execute(
                """INSERT INTO tool_result_owners(
                       locator, process_id, task_id, tool_name, created_at
                   ) VALUES(?, ?, ?, ?, ?)
                   ON CONFLICT(locator, process_id, task_id, tool_name)
                   DO NOTHING""",
                (locator, process_id, task_id, tool_name, now),
            )
    return {
        "locator": locator,
        "digest": descriptor["digest"],
        "media_type": media_type,
        "byte_length": len(encoded),
        "total_chars": len(str(content)),
    }


def read_tool_result(
    self,
    locator: str,
    *,
    offset: int = 0,
    max_chars: int = 24_000,
    json_pointer: str = "",
    query: str = "",
    owner_process_id: str = "",
    owner_tool_name: str = "",
) -> dict:
    """Read a bounded page from an addressable tool result.

    Paging is calculated against the final JSON transport size, preventing
    a page from recursively entering the generic spill path.
    """
    self._ensure_open()
    if not str(locator).startswith("tool-result:sha256:"):
        raise ValueError("locator must be tool-result:sha256:<digest>")
    if owner_tool_name and not owner_process_id:
        raise ValueError("tool result provenance requires a process owner")
    with self._state_lock:
        row = self._state.execute(
            """SELECT content_ref, media_type, byte_length, char_length
               FROM tool_result_objects WHERE locator=?""",
            (str(locator),),
        ).fetchone()
    if owner_process_id:
        with self._state_lock:
            owner_sql = "SELECT 1 FROM tool_result_owners WHERE locator=? AND process_id=?"
            owner_args = (str(locator), str(owner_process_id))
            if owner_tool_name:
                owner_sql += " AND tool_name=?"
                owner_args += (owner_tool_name,)
            owned = self._state.execute(owner_sql + " LIMIT 1", owner_args).fetchone()
        if owned is None:
            raise KeyError("tool result not owned by this process")
    if row is None:
        raise KeyError(f"tool result not found: {locator}")
    content = self.read_blob(str(row["content_ref"])).decode("utf-8")
    selected_pointer = str(json_pointer or "").strip()
    if selected_pointer:
        value: object = json.loads(content)
        if selected_pointer != "/":
            if not selected_pointer.startswith("/"):
                raise ValueError("json_pointer must be empty, '/', or start with '/'")
            for raw_part in selected_pointer[1:].split("/"):
                part = raw_part.replace("~1", "/").replace("~0", "~")
                if isinstance(value, list):
                    value = value[int(part)]
                elif isinstance(value, dict):
                    value = value[part]
                else:
                    raise ValueError("json_pointer traverses a scalar value")
        content = json.dumps(
            value, ensure_ascii=False, sort_keys=True, indent=2,
        )
    needle = str(query or "")
    query_match = None
    if needle:
        found = content.casefold().find(needle.casefold(), max(0, int(offset or 0)))
        if found < 0:
            return {
                "locator": locator,
                "media_type": str(row["media_type"]),
                "json_pointer": selected_pointer,
                "query": needle,
                "match": None,
                "content": "",
                "offset": 0,
                "next_offset": None,
                "total_chars": len(content),
                "truncated": False,
            }
        query_match = found
        offset = max(0, found - 500)
    start = max(0, int(offset or 0))
    if start > len(content):
        raise ValueError("offset is beyond the tool result")
    requested = max(1_000, min(int(max_chars or 24_000), 100_000))
    end = min(len(content), start + requested)
    while True:
        result = {
            "locator": locator,
            "media_type": str(row["media_type"]),
            "json_pointer": selected_pointer,
            "query": needle,
            "match": query_match,
            "content": content[start:end],
            "offset": start,
            "next_offset": end if end < len(content) else None,
            "total_chars": len(content),
            "truncated": end < len(content),
        }
        if len(json.dumps(result, ensure_ascii=False)) <= 28_000 or end - start <= 1_000:
            result["transport_page_limited"] = end < min(
                len(content), start + requested,
            )
            return result
        end = start + max(1_000, int((end - start) * 0.75))
