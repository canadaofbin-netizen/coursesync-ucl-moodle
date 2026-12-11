# Chrome Web Store & Microsoft Edge Add-ons Submission Pack

All store packages are pre-built and verified inside `release/`:
- **Microsoft Edge Add-ons Store (\$0 FREE — PUBLISHED LIVE!):** `release/coursesync-ucl-moodle-edge-v0.1.1.zip` (`"key"` stripped, Edge Partner Center compliant, live at https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)
- **Chrome Web Store (\$5 one-time developer registration fee):** `release/coursesync-ucl-moodle-cws-v0.1.1.zip` (build with `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` set after CWS item ID is assigned; `"key"` stripped, zero unused permissions, zero remote scripts/WASM)

---

## 1. Store Listing Metadata (Copy-Paste Ready)

- **Extension Name:** `CourseSync for UCL Moodle (Unofficial)`
- **Short Name:** `CourseSync`
- **Category:** `Productivity` (or `Education`)
- **Language:** `English (UK)`
- **Homepage URL:** `https://coursesync.me/`
- **Privacy Policy URL:** `https://coursesync.me/privacy.html`

### Short Summary (<= 132 chars)
> Unofficial student utility to automatically organize and sync UCL Moodle lecture slides, Ally PDFs, and readings locally or to Drive.

### Detailed Description
> **CourseSync for UCL Moodle (Unofficial)** helps University College London students keep all enrolled Moodle course materials cleanly organized on their device or Google Drive — automatically and 100% on-device.
>
> **Key Features**
> - Automatic enrolled course discovery across UCL Moodle 4.x layouts (Topics, Weekly, UCL Format, Grid, Tiles)
> - Direct lecture slide, seminar sheet, reading folder, and assignment brief syncing with magic-byte integrity verification
> - Blackboard Ally (`A↓`) Tagged PDF generation alongside `.pptx`/`.ppt`/`.docx` decks (automatically skipped when a lecturer already uploaded a native PDF)
> - Daily scheduled syncing (default 08:00 or custom time) with wake-from-sleep catch-up
> - Choice of Clean Moodle Mirror (default original filenames) or UCL Strict Academic Mode (`INDEX.md` + SHA-256 manifest + optional create-once Candidate Number homework copies)
> - Flexible destinations: Chrome `Downloads/` subfolder, any arbitrary local folder (File System Access API), or Google Drive (`drive.file` least-privilege scope)
>
> **Privacy First — Zero Relay Servers**
> CourseSync has no backend servers, no analytics, and no tracking. Your browser communicates directly with UCL Moodle and your own chosen local disk or Google Drive.
>
> **Disclaimer**
> This is an independent, unofficial student-built extension and is not affiliated with, endorsed by, or officially supported by University College London (UCL) or Moodle Pty Ltd.

---

## 2. Single Purpose Description (Required by CWS & Edge)
> Automatically discover, download, organize, and incrementally synchronize the user's enrolled UCL Moodle course materials (including optional Blackboard Ally Tagged PDFs) into the user's selected local folder or Google Drive folder.

---

## 3. Permission Justifications (Copy-Paste into CWS Privacy Practices Tab)

