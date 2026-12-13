# Changelog

All notable changes to **CourseSync for UCL Moodle (Unofficial)** are documented here.

## [0.2.0] - 2026-12-13

### Added
- **Smart folder hierarchy (new default):** Organizes courses by academic year (`2026-27/`, `2025-26/`), optional Term grouping, and content buckets (`00 Course Info`, `01 Lectures`, `02 Readings`, `03 Labs & Data`, `04 Assessments`, `05 Exams & Revision`) with Parent Context Lock so assignment datasets and lab guides stay together.
- **One PDF per document (new default):** Keeps the lecturer's native PDF when present or fetches a Blackboard Ally Tagged PDF before downloading `.pptx`/`.docx` decks, avoiding duplicate files while preserving editable templates, code, and datasets.
- **Tidy file names (new default):** Normalizes inconsistent lecturer filenames (e.g., `L3_prop_logic_v2_FINAL.pptx` → `Lecture 03 - Prop Logic.pdf`) while leaving code and dataset filenames untouched.
- **Live folder tree preview & Courses year/term controls** in Settings, plus interactive browser preview at `https://coursesync.me/demo/`.
- **Safe config migration (`schemaVersion` 1 → 2):** Preserves existing users' folder structure and preferences on upgrade.
- **MIT License, Terms of Service (`coursesync.me/terms.html`), and updated Privacy Policy** covering owned-file cleanup rules.

### Changed
- Redesigned Popup and Settings into a clean, light-only minimal UI (`#18181b` graphite palette).
- Raised local relative path budget from 130 to 200 characters with word-boundary directory trimming and deterministic parent folder preservation.
- Downloads mode never deletes local files (cannot verify user edits); Drive moves unmodified replaced temporary originals to 30-day Trash, and custom local folders verify on-disk SHA-256 before removal.

## [0.1.1] - 2026-12-11

### Fixed
- Hardened streaming downloads with per-read stall timeouts, clean stream cancellation, Shared Drive (`corpora=drive`) support, externalized Picker CSP (`picker.js`), and hermetic multi-store build matrix checks.

## [0.1.0] - 2026-12-10

### Added
- Initial public release published on Microsoft Edge Add-ons Store (`gnglnkmoiheahjhdnfiljgdplmpnlmla`).
- Automated UCL Moodle 4.x course discovery, daily scheduled append-only sync, Blackboard Ally Tagged PDFs, Downloads / Local FSAA / Google Drive (`drive.file`) adapters, and hosted Google Picker.
