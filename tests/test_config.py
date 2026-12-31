"""测试 Config — trial_path, sync_status, 反序列化"""

from __future__ import annotations

import json
from pathlib import Path

from backend.core.config import Config, ConfigManager, ProjectConfig
from backend.models import FileAccessKind, SyncStatus


class TestProjectConfigTrial:
    def test_trial_path_default(self):
        p = ProjectConfig()
        assert p.trial_path == ""

    def test_trial_path_setter_creates_trial_node(self):
        p = ProjectConfig()
        p.trial_path = "/tmp/trial"
        assert p.trial_path == "/tmp/trial"
        assert p.trial is not None
        assert p.trial.file_access.path == "/tmp/trial"

    def test_trial_path_setter_twice(self):
        p = ProjectConfig()
        p.trial_path = "/tmp/trial1"
        p.trial_path = "/tmp/trial2"
        assert p.trial_path == "/tmp/trial2"

    def test_trial_node_initially_none(self):
        p = ProjectConfig()
        assert p.trial is None


class TestProjectConfigSyncStatus:
    def test_sync_status_missing_when_no_path(self):
        p = ProjectConfig()
        assert p.sync_status == SyncStatus.MISSING

    def test_sync_status_empty_when_local_path_missing_git(self, tmp_path_factory):
        p = ProjectConfig()
        p.release.file_access.path = str(tmp_path_factory / "nonexistent")
        assert p.sync_status == SyncStatus.EMPTY

    def test_sync_status_valid_for_local_git_repo(self, git_repo):
        p = ProjectConfig()
        p.release.file_access.path = str(git_repo)
        assert p.sync_status == SyncStatus.VALID

    def test_sync_status_ssh_without_host(self):
        p = ProjectConfig()
        p.release.file_access.kind = FileAccessKind.SSH
        p.release.file_access.path = "/remote/repo"
        assert p.sync_status == SyncStatus.EMPTY

    def test_sync_status_ssh_valid(self):
        p = ProjectConfig()
        p.release.file_access.kind = FileAccessKind.SSH
        p.release.file_access.host = "example.com"
        p.release.file_access.path = "/remote/repo"
        assert p.sync_status == SyncStatus.VALID


class TestProjectConfigFromDict:
    def test_from_dict_with_trial(self):
        d = {
            "name": "P",
            "workspace": {"file_access": {"kind": "local", "path": "/ws"}},
            "release": {"file_access": {"kind": "local", "path": "/bk"}},
            "trial": {"file_access": {"kind": "local", "path": "/tr"}},
            "commit_format": {},
            "force_exclude": [],
        }
        p = ProjectConfig.from_dict(d)
        assert p.trial_path == "/tr"
        assert p.name == "P"

    def test_from_dict_without_trial(self):
        d = {
            "name": "P",
            "workspace": {"file_access": {"kind": "local", "path": "/ws"}},
            "release": {"file_access": {"kind": "local", "path": "/bk"}},
            "commit_format": {},
            "force_exclude": [],
        }
        p = ProjectConfig.from_dict(d)
        assert p.trial is None
        assert p.trial_path == ""


class TestConfigFromDict:
    def test_config_with_trial_project(self, config_json_str):
        d = json.loads(config_json_str)
        cfg = Config.from_dict(d)
        assert len(cfg.projects) == 1
        p = cfg.projects[0]
        assert p.trial_path == "/tmp/trial"
        assert p.trial is not None

    def test_config_language(self, config_json_str):
        d = json.loads(config_json_str)
        cfg = Config.from_dict(d)
        assert cfg.language == "zh"
        assert cfg.verbose is False
        assert cfg.auto_compact is True

    def test_host_tool_preferences_round_trip(self):
        cfg = Config.from_dict({
            "projects": [],
            "external_editor": r"C:\\Tools\\editor.exe",
            "web_search_mode": "auto",
            "web_search_endpoint": "https://search.example.test/search",
        })
        assert cfg.external_editor.endswith("editor.exe")
        assert cfg.web_search_endpoint == "https://search.example.test/search"
        assert cfg.web_search_mode == "auto"


class TestConfigManagerLegacy:
    def test_default_path_fallback(self, monkeypatch):
        import sys
        # 模拟 frozen 环境
        monkeypatch.setattr(sys, "frozen", True, raising=False)
        path = ConfigManager.default_path()
        assert path.name == ConfigManager.CONFIG_FILE

    def test_default_path_is_user_scoped_and_legacy_repo_config_is_migrated(
        self, monkeypatch, tmp_path_factory,
    ):
        workspace = tmp_path_factory / "workspace"
        user_home = tmp_path_factory / "home"
        workspace.mkdir()
        user_home.mkdir()
        legacy = workspace / "gitgo_config.json"
        legacy.write_text('{"projects": [], "verbose": true}', encoding="utf-8")
        monkeypatch.chdir(workspace)
        monkeypatch.setattr(Path, "home", staticmethod(lambda: user_home))
        monkeypatch.delenv("GITGO_CONFIG_PATH", raising=False)

        loaded = ConfigManager.load()

        assert loaded.verbose is True
        assert ConfigManager.default_path() == (user_home / ".gitgo" / "config.json").resolve()
        assert ConfigManager.default_path().exists()
        assert not legacy.exists()
        assert list((user_home / ".gitgo" / "migrations").glob(
            "gitgo_config.json.legacy-imported-*"
        ))

    def test_explicit_config_path_never_scans_or_moves_cwd_legacy_config(
        self, monkeypatch, tmp_path_factory,
    ):
        workspace = tmp_path_factory / "live-workspace"
        isolated = tmp_path_factory / "isolated" / "config.json"
        workspace.mkdir()
        legacy = workspace / "gitgo_config.json"
        legacy.write_text('{"projects": [], "verbose": true}', encoding="utf-8")
        monkeypatch.chdir(workspace)
        monkeypatch.setenv("GITGO_CONFIG_PATH", str(isolated))

        loaded = ConfigManager.load()

        assert loaded.verbose is False
        assert legacy.exists()
        assert not isolated.exists()


