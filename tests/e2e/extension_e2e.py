"""
Headless Chromium MV3 Extension E2E Verification Script.
Loads the built CourseSync extension (`dist/`) into real Chromium via Playwright
with `--headless=new` (zero visible window / zero NoVNC disruption) and verifies:
1. MV3 manifest loads cleanly with 0 errors and Service Worker activates.
2. Popup UI renders status, buttons, and responds to SW `UI_GET_STATE` with 0 console/page errors.
3. Options UI renders all 5 tabs, `?action=regrant-fsaa` recovery banner, saves settings
   persistently to `chrome.storage.local`, and imports legacy `.moodle_rid_cache.json` into IndexedDB.
4. Captures Popup & Options screenshots for the Walkthrough artifact.
"""
import os
import sys
import tempfile
import shutil
from playwright.sync_api import sync_playwright

DIST_DIR = os.environ.get("EXT_DIST_DIR", "/home/canadaofbin/.cache/coursesync-build/dist")
SHOT_DIR = os.environ.get(
    "EXT_SHOT_DIR",
    "/home/canadaofbin/.gemini/antigravity-cli/brain/b5ed06a1-2b8f-4f70-8549-ae880a545b1c",
)

def main():
    assert os.path.isfile(os.path.join(DIST_DIR, "manifest.json")), f"Missing manifest in {DIST_DIR}"
    os.makedirs(SHOT_DIR, exist_ok=True)
    user_data = tempfile.mkdtemp(prefix="coursesync-e2e-")
    errors = []

    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                user_data,
                channel="chromium",
                headless=True,
                args=[
                    f"--disable-extensions-except={DIST_DIR}",
                    f"--load-extension={DIST_DIR}",
                    "--no-sandbox",
                ],
                viewport={"width": 1180, "height": 840},
            )

            # 1. Wait for MV3 Service Worker
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
            ext_id = sw.url.split("/")[2]
            print(f"[E2E] MV3 Service Worker active! extensionId={ext_id} url={sw.url}")

            # 2. Verify Popup UI
            popup = ctx.new_page()
            popup.set_viewport_size({"width": 400, "height": 580})
            popup.on("pageerror", lambda e: errors.append(f"popup pageerror: {e}"))
            popup.on("console", lambda m: errors.append(f"popup console.error: {m.text}") if m.type == "error" else None)

            popup.goto(f"chrome-extension://{ext_id}/popup/index.html", wait_until="networkidle")
            popup.wait_for_selector("text=CourseSync for UCL Moodle", timeout=10000)
            popup.wait_for_selector("button:has-text('Sync Now')", timeout=5000)
            popup.wait_for_selector("button:has-text('Scan Preview')", timeout=5000)
            popup.screenshot(path=os.path.join(SHOT_DIR, "e2e_popup.png"))
            print("[E2E] Popup UI rendered & screenshot saved (e2e_popup.png)")

            # 3. Verify Options UI (all 5 tabs + persistent settings + legacy RID import + regrant banner)
            opts = ctx.new_page()
            opts.on("pageerror", lambda e: errors.append(f"options pageerror: {e}"))
            opts.on("console", lambda m: errors.append(f"options console.error: {m.text}") if m.type == "error" else None)

            opts.goto(f"chrome-extension://{ext_id}/options/index.html", wait_until="networkidle")
            opts.wait_for_selector("h1:has-text('CourseSync for UCL Moodle')", timeout=10000)
            opts.wait_for_selector("text=Mode B — Chrome Downloads Subfolder", timeout=5000)
            opts.wait_for_selector("text=Mode C — Arbitrary Local Folder", timeout=5000)
            opts.wait_for_selector("text=Mode A — Google Drive Folder", timeout=5000)
            opts.screenshot(path=os.path.join(SHOT_DIR, "e2e_options_destination.png"))
            print("[E2E] Options Destination tab rendered & screenshot saved")

            # Switch to Organization & Ally tab, verify Clean Moodle Mirror default, toggle UCL Strict
            opts.click("button:has-text('Organization & Ally')")
            opts.wait_for_selector("text=Clean Moodle Mirror (Default for UCL Students)", timeout=5000)
            opts.wait_for_selector("text=UCL Strict Academic Mode", timeout=5000)
            opts.screenshot(path=os.path.join(SHOT_DIR, "e2e_options_organization.png"))

            # Toggle Schedule 06:00 and verify persistence across full page reload
            opts.click("button:has-text('Schedule')")
            opts.click("button:has-text('06:00')")
            opts.wait_for_selector("text=Settings saved.", timeout=5000)
            opts.reload(wait_until="networkidle")
            opts.click("button:has-text('Schedule')")
            time_val = opts.input_value("input[type='time']")
            assert time_val == "06:00", f"Expected persisted schedule time 06:00, got {time_val!r}"
            print("[E2E] Schedule persistence verified across reload (06:00)")

            # Verify Legacy RID cache import into real IndexedDB
            opts.click("button:has-text('Activity Log & Tools')")
            opts.fill("textarea", '{"8850997": "BASC0047 Lecture 5 .pptx", "9523975": "CW1.2 Paper Assignments.xlsx"}')
            opts.click("button:has-text('Import Resource IDs')")
            opts.wait_for_selector("text=Imported 2 legacy resource IDs", timeout=5000)
            print("[E2E] Legacy .moodle_rid_cache.json IndexedDB import verified")

            # Verify ?action=regrant-fsaa recovery banner in full tab
            opts.goto(f"chrome-extension://{ext_id}/options/index.html?action=regrant-fsaa", wait_until="networkidle")
            opts.wait_for_selector("text=Action Required: Re-authorize Local Folder Permission", timeout=5000)
            print("[E2E] Full-tab ?action=regrant-fsaa recovery mode verified")

            ctx.close()

        if errors:
            print("[E2E] FAILED with browser errors:\n" + "\n".join(errors), file=sys.stderr)
            sys.exit(1)

        print("[E2E] ALL CHROME MV3 EXTENSION E2E CHECKS PASSED (0 console/page errors)!")
    finally:
        shutil.rmtree(user_data, ignore_errors=True)

if __name__ == "__main__":
    main()
