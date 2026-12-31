import json
from pathlib import Path

import pytest

from backend.version import __version__
from scripts.release_artifacts import validate_versions, package, ci_successor_product
from scripts.render_product_manifest import render_manifest
import hashlib
import subprocess
import zipfile


@pytest.mark.parametrize("version", ["1.0.0-alpha.3.1","1.0.0-alpha.3.2","1.0.0-alpha.3.3","1.0.0-alpha.4","2.0.0","2.0.0-beta.4+ci"])
@pytest.mark.parametrize("platform", ["windows","linux","macos"])
def test_two_version_ci_derives_a_real_successor_without_selecting_a_release(version,platform):
    from backend.core.update.version import Version
    baseline = {"version":version,"windows_version":"1.0.0.5","primary_command":"gitgo"}
    candidate = ci_successor_product(baseline,platform)
    assert Version.parse(candidate["version"]) > Version.parse(version)
    assert tuple(map(int,candidate["windows_version"].split('.'))) > (1,0,0,5)
    assert baseline["version"] == version and baseline["windows_version"] == "1.0.0.5"
    assert candidate["primary_command"] == "gitgo"


def test_ci_file_version_carries_within_windows_component_bounds():
    value = ci_successor_product({"version":"1.0.0-alpha.3.1","windows_version":"1.0.65535.65535"},"windows")
    assert value["windows_version"] == "1.1.0.0"


@pytest.mark.parametrize("field", ["version", "windows_version"])
def test_windows_entry_rejects_stale_payload_before_compiling(tmp_path_factory, field):
    from scripts.build_windows_entries import ROOT, build

    product = dict(validate_versions(ROOT), platform="windows", architecture="x86_64",
                   installation_mode="managed-windows-v1")
    product[field] = "0.0.0" if field == "version" else "0.0.0.0"
    archive = tmp_path_factory / "stale.zip"
    with zipfile.ZipFile(archive, "w") as bundle:
        for name in ("gitgo.exe", "internal/gitgo-host/gitgo-host.exe", "install-managed.ps1",
                     "assets/brand/gitgo.ico", "source-notices/Gitgo-LICENSE.md",
                     "build-manifest.json", "release-trust.json"):
            bundle.writestr(name, b"")
        bundle.writestr("product.json", json.dumps(product))
    with pytest.raises(ValueError, match="version"):
        build(archive, tmp_path_factory / "entries", tmp_path_factory / "no-compiler")
    assert not (tmp_path_factory / "entries").exists()


def fixture(root: Path):
    (root / 'packaging').mkdir()
    (root / 'cli/dashboard').mkdir(parents=True)
    (root / 'packaging/product.json').write_text(json.dumps({'version': __version__, 'windows_version': '1.0.0.2'}))
    (root / 'cli/dashboard/package.json').write_text(json.dumps({'version': __version__}))


def test_versions_must_match_actual_host(tmp_path_factory):
    fixture(tmp_path_factory)
    assert validate_versions(tmp_path_factory)['version'] == __version__
    (tmp_path_factory / 'cli/dashboard/package.json').write_text('{"version":"0.1.0"}')
    with pytest.raises(ValueError, match='disagree'):
        validate_versions(tmp_path_factory)


def test_windows_version_rejects_overflow(tmp_path_factory):
    fixture(tmp_path_factory)
    p = tmp_path_factory / 'packaging/product.json'
    product = json.loads(p.read_text())
    product['windows_version'] = '1.0.0.65536'
    p.write_text(json.dumps(product))
    with pytest.raises(ValueError, match='Windows'):
        validate_versions(tmp_path_factory)


def staging(root):
    fixture(root)
    product = {'schema_version': 2, 'product_id': 'gitgo-terminal',
        'version': __version__, 'windows_version': '1.0.0.2', 'primary_command': 'gitgo',
        'layouts': {'windows': {'dashboard': 'gitgo.exe', 'native_host': 'internal/gitgo-host/gitgo-host.exe'},
                    'macos': {'dashboard': 'gitgo', 'native_host': 'internal/gitgo-host/gitgo-host'}}}
    (root / 'packaging/product.json').write_text(json.dumps(product))
    subprocess.run(['git', 'init', str(root)], check=True, capture_output=True)
    subprocess.run(['git', '-C', str(root), 'add', '.'], check=True)
    subprocess.run(['git', '-C', str(root), '-c', 'user.name=Test', '-c',
                    'user.email=test@local.invalid', 'commit', '-m', 'fixture'], check=True, capture_output=True)
    stage = root / 'stage'
    stage.mkdir()
    manifest = render_manifest(root / 'packaging/product.json', 'windows', 'x86_64')
    (stage / 'product.json').write_text(json.dumps(manifest))
    for name in ['gitgo.exe', 'internal/gitgo-host/gitgo-host.exe', 'dashboard/dist/cli.js',
                 'dashboard/dist/trace.js', 'dashboard/scripts/launch.mjs', 'dashboard/scripts/runtime.mjs']:
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'synthetic test asset')
    return stage


