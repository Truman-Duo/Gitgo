"""Read-only format admission before migrations, salvage or replacement.

CAS lifecycle v2 is deliberately NOT supported yet. Recognizing its guard
must never register a compatibility function that admits legacy writers.
There is no upgrade/activation API in this increment.
"""
from __future__ import annotations

import sqlite3
from typing import Iterable

from .migrations import EXPERIENCE_MIGRATIONS, STATE_CATALOGUE, STATE_MIGRATIONS, Migration
from .models import StorageBlocked


class StorageProtocolUnsupported(StorageBlocked):
    code = "STORAGE_PROTOCOL_UNSUPPORTED"

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(f"{self.code}: {reason}; use a compatible storage runtime")


def require_legacy_storage_format(
    connection: sqlite3.Connection, migrations: Iterable[Migration],
) -> int:
    """Reject guarded or newer stores without changing schema or running a UDF.

    Call before writer PRAGMAs and before creating a salvage destination. A
    missing or unreadable history is not evidence that a guarded store is new.
    SQLite errors propagate; callers must not turn them into empty history.
    """
    # SQLite object lookup is ASCII case-insensitive; sqlite_schema preserves
    # the spelling used to create an object. Inspect all application objects
    # so missing history cannot hide an already populated database either.
    objects = [(name, kind) for name, kind in connection.execute(
        'SELECT lower(name), type FROM sqlite_schema',
    ).fetchall() if not name.startswith('sqlite_')]
    reserved = {'schema_migration_records', 'storage_protocol', 'schema_migrations_append'}
    if any(name in reserved for name, _ in objects):
        raise StorageProtocolUnsupported("guarded_format")
    history = [kind for name, kind in objects if name == 'schema_migrations']
    other_objects = [name for name, _ in objects if name != 'schema_migrations']
    if not history:
        if other_objects:
            raise StorageProtocolUnsupported('missing_history')
        return 0
    if history != ['table']:
        raise StorageProtocolUnsupported("guarded_history")
    migrations = tuple(migrations)
    known = {migration.version: migration.checksum for migration in migrations}
    rows = connection.execute(
        'SELECT version, checksum FROM schema_migrations ORDER BY version',
    ).fetchall()
    if not rows and other_objects:
        raise StorageProtocolUnsupported('empty_history')
    for version, checksum in rows:
        if type(version) is not int:
            raise StorageProtocolUnsupported('invalid_history')
        if version not in known:
            raise StorageProtocolUnsupported("unknown_migration")
        if checksum != known[version]:
            raise RuntimeError(f"Migration checksum mismatch at version {version}")
    if [row[0] for row in rows] != [migration.version for migration in migrations[:len(rows)]]:
        raise StorageProtocolUnsupported('non_prefix_history')
    return len(rows)


def experience_history(connection: sqlite3.Connection, *, allow_combined: bool = True) -> int | None:
    """Admit the two histories before any writer PRAGMA or DDL.

    Pre-release projects may have the exact combined prefix in their original
    ledger. Never truncate or renumber those records. They still need a reader
    that supports that ledger and cannot be handed to a core-only predecessor.
    """
    # Inspect the core and extension in the same snapshot. A second Host may
    # finish initialisation between the two SELECTs. Do not end an existing
    # transaction owned by migration, backup or maintenance.
    if connection.in_transaction:
        return _read_experience_history(connection, allow_combined)
    connection.execute("BEGIN")
    try:
        return _read_experience_history(connection, allow_combined)
    finally:
        connection.execute("ROLLBACK")


def _read_experience_history(connection: sqlite3.Connection, allow_combined: bool) -> int | None:
    core = require_legacy_storage_format(connection, STATE_CATALOGUE if allow_combined else STATE_MIGRATIONS)
    objects = [(name, kind) for name, kind in connection.execute(
        "SELECT lower(name), type FROM sqlite_schema WHERE lower(name) GLOB 'experience_*'"
    )]
    ledger = [kind for name, kind in objects if name == 'experience_schema_migrations']
    if core > len(STATE_MIGRATIONS):
        if ledger:
            raise StorageProtocolUnsupported('mixed_experience_history')
        return None
    if not objects:
        return 0
    if core != len(STATE_MIGRATIONS) or ledger != ['table']:
        raise StorageProtocolUnsupported('missing_experience_history')
    rows = connection.execute(
        "SELECT version, name, checksum FROM experience_schema_migrations ORDER BY version LIMIT 257"
    ).fetchall()
    expected = [(item.version, item.name, item.checksum) for item in EXPERIENCE_MIGRATIONS[:len(rows)]]
    if not rows or [tuple(row) for row in rows] != expected or any(type(row[0]) is not int for row in rows):
        raise StorageProtocolUnsupported('invalid_experience_history')
    tables = {name for name, kind in objects if kind == "table"}
    for version, names in (
        (14, {"experience_cases"}),
        (15, {"experience_pending", "experience_shared_views", "experience_shared_grants",
              "experience_shared_egress"}),
        (16, {"experience_uses", "experience_corrections"}),
    ):
        if rows[-1][0] >= version and not names <= tables:
            raise StorageProtocolUnsupported("missing_experience_tables")
    return len(rows)
