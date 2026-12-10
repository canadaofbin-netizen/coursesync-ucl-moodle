# Google Cloud OAuth & Hosted Google Picker Setup Guide (\$0 Free Tier)

This guide walks through configuring the **\$0 Google Cloud Platform (GCP)** resources required to activate **Mode A (Google Drive `drive.file` + Google Picker)**. Because CourseSync strictly requests only the **Non-Sensitive** `https://www.googleapis.com/auth/drive.file` scope, **no annual paid CASA security audit** and **no sensitive-scope YouTube demo video** are required.

---

## Live Deployed & Configured Resources (\$0 Free Tier)
- **Custom Domain (Namecheap Education Pack, \$0/yr):** `https://coursesync.me/` (`sc-domain:coursesync.me` DNS-verified in Google Search Console)
- **Homepage:** `https://coursesync.me/` (the old GitHub Pages URL `https://canadaofbin-netizen.github.io/coursesync-ucl-moodle/` now redirects here because `hosted-pages/CNAME` is `coursesync.me`; it is not an independent mirror)
- **Privacy Policy:** `https://coursesync.me/privacy.html`
- **Google Picker Page:** `https://coursesync.me/picker.html`
- **GCP Project:** `CourseSync UCL Moodle` (`project_id`: `coursesync-ucl-moodle`, **Project Number / Picker `appId`**: `293867263851`)
- **Enabled APIs:** `Google Drive API` (`drive.googleapis.com`), `Google Picker API` (`picker.googleapis.com`)
- **OAuth Publishing Status:** **`In production`** — Google confirmed: *"Verification is not required since your app is not requesting any sensitive or restricted scopes"* (only `https://www.googleapis.com/auth/drive.file`, zero CASA audit)
- **Chrome Extension OAuth Client ID (Dev/Pinned Key `ihdjdhmhjpcillaemfepegfbgjbpjoef`):** `293867263851-67t1fhups00b54na2ccggl6kig1v4bc5.apps.googleusercontent.com`
- **Web Application OAuth Client ID (Edge / Brave / Whale fallback):** `293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com` (Authorized Redirect URIs include both Dev ID `ihdjdhmhjpcillaemfepegfbgjbpjoef` and permanent Microsoft Edge Add-ons Store CRX ID `gnglnkmoiheahjhdnfiljgdplmpnlmla`)
- **Google Picker API Key:** Created (`CourseSync Google Picker Key`), strictly restricted to `Google Picker API` + HTTP referrers `https://coursesync.me/*`, `https://canadaofbin-netizen.github.io/coursesync-ucl-moodle/*`, and `https://docs.google.com/*`, injected locally at build time via gitignored `.env.local` (never committed to GitHub).

> **Note when publishing to Chrome Web Store:** Once CWS assigns its final store Extension ID (different from the dev unpacked ID `ihdjdhmhjpcillaemfepegfbgjbpjoef`), add a Chrome Extension OAuth Client ID for the CWS Item ID and append `https://<cws-ext-id>.chromiumapp.org/` to the Web Application Client ID's Authorized Redirect URIs. (Microsoft Edge Add-ons Store CRX ID `gnglnkmoiheahjhdnfiljgdplmpnlmla` is already registered!)

---

## Step 1: Create Free GCP Project & Enable 2 APIs (\$0)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) signed in with your personal developer Google Account.
2. Create a new project named **`CourseSync-UCL-Moodle`** and note its **Project Number** (numeric, e.g., `123456789012` — this is your Google Picker `appId`).
3. Navigate to **APIs & Services → Library** and enable ONLY:
   - **Google Drive API**
   - **Google Picker API**
4. *(Optional for Shared Drives)* Under **Google Drive API → Drive UI Integration**, enable **Shared drives support**.

## Step 2: Configure Google Auth Platform (OAuth Consent Screen — \$0)
1. Go to **Google Auth Platform → Branding / Audience**:
   - **User Type:** External
   - **App Name:** `CourseSync for UCL Moodle (Unofficial)`
   - **Support Email & Developer Contact Email:** your email
   - **Application Home Page:** `https://coursesync.me/`
   - **Privacy Policy Link:** `https://coursesync.me/privacy.html`