def test_actual_windows_archive_matches_rendered_contract_and_hashes(tmp_path_factory):
    root = tmp_path_factory.resolve()
    stage = staging(root)
    result = package(root, stage, root / 'archives')
    archive = Path(result['archive'])
    assert hashlib.sha256(archive.read_bytes()).hexdigest() == result['sha256']
    with zipfile.ZipFile(archive) as bundle:
        assert bundle.testzip() is None
        manifest = json.loads(bundle.read('build-manifest.json'))
        assert manifest['source']['commit'] == result['source']['commit']
        assert len(manifest['source']['tree']) == 40
        assert manifest['architecture'] == 'x86_64'
        for item in manifest['files']:
            assert hashlib.sha256(bundle.read(item['path'])).hexdigest() == item['sha256']
    with pytest.raises(FileExistsError):
        package(root, stage, root / 'archives')


def test_archive_cannot_include_its_own_output(tmp_path_factory):
    root = tmp_path_factory.resolve()
    stage = staging(root)
    with pytest.raises(ValueError, match='outside'):
        package(root, stage, stage / 'archives')
    assert not (stage / 'archives').exists()


def test_managed_windows_layout_is_explicit_and_cannot_adopt_legacy_uninstaller(tmp_path_factory):
    root = tmp_path_factory.resolve()
    stage = staging(root)
    expected = render_manifest(root / 'packaging/product.json', 'windows', 'x86_64', managed_windows=True)
    assert expected['installation_mode'] == 'managed-windows-v1'
    assert expected['layout']['installer'] == 'install-managed.ps1'
    assert 'uninstaller' not in expected['layout'] and expected['uninstall']['supported'] is False
    (stage / 'product.json').write_text(json.dumps(expected))
    with pytest.raises(ValueError): package(root, stage, root / 'archives')
    with pytest.raises(FileNotFoundError): package(root, stage, root / 'archives', managed_windows=True)
    (stage / 'install-managed.ps1').write_bytes(b'synthetic-installer')
    (stage / 'update-data-contract.json').write_bytes(b'synthetic-evidence')
    assert package(root, stage, root / 'archives', managed_windows=True)['version'] == __version__
    with pytest.raises(ValueError):
        render_manifest(root / 'packaging/product.json', 'macos', 'arm64', managed_windows=True)


@pytest.mark.parametrize('kind', ['metadata', 'missing-host', 'missing-node', 'redirected', 'traversal'])
def test_archive_keeps_platform_metadata_payload_and_scope_checks(tmp_path_factory, kind):
    root = tmp_path_factory.resolve()
    stage = staging(root)
    if kind == 'metadata':
        manifest = json.loads((stage / 'product.json').read_text())
        manifest['version'] = '0.1.0'
        (stage / 'product.json').write_text(json.dumps(manifest))
    elif kind == 'missing-host': (stage / 'internal/gitgo-host/gitgo-host.exe').unlink()
    elif kind == 'missing-node': (stage / 'dashboard/scripts/runtime.mjs').unlink()
    elif kind == 'redirected':
        if __import__('os').name == 'nt': pytest.skip('symlink privilege is environment dependent')
        (stage / 'gitgo.exe').unlink()
        outside = root / 'outside.exe'
        outside.write_bytes(b'outside')
        (stage / 'gitgo.exe').symlink_to(outside)
    else:
        source = root / 'packaging/product.json'
        product = json.loads(source.read_text())
        product['layouts']['windows']['dashboard'] = '../outside.exe'
        source.write_text(json.dumps(product))
        (stage / 'product.json').write_text(json.dumps(render_manifest(source, 'windows', 'x86_64')))
    with pytest.raises((ValueError, FileNotFoundError)):
        package(root, stage, root / 'archives')
    assert not (root / 'archives').exists()
