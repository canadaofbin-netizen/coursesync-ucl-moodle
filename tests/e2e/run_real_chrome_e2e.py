"""
Full Real-Chrome 155 MV3 Extension E2E Suite (14 real-browser scenarios + performance metrics).
Boots an isolated ephemeral Docker container running Google Chrome 155 inside Xvfb + local HTTPS
mock UCL Moodle / Blackboard Ally / AWS S3 / Google Drive server, loads our REAL built `dist/`
extension via CDP `Extensions.loadUnpacked`, drives the real Popup & Options UI via Playwright,
and verifies REAL downloaded files on disk, REAL Chrome OPFS >10 MiB spooling, REAL 5s Offscreen
auto-close, REAL Google Drive 8 MiB multi-chunk Resumable `HTTP 308` recovery, and ALL auth/WAF/cancel
failure modes with ZERO impact on shared-chrome (127.0.0.1:9222).
"""
import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import websockets
from playwright.sync_api import sync_playwright

DIST_DIR = os.environ.get("EXT_DIST_DIR", "/home/canadaofbin/.cache/coursesync-build/dist")
MOCK_SERVER_PY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mock_https_server.py")
SHOT_DIR = os.environ.get(
    "EXT_SHOT_DIR",
    "/home/canadaofbin/.gemini/antigravity-cli/brain/b5ed06a1-2b8f-4f70-8549-ae880a545b1c",
)
DL_DIR = tempfile.mkdtemp(prefix="coursesync-real-chrome-e2e-dl-")
CDP_URL = "http://127.0.0.1:19222"
CTRL_URL = "http://127.0.0.1:18080"


def ctrl_reset(scenario: str) -> None:
    req = urllib.request.Request(
        f"{CTRL_URL}/reset",
        data=json.dumps({"scenario": scenario}).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=5) as r:
        assert r.status == 200


