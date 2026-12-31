"""Bind a release build to its pinned, publicly distributed predecessor.

Run on the actual build worker with the existing transition suite. No private
key, tag mutation, publisher credentials or live update endpoint is needed.
"""
from pathlib import Path
import json
import os
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.check_release_transition import native_target
from scripts.ci_downloads import fetch_verified


PREVIOUS = "1.0.0-alpha.3.2.1"
COMMIT = "90e28b3bae8406956ac3bd1452a20b2c4228a26b"
ARCHIVES = {
    "windows-x86_64": ("gitgo-1.0.0-alpha.3.2.1-win-x64-90e28b3b.zip",
                       "9bf1b753186e151370d95be944a2419a0042ca9ee184741552809d8d7c3f9de8"),
    "linux-x86_64": ("gitgo-linux-x86_64.tar.gz",
                     "56ad16b568b122725ef78ba8d5a77711a54603ad766b6c947b0158402757ee68"),
    "linux-aarch64": ("gitgo-linux-aarch64.tar.gz",
                      "c429c050c21b49e14378a9f35a3c77df81e026bb9aca43cba6359fc1a73d9b06"),
    "macos-arm64": ("gitgo-macos-arm64.tar.gz",
                    "5a3aaf6525de2c5841b183c6e0c71feafaf083eeb24f36830533467adee160f2"),
}


def main():
    target = native_target()
    filename, expected = ARCHIVES[target]
    release = json.loads((ROOT / "packaging/product.json").read_bytes())["version"]
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if head != os.environ["GITHUB_SHA"]:
        raise ValueError("Checkout differs from the release candidate")
    name = f"gitgo-{release}-win-x64-{head[:8]}.zip" if os.name == "nt" else filename
    candidate = (ROOT / "dist-installer" / name).resolve(strict=True)
    evidence = Path(os.environ["RUNNER_TEMP"]).resolve() / "published-pair"
    url = f"https://github.com/Truman-Duo/Gitgo/releases/download/v{PREVIOUS}/{filename}"
    # A short, user-owned NTFS parent keeps both extracted products within
    # the old launcher's path limits. Never adjust the default temp ACLs.
    base = Path.home() if os.name == "nt" else None
    with TemporaryDirectory(prefix="gg-", dir=base) as tmp:
        work = Path(tmp).resolve()
        previous = work / filename
        previous.write_bytes(fetch_verified(url, expected, limit=256 * 1024**2))
        subprocess.run([sys.executable, "-B", str(ROOT / "scripts/check_release_transition.py"),
                        "--previous", str(previous), "--candidate", str(candidate),
                        "--scratch-parent", str(work), "--evidence", str(evidence)], cwd=ROOT, check=True)
    result = json.loads((evidence / (target + ".json")).read_bytes())
    old, new = result["previous"], result["candidate"]
    if (result["target"] != target or old["version"] != PREVIOUS or old["sha256"] != expected
            or old["source"]["commit"] != COMMIT or new["version"] != release or new["source"]["commit"] != head):
        raise ValueError("Transition evidence does not match the published pair")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
