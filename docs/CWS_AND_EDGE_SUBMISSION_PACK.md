# Chrome Web Store & Microsoft Edge Add-ons Submission Pack

Release packages are built and verified in `release/`:
- **Microsoft Edge Add-ons Store (published live):** `release/coursesync-ucl-moodle-edge-v0.2.0.zip` (`"key"` stripped, live at https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)
- **Chrome Web Store:** `release/coursesync-ucl-moodle-cws-v0.2.0.zip` (build with `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` configured once the CWS item ID is assigned; `"key"` stripped, no remote code)

---

## 1. Store Listing Metadata

- **Extension Name:** `CourseSync for UCL Moodle (Unofficial)`
- **Short Name:** `CourseSync`
- **Version:** `0.2.0`
- **Category:** `Productivity` (or `Education`)
- **Language:** `English (UK)`
- **Homepage URL:** `https://coursesync.me/`
- **Privacy Policy URL:** `https://coursesync.me/privacy.html`
- **Terms of Service URL:** `https://coursesync.me/terms.html`

### Short Summary (<= 132 chars — matches `manifest.template.json`)
> Unofficial. Saves your UCL Moodle files into tidy course and week folders on your computer or Google Drive, once a day.

### Detailed Description
> **CourseSync for UCL Moodle (Unofficial)** checks your enrolled UCL Moodle modules once a day and saves new lecture slides, readings, labs, and coursework into one tidy folder on your computer or Google Drive.
>
> **What it does**
> - **Clean academic folder structure:** Groups courses by academic year (`2026-27/`, `2025-26/`), flattens lectures (`01 Lectures/W01 - ...`) and readings (`02 Readings/W01 - ...`) with week prefixes, and keeps labs, datasets, assessments, and past papers grouped cleanly.
> - **One PDF per lecture (default):** Keeps the lecturer's PDF if one exists, or fetches a Blackboard Ally Tagged PDF for `.pptx`/`.docx` decks so you don't end up with duplicate files. Editable templates, code, and datasets always keep their original format (with an option to keep original slides alongside PDF).
> - **Tidy file names:** Cleans up inconsistent lecturer filenames while preserving code and dataset filenames so scripts keep working.
> - **Daily append-only sync:** Runs once a day at your chosen morning time (default `08:00`) with automatic wake-from-sleep catch-up, without overwriting your local annotations or notes.
> - **Flexible destinations:** Browser `Downloads/` subfolder (default), any local folder (File System Access API), or optional Google Drive (`drive.file` scope).
>
> **Privacy**
> CourseSync runs entirely in your browser. There is no CourseSync server, no analytics, and no tracking. Your browser communicates directly with UCL Moodle (and Blackboard Ally or your own Google Drive when enabled).
>
> **Disclaimer**
> Independent, open-source student tool (MIT License). Not affiliated with, endorsed by, or supported by University College London (UCL), Moodle Pty Ltd, Anthology / Blackboard Ally, or Google LLC.

---

## 2. Single Purpose Description
> Automatically discover, organize, and incrementally sync the user's enrolled UCL Moodle course materials (including optional Blackboard Ally Tagged PDFs) into a local folder or Google Drive folder selected by the user.

---

## 3. Permission Justifications

| Permission / Host | Justification |
| :--- | :--- |
| `alarms` | Schedules daily user-configured automatic Moodle syncs (e.g., 08:00) and wake-from-sleep catch-up without keeping a persistent background process running. |
| `downloads` | Saves organized course materials into a user-configured subfolder inside the browser's `Downloads/` directory when the Downloads destination is selected. |
| `downloads.ui` | Temporarily hides repetitive download shelf popups during multi-file sync batches and restores the browser default immediately afterward. |
| `notifications` | Notifies the user when a scheduled sync finishes with new files, when Moodle sign-in or verification is needed, or when a local folder needs permission re-confirmation. |
| `offscreen` | Parses Moodle HTML with `DOMParser`, computes streaming SHA-256 hashes, and spools large downloads (`>10 MiB`) via OPFS without hitting the Service Worker idle limit. |
| `storage` | Stores user preferences locally in `chrome.storage.local` and transient sync progress in `chrome.storage.session`. |
| `unlimitedStorage` | Protects the local IndexedDB sync journal and temporary OPFS spool from eviction under disk pressure. |
| `identity` *(Drive-enabled builds)* | Authenticates Google Drive strictly under the non-sensitive `https://www.googleapis.com/auth/drive.file` scope. |
| `https://moodle.ucl.ac.uk/*` | Reads enrolled UCL Moodle course pages and downloads course files using the user's existing browser login session. |
| `https://*.ally.ac/*` | Requests Blackboard Ally Tagged PDF formats for `.pptx`/`.ppt`/`.docx` files when enabled. |
| `https://*.s3.eu-west-2.amazonaws.com/*`, `https://*.s3-eu-west-2.amazonaws.com/*`, `https://*.s3.eu-central-1.amazonaws.com/*`, `https://*.s3-eu-central-1.amazonaws.com/*`, `https://*.s3.amazonaws.com/*` | Read-only `GET` downloads of presigned AWS S3 URLs redirected by UCL Moodle and Blackboard Ally. No data is uploaded to AWS. |
| `https://www.googleapis.com/*` *(Drive-enabled builds)* | Uploads and manages CourseSync-created course files inside the user's chosen Google Drive folder via Google Drive API v3 (`drive.file` scope only). |

---

## 4. Privacy Practices & Remote Code Declarations
- **Remote code:** **No.** All extension JavaScript, CSS, and hashing (`@noble/hashes`) are bundled locally in the signed ZIP. `hosted-pages/picker.html` is a separate web page that returns only declarative `folderId`/`folderName` JSON over `externally_connectable`.
- **Data usage certifications:** Check all three standard CWS certifications (no sale/third-party transfer, single-purpose use only, no creditworthiness/lending use).
- **Data collected:**
  - *Website content:* Moodle course files processed locally in the browser to write to the user's own folder or Google Drive.
  - *Authentication information:* Browser session cookies sent automatically by Chrome/Edge to `moodle.ucl.ac.uk` (`credentials: 'include'`), never read or stored; optional Google `drive.file` OAuth token via `chrome.identity`.

---

## 5. Store Listing Status
- **Microsoft Edge Add-ons** ([partner.microsoft.com/dashboard/microsoftedge](https://partner.microsoft.com/dashboard/microsoftedge)) — **Live:**
  - Listing: https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla
  - Live version: `v0.1.0` | Ready update package: `release/coursesync-ucl-moodle-edge-v0.2.0.zip`
- **Google OAuth Brand Verification:** **Approved** for `coursesync.me` (`drive.file` scope).
- **Chrome Web Store** ([chrome.google.com/webstore/devconsole](https://chrome.google.com/webstore/devconsole)):
  - Ready to submit once developer registration is completed and `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` is configured in `.env.local`.
