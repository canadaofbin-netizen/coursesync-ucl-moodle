# Chrome Web Store & Microsoft Edge Add-ons Submission Pack

Release packages are built and verified in `release/`:
- **Chrome Web Store:** `release/coursesync-ucl-moodle-cws-v0.2.5.zip` (`"key"` stripped, live at https://chromewebstore.google.com/detail/coursesync-for-ucl-moodle/hdkdmgioloffoldbloohehfjdjbdghoo)
- **Microsoft Edge Add-ons Store:** `release/coursesync-ucl-moodle-edge-v0.2.5.zip` (`"key"` stripped, live at https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)

---

## 1. Store Listing Metadata

- **Extension Name:** `CourseSync for UCL Moodle (Unofficial)`
- **Short Name:** `CourseSync`
- **Version:** `0.2.5`
- **Category:** `Productivity` (or `Education`)
- **Language:** `English (UK)`
- **Homepage URL:** `https://coursesync.me/`
- **Privacy Policy URL:** `https://coursesync.me/privacy.html`
- **Terms of Service URL:** `https://coursesync.me/terms.html`

### Short Summary (<= 132 chars — matches `manifest.template.json`)
> Unofficial. Automatically saves your UCL Moodle files into tidy course and week folders on your computer or Google Drive.

### Detailed Description
> CourseSync quietly checks your enrolled UCL Moodle modules when you open your browser and saves new lecture slides, readings, labs, and coursework into one tidy folder on your computer or Google Drive.
>
> - Sorts files by academic year, course, and content type (lectures, readings, labs, assessments)
> - Saves one clean PDF per lecture by default, while keeping code, datasets, and templates in their original format
> - Runs quietly once a day when you open your browser (or on a custom daily time in Settings) and unchecks finished courses once a term or academic year ends
> - Runs entirely in your browser with no backend server, analytics, or tracking (Google Drive is optional and uses only the `drive.file` scope)
>
> Unofficial open-source student project (MIT License). Not affiliated with or endorsed by University College London (UCL), Moodle Pty Ltd, or Google LLC.

---

## 2. Single Purpose Description
> Automatically discover, organize, and incrementally sync the user's enrolled UCL Moodle course materials (including optional Blackboard Ally Tagged PDFs) into a local folder or Google Drive folder selected by the user.

---

## 3. Permission Justifications

| Permission / Host | Justification |
| :--- | :--- |
| `alarms` | Schedules daily user-configured automatic Moodle syncs (e.g., 08:00) and wake-from-sleep catch-up without keeping a persistent background process running. |
| `downloads` | Saves organized course materials into a user-configured subfolder inside the browser's `Downloads/` directory, reveals synced files in the OS folder when clicked, and resolves UCL Moodle cross-origin S3 download redirects cleanly without leaving temporary files. |
| `downloads.ui` | Temporarily hides repetitive download shelf popups during multi-file sync batches and restores the browser default immediately afterward. |
| `notifications` | Notifies the user when a scheduled sync finishes with new files, when Moodle sign-in or verification is needed, or when a local folder needs permission re-confirmation. |
| `offscreen` | Parses Moodle HTML with `DOMParser`, computes streaming SHA-256 hashes, and spools large downloads (`>10 MiB`) via OPFS without hitting the Service Worker idle limit. |
| `storage` | Stores user preferences locally in `chrome.storage.local` and transient sync progress in `chrome.storage.session`. |
| `unlimitedStorage` | Protects the local IndexedDB sync journal and temporary OPFS spool from eviction under disk pressure. |
| `identity` *(Drive-enabled builds)* | Authenticates Google Drive strictly under the non-sensitive `https://www.googleapis.com/auth/drive.file` scope. |
| `https://moodle.ucl.ac.uk/*` | Reads enrolled UCL Moodle course pages and downloads course files using the user's existing browser login session via passive same-site content scripts (`moodleBridge.js` + `moodleMainFetch.js`, zero DOM mutations, active only during user-initiated or scheduled sync). |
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
- **Chrome Web Store** ([chrome.google.com/webstore/devconsole](https://chrome.google.com/webstore/devconsole)) — **Live (submitting `v0.2.5`):**
  - Listing: https://chromewebstore.google.com/detail/coursesync-for-ucl-moodle/hdkdmgioloffoldbloohehfjdjbdghoo
  - Item ID: `hdkdmgioloffoldbloohehfjdjbdghoo` | Package: `release/coursesync-ucl-moodle-cws-v0.2.5.zip`
- **Microsoft Edge Add-ons** ([partner.microsoft.com/dashboard/microsoftedge](https://partner.microsoft.com/dashboard/microsoftedge)) — **Live (submitting `v0.2.5`):**
  - Listing: https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla
  - CRX ID: `gnglnkmoiheahjhdnfiljgdplmpnlmla` | Package: `release/coursesync-ucl-moodle-edge-v0.2.5.zip`
- **Google OAuth Brand Verification:** **Approved (`In production`)** for `coursesync.me` (`drive.file` scope).
