"""Provide pinned Python debug inputs to hosted builds."""
from __future__ import annotations

import os
from pathlib import Path
import platform
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.ci_downloads import fetch_verified
from scripts.development_paths import development_root
from scripts.stage_workbench_debug import LINUX_WHEEL, PYTHON, WHEEL, archive

_WHEEL_ROOT = {
    "312": "a1/39/2bef246368bd42f9bd7cba99844542b74b84dacbdbea0833e610f384fee8",
    "314": "e0/d9/1f07395b54413432624d61524dfd98c1a7c7827d2abfdb8829ac92638205",
}


def provision(directory: Path, version: tuple[int, int, int], *, system="win32") -> None:
    abi = f"{version[0]}{version[1]}"
    exact = ".".join(map(str, version))
    if system == "linux" and abi == "314":
        inputs = [("https://files.pythonhosted.org/packages/e0/c3/7f67dea8ccf8fdcb9c99033bbe3e90b9e7395415843accb81428c441be2d", LINUX_WHEEL)]
    elif system == "win32" and abi in PYTHON and PYTHON[abi][0] == f"python-{exact}-embed-amd64.zip":
        inputs = [(f"https://www.python.org/ftp/python/{exact}", PYTHON[abi]),
                  (f"https://files.pythonhosted.org/packages/{_WHEEL_ROOT[abi]}", WHEEL[abi])]
    else:
        raise ValueError("No pinned debug runtime for this platform and Python version")
    directory.mkdir(parents=True, exist_ok=True)
    for prefix, spec in inputs:
        name, digest = spec
        path = directory / name
        if not path.exists():
            data = fetch_verified(f"{prefix}/{name}", digest, limit=16 * 1024 * 1024)
            with path.open("xb") as output:
                output.write(data)
        with archive(directory, spec):
            print("Verified debug runtime input", name, digest)


def main():
    architectures = {"win32": {"amd64", "x86_64"}, "linux": {"x86_64", "aarch64"}}
    if (os.environ.get("GITHUB_ACTIONS") != "true" or
            os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or
            platform.machine().lower() not in architectures.get(sys.platform, set())):
        raise SystemExit("Only supported disposable Windows and Linux hosted CI is allowed")
    directory = development_root(Path(__file__).resolve().parents[1]) / "ci-python-debug"
    provision(directory, sys.version_info[:3], system=sys.platform)
    with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
        output.write(f"GITGO_DEBUGPY_BUNDLE={directory}\n")


if __name__ == "__main__":
    main()
