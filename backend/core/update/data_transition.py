"""Bind product-owned resources and run the verified candidate's data adapter.

This coordinator is part of the updater, not the Host transport or the Agent.
It never invents workspace identities or migrates business output files.
"""
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import uuid

from .data_upgrade import DataUpgrade, JOURNAL, _canonical, storage_maintenance
from .manifest import DataCompatibility
from .persistence import atomic_control, read_control
from .transaction import _compat_wire
from .tree import encode
from .validation import fields, reject


ENGINE_VERSION = "0.2.0"


# SHA-256 of the complete canonical data contracts in the published, signed
# manifests. These readers retain unknown config fields, honour all object_refs
# and own the same 13 core state migrations. No version range implies consent
# to downgrade a different writer or to restore an older data snapshot.
_CORE_READERS = {
    "1.0.0-alpha.3.2.1": "6b2018ca2a30fa4986326a935f01023c1fb72fc404c2c066d446c1a921621e56",
    "1.0.0-alpha.3.1.1": "3cbd3831286ba9a112c461e6564939a44a6a347366cd8634df23e0b12d0a9c48",
}


def reviewed_program_rollback(previous_version, previous, current_version, current):
    """Only the admitted engine for this additive transition may attest it."""
    from backend.version import __version__
    from backend.core.storage.migrations import STATE_MIGRATIONS
    from .runtime_contract import runtime_evidence

    if (current_version != __version__ or current_version != "1.0.0-alpha.3.3"
            or _CORE_READERS.get(previous_version) != hashlib.sha256(encode(_compat_wire(previous))).hexdigest()):
        return False
    return (previous.state_migrations == tuple((m.version, m.checksum) for m in STATE_MIGRATIONS)
            and current.state_migrations[:len(STATE_MIGRATIONS)] == previous.state_migrations
            and current.observability_migrations == previous.observability_migrations
            and current.config_schema_version == previous.config_schema_version
            and current.provider_schema_version == previous.provider_schema_version
            and current == DataCompatibility.parse(runtime_evidence()[0]))


@contextmanager
def retain_live_data(store, transaction, previous, current):
    """Check *today's* stores, including projects created since the upgrade."""
    from backend.core.storage.runtime import StorageRuntime
    from .data_migrate import _json
    from .validation import UpdateError

    if not reviewed_program_rollback(transaction["old"]["version"], previous,
                                     transaction["new"]["version"], current):
        reject("UPDATE_REVERSE_MIGRATION_REQUIRED", "The retained reader is not compatible")
    upgrade = reopen_transition(store, transaction)
    if upgrade is None:
        reject("UPDATE_DATA_JOURNAL", "Missing data publication evidence")
    upgrade.recover(committed=True)
    resources = resource_bindings(previous, current)
    # Reuse the same canonical-path, overlap, size and registration checks as
    # forward publication. No new shadow is prepared and no data file is moved.
    live = DataUpgrade(upgrade.directory, transaction["id"], resources)
    for name, path in live.resources.items():
        if (not any(path.is_relative_to(root) for root in store.protected_paths)
                or upgrade.resources.get(name, path) != path):
            reject("UPDATE_DATA_PATH", "Rollback profile changed")
    with storage_maintenance(live.resources):
        try:
            for name, path in live.resources.items():
                if not path.exists():
                    continue
                if name.startswith("db_") and not name.endswith(("_wal", "_shm")):
                    StorageRuntime.require_core_reader(path, state=name.endswith("_state"))
                elif name == "config":
                    raw = _json(path)
                    if raw.get("schema_version", previous.config_schema_version) != previous.config_schema_version:
                        reject("UPDATE_REVERSE_MIGRATION_REQUIRED", "Current settings require a newer reader")
                elif name == "providers" and type(_json(path).get("providers", [])) is not list:
                    reject("UPDATE_DATA_INVALID", "Provider configuration is invalid")
                elif name == "secrets":
                    from backend.core.secret_store import EncryptedSecretStore
                    EncryptedSecretStore._read_payload(path)
        except UpdateError:
            raise
        except Exception:
            reject("UPDATE_REVERSE_MIGRATION_REQUIRED", "Current data cannot be admitted by the retained reader")
        if resources != resource_bindings(previous, current):
            reject("UPDATE_DATA_CHANGED", "The profile changed during rollback checks")
        yield


