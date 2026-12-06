"""Compare anonymously downloaded Volt assets with the approved signed build."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    assets = Path(sys.argv[1]).resolve()
    repository = os.environ["GITHUB_REPOSITORY"]
    tag = os.environ["GITHUB_REF_NAME"]
    version = tag.removeprefix("volt-v")
    archive = f"volt-{version}-compose.tar.gz"
    names = {
        "bootstrap.sh", "volt.pem", "volt-release.json", "volt-release.json.sig.json",
        archive, archive + ".sha256",
    }
    if {item.name for item in assets.iterdir()} != names:
        raise ValueError("The staged Volt asset inventory differs from the release contract")
    with tempfile.TemporaryDirectory(prefix="volt-release-readback-") as directory:
        downloaded = Path(directory)
        for name in sorted(names):
            source = assets / name
            target = downloaded / name
            subprocess.run([
                "curl", "--fail", "--silent", "--show-error", "--location",
                "--proto", "=https", "--proto-redir", "=https",
                "--retry", "5", "--retry-all-errors", "--max-time", "90",
                "--output", target,
                f"https://github.com/{repository}/releases/download/{tag}/{name}",
            ], check=True)
            if source.read_bytes() != target.read_bytes():
                raise ValueError(f"Staged release asset mismatch: {name}")
        manifest = downloaded / "volt-release.json"
        subprocess.run([
            sys.executable, "scripts/verify-release-manifest.py", manifest,
            downloaded / "volt-release.json.sig.json", assets / "volt.pem",
        ], check=True)
        subprocess.run(["node", "scripts/verify-release.mjs", manifest], check=True)
        subprocess.run(["sh", "-n", downloaded / "bootstrap.sh"], check=True)
        contents = json.loads(manifest.read_bytes())
        expected_url = f"https://github.com/{repository}/releases/download/{tag}/{archive}"
        if contents["version"] != version or contents["compose_bundle"]["url"] != expected_url:
            raise ValueError("The published manifest does not bind the qualified tag")
        actual_hash = hashlib.sha256((downloaded / archive).read_bytes()).hexdigest()
        if actual_hash != contents["compose_bundle"]["sha256"]:
            raise ValueError("The published Compose archive differs from the signed checksum")
        subprocess.run(["sha256sum", "-c", archive + ".sha256"], cwd=downloaded, check=True)


if __name__ == "__main__":
    main()
