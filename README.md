# CourseSync for UCL Moodle (Unofficial)

CourseSync is a lightweight Chrome and Microsoft Edge extension that checks your enrolled UCL Moodle modules once a day and saves new lecture slides, readings, labs, and coursework into one tidy folder on your computer or Google Drive.

- **Install (Microsoft Edge Add-ons):** [CourseSync for UCL Moodle (Unofficial)](https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)
- **Try the UI in your browser:** [coursesync.me/demo](https://coursesync.me/demo/)
- **Homepage & Privacy Policy:** [coursesync.me](https://coursesync.me/) · [Privacy](https://coursesync.me/privacy.html) · [Terms](https://coursesync.me/terms.html)

> **Disclaimer:** CourseSync is an independent student project and is not affiliated with, endorsed by, or supported by University College London (UCL), Moodle Pty Ltd, Blackboard Ally, or Google LLC.

---

## How your files are organized

By default, CourseSync groups courses by academic year and separates lectures, readings, labs, assessments, and past papers:

```text
UCL_Moodle_Sync/
├── 2026-27/
│   └── BASC0047 - Machine Reasoning/
│       ├── 00 Course Info/Module Syllabus.pdf
│       ├── 01 Lectures/Week 01 - Foundations/Lecture 01.pdf
│       ├── 02 Readings/Week 01 - Foundations/Russell Norvig Ch1.pdf
│       ├── 03 Labs & Data/Week 01 - Foundations/experiment_data.csv
│       └── 04 Assessments/Coursework 1/CW1 Brief.pdf
└── 99 Department & Hubs/
    └── PALS Student Hub/Student Handbook.pdf
```

- **One PDF per lecture (default):** Keeps the lecturer's PDF if one is uploaded, or fetches a Blackboard Ally Tagged PDF for `.pptx`/`.docx` decks so you don't get duplicates. Editable templates, code, and datasets always keep their original format.
- **Tidy file names (default):** Cleans up inconsistent lecturer filenames (e.g., `L3_prop_logic_v2_FINAL.pptx` → `Lecture 03 - Prop Logic.pdf`) while preserving script-referenced code and data names.
- **Flexible destinations:** Save to your browser's `Downloads/UCL_Moodle_Sync/` folder (default), pick any local folder via the File System Access API, or optionally connect Google Drive (`drive.file` scope).
- **Leaves your edits alone:** Runs once a day on your schedule (default `08:00`) and only adds new materials. You can also switch to a plain Moodle mirror or numbered strict layout in **Settings → Files**.

## Privacy summary

- Runs strictly in your browser — no CourseSync backend server, no analytics, and no tracking.
- Uses your existing browser login for `moodle.ucl.ac.uk` (`credentials: 'include'`); never asks for or stores your UCL password.
- Google Drive is optional and uses only the non-sensitive `drive.file` scope. In *One PDF per document* mode, unmodified temporary originals created by CourseSync may be moved to Drive Trash (or removed from a custom local folder after SHA-256 verification) once a PDF is ready; files in `Downloads/` or edited by you are never deleted. See [coursesync.me/privacy.html](https://coursesync.me/privacy.html) for details.

## FAQ

- **Chrome/Edge asks where to save every file:** In browser settings (`chrome://settings/downloads` or `edge://settings/downloads`), turn off **"Ask where to save each file before downloading"** when using the `Downloads` destination.
- **Sync paused with "Sign-in required" or "Verify Moodle":** UCL Moodle SSO expired or asked for MFA/Cloudflare verification. Click **Open UCL Moodle** in the popup, sign in normally, then click **Sync Now**. CourseSync never attempts to bypass login or verification screens.
- **Why did a `.pptx` save as a `.pdf`?** By default, *One PDF per document* is enabled so slides are ready for annotation without duplicates. You can switch to **PDF + original** or **Originals only** under **Settings → Files**.

---

## Local build & development

```bash
npm ci                                            # Install locked dependencies
npm run dev                                       # Interactive UI preview on http://localhost:3000/
npm run typecheck                                 # TypeScript check
npm test                                          # Vitest unit & integration suite
node scripts/test-env-matrix.mjs                  # Multi-store manifest & compliance checks
npm run build:dev                                 # Unpacked build in dist/ (load via chrome://extensions)
python3 scripts/package-releases.py --target edge # Verified Edge release ZIP in release/
```

To build with Google Drive enabled, copy `.env.example` to `.env.local` and fill in your OAuth Client IDs. For Chrome Web Store production builds (`npm run build:cws`), `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` must be set and distinct from the dev client ID.

## Documentation & License

- [Store Submission Pack](./docs/CWS_AND_EDGE_SUBMISSION_PACK.md)
- [Google Cloud OAuth & Picker Setup](./docs/GCP_OAUTH_SETUP_GUIDE.md)
- [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [MIT License](./LICENSE)