def executing_engine_version(registration):
    from .bootstrap_contract import ENGINE_DELEGATION_APIS
    return (ENGINE_VERSION if registration.get("bootstrap_api") in ENGINE_DELEGATION_APIS
            else registration["updater_version"])


def resource_bindings(source, target):
    from backend.core.config import ConfigManager
    from backend.core.llm_config import LLMConfigManager
    from backend.core.storage.paths import _default_state_home
    result = {}
    if (source.config_schema_version, source.config_migration_sha256) != (target.config_schema_version, target.config_migration_sha256):
        result["config"] = ConfigManager.default_path()
    if (source.provider_schema_version, source.provider_migration_sha256) != (target.provider_schema_version, target.provider_migration_sha256):
        result.update(providers=LLMConfigManager._config_path().resolve(), secrets=LLMConfigManager._secret_path().resolve())
    # Config evidence also covers storage paths/runtime. Rehearse all known
    # databases when it changes, even if SQL migration numbers did not change.
    writer_changed = source.config_migration_sha256 != target.config_migration_sha256
    changed = [name for name in ("state", "observability") if writer_changed or
               getattr(source, name + "_migrations") != getattr(target, name + "_migrations")]
    if changed:
        homes = [_default_state_home()]
        if os.name == "nt" and not os.environ.get("GITGO_STATE_HOME") and os.environ.get("LOCALAPPDATA"):
            legacy = Path(os.environ["LOCALAPPDATA"]) / "Gitgo/state"
            if legacy.resolve() != homes[0] and legacy.exists(): homes.append(legacy.resolve())
        for index, home in enumerate(homes):
            stores = list((home / "projects").glob("*"))
            shared = home / "shared/knowledge"
            if shared.exists(): stores.append(shared)
            for store in sorted(stores):
                _canonical(store)
                if not store.is_dir(): continue
                if store != shared:
                    try: identity = uuid.UUID(store.name).hex
                    except ValueError: reject("UPDATE_DATA_PATH", "Unrecognized project storage identity")
                else: identity = "shared"
                for name in changed:
                    path = store / (name + ".sqlite3")
                    if not path.exists(): continue
                    key = f"db_{index}_{identity}_{name}"
                    result[key] = path
                    for suffix in ("wal", "shm"):
                        result[key + "_" + suffix] = Path(str(path) + "-" + suffix)
    return result


def prepare_transition(store, directory, source, target, bundle, *, resources=None):
    resources = resource_bindings(source, target) if resources is None else resources
    for path in resources.values():
        if not any(path.is_relative_to(root) for root in store.protected_paths):
            reject("UPDATE_DATA_PATH", "Data resource is outside the installation's protected profile")
    upgrade = DataUpgrade(directory, directory.name, resources)
    shadows = upgrade.prepare()
    plan = directory / "data-migrate-plan.json"
    nonce = uuid.uuid4().hex
    atomic_control(plan, {"schema_version": 1, "nonce": nonce, "transaction_id": directory.name,
                         "source": _compat_wire(source), "resources": {key: str(path) for key, path in shadows.items()}})
    from .health import migrate_candidate_data
    migrate_candidate_data(bundle, directory / "data-probe", plan, nonce)
    upgrade.validate()
    return upgrade


def reopen_transition(store, transaction):
    directory = store.root / "transactions" / transaction["id"]
    path = directory / JOURNAL
    if not path.exists() and not path.is_symlink(): return None
    value = fields(read_control(path), {"schema_version", "transaction_id", "state", "resources"})
    if type(value["resources"]) is not list or len(value["resources"]) > 256:
        reject("UPDATE_DATA_JOURNAL", "Data resource set is invalid")
    resources = {}
    for item in value["resources"]:
        if type(item) is not dict or type(item.get("name")) is not str or type(item.get("source")) is not str:
            reject("UPDATE_DATA_JOURNAL", "Data resource binding is invalid")
        path = _canonical(Path(item["source"]))
        if item["name"] in resources or not any(path.is_relative_to(root) for root in store.protected_paths):
            reject("UPDATE_DATA_PATH", "Data recovery resource differs from registered profile boundaries")
        resources[item["name"]] = path
    upgrade = DataUpgrade(directory, transaction["id"], resources)
    upgrade._read()
    return upgrade
