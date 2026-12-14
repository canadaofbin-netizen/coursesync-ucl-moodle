# Changelog

All notable changes to **CourseSync for UCL Moodle (Unofficial)** are documented here.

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
