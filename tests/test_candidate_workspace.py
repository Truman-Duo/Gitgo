from types import SimpleNamespace
import os
import pytest
from backend.core.loop.candidate_workspace import allocate_candidate_workspace, candidate_workspace_root
from backend.core.sandbox import SandboxDenied, child_environment_paths


def test_private_root_does_not_merge_projects_or_move_existing_views(tmp_path_factory):
    base = tmp_path_factory
    state = base / "state"
    ws = base / "workspace"
    ws.mkdir()
    first = SimpleNamespace(state_home=state, project_root=state / "projects" / ("a" * 32), workspace=ws, project_id="a" * 32)
    second = SimpleNamespace(state_home=state, project_root=state / "projects" / ("b" * 32), workspace=ws, project_id="b" * 32)
    root, stage = allocate_candidate_workspace(first, "workspace")
    assert stage.parent == root and stage.is_dir()
    assert candidate_workspace_root(second) != root
    assert root.is_relative_to(state) and not root.is_relative_to(ws)


@pytest.mark.skipif(os.name != "nt", reason="Windows startup limit")
def test_excessive_private_environment_refuses_before_allocation(tmp_path_factory):
    base = tmp_path_factory
    state = base / ("s" * 110) / ("t" * 80)
    paths = SimpleNamespace(state_home=state, project_root=state / "projects" / ("a" * 32), workspace=base / "workspace", project_id="a" * 32)
    with pytest.raises(SandboxDenied, match="startup limit"):
        allocate_candidate_workspace(paths, "document")
    assert not state.exists()
    with pytest.raises(SandboxDenied, match="startup limit"):
        # Also over limit when the CI runner uses a short temp root.
        child_environment_paths(base / ("x" * 230))


@pytest.mark.skipif(os.name != "nt", reason="Windows startup limit")
def test_generated_cache_fits_long_private_workspace(tmp_path_factory, monkeypatch):
    from pathlib import Path
    from backend.core.sandbox import prepare_child_environment

    base = tmp_path_factory
    stage = base / "r"
    previous = stage / ".gitgo" / "sandbox" / "home" / "Local" / "ModuleAnalysisCache"
    # Reproduce a real 262-unit private cache path. No user path may be
    # truncated, moved to a shared directory, or replaced with a short alias.
    stage = base / ("r" + "x" * (262 - len(str(previous).encode("utf-16-le")) // 2))
    stage.mkdir()
    folders = child_environment_paths(stage)
    for key in (*folders, "PSModuleAnalysisCachePath"):
        monkeypatch.setenv(key, os.environ.get(key, ""))
    prepare_child_environment(str(stage))
    cache = Path(os.environ["PSModuleAnalysisCachePath"])
    assert cache.parent == folders["LOCALAPPDATA"] and cache.parent.is_dir()
    assert cache.is_relative_to(stage) and len(str(cache).encode("utf-16-le")) // 2 < 260
    assert Path(os.environ["TEMP"]) == stage / ".gitgo" / "sandbox" / "home" / "Temp"


@pytest.mark.skipif(os.name != "nt", reason="Windows startup limit")
def test_private_startup_limit_counts_utf16_units(tmp_path_factory):
    base = tmp_path_factory
    # A supplementary character occupies two UTF-16 units. The boundary
    # includes the trailing NUL even on long-path-aware Python builds.
    first = base / "r"
    cache = child_environment_paths(first)["LOCALAPPDATA"] / "PSCache.bin"
    padding = 259 - len(str(cache).encode("utf-16-le")) // 2
    child_environment_paths(base / ("r" + "x" * padding))
    with pytest.raises(SandboxDenied, match="startup limit"):
        child_environment_paths(base / ("r" + "x" * (padding - 1) + "\U0001f4c1"))
    with pytest.raises(SandboxDenied, match="startup limit"):
        child_environment_paths(base / ("r" + "x" * (padding + 1)))


def test_rejects_private_root_inside_formal_workspace(tmp_path_factory):
    paths = SimpleNamespace(state_home=tmp_path_factory / "state", project_root=tmp_path_factory / "state" / "projects" / ("a" * 32), workspace=tmp_path_factory, project_id="a" * 32)
    with pytest.raises(SandboxDenied, match="overlaps"):
        allocate_candidate_workspace(paths, "workspace")


def test_actual_child_workspace_cannot_overlap_stage_despite_shared_project_storage(tmp_path_factory):
    base = tmp_path_factory
    paths = SimpleNamespace(project_root=base / "state" / "project", workspace=base / "main")
    # Child and main share storage, but use distinct concrete formal roots.
    with pytest.raises(SandboxDenied, match="overlaps"):
        allocate_candidate_workspace(paths, "workspace", workspace=paths.project_root / "c")
    assert not paths.project_root.exists()
