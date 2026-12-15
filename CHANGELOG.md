# Changelog

All notable changes to **CourseSync for UCL Moodle (Unofficial)** are documented here.

## [0.2.5] - 2026-12-15

### Added
- **Per-destination isolated sync history & pre-existing file adoption:** Keeps sync journals isolated per destination (`Downloads`, `Custom local folder`, and `Google Drive`) so switching folders never wipes your previous destination's history, and automatically adopts pre-existing files in a moved/copied folder without overwriting or re-downloading them.
- **Same-day synced file summary & clickable files in Popup:** Persists today's synced course and file list across 0-new-file re-syncs and browser restarts until the 5:00 AM academic-day boundary, and makes synced files clickable right from the Popup (reveals in `Downloads/`, opens in Google Drive with `?authuser=`, or copies the local path).
- **One-click missing-file recovery & automatic Moodle sign-in resume:** Added **`Verify & re-download missing files`** in **Settings → Log → Maintenance**, a **`Reconnect`** action in **Settings → Storage → Google Drive**, and zero-permission automatic sync resume when signing back into `moodle.ucl.ac.uk` after a `Sign in` or `Verify Moodle` pause.

### Changed
- **Engine & codebase streamlining:** Removed retired legacy presets and dead code paths (`ucl_strict`, `clean_mirror`, `INDEX.md` manifests, Candidate Number clones, legacy RID cache import, and `scan` preview mode), unifying the entire engine around the 6-folder Smart Hierarchy and PDF unification pipeline.
- **Faster batch syncs & bounded streaming memory:** Added 1-shot batch path indexing in `DownloadsAdapter`, per-batch folder/child memoization in `GoogleDriveAdapter`, and 2 MiB windowed stream backpressure across the Moodle same-site fetch bridge.

### Fixed
- **Destination-scoped cache clear & revision tracking for adopted files:** Scoped `Clear sync cache` strictly to the active destination with a clear watermark (preventing stale `Downloads/` re-adoption) and backfilled HTTP/S3 revision metadata on adopted files so lecturer updates are detected reliably.
- **Popup setup wizard & Moodle parser hardening:** Fixed Spacebar/Enter key handling inside wizard text inputs, persisted draft course checkboxes across popup close/reopen, allowed valid 0-byte marker/source files (`__init__.py`, `.gitkeep`, `py.typed`) and HTML/template lecture materials, deduplicated Moodle `section.php` URLs, extracted Blackboard Ally hashes inside Moodle Pages/Books, and added automatic bridge tab reconnect on tab closure.

## [0.2.4] - 2026-12-15

