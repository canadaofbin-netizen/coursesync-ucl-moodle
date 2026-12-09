"""Build clean, store-ready release ZIP archives for Chrome Web Store and Microsoft Edge Add-ons."""
import os
import sys
import json
import zipfile
import subprocess

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_DIR = os.environ.get("COURSESYNC_BUILD_DIR", ROOT_DIR)
RELEASE_DIR = os.path.join(ROOT_DIR, "release")
os.makedirs(RELEASE_DIR, exist_ok=True)

with open(os.path.join(ROOT_DIR, "package.json"), "r", encoding="utf-8") as f:
    VERSION = json.load(f)["version"]


def zip_dist(dist_dir: str, out_zip: str) -> int:
    count = 0
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for base, _, files in os.walk(dist_dir):
            for fname in sorted(files):
                if fname.endswith(".map"):
                    continue
                full = os.path.join(base, fname)
                rel = os.path.relpath(full, dist_dir).replace("\\", "/")
                zf.write(full, rel)
                count += 1
    return count


def build_and_pack(target: str) -> None:
    print(f"[pack] Building target={target} in {BUILD_DIR} ...")
    subprocess.run(["node", "scripts/build.mjs", f"--target={target}"], cwd=BUILD_DIR, check=True)
    subprocess.run(["node", "scripts/verify-build.mjs", f"--target={target}"], cwd=BUILD_DIR, check=True)
    dist_dir = os.path.join(BUILD_DIR, "dist")
    out_zip = os.path.join(RELEASE_DIR, f"coursesync-ucl-moodle-{target}-v{VERSION}.zip")
    count = zip_dist(dist_dir, out_zip)
    size_kb = os.path.getsize(out_zip) / 1024.0
    print(f"[pack] Created {out_zip} ({count} files, {size_kb:.1f} KiB)")


if __name__ == "__main__":
    for tgt in ("cws", "edge"):
        build_and_pack(tgt)
    # Restore dev dist/ in build dir & workspace
    subprocess.run(["node", "scripts/build.mjs", "--target=dev"], cwd=BUILD_DIR, check=True)
    subprocess.run(["node", "scripts/verify-build.mjs", "--target=dev"], cwd=BUILD_DIR, check=True)