def test_legacy_privacy_fields_migrate_to_canonical_outbound_policy():
    project = ProjectConfig.from_dict({
        "name": "P",
        "workspace": {"file_access": {"kind": "local", "path": "/ws"}},
        "force_exclude": ["CLAUDE.md", ".env"],
        "security_scan": {"enabled": False, "severity_threshold": "high"},
        "authorship": {"privacy": {"level": 3, "deep_scan": True}},
    })
    assert project.outbound_policy["enabled"] is False
    assert project.outbound_policy["exclude_paths"] == ["CLAUDE.md", ".env"]
    assert project.outbound_policy["severity_threshold"] == "high"
    assert project.outbound_policy["content_level"] == 3
    assert project.outbound_policy["deep_scan"] is True


def test_external_editor_accepts_only_an_installed_executable_or_default(tmp_path_factory):
    import os
    import pytest
    from backend.core.application import ApplicationServices, OperationError

    ConfigManager.save(Config(projects=[]))
    service = ApplicationServices()
    tmp_path = tmp_path_factory
    app = tmp_path / ("My editor.exe" if os.name == "nt" else "My editor")
    app.touch()
    app.chmod(0o755)
    document = tmp_path / "notes.txt"
    document.touch()
    document.chmod(0o644)
    service.config_set("external_editor", f'"{app}"')
    for invalid in [document, tmp_path, tmp_path / "missing.exe", app.name, f"{app} --wait"]:
        with pytest.raises(OperationError) as failure:
            service.config_set("external_editor", str(invalid))
        assert failure.value.code == "INVALID_EXTERNAL_EDITOR"
        assert service.config_get()["external_editor"] == str(app)
    service.config_set("external_editor", "")
    assert service.config_get()["external_editor"] == ""


def test_keyboard_preset_persists_and_rejects_invalid_updates():
    from backend.core.application import ApplicationServices, OperationError
    import pytest

    for payload in [{}, {"projects": []}, {"keyboard_preset": "unknown"}]:
        assert Config.from_dict(payload).keyboard_preset == "standard"
    ConfigManager.save(Config(projects=[]))
    service = ApplicationServices()
    assert service.config_get()["keyboard_preset"] == "standard"
    for choice in ["portable", "standard"]:
        service.config_set("keyboard_preset", choice)
        assert ConfigManager.load().keyboard_preset == choice
        assert service.config_get("keyboard_preset")["value"] == choice
    for invalid in ["auto", "", True, None, ["portable"], {"preset": "portable"}]:
        with pytest.raises(OperationError) as failure:
            service.config_set("keyboard_preset", invalid)
        assert failure.value.code == "INVALID_VALUE"
        assert ConfigManager.load().keyboard_preset == "standard"


def test_diff_layout_legacy_default_and_saved_config():
    from backend.core.application import ApplicationServices, OperationError
    import pytest

    for payload in [{}, {"projects": []}, {"projects": [], "diff_layout": "unknown"}]:
        assert Config.from_dict(payload).diff_layout == "split"
    ConfigManager.save(Config(projects=[]))
    service = ApplicationServices()
    assert service.config_get()["diff_layout"] == "split"
    for choice in ["unified", "split"]:
        service.config_set("diff_layout", choice)
        assert ConfigManager.load().diff_layout == choice
        assert service.config_get()["diff_layout"] == choice
        assert service.config_get("diff_layout")["value"] == choice
    for invalid in ["auto", "", True, None, ["unified"]]:
        with pytest.raises(OperationError) as failure:
            service.config_set("diff_layout", invalid)
        assert failure.value.code == "INVALID_VALUE"
        assert ConfigManager.load().diff_layout == "split"

def test_keyboard_overrides_roundtrip_and_scoped_conflicts():
    from backend.core.application import ApplicationServices, OperationError
    from backend.core.keyboard_bindings import validate_keyboard_bindings
    import pytest
    value = {"version": 1, "overrides": {"trial.accept": {"key": "j", "ctrl": True},
                                         "formal.delete": {"key": "j", "ctrl": True}}}
    ConfigManager.save(Config(projects=[]))
    service = ApplicationServices()
    service.config_set("keyboard_bindings", value)
    assert ConfigManager.load().keyboard_bindings == value
    assert service.config_get()["keyboard_bindings"] == value
    for invalid in [None, [], {"version": True, "overrides": {}},
                    {"version": 1, "overrides": {"unknown": {"key": "j"}}},
                    {"version": 1, "overrides": {"editor.external": {"key": "j"}}},
                    {"version": 1, "overrides": {"trial.accept": {"key": "c", "ctrl": True}}},
                    {"version": 1, "overrides": {"trial.discard": {"key": "a", "shift": True}}},
                    {"version": 1, "overrides": {"trial.accept": {"key": "j", "ctrl": 1}}}]:
        with pytest.raises(OperationError):
            service.config_set("keyboard_bindings", invalid)
        assert ConfigManager.load().keyboard_bindings == value
    migrated = Config.from_dict({"keyboard_preset": "portable"})
    assert migrated.keyboard_bindings["overrides"]["editor.newline"] == {"key": "return", "meta": True}
    assert validate_keyboard_bindings({"version": 1, "overrides": {}})["overrides"] == {}