2. Under **Data Access (Scopes)**:
   - Add **ONLY** `https://www.googleapis.com/auth/drive.file` (Non-Sensitive).
   - Do **NOT** add `drive`, `drive.readonly`, or `userinfo.email` (account display uses `drive/v3/about` under `drive.file` alone!).
3. Under **Audience → Test users**:
   - While in **Testing** status (\$0, up to 100 test users), add your own Gmail/UCL Google email addresses to test immediately.

## Step 3: Create OAuth 2.0 Client IDs (\$0)
Go to **Google Auth Platform → Clients → Create Client**:

### A. Chrome Extension Client ID (Primary — Zero Secret, Automatic Silent Refresh)
- **Application type:** `Chrome Extension`
- **Item ID:** Your 32-character Chrome Extension ID:
  - For production: upload an initial draft to Chrome Web Store (or pin your CWS public `"key"` in `.env.local` under `VITE_DEV_EXTENSION_KEY`).
  - For quick unpacked testing: copy the 32-char ID shown in `chrome://extensions`.
- Put this Client ID into `.env.local`:
  ```env
  VITE_ENABLE_GDRIVE=true
  # build:dev — client bound to the unpacked dev extension ID
  VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID=<chrome-ext-dev-client-id>.apps.googleusercontent.com
  # build:cws — client bound to the Chrome Web Store item ID (REQUIRED for cws + Drive builds)
  VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS=<chrome-ext-cws-client-id>.apps.googleusercontent.com
  VITE_HOSTED_PICKER_MATCH_PATTERN=https://coursesync.me/*
  ```
- `npm run build:cws` with `VITE_ENABLE_GDRIVE=true` **fails** if `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` is empty or equal to the dev client ID (it no longer falls back to the dev client), and `verify-build.mjs --target=cws` rejects a Drive-enabled manifest whose `oauth2.client_id` is missing or equals the dev ID.
- The Picker page is served from `https://coursesync.me/` (the github.io URL redirects there), so `externally_connectable` only needs `https://coursesync.me/*`. A github.io-only pattern will make the Picker handshake fail.

### B. Web Application Client ID (Fallback for Edge, Brave & Naver Whale)
- **Application type:** `Web application`
- **Authorized redirect URIs:**
  - `https://<your-chrome-or-edge-extension-id>.chromiumapp.org/`
  - *(Add Edge Add-ons Store's assigned extension ID redirect URI once your free Edge listing draft is created!)*
- Paste this Web Client ID in **CourseSync Settings → Destination → Advanced GCP / Hosted Picker Settings**. Never bundle a client secret.

## Step 4: Create Restricted Google Picker API Key (\$0)
Go to **APIs & Services → Credentials → Create Credentials → API Key**:
1. **API restrictions:** Select **Restrict key** → check **ONLY `Google Picker API`**.
2. **Application restrictions:** Select **Websites (HTTP referrers)** and add:
   - `https://coursesync.me/*`
   - `https://canadaofbin-netizen.github.io/coursesync-ucl-moodle/*`
   - `https://docs.google.com/*` *(MANDATORY — Google Picker renders inside a `docs.google.com` iframe!)*
3. Paste the **GCP Project Number** (`appId`) and **Picker API Key** into **CourseSync Settings → Destination → Advanced GCP / Hosted Picker Settings** (or bake defaults into `hosted-pages/picker.js`).
4. `hosted-pages/picker.html` ships a `<meta>` Content-Security-Policy allowing scripts only from the site itself (`picker.js`), `apis.google.com` and gstatic, and frames from `docs.google.com` / `*.google.com`. If you add other third-party resources to the page, extend that CSP or the Picker will break.

## Step 5: Phase 3 Public Production Launch (>100 Users)
- In **Testing** mode (free GitHub Pages), up to **100 test users** work immediately at **\$0**.
- For public production launch without the *"Google hasn't verified this app"* screen:
  1. Point a custom domain (`coursesync.me`, \$0/yr via GitHub Student Developer Pack / Namecheap Education) at your \$0 GitHub Pages site.
  2. Verify the custom domain (`sc-domain:coursesync.me`) in **Google Search Console** (same Google account as GCP Project Owner) and add `coursesync.me` under **Authorized Domains**.
  3. Click **Google Auth Platform → Branding / Verification centre → Verify Branding** (automated Brand Verification — no CASA audit and no demo video required for `drive.file`).
