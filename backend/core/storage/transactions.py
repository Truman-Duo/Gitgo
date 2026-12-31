"""Authoritative SQL transactions; uncertainty never grants another attempt."""
from contextlib import contextmanager

from .models import StorageCommitUnknown


@contextmanager
def authoritative_transaction(connection):
    """Use under the owning database lock; never perform an external effect here.

    State and Observability share outcome handling, not authority. This helper
    neither couples their commits nor makes optional observations authoritative.

    A failed COMMIT response is uncertain even if a later ROLLBACK succeeds.
    Losing the original exception or reusing the writer would erase that fact.
    """
    connection.require_available()
    with _immediate_transaction(connection, connection.quarantine):
        yield connection


def migration_transaction(connection):
    """Use the owning writer's quarantine even during first-open migrations."""
    from .support import _StorageConnection

    if isinstance(connection, _StorageConnection):
        return authoritative_transaction(connection)
    # Plain SQLite connections are disposable schema probes and upgrade
    # shadows. They cannot be reused after an ambiguous commit either.
    return _immediate_transaction(connection, connection.close)


@contextmanager
def _immediate_transaction(connection, quarantine):
    commit_attempted = False
    if connection.in_transaction:
        raise RuntimeError("STATE_TRANSACTION_ALREADY_ACTIVE")
    try:
        connection.execute("BEGIN IMMEDIATE")
        yield connection
        commit_attempted = True
        connection.execute("COMMIT")
    except BaseException as error:
        rollback_failed = False
        try:
            if connection.in_transaction:
                connection.execute("ROLLBACK")
        except BaseException:
            rollback_failed = True
        if commit_attempted or rollback_failed:
            quarantine()
            # Preserve shutdown/cancellation semantics while blocking this writer.
            if not isinstance(error, Exception):
                raise
            raise StorageCommitUnknown(
                "commit" if commit_attempted else "rollback",
                rollback_failed=rollback_failed,
            ) from error
        raise
