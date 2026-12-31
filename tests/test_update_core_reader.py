"""State kept in place through a reviewed change of program reader."""
from contextlib import closing
from dataclasses import replace
import sqlite3

import pytest

from backend.core.storage import StorageRuntime
from backend.core.storage.migrations import EXPERIENCE_MIGRATIONS, STATE_CATALOGUE, STATE_MIGRATIONS
from backend.core.storage.protocol import (
    StorageProtocolUnsupported, experience_history, require_legacy_storage_format,
)
from backend.core.update.data_transition import reviewed_program_rollback
from backend.core.update.manifest import DataCompatibility
from backend.core.update.runtime_contract import runtime_evidence


def database():
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


def test_old_core_can_read_and_write_without_owning_experience():
    with closing(database()) as db:
        StorageRuntime._apply_migrations(db, STATE_MIGRATIONS)
        before = [tuple(row) for row in db.execute("SELECT * FROM schema_migrations")]
        db.execute("INSERT INTO projects VALUES('id','work','created','old')")
        StorageRuntime._apply_state_migrations(db)
        assert len(before) == 13
        assert [tuple(row) for row in db.execute("SELECT * FROM schema_migrations")] == before
        assert experience_history(db) == len(EXPERIENCE_MIGRATIONS)
        db.execute("INSERT INTO experience_shared_views(share_id, owner_id, version, published_at, payload_json) "
                   "VALUES('sample','owner','v1','now','{}')")
        # Same reader and writer path as the core-only generation.
        require_legacy_storage_format(db, STATE_MIGRATIONS)
        StorageRuntime._apply_migrations(db, STATE_MIGRATIONS)
        db.execute("UPDATE projects SET updated_at='after-rollback'")
        StorageRuntime._apply_state_migrations(db)
        assert db.execute("SELECT updated_at FROM projects").fetchone()[0] == "after-rollback"
        assert db.execute("SELECT share_id FROM experience_shared_views").fetchone()[0] == "sample"


@pytest.mark.parametrize("tamper", [
    "DELETE FROM experience_schema_migrations WHERE version=16",
    "UPDATE experience_schema_migrations SET checksum='changed' WHERE version=14",
    "INSERT INTO experience_schema_migrations VALUES(19,'future','unknown','now')",
    "DROP TABLE experience_schema_migrations",
    "ALTER TABLE experience_schema_migrations RENAME TO other",
    "DROP TABLE experience_uses",
    "DROP TABLE experience_shared_grants",
])
def test_extension_history_is_never_silently_rebuilt(tamper):
    with closing(database()) as db:
        StorageRuntime._apply_state_migrations(db)
        db.execute(tamper)
        before = db.total_changes
        with pytest.raises(StorageProtocolUnsupported):
            StorageRuntime._apply_state_migrations(db)
        assert db.total_changes == before


def test_simultaneous_first_open_sees_one_complete_snapshot(tmp_path_factory, monkeypatch):
    from backend.core.storage import protocol
    file = tmp_path_factory / "initialising.sqlite3"
    with closing(sqlite3.connect(file, isolation_level=None)) as reader, \
            closing(sqlite3.connect(file, isolation_level=None)) as writer:
        assert reader.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        writer.row_factory = sqlite3.Row
        original = protocol.require_legacy_storage_format
        def finish_other_host(db, migrations):
            length = original(db, migrations)
            if db is reader:
                StorageRuntime._apply_state_migrations(writer)
            return length
        with monkeypatch.context() as patch:
            patch.setattr(protocol, "require_legacy_storage_format", finish_other_host)
            assert experience_history(reader) == 0
        assert not reader.in_transaction
        reader.execute("BEGIN")
        assert experience_history(reader) == len(EXPERIENCE_MIGRATIONS)
        assert reader.in_transaction
        reader.rollback()


def test_combined_development_history_is_preserved_and_excluded_from_rollback():
    with closing(database()) as db:
        StorageRuntime._apply_migrations(db, STATE_CATALOGUE)
        before = [tuple(row) for row in db.execute("SELECT * FROM schema_migrations")]
        StorageRuntime._apply_state_migrations(db)
        assert experience_history(db) is None
        with pytest.raises(StorageProtocolUnsupported, match="unknown_migration"):
            experience_history(db, allow_combined=False)
        assert [tuple(row) for row in db.execute("SELECT * FROM schema_migrations")] == before


def test_partial_extension_install_is_rolled_back_as_one_unit(monkeypatch):
    from backend.core.storage import runtime
    with closing(database()) as db:
        original = runtime._run_migration_sql
        def stop_after_first(connection, sql):
            original(connection, sql)
            if sql == EXPERIENCE_MIGRATIONS[0].sql:
                raise RuntimeError("interrupted")
        with monkeypatch.context() as patch:
            patch.setattr(runtime, "_run_migration_sql", stop_after_first)
            with pytest.raises(RuntimeError, match="interrupted"):
                StorageRuntime._apply_state_migrations(db)
        assert experience_history(db) == 0
        StorageRuntime._apply_state_migrations(db)
        assert experience_history(db) == len(EXPERIENCE_MIGRATIONS)


@pytest.mark.parametrize("version,config,provider", [
    ("1.0.0-alpha.3.2.1", "20076b1dd105e2a7193eb49653349db0bdfea443f14ee3c46e7adce7254464b8",
     "0272a324156efe9c080ff5fa64c23d5cf02af505a17315d67f55e94761578db8"),
    ("1.0.0-alpha.3.1.1", "62f8286421e4457def8dafdfd62ef8d8acb89218299959b39d5234333162e851",
     "36820f1a81bc4970f65c2574e25bd3ce8523b49b4e461e79b18eba41e1d0a795"),
])
def test_program_only_rollback_binds_both_complete_contracts(version, config, provider, monkeypatch):
    from backend import version as product
    release = "1.0.0-alpha.3.3"
    monkeypatch.setattr(product, "__version__", release)
    active = DataCompatibility.parse(runtime_evidence()[0])
    old = replace(active, state_migrations=active.state_migrations[:13],
                  config_migration_sha256=config, provider_migration_sha256=provider)
    assert reviewed_program_rollback(version, old, release, active)
    assert not reviewed_program_rollback("1.0.0", old, release, active)
    assert not reviewed_program_rollback(version, old, "1.0.0", active)
    for change in (dict(config_schema_version=2), dict(provider_schema_version=3),
                   dict(config_migration_sha256="1"*64), dict(provider_migration_sha256="2"*64)):
        assert not reviewed_program_rollback(version, replace(old, **change), release, active)
        assert not reviewed_program_rollback(version, old, release, replace(active, **change))
    assert not reviewed_program_rollback(version, old, release,
                                         replace(active, state_migrations=active.state_migrations[:-1]))
