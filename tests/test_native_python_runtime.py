from pathlib import Path
from types import SimpleNamespace
import sys

import pytest

import pytest

from backend.core import native_python_runtime as runtime


def test_embedded_reader_excludes_unrelated_dependencies_and_developer_files(tmp_path_factory):
    tmp_path = tmp_path_factory
    for name in ('python.exe', 'python312.dll', 'python312.zip', 'python312._pth', '_ctypes.pyd'):
        (tmp_path / name).write_bytes(b'runtime')
    (tmp_path / 'notes.txt').write_text('private developer evidence')
    package = tmp_path / 'full-packages' / 'unrelated'
    package.mkdir(parents=True)
    (package / 'secret.txt').write_text('not an input to a reader')
    selected, parents = runtime.reader_python_roots(tmp_path, 'read_file', 'note.txt',
                                                  executable=tmp_path / 'python.exe')
    assert {p.name for p in selected} == {'python.exe', 'python312.dll', 'python312.zip', 'python312._pth', '_ctypes.pyd'}
    assert parents == [tmp_path]
    assert not any(package.is_relative_to(p) for p in selected)


def test_regular_python_keeps_stdlib_but_not_site_packages(tmp_path_factory):
    tmp_path = tmp_path_factory
    (tmp_path / 'python.exe').touch()
    library = tmp_path / 'Lib'
    library.mkdir()
    (library / 'json').mkdir()
    (library / 'os.py').touch()
    (library / 'site-packages').mkdir()
    (tmp_path / 'DLLs').mkdir()
    selected, parents = runtime.reader_python_roots(tmp_path, 'list_files', '.',
                                                  executable=tmp_path / 'python.exe')
    assert library in parents
    assert library / 'json' in selected and library / 'os.py' in selected
    assert tmp_path / 'DLLs' in selected
    assert library not in selected and library / 'site-packages' not in selected


def test_conda_reader_selects_only_native_reader_dlls(tmp_path_factory):
    prefix = tmp_path_factory
    python = prefix / 'python.exe'
    python.touch()
    bindir = prefix / 'Library' / 'bin'
    bindir.mkdir(parents=True)
    for name in ('ffi.dll', 'sqlite3.dll', 'unrelated.dll', 'admin.exe'):
        (bindir / name).touch()
    files, shallow = runtime.reader_python_roots(prefix, 'read_file', 'note.txt', executable=python)
    assert set(files) == {python} and bindir not in shallow
    (prefix / 'conda-meta').mkdir()
    files, shallow = runtime.reader_python_roots(prefix, 'read_file', 'note.txt', executable=python)
    assert set(files) == {python, bindir / 'ffi.dll', bindir / 'sqlite3.dll'}
    assert set(shallow) == {prefix, bindir}


@pytest.mark.parametrize('component', ['Library', 'Library/bin', 'Library/bin/ffi.dll'])
def test_conda_reader_rejects_reparse_points(tmp_path_factory, monkeypatch, component):
    from backend.core.sandbox import SandboxDenied
    prefix = tmp_path_factory
    (prefix / 'conda-meta').mkdir()
    (prefix / 'Library/bin').mkdir(parents=True)
    (prefix / 'Library/bin/ffi.dll').touch()
    python = prefix / 'python.exe'
    python.touch()
    original = Path.lstat

    def simulated_reparse(path):
        result = original(path)
        if path == prefix / component:
            return SimpleNamespace(st_mode=result.st_mode, st_file_attributes=0x400)
        return result

    monkeypatch.setattr(Path, 'lstat', simulated_reparse)
    with pytest.raises(SandboxDenied) as denied:
        runtime.reader_python_roots(prefix, 'read_file', 'note.txt', executable=python)
    assert denied.value.code == 'SANDBOX_POLICY_INVALID'


def test_venv_launcher_is_available_without_granting_scripts(tmp_path_factory, monkeypatch):
    import sys
    scripts = tmp_path_factory / 'Scripts'
    scripts.mkdir()
    executable = scripts / 'python.exe'
    executable.touch()
    config = tmp_path_factory / 'pyvenv.cfg'
    config.write_text('home = base-python')
    (scripts / 'unrelated.exe').touch()
    monkeypatch.setattr(sys, 'executable', str(executable))
    selected, parents = runtime.reader_python_roots(tmp_path_factory, 'read_file', 'note.txt')
    assert executable in selected and config in selected
    assert scripts in parents and scripts not in selected
    assert scripts / 'unrelated.exe' not in selected


def test_format_imports_are_selected_only_for_document_adapter(tmp_path_factory, monkeypatch):
    tmp_path = tmp_path_factory
    (tmp_path / 'python.exe').touch()
    packages = tmp_path / 'packages'
    packages.mkdir()
    docx = packages / 'docx'
    docx.mkdir()
    extension = packages / 'typing_extensions.py'
    extension.touch()
    requested = []
    def spec(name):
        requested.append(name)
        if name == 'docx':
            return SimpleNamespace(submodule_search_locations=[str(docx)], origin=str(docx / '__init__.py'))
        if name == 'typing_extensions':
            return SimpleNamespace(submodule_search_locations=None, origin=str(extension))
    monkeypatch.setattr(runtime, 'find_spec', spec)
    text, _ = runtime.reader_python_roots(tmp_path, 'read_file', 'sample.docx',
                                         executable=tmp_path / 'python.exe')
    assert requested == [] and docx not in text
    document, parents = runtime.reader_python_roots(tmp_path, 'document_open', 'sample.DOCX',
                                                   executable=tmp_path / 'python.exe')
    assert docx in document and extension in document and packages in parents
    assert set(requested) == {'docx', 'lxml', 'typing_extensions'}


