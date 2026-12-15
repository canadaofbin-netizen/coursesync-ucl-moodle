"""Build clean, store-ready release ZIP archives for Chrome Web Store and Microsoft Edge Add-ons."""
import os
import sys
import json
import shutil
import argparse
import zipfile
import subprocess

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_DIR = os.environ.get("COURSESYNC_BUILD_DIR", ROOT_DIR)
RELEASE_DIR = os.path.join(ROOT_DIR, "release")

with open(os.path.join(BUILD_DIR, "package.json"), "r", encoding="utf-8") as f:
    VERSION = json.load(f)["version"]

NPM = "npm.cmd" if os.name == "nt" else "npm"


def is_excluded(rel_path: str) -> bool:
    """Skip source maps, dotfiles/dot-directories (.DS_Store, .vite, ...) and OS junk."""
    parts = rel_path.split("/")
    if any(p.startswith(".") for p in parts):
        return True
    name = parts[-1]
    return name.endswith(".map") or name in ("Thumbs.db", "desktop.ini")


def zip_dist(dist_dir: str, out_zip: str) -> int:
    count = 0
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for base, dirs, files in os.walk(dist_dir):
            dirs[:] = sorted(d for d in dirs if not d.startswith("."))
            for fname in sorted(files):
                full = os.path.join(base, fname)
                rel = os.path.relpath(full, dist_dir).replace("\\", "/")
                if is_excluded(rel):
                    continue
                zf.write(full, rel)
                count += 1
    return count


def run_quality_gates() -> None:
    print("[pack] Running typecheck and unit tests before packaging ...")
    subprocess.run([NPM, "run", "typecheck"], cwd=BUILD_DIR, check=True)
    subprocess.run([NPM, "test"], cwd=BUILD_DIR, check=True)


def build_and_pack(target: str) -> None:
    print(f"[pack] Building target={target} in {BUILD_DIR} ...")
    subprocess.run(["node", "scripts/build.mjs", f"--target={target}"], cwd=BUILD_DIR, check=True)
    subprocess.run(["node", "scripts/verify-build.mjs", f"--target={target}"], cwd=BUILD_DIR, check=True)
    dist_dir = os.path.join(BUILD_DIR, "dist")
    out_zip = os.path.join(RELEASE_DIR, f"coursesync-ucl-moodle-{target}-v{VERSION}.zip")
    count = zip_dist(dist_dir, out_zip)
    size_kb = os.path.getsize(out_zip) / 1024.0
    print(f"[pack] Created {out_zip} ({count} files, {size_kb:.1f} KiB)")


def restore_dev_build() -> bool:
    """Rebuild the dev dist/ so a store build never lingers in the unpacked-extension folder."""
    print("[pack] Restoring dev build in dist/ ...")
    build = subprocess.run(["node", "scripts/build.mjs", "--target=dev"], cwd=BUILD_DIR)
    if build.returncode != 0:
        return False
    verify = subprocess.run(["node", "scripts/verify-build.mjs", "--target=dev"], cwd=BUILD_DIR)
    if verify.returncode != 0:
        return False
    if os.path.abspath(BUILD_DIR) != os.path.abspath(ROOT_DIR):
        src_dist = os.path.join(BUILD_DIR, "dist")
        dst_dist = os.path.join(ROOT_DIR, "dist")
        if os.path.isdir(src_dist):
            shutil.rmtree(dst_dist, ignore_errors=True)
            shutil.copytree(src_dist, dst_dist)
    return True


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build clean, store-ready release ZIP archives for CWS and/or Edge."
    )
    parser.add_argument(
        "--target",
        choices=("all", "cws", "edge"),
        default="all",
        help="Store target(s) to package (default: all). Each target runs independently.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    targets = ("cws", "edge") if args.target == "all" else (args.target,)
    run_quality_gates()
    os.makedirs(RELEASE_DIR, exist_ok=True)
    failed_targets: list[str] = []
    try:
        for tgt in targets:
            try:
                build_and_pack(tgt)
            except subprocess.CalledProcessError as err:
                failed_targets.append(tgt)
                print(f"[pack] FAILED target={tgt}: {err}", file=sys.stderr)
    finally:
        if not restore_dev_build():
            print("[pack] WARNING: could not restore the dev build in dist/", file=sys.stderr)
            failed_targets.append("dev-restore")
    if failed_targets:
        print(f"[pack] Completed with failures: {', '.join(failed_targets)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