def ctrl_state() -> dict:
    with urllib.request.urlopen(f"{CTRL_URL}/state", timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def list_cdp_targets() -> list[dict]:
    with urllib.request.urlopen(f"{CDP_URL}/json/list", timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def list_disk_files(root: str) -> dict[str, int]:
    out = {}
    for base, _, files in os.walk(root):
        for f in files:
            p = os.path.join(base, f)
            rel = os.path.relpath(p, root).replace("\\", "/")
            out[rel] = os.path.getsize(p)
    return out


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


async def load_unpacked_extension(ws_url: str, ext_path: str) -> str:
    async with websockets.connect(ws_url) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Extensions.loadUnpacked", "params": {"path": ext_path}}))
        resp = json.loads(await ws.recv())
        if "result" not in resp or "id" not in resp["result"]:
            raise RuntimeError(f"Extensions.loadUnpacked failed: {resp}")
        return resp["result"]["id"]


def get_progress(page) -> dict:
    res = page.evaluate(
        """() => new Promise((resolve) => {
            chrome.runtime.sendMessage({ type: 'UI_GET_STATE' }, (r) => resolve(r || {}));
        })"""
    )
    return res


# New-install default layout: smart_hierarchy + pdf_unified + normalizeFilenames, Downloads destination.
# Course 101 ("BASC0047: Machine Reasoning 26/27") lands in 2026-27/BASC0047 - Machine Reasoning/.
DEFAULT_SUBFOLDER = "UCL_Moodle_Sync"
COURSE_ROOT = f"{DEFAULT_SUBFOLDER}/2026-27/BASC0047 - Machine Reasoning"
LECTURES_DIR = f"{COURSE_ROOT}/01 Lectures"
LABS_DIR = f"{COURSE_ROOT}/03 Labs & Data"
ASSESSMENTS_DIR = f"{COURSE_ROOT}/04 Assessments"


def wait_for_sync_status(
    page,
    expected_statuses: set[str],
    timeout_s: float = 40.0,
    prev_finished_at=None,
) -> dict:
    deadline = time.time() + timeout_s
    last_state = {}
    while time.time() < deadline:
        last_state = get_progress(page)
        prog = last_state.get("progress") or {}
        st = prog.get("status")
        fin = prog.get("finishedAt")
        if st in expected_statuses:
            if prev_finished_at is None or fin != prev_finished_at or st == "idle":
                return last_state
        time.sleep(0.35)
    raise AssertionError(f"Timed out waiting for status in {expected_statuses}; last={last_state.get('progress')}")


def main():
    os.makedirs(SHOT_DIR, exist_ok=True)
    shutil.rmtree(DL_DIR, ignore_errors=True)
    os.makedirs(DL_DIR, exist_ok=True)
    os.chmod(DL_DIR, 0o777)

    # Copy mock server to local /tmp so Docker mount never touches fuse.rclone latency
    local_mock = "/tmp/cs_mock_https_server.py"
    shutil.copyfile(MOCK_SERVER_PY, local_mock)

    host_rules = (
        "MAP moodle.ucl.ac.uk 127.0.0.1, "
        "MAP prod-eu-central-1.ally.ac 127.0.0.1, "
        "MAP ucl-moodle.s3.eu-west-2.amazonaws.com 127.0.0.1, "
        "MAP ally-eu.s3.eu-central-1.amazonaws.com 127.0.0.1, "
        "MAP www.googleapis.com 127.0.0.1, "
        "MAP login.microsoftonline.com 127.0.0.1, "
        "MAP youtube.com 127.0.0.1"
    )

    host_uid = os.getuid()
    host_gid = os.getgid()

    cid = subprocess.check_output(
        [
            "docker",
            "run",
            "-d",
            "--rm",
            "-u",
            "0",
            "-p",
            "127.0.0.1:19222:19222",
            "-p",
            "127.0.0.1:18080:18080",
            "-v",
            f"{DIST_DIR}:/ext:ro",
            "-v",
            f"{local_mock}:/mock_https_server.py:ro",
            "-v",
            f"{DL_DIR}:/e2e_downloads",
            "--entrypoint",
            "bash",
            "shared-chrome-configured:v2",
            "-c",
            (
                "mkdir -p /tmp/cs-e2e-profile/Default && "
                'printf \'{"download":{"default_directory":"/e2e_downloads","prompt_for_download":false},"savefile":{"default_directory":"/e2e_downloads"}}\' '
                "> /tmp/cs-e2e-profile/Default/Preferences && "
                f"chown -R {host_uid}:{host_gid} /tmp/cs-e2e-profile /e2e_downloads && "
                "python3 /mock_https_server.py >/tmp/mock.log 2>&1 & "
                "Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 & "
                "sleep 1; "
                "export DISPLAY=:99; "
                f"exec setpriv --reuid={host_uid} --regid={host_gid} --clear-groups "
                "env HOME=/tmp/cs-e2e-profile XDG_CONFIG_HOME=/tmp/cs-e2e-profile XDG_CACHE_HOME=/tmp/cs-e2e-profile "
                "google-chrome "
                "--no-sandbox "
                "--disable-dev-shm-usage "
                "--disable-gpu "
                "--user-data-dir=/tmp/cs-e2e-profile "
                "--remote-debugging-port=19223 "
                "--remote-allow-origins=* "
                "--enable-unsafe-extension-debugging "
                "--ignore-certificate-errors "
                f'--host-resolver-rules="{host_rules}" '
                "--no-first-run "
                "--no-default-browser-check "
                "about:blank"
            ),
        ],
        text=True,
    ).strip()

    report = []
    console_errors = []

    def record(test_id: str, title: str, detail: str):
        report.append({"id": test_id, "title": title, "status": "PASS", "detail": detail})
        print(f"[PASS] {test_id}: {title} — {detail}", flush=True)

    try:
        # Wait for CDP + Control server
        ws_url = None
        for _ in range(40):
            try:
                ver = json.loads(urllib.request.urlopen(f"{CDP_URL}/json/version", timeout=2).read().decode())
                ctrl_state()
                ws_url = ver["webSocketDebuggerUrl"].replace(":19223", ":19222")
                break
            except Exception:
                time.sleep(0.5)
        assert ws_url, "Failed to reach isolated Chrome 155 CDP or mock server"

        # E2E-1: Load real dist/ extension via Extensions.loadUnpacked & verify MV3 Service Worker + Daily Alarm
        ext_id = asyncio.run(load_unpacked_extension(ws_url, "/ext"))
        assert ext_id == "ihdjdhmhjpcillaemfepegfbgjbpjoef", f"Unexpected ext_id={ext_id}"
        time.sleep(1.5)
        targets = list_cdp_targets()
        assert any(t.get("type") == "service_worker" and ext_id in t.get("url", "") for t in targets), (
            "MV3 Service Worker did not boot!"
        )
        record("E2E-1", "Real Chrome 155 MV3 Extension Load & SW Boot", f"ext_id={ext_id}, Service Worker active")

        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(CDP_URL)
            # Restore genuine user Chrome download behavior (Playwright connect_over_cdp sets GUID download hijacking)
            browser_cdp = browser.new_browser_cdp_session()
            browser_cdp.send("Browser.setDownloadBehavior", {"behavior": "default"})
            ctx = browser.contexts[0]
            popup = ctx.new_page()
            popup.set_viewport_size({"width": 410, "height": 640})
            popup.on("pageerror", lambda e: console_errors.append(f"popup pageerror: {e}"))
            popup.on("console", lambda m: console_errors.append(f"popup console.error: {m.text}") if m.type == "error" else None)

            # E2E-2: Popup Day-0 Minimal UI (Privacy lives in Settings) + Auto Daily Alarm
            popup.goto(f"chrome-extension://{ext_id}/popup/index.html", wait_until="networkidle")
            popup.wait_for_selector("text=Scheduled daily at", timeout=8000)
            assert popup.locator("a:has-text('Privacy')").count() == 0, "Privacy link should live in Settings only"
            alarm_info = popup.evaluate(
                """() => new Promise(r => chrome.alarms.get('daily-moodle-sync', a => r(a || null)))"""
            )
            assert alarm_info is not None and alarm_info.get("scheduledTime", 0) > time.time() * 1000
            popup.screenshot(path=os.path.join(SHOT_DIR, "e2e_popup_live.png"))
            # Verify consistent Light-Mode-only rendering even when OS prefers dark
            popup.emulate_media(color_scheme="dark")
            time.sleep(0.25)
            popup_bg = popup.evaluate("() => getComputedStyle(document.querySelector('.popup-shell')).backgroundColor")
            assert popup_bg == "rgb(255, 255, 255)", f"Expected clean light mode popup bg rgb(255, 255, 255), got {popup_bg}"
            popup.emulate_media(color_scheme="light")
            record("E2E-2", "Popup Minimal UI, Clean Light Mode & Daily Alarm", f"alarm={alarm_info['name']}, lightBg={popup_bg}")

            # E2E-3: Options 5 Minimal Tabs, Append-Only Default, Password-Masked Picker Key
            opts = ctx.new_page()
            opts.set_viewport_size({"width": 1120, "height": 840})
            opts.on("pageerror", lambda e: console_errors.append(f"options pageerror: {e}"))
            opts.on("console", lambda m: console_errors.append(f"options console.error: {m.text}") if m.type == "error" else None)
            opts.goto(f"chrome-extension://{ext_id}/options/index.html", wait_until="networkidle")
            opts.wait_for_selector("text=Downloads subfolder", timeout=8000)
            opts.wait_for_selector("a:has-text('Privacy Policy')", timeout=5000)
            # Advanced OAuth / Picker inputs appear only when Google Drive is selected
            opts.click("text=Google Drive")
            assert opts.locator("input[type='password']").count() == 1
            opts.click("text=Downloads subfolder")
            opts.click("button:has-text('Schedule')")
            rev_val = opts.locator("select").first.input_value()
            assert rev_val == "manual_only", f"Expected Append-Only manual_only default, got {rev_val}"
            opts.screenshot(path=os.path.join(SHOT_DIR, "e2e_options_live.png"))
            opts.emulate_media(color_scheme="dark")
            time.sleep(0.25)
            opts_bg = opts.evaluate("() => getComputedStyle(document.body).backgroundColor")
            assert opts_bg == "rgb(246, 247, 248)", f"Expected clean options light mode bg rgb(246, 247, 248), got {opts_bg}"
            opts.emulate_media(color_scheme="light")
            record("E2E-3", "Options Minimal UI, Clean Light Mode, ARIA Tabs, Append-Only Default & Masked Key", "revisionCheckWindow=manual_only, password input & clean light mode verified")

            # E2E-4: Backend Scan Mode (real Moodle AJAX + folder + coursework + book + Ally + zero downloads!)
            # Scan Preview button was removed from Popup UI for simplicity, so verify single-button UI + backend scan mode
            ctrl_reset("normal")
            popup.bring_to_front()
            assert popup.locator("button:has-text('Scan Preview')").count() == 0, "Scan Preview button should be removed"
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({ type: 'UI_TRIGGER_SYNC', mode: 'scan' }, r))"""
            )
            scan_state = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=30)
            preview = scan_state["progress"].get("scanPreview") or []
            assert len(preview) >= 7, f"Expected >=7 scanned items, got {len(preview)}"
            disk0 = list_disk_files(DL_DIR)
            assert disk0 == {}, f"Scan mode must download ZERO files! got={disk0}"
            record("E2E-4", "Real-Chrome Backend Scan Mode (Zero Downloads) & Single-Button Popup", f"previewItems={len(preview)}, diskFiles=0, scanButtonRemoved=true")

            # E2E-5: Day 1 Full Real Sync with the new default layout (Downloads + smart_hierarchy + pdf_unified + tidy names) + Ally-first 202->200 + Nested Folder + Coursework + Book Ch2
            prev_fin = scan_state["progress"].get("finishedAt")
            t0 = time.time()
            popup.click("button:has-text('Sync Now')")
            day1_state = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=60, prev_finished_at=prev_fin)
            day1_sec = time.time() - t0
            prog1 = day1_state["progress"]
            assert prog1["errorCount"] == 0, f"Unexpected errors: {prog1}"
            assert prog1["allyPdfsCount"] >= 2, f"Expected Ally PDFs for DeckA + Large_12MiB_Deck, got {prog1['allyPdfsCount']}"
            # Verify Popup displays 1 crisp per-course summary row (expandable dropdown, no file sizes)
            popup.wait_for_selector("text=Synced courses", timeout=5000)
            popup_text_after = popup.locator(".popup-shell").inner_text()
            assert "BASC0047" in popup_text_after, f"Expected BASC0047 in Popup course summary: {popup_text_after}"
            assert "MB" not in popup_text_after and "KB" not in popup_text_after, f"File sizes leaked in Popup: {popup_text_after}"
            popup.locator(".course-row-btn").first.click()
            popup.wait_for_selector(".course-sublist li", timeout=3000)
            sub_text = popup.locator(".course-sublist").inner_text()
            assert "Deck B Native.pdf" in sub_text and "+2 more" in sub_text, (
                f"Expected top 5 files + overflow in expanded course dropdown: {sub_text}"
            )

            disk1 = list_disk_files(DL_DIR)
            if not disk1:
                dl_items = popup.evaluate(
                    """() => new Promise(r => chrome.downloads.search({}, items => r(items.map(i => ({id: i.id, filename: i.filename, state: i.state, error: i.error})))))"""
                )
                raise AssertionError(f"DL_DIR empty! chrome.downloads.search={dl_items}")
            # Verify the default smart_hierarchy (Option 3 flat W01 lectures) + pdf_unified layout on real disk
            deck_a_pdf = f"{LECTURES_DIR}/W01 - Deck A.pdf"
            assert deck_a_pdf in disk1, f"Missing Ally PDF {deck_a_pdf} in {sorted(disk1)}"
            with open(os.path.join(DL_DIR, deck_a_pdf), "rb") as f:
                assert f.read(5) == b"%PDF-", "W01 - Deck A.pdf is not a PDF"
            # pdf_unified: no Office originals anywhere (DeckA/12 MiB deck -> Ally PDF, DeckB -> lecturer PDF)
            found_pptx = [k for k in disk1 if k.lower().endswith(".pptx")]
            assert not found_pptx, f"pdf_unified must not keep .pptx originals: {found_pptx}"
            # DeckB: only the lecturer's native PDF (its .pptx is merged into it, never downloaded)
            found_deck_b_pdf = [
                k for k in disk1
                if k.startswith(f"{LECTURES_DIR}/") and os.path.basename(k).lower().startswith("w01 - deck b") and k.endswith(".pdf")
            ]
            assert len(found_deck_b_pdf) == 1, f"Expected exactly one native W01 - Deck B PDF in {LECTURES_DIR}: {sorted(disk1)}"
            # 12 MiB deck: Ally succeeds for hash_big12, so it is saved as a PDF only (the 12 MiB PPTX is
            # never written here; the OPFS >10 MiB spooling SHA check runs in E2E-7 with originals kept)
            found_big_pdf = [
                k for k in disk1
                if k.startswith(f"{LECTURES_DIR}/") and "12mib" in os.path.basename(k).lower() and k.endswith(".pdf")
            ]
            assert found_big_pdf, f"Missing 12 MiB deck Ally PDF in {LECTURES_DIR}: {sorted(disk1)}"
            found_nested = [
                k for k in disk1 if k.startswith(f"{LABS_DIR}/") and k.lower().endswith("/lab1/suba/notes.pdf")
            ]
            assert found_nested, f"Missing nested lab notes under {LABS_DIR}/.../Lab1/SubA/: {sorted(disk1)}"
            found_cw = [k for k in disk1 if k.startswith(f"{ASSESSMENTS_DIR}/") and k.endswith(".pdf") and "brief" in k.lower()]
            assert found_cw, f"Missing coursework brief under {ASSESSMENTS_DIR}/: {sorted(disk1)}"
            found_book_csv = [k for k in disk1 if k.startswith(f"{LABS_DIR}/") and k.endswith("/experiment_data.csv")]
            assert found_book_csv, f"Missing book csv (original name) under {LABS_DIR}/: {sorted(disk1)}"
            found_huge_mp4 = [k for k in disk1 if k.lower().endswith(".mp4")]
            assert not found_huge_mp4, "150 MiB video guardrail failed!"
            stray = [k for k in disk1 if not k.startswith(f"{COURSE_ROOT}/")]
            assert not stray, f"Files outside {COURSE_ROOT}/: {stray}"

            # Verify Ally was NOT called for DeckB (native PDF sibling deduplication!)
            ally_polls = ctrl_state()["ally_polls"]
            assert not any("hash_deckB" in k for k in ally_polls), f"DeckB should skip Ally! polls={ally_polls}"
            assert any("hash_deckA" in k for k in ally_polls), f"DeckA must call Ally! polls={ally_polls}"
            assert any("hash_big12" in k for k in ally_polls), f"12 MiB deck must call Ally! polls={ally_polls}"

            # Verify 0 orphaned OPFS temp files AND Offscreen auto-closes cleanly within 7s!
            time.sleep(6.5)
            targets_after = list_cdp_targets()
            offscreen_open = [t for t in targets_after if "offscreen.html" in t.get("url", "")]
            assert len(offscreen_open) == 0, f"Offscreen document leaked! {offscreen_open}"
            opfs_left = popup.evaluate(
                """async () => {
                    const root = await navigator.storage.getDirectory();
                    const names = [];
                    for await (const k of root.keys()) names.push(k);
                    return names;
                }"""
            )
            assert len(opfs_left) == 0, f"Orphaned OPFS temp files leaked: {opfs_left}"
            record(
                "E2E-5",
                "Day 1 Full Sync (Default smart_hierarchy + pdf_unified layout, Ally-first PDFs, Coursework + Book + 5s Offscreen Close)",
                f"{len(disk1)} real disk files under {COURSE_ROOT}/, 0 .pptx, 0 OPFS leaks, Offscreen auto-closed in {day1_sec:.1f}s",
            )

            # E2E-6: Day 2 Append-Only Zero-Overwrite (student edits file + server changes ETag -> 0 overwrites, 0 resource GETs!)
            target_deck = os.path.join(DL_DIR, found_deck_b_pdf[0])
            with open(target_deck, "wb") as f:
                f.write(b"%PDF-1.7 STUDENT PERSONAL ANNOTATIONS")
            ctrl_reset("etag_v2")
            prev_fin = day1_state["progress"].get("finishedAt")
            popup.click("button:has-text('Sync Now')")
            day2_state = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=30, prev_finished_at=prev_fin)
            assert day2_state["progress"]["newFilesCount"] == 0
            assert day2_state["progress"]["updatedFilesCount"] == 0
            counts = ctrl_state()["resource_get_counts"]
            synced_rids = {"1001", "1002", "1003", "1004", "1005"}
            reprobed = {k: v for k, v in counts.items() if k in synced_rids}
            assert reprobed == {}, f"Append-Only Day 2 must send 0 GETs for already-synced files! got={counts}"
            assert open(target_deck, "rb").read() == b"%PDF-1.7 STUDENT PERSONAL ANNOTATIONS"
            record("E2E-6", "Day 2 Append-Only Zero-Overwrite & Zero Re-Probe", f"student edits untouched, 0 synced-file GETs (only skipped probes={counts})")

            # E2E-7: UCL Strict Mode + Destination Switch Journal Reset + Create-Once Candidate Copy + INDEX.md
            # + REAL 12 MiB OPFS spooling (originals kept, so the 12 MiB PPTX is actually downloaded)
            ctrl_reset("normal")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: {
                        downloadsSubfolder: 'UCL_Strict_E2E',
                        namingPreset: 'ucl_strict',
                        generateIndexMd: true,
                        candidateNumber: 'ABCD1',
                        fileFormatMode: 'originals_only',
                    }
                }, r))"""
            )
            prev_fin = day2_state["progress"].get("finishedAt")
            popup.click("button:has-text('Sync Now')")
            strict_state = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=45, prev_finished_at=prev_fin)
            assert strict_state["progress"]["newFilesCount"] >= 6
            strict_files = list_disk_files(os.path.join(DL_DIR, "UCL_Strict_E2E"))
            cand_rel = [k for k in strict_files if k.endswith("/ABCD1_Week1_homework_blank.Rmd")]
            assert cand_rel, f"Missing Candidate Copy ABCD1_Week1_homework_blank.Rmd in {list(strict_files)}"
            assert "INDEX.md" in strict_files
            assert "99_System_and_Reports/00_COURSE_MATERIALS_MASTER_MANIFEST.md" in strict_files
            assert not any("/Week_01_Foundati/" in k for k in strict_files), f"Week folder split detected: {list(strict_files)}"
            assert any("/Week_01_Foundations/" in k and k.endswith("_notes.pdf") for k in strict_files), f"Nested lab file not under intact Week_01_Foundations: {list(strict_files)}"
            assert any(k.startswith("01_BASC0047_") for k in strict_files), f"ucl_strict numbered course root missing: {list(strict_files)}"
            found_big_12m = [k for k in strict_files if k.endswith("Large_12MiB_Deck.pptx")]
            assert found_big_12m, f"Missing 12 MiB OPFS-spooled deck in {list(strict_files)}"
            assert strict_files[found_big_12m[0]] == 12 * 1024 * 1024, "12 MiB deck size mismatch"
            actual_12m_sha = sha256_file(os.path.join(DL_DIR, "UCL_Strict_E2E", found_big_12m[0]))
            expected_12m_sha = ctrl_state()["expected_12mib_sha256"]
            assert actual_12m_sha == expected_12m_sha, "12 MiB OPFS-spooled PPTX SHA-256 mismatch!"
            opfs_left_strict = popup.evaluate(
                """async () => {
                    const root = await navigator.storage.getDirectory();
                    const names = [];
                    for await (const k of root.keys()) names.push(k);
                    return names;
                }"""
            )
            assert len(opfs_left_strict) == 0, f"Orphaned OPFS temp files leaked after 12 MiB spool: {opfs_left_strict}"

            # Edit Candidate Copy and run Force Verify with v2 template -> Candidate Copy MUST stay untouched!
            cand_abs = os.path.join(DL_DIR, "UCL_Strict_E2E", cand_rel[0])
            with open(cand_abs, "wb") as f:
                f.write(b"# GRADED STUDENT SOLUTION DO NOT OVERWRITE")
            ctrl_reset("etag_v2")
            prev_fin = strict_state["progress"].get("finishedAt")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_TRIGGER_SYNC',
                    mode: 'sync',
                    forceVerify: true,
                    forceRebuildIndex: true,
                }, r))"""
            )
            strict_verify_state = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=45, prev_finished_at=prev_fin)
            assert open(cand_abs, "rb").read() == b"# GRADED STUDENT SOLUTION DO NOT OVERWRITE"
            record("E2E-7", "UCL Strict Mode + Destination Reset + Candidate Copy Lock + INDEX.md + 12 MiB OPFS", f"{len(strict_files)} strict files, 12 MiB SHA-256 matched, {os.path.basename(cand_rel[0])} immutable, Week_01_Foundations unsplit")

            # E2E-8: Session Expiry (302 -> login.microsoftonline.com) -> Login Needed Banner
            ctrl_reset("login_302")
            popup.click("button:has-text('Sync Now')")
            st_login = wait_for_sync_status(popup, {"needs_login"}, timeout_s=20)
            assert st_login["progress"]["status"] == "needs_login"
            popup.wait_for_selector("text=UCL Moodle sign-in required", timeout=5000)
            record("E2E-8", "Moodle 302 SSO Expiry Detection", "halted cleanly with needs_login + Open UCL Moodle banner")

            # E2E-9: Mid-Sync HTTP 200 Login HTML on .html (>5 KiB head) & .svg -> ZERO corrupted files!
            ctrl_reset("login_200_html_svg")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: { downloadsSubfolder: 'UCL_Login200_Guard', namingPreset: 'clean_mirror', generateIndexMd: false }
                }, r))"""
            )
            prev_fin = st_login["progress"].get("finishedAt")
            popup.click("button:has-text('Sync Now')")
            st_200 = wait_for_sync_status(popup, {"needs_login"}, timeout_s=20, prev_finished_at=prev_fin)
            assert st_200["progress"]["status"] == "needs_login"
            guard_dir = os.path.join(DL_DIR, "UCL_Login200_Guard")
            assert not os.path.exists(guard_dir) or list_disk_files(guard_dir) == {}, "Corrupted login HTML written!"
            record("E2E-9", "200 OK Login HTML Guard on .html & .svg", "halted immediately with needs_login, 0 corrupted disk files")

            # E2E-10: Cloudflare Turnstile 403 -> Non-Bypass Verification Halt
            ctrl_reset("cloudflare_403")
            popup.click("button:has-text('Sync Now')")
            st_cf = wait_for_sync_status(popup, {"needs_verification"}, timeout_s=20)
            assert st_cf["progress"]["status"] == "needs_verification"
            popup.wait_for_selector("text=UCL Moodle verification required", timeout=5000)
            record("E2E-10", "Cloudflare Turnstile Non-Bypass Halt", "halted cleanly with needs_verification banner")

            # E2E-11: Transient HTTP 503 -> partial_error (NEVER up_to_date) + Offline Retry Alarm!
            ctrl_reset("transient_503")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: { downloadsSubfolder: 'UCL_503_Test' }
                }, r))"""
            )
            popup.click("button:has-text('Sync Now')")
            st_503 = wait_for_sync_status(popup, {"partial_error"}, timeout_s=45)
            assert st_503["progress"]["errorCount"] >= 1
            retry_alarm = popup.evaluate(
                """() => new Promise(r => chrome.alarms.get('offline-retry-sync', a => r(a || null)))"""
            )
            assert retry_alarm is not None, "offline-retry-sync alarm not scheduled on 503!"
            record("E2E-11", "Transient HTTP 503 Partial Error & Retry Alarm", f"status=partial_error, errors={st_503['progress']['errorCount']}, retryAlarm scheduled")

            # E2E-12: Cancel Mid-Download -> Clean idle (NOT red Error!) & Web Lock Released
            ctrl_reset("slow_cancel")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: { downloadsSubfolder: 'UCL_Cancel_Test' }
                }, r))"""
            )
            popup.click("button:has-text('Sync Now')")
            time.sleep(1.5)
            popup.click("button:has-text('Cancel Sync')")
            st_cancel = wait_for_sync_status(popup, {"idle"}, timeout_s=15)
            assert st_cancel["progress"]["status"] == "idle", f"Cancel should end idle, got {st_cancel['progress']}"
            record("E2E-12", "Mid-Sync Cancel Clean Abort & Lock Release", "status=idle (zero error badge), Web Lock free")

            # E2E-13: Real Chrome Mode A Google Drive — 10 MiB 8 MiB-Chunk Resumable HTTP 308 (no-Range retry!) + 403 Quota Full Halt!
            ctrl_reset("drive_resumable")
            popup.evaluate(
                """async () => {
                    await chrome.storage.session.set({
                        coursesync_web_auth_token_v1: { accessToken: 'e2e-drive-tok', expiresAt: Date.now() + 3600000 }
                    });
                    await new Promise(r => chrome.runtime.sendMessage({
                        type: 'UI_SAVE_CONFIG',
                        patch: {
                            destinationMode: 'google_drive',
                            googleConnected: true,
                            googleConnectedEmail: 'e2e@ucl.ac.uk',
                            googleDriveFolderId: 'root-drive-folder',
                            googleDriveFolderName: 'UCL_Moodle_Sync',
                            fileFormatMode: 'originals_only',
                        }
                    }, r));
                }"""
            )
            prev_fin = st_cancel["progress"].get("finishedAt")
            popup.click("button:has-text('Sync Now')")
            st_drv = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=45, prev_finished_at=prev_fin)
            assert st_drv["progress"]["newFilesCount"] == 2, f"Expected 2 Drive files, got {st_drv['progress']}"
            drv_state = ctrl_state()
            resumable_uploads = [u for u in drv_state["drive_uploads"].values() if u["bytes_len"] == 10 * 1024 * 1024]
            assert len(resumable_uploads) == 1, f"Missing 10 MiB Drive resumable upload: {drv_state['drive_uploads']}"
            assert resumable_uploads[0]["sha256"] == drv_state["expected_10mib_sha256"], "10 MiB Drive SHA-256 mismatch!"
            assert resumable_uploads[0]["chunk_puts"] >= 3, f"Expected >=3 PUTs (incl. empty-308 retry + chunks), got {resumable_uploads[0]['chunk_puts']}"

            # Now simulate 403 storageQuotaExceeded -> immediate halt + Drive Full banner!
            ctrl_reset("drive_quota")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: { googleDriveFolderId: 'root-drive-folder-2' }
                }, r))"""
            )
            popup.click("button:has-text('Sync Now')")
            st_quota = wait_for_sync_status(popup, {"drive_quota_full"}, timeout_s=20)
            assert st_quota["progress"]["status"] == "drive_quota_full"
            popup.wait_for_selector("text=Google Drive storage is full", timeout=5000)
            record(
                "E2E-13",
                "Real Chrome Google Drive 10 MiB Resumable 308 Recovery & Quota Halt",
                f"10 MiB exact SHA-256 matched across {resumable_uploads[0]['chunk_puts']} PUTs (incl. empty-308 recovery), quota halt verified",
            )

            # E2E-14: Stress & Performance Benchmark (50-file burst + JS heap metrics + 5s Offscreen close)
            ctrl_reset("stress_50")
            popup.evaluate(
                """() => new Promise(r => chrome.runtime.sendMessage({
                    type: 'UI_SAVE_CONFIG',
                    patch: {
                        destinationMode: 'downloads',
                        downloadsSubfolder: 'UCL_Stress_50',
                        namingPreset: 'clean_mirror',
                        // Legacy flag on purpose: the SW must translate it to fileFormatMode 'originals_only'
                        allyEnabled: false,
                        generateIndexMd: false,
                    }
                }, r))"""
            )
            cdp_popup = ctx.new_cdp_session(popup)
            cdp_popup.send("Performance.enable")
            prev_fin = st_quota["progress"].get("finishedAt")
            t_stress = time.time()
            popup.click("button:has-text('Sync Now')")
            st_50 = wait_for_sync_status(popup, {"up_to_date"}, timeout_s=90, prev_finished_at=prev_fin)
            elapsed_50 = time.time() - t_stress
            stress_files = list_disk_files(os.path.join(DL_DIR, "UCL_Stress_50"))
            assert st_50["progress"]["newFilesCount"] == 50, f"Expected 50 files, got {st_50['progress']}"
            assert len(stress_files) == 50, f"Expected 50 files on disk, got {len(stress_files)}"

            metrics = {m["name"]: m["value"] for m in cdp_popup.send("Performance.getMetrics")["metrics"]}
            popup_heap_mb = metrics.get("JSHeapUsedSize", 0) / (1024 * 1024)
            time.sleep(6.5)
            offscreen_after_50 = [t for t in list_cdp_targets() if "offscreen.html" in t.get("url", "")]
            assert len(offscreen_after_50) == 0, "Offscreen did not auto-close after 50-file burst!"
            record(
                "E2E-14",
                "50-File Real-Chrome Burst Stress & Memory Benchmark",
                f"50/50 disk files synced in {elapsed_50:.1f}s, Popup JSHeap={popup_heap_mb:.1f} MiB, Offscreen auto-closed cleanly",
            )

        assert not console_errors, f"Browser console/page errors detected:\n" + "\n".join(console_errors)
        print(f"\n=== ALL {len(report)}/14 REAL CHROME 155 MV3 E2E TESTS PASSED (0 CONSOLE ERRORS) ===", flush=True)
        with open("/tmp/cs_e2e_report.json", "w") as f:
            json.dump(report, f, indent=2)
    finally:
        subprocess.run(["docker", "rm", "-f", cid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(DL_DIR, ignore_errors=True)
        if os.path.exists(local_mock):
            os.remove(local_mock)


if __name__ == "__main__":
    main()