| Permission / Host | Exact Justification for Store Reviewer |
| :--- | :--- |
| `alarms` | Schedules daily user-configured automatic Moodle syncs (e.g., 06:00/08:00) and wake-from-sleep catch-up retries without keeping a persistent background process running. |
| `downloads` | Saves organized course materials into a user-configured subfolder inside Chrome's default `Downloads/` directory when Mode B is selected. |
| `downloads.ui` | Temporarily suppresses repetitive download shelf/bubble popups during multi-file course sync batches and immediately restores default Chrome UI afterward. |
| `notifications` | Alerts the user when scheduled sync finishes with new materials, when UCL Moodle sign-in/verification is required, or when a local folder needs 1-click re-authorization. |
| `offscreen` | Parses Moodle HTML with `DOMParser`, computes streaming incremental SHA-256 checksums, and spools large lecture slide decks (`>10 MiB`) via OPFS without exceeding the Service Worker 30-second idle limit. |
| `storage` | Persists user preferences (schedule time, enabled courses, naming preset, destination choice) locally in `chrome.storage.local` and transient progress in `chrome.storage.session`. |
| `unlimitedStorage` | Protects the local IndexedDB sync journal (file SHA-256 checksums, resource metadata) and temporary OPFS download spool from disk-pressure eviction. |
| `identity` *(when Phase 2 Drive enabled)* | Authenticates the user's Google account using strictly the non-sensitive `https://www.googleapis.com/auth/drive.file` scope when Google Drive destination is enabled. |
| `https://moodle.ucl.ac.uk/*` | Reads the user's enrolled UCL Moodle course pages and downloads course materials using the user's existing authenticated browser session. |
| `https://*.ally.ac/*` | Requests Blackboard Ally Tagged PDF alternative formats for `.pptx`/`.ppt`/`.docx` lecture materials when enabled by the user. |
| `https://*.s3.eu-west-2.amazonaws.com/*`, `https://*.s3-eu-west-2.amazonaws.com/*`, `https://*.s3.eu-central-1.amazonaws.com/*`, `https://*.s3-eu-central-1.amazonaws.com/*`, `https://*.s3.amazonaws.com/*` | Read-only `GET` downloads of presigned AWS S3 URLs redirected by UCL Moodle (`&redirect=1`) and Blackboard Ally (`eu-central-1`). Zero user data is uploaded to AWS. |
| `https://www.googleapis.com/*` *(Phase 2 Drive)* | Uploads synced course materials to the user's own selected Google Drive folder via Google Drive API v3 (`drive.file` scope only). |

---

## 4. CWS Privacy Practices & Remote Code Declarations
- **Are you using remote code?** → **No.** All extension JavaScript, CSS, and hashing (`@noble/hashes`) are locally bundled in the signed ZIP. (`hosted-pages/picker.html` is an external web page communicating strictly declarative `folderId`/`folderName` JSON via `externally_connectable`; zero code is loaded into or executed by the extension.)
- **Data Usage Certifications (Check all 3):**
  - I do not sell or transfer user data to third parties, outside of the approved use cases.
  - I do not use or transfer user data for purposes that are unrelated to the item's single purpose.
  - I do not use or transfer user data to determine creditworthiness or for lending purposes.
- **Data Collected:**
  - *Website content* (Moodle course files processed strictly locally on-device to write to the user's own folder/Drive; zero developer server collection).
  - *Authentication information* (browser session cookies sent directly to `moodle.ucl.ac.uk` via `credentials: 'include'`, never read or stored; Google OAuth `drive.file` token managed via `chrome.identity` when Drive mode is enabled).

---

## 5. Store Submission Status
- **Microsoft Edge Add-ons Partner Center** ([partner.microsoft.com/dashboard/microsoftedge](https://partner.microsoft.com/dashboard/microsoftedge)) — **APPROVED & PUBLISHED LIVE (\$0 FREE):**
  - Live Store URL: https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla
  - Store ID: `0RDCKDPRBBBZ` | Permanent Edge CRX ID: `gnglnkmoiheahjhdnfiljgdplmpnlmla` (already bound in GCP Web OAuth Client Redirect URIs).
  - Live version: `v0.1.0` | Ready update package: `release/coursesync-ucl-moodle-edge-v0.1.1.zip` (`coursesync.me` `externally_connectable` + streaming/Drive/UI hardening fixes).
- **Chrome Web Store Developer Dashboard** ([chrome.google.com/webstore/devconsole](https://chrome.google.com/webstore/devconsole)):
  - Requires a **\$5 one-time** Google developer registration fee (held for your manual approval/payment).
  - Once registered, upload the CWS ZIP (`python3 scripts/package-releases.py --target cws` after adding `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` to `.env.local`) and paste the metadata above.
