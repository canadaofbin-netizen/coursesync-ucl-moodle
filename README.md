# CourseSync for UCL Moodle (Unofficial)

CourseSync is a lightweight Chrome and Microsoft Edge extension that quietly checks your enrolled UCL Moodle modules when you open your browser and saves new lecture slides, readings, labs, and coursework into one tidy folder on your computer or Google Drive.

- **Install (Chrome Web Store):** [CourseSync for UCL Moodle (Unofficial)](https://chromewebstore.google.com/detail/coursesync-for-ucl-moodle/hdkdmgioloffoldbloohehfjdjbdghoo)
- **Install (Microsoft Edge Add-ons):** [CourseSync for UCL Moodle (Unofficial)](https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla)
- **Homepage & Legal:** [coursesync.me](https://coursesync.me/) · [Privacy](https://coursesync.me/privacy.html) · [Terms](https://coursesync.me/terms.html)

> **Disclaimer:** CourseSync is an independent student project and is not affiliated with, endorsed by, or supported by University College London (UCL), Moodle Pty Ltd, Blackboard Ally, or Google LLC.

---

## How your files are organized

By default, CourseSync groups courses by academic year and separates lectures, readings, labs, assessments, and past papers:

```text
UCL_Moodle_Sync/
├── 2026-27/
│   └── MODU0001 - Research Methods/
│       ├── 00 Course Info/Module Syllabus.pdf
│       ├── 01 Lectures/Week 01 - MODU0001 - Course Overview.pdf
│       ├── 02 Seminars & Labs/Week 01 - Practical/dataset.csv
│       ├── 03 Readings/Week 01 - Seminar Reading.pdf
│       ├── 04 Assessments/Coursework 1/Coursework 1 Brief.pdf
│       └── 05 Exams & Revision/Past Paper 2025.pdf
└── 99 Department & Hubs/
    └── Department Student Hub/Student Handbook.pdf
```

- **One PDF per lecture (default):** Keeps the lecturer's PDF if one is uploaded, or fetches a Blackboard Ally Tagged PDF for `.pptx`/`.docx` decks so you don't get duplicates. Editable templates, code, and datasets always keep their original format.
- **Tidy file names (default):** Cleans up inconsistent lecturer filenames (e.g., `L2_core_concepts_v2_FINAL.pptx` → `Week 02 - MODU0001 - Core Concepts.pdf`) while preserving script-referenced code and data names.
- **Flexible destinations:** Save to your browser's `Downloads/UCL_Moodle_Sync/` folder (default), pick any local folder via the File System Access API, or optionally connect Google Drive (`drive.file` scope).
- **Automatic once-a-day sync (default):** Runs quietly once a day when you open your browser or wake your laptop after 5:00 AM, then stops for the rest of the day (with optional Daily time or multi-check interval modes in Settings). Only adds new materials, so your edits and annotations stay untouched.

## Privacy summary

- Runs strictly in your browser — no CourseSync backend server, no analytics, and no tracking.
- Uses your existing browser login for `moodle.ucl.ac.uk` (`credentials: 'include'`); never asks for or stores your UCL password.
- Google Drive is optional and uses only the non-sensitive `drive.file` scope. In *One PDF per document* mode, unmodified temporary originals created by CourseSync may be moved to Drive Trash (or removed from a custom local folder after SHA-256 verification) once a PDF is ready; files in `Downloads/` or edited by you are never deleted. See [coursesync.me/privacy.html](https://coursesync.me/privacy.html) for details.

## FAQ

- **Chrome/Edge asks where to save every file:** In browser settings (`chrome://settings/downloads` or `edge://settings/downloads`), turn off **"Ask where to save each file before downloading"** when using the `Downloads` destination.
- **Sync paused with "Sign in" or "Verify Moodle":** UCL Moodle SSO expired or asked for MFA/Cloudflare verification. Click **Open UCL Moodle** in the popup and sign in normally — CourseSync automatically resumes once Moodle loads (or click **Sync Now** anytime). CourseSync never attempts to bypass login or verification screens.
- **Why did a `.pptx` save as a `.pdf`?** By default, CourseSync keeps one clean PDF per lecture so slides are ready for annotation without duplicates. To also keep original `.pptx`/`.docx` files, tick **Keep original slides (.pptx / .docx) alongside PDF** under **Settings → Files**.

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
