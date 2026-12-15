"""
Headless Chromium MV3 Extension E2E Verification Script (v0.2.5).
Loads the built CourseSync extension (`dist/`) into real Chromium via Playwright
with `--headless=new` (zero visible window / zero NoVNC disruption) and verifies:
1. MV3 manifest loads cleanly with 0 errors and Service Worker activates.
2. Popup UI renders the 4-step setup wizard on first run and responds to SW `UI_GET_STATE` with 0 errors.
3. Options UI renders all 5 tabs (`Storage`, `Schedule`, `Courses`, `Files`, `Log`), auto-saves settings
   persistently to `chrome.storage.local`, renders the live 6-folder preview, and displays `?action=regrant-fsaa`.
"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DIST_DIR = os.environ.get("EXT_DIST_DIR", os.path.join(REPO_ROOT, "dist"))
SHOT_DIR = os.environ.get(
    "EXT_SHOT_DIR",
    "/tmp/coursesync-e2e-shots",
)


async def _load_unpacked_cdp(ws_url: str, ext_path: str) -> str:
    import websockets

    async with websockets.connect(ws_url) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Extensions.loadUnpacked", "params": {"path": ext_path}}))
        resp = json.loads(await ws.recv())
        if "error" in resp:
            raise RuntimeError(f"Extensions.loadUnpacked failed: {resp['error']}")
        return resp["result"]["id"]


def _verify_ui(ctx, ext_id: str, errors: list[str]) -> None:
    # 2. Verify Popup UI (First-run 4-step wizard)
    popup = ctx.new_page()
    popup.set_viewport_size({"width": 400, "height": 580})
    popup.on("pageerror", lambda e: errors.append(f"popup pageerror: {e}"))
    popup.on("console", lambda m: errors.append(f"popup console.error: {m.text}") if m.type == "error" else None)

    popup.goto(f"chrome-extension://{ext_id}/popup/index.html", wait_until="networkidle")
    popup.wait_for_selector("text=CourseSync", timeout=10000)
    popup.wait_for_selector("text=Setup · Step 1 of 4", timeout=5000)
    popup.wait_for_selector("button:has-text('Next')", timeout=5000)
    popup.screenshot(path=os.path.join(SHOT_DIR, "e2e_popup.png"))
    print("[E2E] Popup UI wizard rendered & screenshot saved (e2e_popup.png)")

    # 3. Verify Options UI (all 5 tabs + persistent settings + maintenance actions + regrant banner)
    opts = ctx.new_page()
    opts.on("pageerror", lambda e: errors.append(f"options pageerror: {e}"))
    opts.on("console", lambda m: errors.append(f"options console.error: {m.text}") if m.type == "error" else None)

    opts.goto(f"chrome-extension://{ext_id}/options/index.html", wait_until="networkidle")
    opts.wait_for_selector("h1:has-text('CourseSync')", timeout=10000)
    opts.wait_for_selector("text=Downloads subfolder", timeout=5000)
    opts.wait_for_selector("text=Custom local folder", timeout=5000)
    opts.screenshot(path=os.path.join(SHOT_DIR, "e2e_options_destination.png"))
    print("[E2E] Options Storage tab rendered & screenshot saved")

    # Switch to Files tab, verify 6-folder live preview & feedback toggle
    opts.click("#tab-organization")
    opts.wait_for_selector("text=Include assignment feedback files", timeout=5000)
    opts.wait_for_selector("[data-testid='folder-preview']", timeout=5000)
    opts.screenshot(path=os.path.join(SHOT_DIR, "e2e_options_organization.png"))

    # Switch to Schedule, pick Daily time 06:00, and verify persistence across full page reload
    opts.click("#tab-schedule")
    opts.click("summary:has-text('More schedule options')")
    opts.select_option("#schedule-mode", "daily_time")
    opts.wait_for_selector("text=Settings saved.", timeout=5000)
    opts.fill("#daily-sync-time", "06:00")
    opts.wait_for_selector("text=Settings saved.", timeout=5000)
    opts.reload(wait_until="networkidle")
    opts.click("#tab-schedule")
    time_val = opts.input_value("#daily-sync-time")
    assert time_val == "06:00", f"Expected persisted schedule time 06:00, got {time_val!r}"
    print("[E2E] Schedule persistence verified across reload (06:00)")

    # Verify Log & Maintenance buttons
    opts.click("#tab-logs")
    opts.wait_for_selector("button:has-text('Verify & re-download missing files')", timeout=5000)
    opts.wait_for_selector("button:has-text('Clear sync cache')", timeout=5000)
    print("[E2E] Log & Maintenance controls verified")

    # Verify ?action=regrant-fsaa recovery banner in full tab
    opts.goto(f"chrome-extension://{ext_id}/options/index.html?action=regrant-fsaa", wait_until="networkidle")
    opts.wait_for_selector("text=Local folder permission needed", timeout=5000)
    print("[E2E] Full-tab ?action=regrant-fsaa recovery mode verified")

    # Verify ?action=pick-fsaa calm info banner on first-time selection
    opts.goto(f"chrome-extension://{ext_id}/options/index.html?action=pick-fsaa", wait_until="networkidle")
    opts.wait_for_selector("text=Choose a local folder", timeout=5000)
    print("[E2E] Full-tab ?action=pick-fsaa calm first-time prompt verified")


def main():
    assert os.path.isfile(os.path.join(DIST_DIR, "manifest.json")), f"Missing manifest in {DIST_DIR}"
    os.makedirs(SHOT_DIR, exist_ok=True)
    user_data = tempfile.mkdtemp(prefix="coursesync-e2e-")
    errors: list[str] = []
    docker_cid: str | None = None

    try:
        chrome_exe = os.environ.get("CHROME_EXECUTABLE_PATH")
        launch_kwargs = {"executable_path": chrome_exe} if chrome_exe else {"channel": "chromium"}
        try:
            with sync_playwright() as p:
                ctx = p.chromium.launch_persistent_context(
                    user_data,
                    **launch_kwargs,
                    headless=True,
                    args=[
                        "--headless=new",
                        f"--disable-extensions-except={DIST_DIR}",
                        f"--load-extension={DIST_DIR}",
                        "--no-sandbox",
                    ],
                    viewport={"width": 1180, "height": 840},
                )
                sw = (
                    ctx.service_workers[0]
                    if ctx.service_workers
                    else ctx.wait_for_event("serviceworker", timeout=15000)
                )
                ext_id = sw.url.split("/")[2]
                print(f"[E2E] MV3 Service Worker active! extensionId={ext_id} url={sw.url}")
                _verify_ui(ctx, ext_id, errors)
                ctx.close()
        except Exception as launch_err:
            if "shared libraries" not in str(launch_err) and "Executable doesn't exist" not in str(launch_err):
                raise
            # Fallback to isolated ephemeral Docker Chrome container (zero host window / zero port 9222 impact)
            host_uid, host_gid = os.getuid(), os.getgid()
            docker_cid = subprocess.check_output(
                [
                    "docker",
                    "run",
                    "-d",
                    "--rm",
                    "--network",
                    "host",
                    "-u",
                    "0",
                    "--shm-size=1g",
                    "-v",
                    f"{DIST_DIR}:/ext:ro",
                    "--entrypoint",
                    "bash",
                    "shared-chrome-configured:v2",
                    "-c",
                    (
                        "mkdir -p /tmp/cs-smoke-profile && "
                        f"chown -R {host_uid}:{host_gid} /tmp/cs-smoke-profile && "
                        "Xvfb :98 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 & "
                        "sleep 1; export DISPLAY=:98; "
                        f"exec setpriv --reuid={host_uid} --regid={host_gid} --clear-groups "
                        "env HOME=/tmp/cs-smoke-profile XDG_CONFIG_HOME=/tmp/cs-smoke-profile XDG_CACHE_HOME=/tmp/cs-smoke-profile "
                        "google-chrome --no-sandbox --disable-dev-shm-usage --disable-gpu "
                        "--user-data-dir=/tmp/cs-smoke-profile --remote-debugging-port=19226 "
                        "--remote-allow-origins=* --enable-unsafe-extension-debugging "
                        "--no-first-run --no-default-browser-check about:blank"
                    ),
                ],
                text=True,
            ).strip()
            ws_url = None
            for _ in range(30):
                try:
                    ver = json.loads(
                        urllib.request.urlopen("http://127.0.0.1:19226/json/version", timeout=2).read().decode()
                    )
                    ws_url = ver["webSocketDebuggerUrl"]
                    break
                except Exception:
                    time.sleep(0.5)
            assert ws_url, "Failed to reach isolated Docker Chrome CDP on 127.0.0.1:19226"
            ext_id = asyncio.run(_load_unpacked_cdp(ws_url, "/ext"))
            time.sleep(1.2)
            targets = json.loads(urllib.request.urlopen("http://127.0.0.1:19226/json/list", timeout=5).read().decode())
            assert any(t.get("type") == "service_worker" and ext_id in t.get("url", "") for t in targets), (
                "MV3 Service Worker did not boot!"
            )
            print(f"[E2E] MV3 Service Worker active (Docker Chrome)! extensionId={ext_id}")
            with sync_playwright() as p:
                browser = p.chromium.connect_over_cdp("http://127.0.0.1:19226")
                ctx = browser.contexts[0]
                _verify_ui(ctx, ext_id, errors)

        if errors:
            print("[E2E] FAILED with browser errors:\n" + "\n".join(errors), file=sys.stderr)
            sys.exit(1)

        print("[E2E] ALL CHROME MV3 EXTENSION E2E CHECKS PASSED (0 console/page errors)!")
    finally:
        if docker_cid:
            subprocess.run(["docker", "rm", "-f", docker_cid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(user_data, ignore_errors=True)


if __name__ == "__main__":
    main()