### Added
- **Guided 4-step first-run setup wizard inside the Popup:** Guides new users step by step through **Storage → Schedule → Courses → Start** with `Back`/`Next` navigation and step gating (`Next` stays locked until each step's required setting is ready, such as picking a Custom/Drive folder, scanning Moodle courses, and selecting at least one course). Reopening the popup mid-setup resumes cleanly at the current step.

### Changed
- **Flexible once-a-day Auto sync (new default):** Replaces the 6-hour multi-sync default with **`Auto` (`once_daily`)** — checks quietly once per academic day (after 5:00 AM local time) the first time you open your browser or wake your laptop, then stops for the rest of the day (with a 2-hour recent-sync guard to prevent duplicate checks). Both **Daily time** and **Every 3 / 6 / 12 hours** remain available in **Settings → Schedule → More schedule options**.
- **Cleaner Daily time input:** Simplified Daily time selection in both the setup wizard and Settings to a single crisp time picker without redundant duplicate preset chips.

## [0.2.3] - 2026-12-14

### Added
- **First-run course selection onboarding:** Fresh installs start with **`Scan My Courses`** (0 downloads), show an inline course checklist right inside the Popup with current-year credit modules pre-checked (department hubs and archived modules unchecked), and only start syncing after clicking **`Sync Selected (N)`**. Automatic and scheduled syncs wait until course selection is confirmed.
- **Minimal Settings → Files:** Exposes two focused options (`Keep original slides (.pptx / .docx) alongside PDF` and `Include assignment submissions & feedback`, both off by default) alongside the live 6-folder preview.

### Changed
- **Automatic video & audio exclusion:** Always skips video and audio media extensions (`.mp4`, `.mov`, `.mkv`, `.avi`, `.webm`, `.mp3`, `.m4a`, `.wav`, and related formats) regardless of file size, pre-skipping media URLs before issuing network requests.
- **Clean 6-folder layout & uniform lecture naming:** Standardized course folders to `00 Course Info` (matched across all sections), `01 Lectures` (pure lecture slides named `Week 01 - CODE - Title.pdf`), `02 Seminars & Labs` (seminars, tutorials, practicals, cheatsheets, and code/data files including `.csv`, `.Rmd`, `.html`, `.qsf`), `03 Readings` (readings plus auto-detected academic papers and chapters), `04 Assessments` (no single-file wrapper folders), and `05 Exams & Revision` (avoiding paper-title false positives).
- **Filename normalization & Windows path safety:** Strips full dates before extracting lecture numbers, removes parenthetical format tags cleanly while preserving mathematical `PDF` and decimal coursework identifiers (`CW1.1`), truncates long filenames at word boundaries, and lowers local relative path limits to 160 characters.
- **Same-folder content deduplication:** Deduplicates identical files linked multiple times within the same folder via SHA-256 / S3 key matching and prevents redundant `_Ally.pdf` copies alongside existing PDFs in unified PDF mode.

### Fixed
- **Downloads cleanup & UI suppression:** Persists download shelf suppression across Service Worker restarts, prevents accidental cancellation of unrelated browser downloads, validates redirect hosts, and removes fast-completing probe files so no orphan files remain in `Downloads/`.
- **Moodle bridge & session reliability:** Added missing auth-error propagation in download streaming, made the freshly-loaded DOM fast-path consume-once, reset timed-out MAIN-world bridge channels, fixed cancel/reset tab cleanup ordering, distinguished offline/timeout errors from login/verification prompts, and cleaned up stale error/status fields between runs.
- **Adapter & parser hardening:** Preserved `"Ask where to save each file"` cancellation hints in Downloads mode, halted immediately on mid-sync local folder permission loss, added bounded 5xx retry and 403 detection for Google Drive, preserved valid Blackboard Ally JWTs on transient 5xx refreshes, fixed `isSameContentPair` for matching companion stems, stripped Moodle `.accesshide` labels from folder/assignment names, and aligned Phase B Ally counts across Popup, badge, and notifications.

## [0.2.2] - 2026-12-14

### Fixed
- **Same-site UCL Moodle sync compatibility (CHIPS cookies):** Added passive `https://moodle.ucl.ac.uk/*` content-script relay (`moodleBridge.js` + MAIN-world `moodleMainFetch.js`, zero new permissions) and zero-disk-write S3 redirect URL resolution so Chrome/Edge attach the user's existing `https://ucl.ac.uk`-partitioned (`CHIPS`) session cookies cleanly during course discovery and file sync.
- **Settings status & recovery banners:** Added actionable status banners inside Options (`Sign in to Moodle`, `Verify Moodle`, `Reconnect Google Drive`, `Offline`, `Drive quota full`), disabled `Sync Now` while offline, and added stuck-sync polling recovery.
- **Activity Log filter:** Fixed the `Warnings & errors` filter so `success` entries no longer appear under warnings/errors.
- **Locked/hidden resource pre-filtering:** Skipped hidden sections and `uservisible === false` containers (`folder`, `assign`, `coursework`, `page`, `book`) before issuing unnecessary Moodle requests.
- **Copy consistency:** Updated Chrome Web Store & Microsoft Edge Add-ons references across the website, Google Drive reconnect prompts, and picker status messages.

## [0.2.1] - 2026-12-13

### Added
- **Smart auto sync (new default):** Syncs quietly when you open your browser or wake your laptop if at least 6 hours have passed since the last sync, so lecture slides uploaded the evening before or overnight are ready without needing your laptop on at a fixed morning hour. Fixed daily clock time remains available under **Settings → Schedule → More schedule options**.

### Changed
- Automatically unchecks finished courses once a Moodle course `endDate` passes or a term/academic year ends, and preserves explicit manual re-checks for archived modules.
- Redesigned folder structure previews to a clean Finder-style view and simplified Privacy Policy, Terms, and Homepage with zero personal info.

## [0.2.0] - 2026-12-13

### Added
- **Opinionated academic folder structure (new default):** Organizes courses by academic year (`2026-27/`, `2025-26/`) and content type (`00 Course Info`, `01 Lectures`, `02 Readings`, `03 Labs & Data`, `04 Assessments`, `05 Exams & Revision`), flattening lectures and readings with week prefixes (`W01 - ...`) while keeping labs and assessments grouped cleanly via Parent Context Lock.
- **One PDF per lecture (new default):** Keeps the lecturer's native PDF when present or fetches a Blackboard Ally Tagged PDF before downloading `.pptx`/`.docx` decks, avoiding duplicate files while preserving editable templates, code, and datasets. Optional toggle to keep original `.pptx`/`.docx` alongside PDF.
- **Tidy file names (new default):** Normalizes inconsistent lecturer filenames (e.g., `L2_core_concepts_v2_FINAL.pptx` → `W02 - Lecture 02 - Core Concepts.pdf`) while leaving code and dataset filenames untouched.
- **Minimal Popup & Settings with live preview:** Single `Sync Now` action, expandable per-course summary (`N new ▸`), distinct amber (`Sign in`) vs. indigo (`Verify Moodle`) states, and live Finder-style folder preview in Settings.
- **Multi-year reliability hardening:** `Europe/London` August 1 academic year rollover, October 1 grace cutoff for unset Moodle `enddate = 0` (protecting MSc dissertations & LSA), Moodle folder `$revision` deduplication, stable `section.id` & course-root pinning, local disk-full immediate halt, and confirmation guards before resetting sync history on destination changes.
- **Safe config migration (`schemaVersion` 1 → 2):** Preserves existing users' folder structure and preferences while auto-recovering managed Google Picker config defaults on upgrade.
- **MIT License, Terms of Service (`coursesync.me/terms.html`), and updated Privacy Policy** covering owned-file cleanup rules.

### Changed
- Redesigned Popup and Settings into a clean, light-only minimal UI with a new UCL Royal Purple portico icon.
- Raised local relative path budget from 130 to 200 characters with word-boundary directory trimming and deterministic parent folder preservation.
- Downloads mode never deletes local files (cannot verify user edits); Drive moves unmodified replaced temporary originals to 30-day Trash, and custom local folders verify on-disk SHA-256 before removal.

## [0.1.1] - 2026-12-11

### Fixed
- Hardened streaming downloads with per-read stall timeouts, clean stream cancellation, Shared Drive (`corpora=drive`) support, externalized Picker CSP (`picker.js`), and hermetic multi-store build matrix checks.

## [0.1.0] - 2026-12-10

### Added
- Initial public release published on Microsoft Edge Add-ons Store (`gnglnkmoiheahjhdnfiljgdplmpnlmla`).
- Automated UCL Moodle 4.x course discovery, daily scheduled append-only sync, Blackboard Ally Tagged PDFs, Downloads / Local FSAA / Google Drive (`drive.file`) adapters, and hosted Google Picker.