def test_source_reader_layout_does_not_change_producer_or_packaged_roots(tmp_path_factory, monkeypatch):
    tmp_path = tmp_path_factory
    import sys
    from backend.core import sandbox_access as access
    backend = tmp_path / 'code' / 'backend'
    backend.mkdir(parents=True)
    prefix = tmp_path / 'python'
    prefix.mkdir()
    (prefix / 'python.exe').touch()
    (prefix / 'full-packages').mkdir()
    old = ([backend, prefix], [backend.parent])
    monkeypatch.setattr(access, 'native_runtime_access', lambda: old)
    monkeypatch.setattr(sys, 'prefix', str(prefix))
    monkeypatch.setattr(sys, 'base_prefix', str(prefix))
    monkeypatch.setattr(sys, 'executable', str(prefix / 'python.exe'))
    roots, parents = access.native_read_runtime_access('read_file', 'note.txt')
    assert backend in roots and prefix / 'python.exe' in roots
    assert prefix not in roots and prefix in parents
    assert access.native_runtime_access() == old
    monkeypatch.setattr(sys, 'frozen', True, raising=False)
    assert access.native_read_runtime_access('read_file', 'note.txt') == old
    assert access.native_document_runtime_access('.docx') == old


def _package(site, name):
    path = site / name
    path.mkdir(parents=True)
    (path / '__init__.py').write_text("raise AssertionError('must not import in Host')")
    return path


def test_document_dependencies_are_format_specific_in_owned_runtime(tmp_path_factory, monkeypatch):
    from backend.core import sandbox_access as access
    root = tmp_path_factory / 'embedded'
    code = _package(root, 'backend')
    packages = {name: _package(root, name) for name in
                ('docx', 'lxml', 'pptx', 'PIL', 'xlsxwriter', 'openpyxl', 'et_xmlfile',
                 'reportlab', 'charset_normalizer', 'pypdf', 'unrelated')}
    for name in ('python.exe', 'python312.dll', 'python312.zip', 'python312._pth',
                 'typing_extensions.py', 'private.txt'):
        (root / name).touch()
    (root / 'lxml.libs').mkdir()
    (root / 'unrelated.libs').mkdir()
    monkeypatch.setattr(access, 'native_runtime_access', lambda: ([root], []))
    cases = {
        '.DOCX': {'docx', 'lxml', 'lxml.libs', 'typing_extensions.py'},
        '.pptx': {'pptx', 'lxml', 'lxml.libs', 'PIL', 'xlsxwriter', 'typing_extensions.py'},
        '.xlsx': {'openpyxl', 'et_xmlfile', 'lxml', 'lxml.libs', 'PIL'},
        '.pdf': {'reportlab', 'PIL', 'charset_normalizer'},
        '../unrelated': set(),
    }
    cases['.xlsm'] = cases['.xlsx']
    for suffix, expected in cases.items():
        selected, shallow = access.native_document_runtime_access(suffix)
        assert shallow == [root]
        assert code in selected and packages['unrelated'] not in selected
        assert {p.name for p in selected} == expected | {
            'backend', 'python.exe', 'python312.dll', 'python312.zip', 'python312._pth'}
        assert all(p.parent == root for p in selected)


def test_document_site_packages_and_owned_import_roots(tmp_path_factory, monkeypatch):
    from backend.core import sandbox_access as access
    prefix = tmp_path_factory / 'env'
    site = prefix / 'Lib' / 'site-packages'
    docx = _package(site, 'docx')
    unrelated = _package(site, 'reportlab')
    owned = _package(prefix / 'deps', 'lxml')
    foreign = _package(tmp_path_factory / 'elsewhere', 'typing_extensions')
    backend = _package(tmp_path_factory / 'code', 'backend')
    scripts = prefix / 'Scripts'
    scripts.mkdir()
    python = scripts / 'python.exe'
    python.touch()
    (prefix / 'pyvenv.cfg').touch()
    monkeypatch.setattr(sys, 'executable', str(python))
    monkeypatch.setattr(sys, 'prefix', str(prefix))
    monkeypatch.setattr(sys, 'base_prefix', str(prefix))
    monkeypatch.setattr(sys, 'path', [str(foreign.parent), str(owned.parent), *sys.path])
    original = ([prefix, backend], [backend.parent])
    monkeypatch.setattr(access, 'native_runtime_access', lambda: original)
    files, shallow = access.native_document_runtime_access('.docx')
    assert set(files) == {python, prefix / 'pyvenv.cfg', docx, owned, backend}
    assert set(shallow) == {prefix, scripts, site.parent, site, owned.parent, backend.parent}
    assert all(not unrelated.is_relative_to(r) and not foreign.is_relative_to(r) for r in files)
    assert access.native_runtime_access() == original


def test_document_dependency_refuses_redirected_location(tmp_path_factory, monkeypatch):
    from backend.core.sandbox import SandboxDenied
    root = tmp_path_factory / 'env'
    root.mkdir()
    python = root / 'python.exe'
    python.touch()
    other = _package(tmp_path_factory / 'outside', 'docx')
    monkeypatch.setattr(runtime, 'PathFinder', SimpleNamespace(
        find_spec=lambda name, paths: SimpleNamespace(submodule_search_locations=[str(other)])))
    with pytest.raises(SandboxDenied, match='outside'):
        runtime.document_python_roots(root, '.docx', executable=python)
