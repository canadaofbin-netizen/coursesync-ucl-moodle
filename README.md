# CourseSync for UCL Moodle (Unofficial)

> **Disclaimer:** CourseSync is an independent, unofficial student-built Chrome Extension (Manifest V3) for organizing and syncing your enrolled UCL Moodle course materials. It is **not** affiliated with, endorsed by, or officially supported by University College London (UCL) or Moodle Pty Ltd.

## Features
- **Zero-Hardcoding Enrolled Course Discovery:** Automatically discovers your enrolled UCL Moodle courses via Moodle 4.x AJAX (`core_course_get_enrolled_courses_by_timeline_classification`, paginated) with a `GET`-only HTML fallback. Current/in-progress courses are enabled by default while past academic years stay unchecked.
- **Full UCL Moodle 4.x Format Support:** Authoritatively maps Topics, Weekly, UCL Format (`/course/section.php`), Grid, and Tiles courses via `core_courseformat_get_state`, expands `/mod/folder` (preserving nested subfolders), harvests `/mod/assign` & `/mod/coursework` briefs/rubrics + `/mod/page` + `/mod/book` (multi-chapter) attachments, and filters out peer media dumps via a strict `pluginfile.php` allowlist.
- **Daily Append-Only Sync (Default):** Scrapes new Moodle materials once per day on your schedule into one organized folder and never overwrites or fights files you edit, move, or delete afterward (optional revision re-checking remains available in Settings).
- **Blackboard Ally (`A↓`) Tagged PDF Dual-Format Conversion:** Generates searchable Tagged PDFs alongside `.pptx`/`.ppt`/`.docx` decks using a 2-phase per-section pipeline (skips redundant conversion whenever a lecturer already uploaded a native `.pdf`, proactively refreshes expiring JWTs, and retries freshly uploaded slides automatically).
- **3-Tier Pluggable Streaming Storage (`<= 16 MiB` Peak RAM):**
  1. **Mode A — Google Drive (`drive.file` scope + Google Picker):** Unattended 8 MiB Resumable Uploads to My Drive or Shared Drives (`supportsAllDrives=true`) with zero CASA audit overhead.
  2. **Mode B — Chrome `Downloads/` Subfolder:** Zero-OAuth unattended local sync with disk-backed OPFS spooling (`> 10 MiB`) and download bubble suppression (`downloads.ui`).
  3. **Mode C — Arbitrary Local Folder (`File System Access API`):** Direct disk streaming to Desktop, Documents, or external drives with full-tab 1-click permission recovery.
- **Flexible Organization Presets:**
  - **Clean Moodle Mirror (Default):** Preserves original lecturer filenames inside clean ordered section folders.
  - **UCL Strict Academic Mode (Opt-in Toggle):** Deterministic naming (`01_CODE_Title/02_Lectures/Week_01_.../CODE_Week_01_...`), `Homework/` & `Readings/` isolation, preserved STEM dataset extensions (`.csv`, `.Rmd`, `.RData`, `.py`, `.ipynb`, etc.), dirty-hash-gated `INDEX.md` + SHA-256 Master Manifest, and optional create-once **Candidate Number** anonymous submission copies (strictly never overwritten).
- **100% On-Device Privacy & Anti-Bot Respect:** Zero relay servers, zero analytics. Immediately pauses and notifies you if UCL SSO sign-in or Cloudflare verification is needed — never attempts bypass.

## Install
- **Interactive Live Web Demo (No Install Needed):** [Try CourseSync Popup & Settings Live Playground (`https://coursesync.me/demo/`)](https://coursesync.me/demo/)
- **Microsoft Edge Add-ons Store (Official Live Listing):** [CourseSync for UCL Moodle (Unofficial) on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)
- **Google Chrome / Brave / Naver Whale (Local Unpacked Load):**
1. Install dependencies and build:
   ```bash
   npm install
   npm run build:dev
   ```
2. Open `chrome://extensions` (or `edge://extensions` / `whale://extensions`), enable **Developer mode**, click **Load unpacked**, and select the `dist/` folder.
3. Make sure you are signed into `https://moodle.ucl.ac.uk`, then click the **CourseSync** toolbar icon and run **Scan Preview** or **Sync Now**.

## Build & Verification Commands
```bash
npm ci                     # Install exact locked dependencies (package-lock.json)
npm run typecheck          # Strict TypeScript check
npm run test               # Full Vitest unit, UI, hardening & multi-env suite
node scripts/test-env-matrix.mjs # Build env-var matrix & CWS/OAuth negative compliance checks
npm run build:dev          # Development build (optional .env.local CWS key)
npm run build:cws          # Production Chrome Web Store build (strips "key")
npm run build:edge         # Production Microsoft Edge Add-ons build (strips "key")
python3 scripts/package-releases.py --target edge   # Typecheck + tests, then verified Edge release ZIP in release/
```

### Build environment checks
- Copy `.env.example` to `.env.local`; it lists every variable `scripts/build.mjs` reads.
- `npm run build:cws` with `VITE_ENABLE_GDRIVE=true` **fails** unless `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` is set and differs from the dev `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID`. `verify-build.mjs --target=cws` applies the same rule to the built manifest.
- `VITE_HOSTED_PICKER_MATCH_PATTERN` should be `https://coursesync.me/*` (the github.io URL redirects to the custom domain).
- `test-env-matrix.mjs` builds every cell into a temporary directory with `COURSESYNC_IGNORE_ENV_LOCAL=1` and `COURSESYNC_OUT_DIR`, so it never modifies `.env.local` or `dist/`.
- `package-releases.py` rebuilds the dev `dist/` at the end even if packaging fails.

## Documentation & Submission Guides
- [Google Cloud OAuth & Hosted Picker Setup Guide ($0)](./docs/GCP_OAUTH_SETUP_GUIDE.md)
- [Chrome Web Store & Microsoft Edge Add-ons Submission Pack](./docs/CWS_AND_EDGE_SUBMISSION_PACK.md)
- [Live Privacy Policy & Hosted Picker (`hosted-pages/`)](https://coursesync.me/)
