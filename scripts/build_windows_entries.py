"""Create the managed Setup and single-file Portable from one Windows archive."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.release_artifacts import ROOT, validate_versions

PORTABLE_FOOTER = b"GITGO-WINDOWS-PORTABLE-v1\0"


def build(archive, output, compiler):
    with ZipFile(archive) as bundle:
        inputs = set(bundle.namelist())
        if not {"gitgo.exe", "internal/gitgo-host/gitgo-host.exe", "install-managed.ps1",
                "assets/brand/gitgo.ico", "source-notices/Gitgo-LICENSE.md", "build-manifest.json", "release-trust.json"} <= inputs:
            raise ValueError("Expected a complete Windows managed archive")
        product = json.loads(bundle.read("product.json"))
        icon_bytes = bundle.read("assets/brand/gitgo.ico")
        license_bytes = bundle.read("source-notices/Gitgo-LICENSE.md")
    if (product["platform"], product["architecture"], product["installation_mode"]) != (
            "windows", "x86_64", "managed-windows-v1"):
        raise ValueError("Unsupported Windows managed payload")
    release = validate_versions(ROOT)
    if any(product.get(key) != release[key] for key in ("version", "windows_version")):
        raise ValueError("Windows archive version differs from the product being packaged")
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="windows-entries-", dir=output) as scratch:
        scratch = Path(scratch)
        # File Explorer reads the outer PE resources before the payload is extracted.
        metadata = scratch / "ProductVersion.cs"
        metadata.write_text(
            "using System.Reflection;\n"
            f'[assembly: AssemblyProduct({json.dumps(release["display_name"])})]\n'
            f'[assembly: AssemblyFileVersion("{release["windows_version"]}")]\n'
            f'[assembly: AssemblyInformationalVersion("{release["version"]}")]\n',
            encoding="ascii",
        )
        with archive.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        checksum = scratch / "archive.sha256"
        checksum.write_text(digest + "\n", encoding="ascii")
        icon = scratch / "gitgo.ico"
        icon.write_bytes(icon_bytes)
        license_file = scratch / "license.txt"
        license_file.write_bytes(license_bytes)
        windows = ROOT / "packaging/windows"
        uninstaller = scratch / "GitgoUninstall.exe"
        subprocess.run([str(compiler), "/nologo", "/t:winexe", "/platform:x64", "/optimize+",
                        "/define:UNINSTALL", f"/win32icon:{icon}", "/r:System.Windows.Forms.dll",
                        "/r:System.Drawing.dll", "/r:System.Web.Extensions.dll", f"/out:{uninstaller}",
                        f"/win32manifest:{windows / 'Setup.manifest'}",
                        f"/resource:{ROOT / 'packaging/uninstall-data.py'},Gitgo.UninstallData",
                        str(metadata), str(windows / "SetupRegistration.cs"), str(windows / "SafeRecycle.cs")], check=True)
        setup_flags = ["/define:SETUP", "/r:System.Drawing.dll", "/r:System.Web.Extensions.dll",
                       f"/win32manifest:{windows / 'Setup.manifest'}",
                       f"/resource:{license_file},Gitgo.License",
                       f"/resource:{windows / 'preview-notice.txt'},Gitgo.PreviewNotice.zh",
                       f"/resource:{windows / 'preview-notice.en.txt'},Gitgo.PreviewNotice.en",
                       f"/resource:{uninstaller},Gitgo.Uninstaller",
                       str(windows / "SetupRegistration.cs"), str(windows / "SetupWizard.cs")]
        for stem, target, flags in (("GitgoPortable", "exe", []), ("GitgoSetup", "winexe", setup_flags)):
            name = f"{stem}-{product['version']}-win-x64.exe"
            result = scratch / name
            subprocess.run([str(compiler), "/nologo", f"/t:{target}", "/platform:x64", "/optimize+", f"/win32icon:{icon}",
                "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll", "/r:System.Windows.Forms.dll",
                f"/resource:{archive},Gitgo.Payload", f"/resource:{checksum},Gitgo.PayloadSha256",
                f"/out:{result}", *flags, str(metadata), str(windows / "DistributionEntry.cs")], check=True)
            if stem == "GitgoPortable":
                with result.open("ab") as stream:
                    stream.write(PORTABLE_FOOTER)
            with result.open("rb") as stream:
                binary_digest = hashlib.file_digest(stream, "sha256").hexdigest()
            result.replace(output / name)
            (output / (name + ".sha256")).write_text(f"{binary_digest}  {name}\n", encoding="ascii")
            print(output / name, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    options = parser.parse_args()
    build(options.archive.resolve(strict=True), options.output.resolve(), compiler.resolve(strict=True))


if __name__ == "__main__":
    main()
