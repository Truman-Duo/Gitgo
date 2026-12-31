"""Host-selected Python library objects for native readers and renderers.

The interpreter is unchanged. Grant its executable/stdlib objects, not every
installed development dependency. Format adapters declare their import closure
here; missing optional packages still follow the adapter's normal error path.
These are runtime inputs, never a model-supplied module/path allowlist.
"""
from importlib.machinery import PathFinder
from importlib.util import find_spec
from pathlib import Path
import stat
import sys


_DOCUMENT_MODULES = {
    '.pdf': ('pypdf', 'PIL', 'cryptography', 'cffi', '_cffi_backend', 'pycparser'),
    '.docx': ('docx', 'lxml', 'typing_extensions'),
    '.pptx': ('pptx', 'lxml', 'PIL', 'xlsxwriter', 'typing_extensions'),
    '.xlsx': ('openpyxl', 'et_xmlfile', 'defusedxml', 'lxml', 'PIL'),
    '.xlsm': ('openpyxl', 'et_xmlfile', 'defusedxml', 'lxml', 'PIL'),
    '.xls': ('xlrd',),
}
_PYTHON_FILE_TYPES = {'.dll', '.pyd', '.zip', '._pth'}
_RENDER_MODULES = {
    **{ext: _DOCUMENT_MODULES[ext] for ext in ('.docx', '.pptx', '.xlsx', '.xlsm')},
    '.pdf': ('reportlab', 'PIL', 'charset_normalizer'),
}


def _checked(path):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
        from .sandbox import SandboxDenied
        raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Python runtime input is a link or reparse point',
                            details={'runtime_path': str(path), 'phase': 'runtime_selection'})
    return path


def _interpreter_roots(prefix, handler, executable):
    prefix = Path(prefix).resolve(strict=True)
    selected, shallow = [], [prefix]
    # Embeddable CPython places stdlib.zip and native extensions beside the
    # executable; regular installations also use Lib and DLLs. Do not recurse
    # into site-packages, Scripts, build tools or developer evidence.
    for path in prefix.iterdir():
        if path.is_file() and path.suffix.lower() in _PYTHON_FILE_TYPES:
            selected.append(_checked(path))
    # Select the launched interpreter and CPython's base interpreter for venvs.
    # Other executables in an installed prefix can be aliases (e.g. python3.exe).
    # Required images still pass the same pinned-path checks.
    images = (executable,) if executable is not None else (sys.executable, sys._base_executable)
    if handler == 'search_text':
        from .tools.workspace_search import resolve_ripgrep
        engine = resolve_ripgrep()
        if engine:
            images += (engine,)
    for image in dict.fromkeys(images):
        path = Path(image).absolute()
        if path.is_relative_to(prefix):
            selected.append(_checked(path))
            if path.parent != prefix:
                shallow.append(path.parent)
    configuration = prefix / 'pyvenv.cfg'
    if configuration.is_file():
        selected.append(_checked(configuration))
    library = prefix / 'Lib'
    if library.is_dir():
        shallow.append(_checked(library))
        selected.extend(_checked(p) for p in library.iterdir() if p.name.casefold() != 'site-packages')
    extensions = prefix / 'DLLs'
    if extensions.is_dir():
        selected.append(_checked(extensions))
    return selected, shallow


def reader_python_roots(prefix, handler, target, *, executable=None):
    selected, shallow = _interpreter_roots(prefix, handler, executable)
    prefix = Path(prefix).resolve(strict=True)
    conda_bin = prefix / 'Library' / 'bin'
    if (prefix / 'conda-meta').is_dir() and conda_bin.is_dir():
        # Conda supplies _ctypes (native reads) and _sqlite3 (registration)
        # with separate DLLs. The loader needs access to the directory itself.
        _checked(conda_bin.parent)
        _checked(conda_bin)
        dependencies = [conda_bin / name for name in ('ffi.dll', 'sqlite3.dll')]
        linked = [_checked(path) for path in dependencies if path.is_file()]
        if linked:
            selected.extend(linked)
            shallow.append(conda_bin)
    modules = _DOCUMENT_MODULES.get(Path(target).suffix.lower(), ()) if handler == 'document_open' else ()
    for name in modules:
        spec = find_spec(name)
        if spec is None:
            continue
        paths = tuple(spec.submodule_search_locations or ())
        if not paths and spec.origin and spec.origin not in {'built-in', 'frozen'}:
            paths = (spec.origin,)
        for raw in paths:
            path = _checked(Path(raw)).absolute()
            selected.append(path)
            shallow.append(path.parent)
    if not selected:
        from .sandbox import SandboxDenied
        raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Source Python reader runtime layout is unavailable')
    return selected, shallow


def document_python_roots(prefix, suffix, *, executable=None):
    """Narrow one already approved Python tree to its document producer.

    Resolve the adapter in the child's layout, never import third-party
    code in the host or follow the host's packages outside that tree.
    A missing optional library remains a normal child-side import error.
    """
    from .sandbox import SandboxDenied
    prefix = Path(prefix).resolve(strict=True)
    selected, shallow = _interpreter_roots(prefix, 'document_render', executable)
    if not selected:
        raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Document interpreter is unavailable')
    # An embedded runtime can contain the runner alongside python.exe.
    code = prefix / 'backend'
    if code.is_dir():
        selected.append(_checked(code))
    sites = [prefix, prefix / 'Lib' / 'site-packages']
    # Embedded ._pth layouts may store their dependencies under other names.
    if executable is None:
        sites.extend(Path(p) for p in sys.path if p and Path(p).is_relative_to(prefix))
    for site in dict.fromkeys(sites):
        parts = site.relative_to(prefix).parts
        if '..' in parts:
            raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Invalid document dependency path')
        if not site.is_dir():
            continue
        parent = prefix
        for part in parts:
            parent = _checked(parent / part)
        for name in _RENDER_MODULES.get(suffix.lower(), ()):
            spec = PathFinder.find_spec(name, [str(site)])
            if spec is None:
                continue
            locations = spec.submodule_search_locations or ([spec.origin] if spec.origin else [])
            for location in locations:
                path = Path(location)
                if path.parent != site:
                    raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Document dependency outside its library directory')
                selected.append(_checked(path))
                if site not in shallow:
                    shallow.append(site)
                libs = site / (name + '.libs')
                if libs.is_dir():
                    selected.append(_checked(libs))
    return selected, shallow
