# Google Cloud OAuth & Hosted Google Picker Setup Guide

This guide covers configuring the Google Cloud Platform (GCP) resources needed to enable the optional **Google Drive (`drive.file` + Google Picker)** destination. Because CourseSync requests only the non-sensitive `https://www.googleapis.com/auth/drive.file` scope, no paid CASA security audit or sensitive-scope review video is required.

---

## Current Production Configuration
- **Domain:** `https://coursesync.me/` (DNS-verified in Google Search Console)
- **Homepage / Privacy / Terms / Picker:** `https://coursesync.me/`, `/privacy.html`, `/terms.html`, `/picker.html`
- **GCP Project:** `coursesync-ucl-moodle` (Project Number / Picker `appId`: `293867263851`)
- **Enabled APIs:** `Google Drive API` (`drive.googleapis.com`), `Google Picker API` (`picker.googleapis.com`)
- **OAuth Status:** **In production — Brand verification approved** (`drive.file` scope requires no sensitive-scope review)
- **Chrome Extension OAuth Client ID (unpacked dev key):** `293867263851-67t1fhups00b54na2ccggl6kig1v4bc5.apps.googleusercontent.com`
- **Web Application OAuth Client ID (Edge / Brave / Whale & fallback):** `293867263851-hohbfqmbjavlqit59otllqka40tskhsf.apps.googleusercontent.com` (authorized redirect URIs include unpacked dev ID, Chrome Web Store ID `https://hdkdmgioloffoldbloohehfjdjbdghoo.chromiumapp.org/`, and Edge Add-ons CRX ID `https://gnglnkmoiheahjhdnfiljgdplmpnlmla.chromiumapp.org/`)
- **Google Picker API Key:** Restricted to `Google Picker API` + HTTP referrers `https://coursesync.me/*` and `https://docs.google.com/*`, injected at build time from gitignored `.env.local` (never committed).

> **Note when publishing to Chrome Web Store:** Set `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` in `.env.local` to the Chrome Extension OAuth Client ID bound to `hdkdmgioloffoldbloohehfjdjbdghoo`, and ensure `https://hdkdmgioloffoldbloohehfjdjbdghoo.chromiumapp.org/` is listed under the Web Application Client ID's Authorized Redirect URIs so non-Chrome Chromium browsers installing from CWS can authenticate via `launchWebAuthFlow`.

---

## Setting Up Your Own Fork / Build

### 1. Create a GCP Project & Enable APIs
1. Create a project in [Google Cloud Console](https://console.cloud.google.com/) and note its **Project Number** (used as the Google Picker `appId`).
2. Under **APIs & Services → Library**, enable **Google Drive API** and **Google Picker API**.
3. *(Optional)* Under **Google Drive API → Drive UI Integration**, enable **Shared drives support**.

### 2. Configure Google Auth Platform
1. Under **Google Auth Platform → Branding / Audience**, set User Type to **External**, configure your App Name, support email, homepage (`https://coursesync.me/`), privacy policy, and authorized domain.
2. Under **Data Access (Scopes)**, add **only** `https://www.googleapis.com/auth/drive.file`. Do not add `drive`, `drive.readonly`, or `userinfo.email` (account display uses `drive/v3/about` under `drive.file`).
3. While testing before brand verification, add your own Google account under **Audience → Test users**.

### 3. Create OAuth 2.0 Client IDs
- **Chrome Extension client:** Application type `Chrome Extension`, bound to your 32-character extension ID. Configure `.env.local`:
  ```env
  VITE_ENABLE_GDRIVE=true
  VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID=<dev-client-id>.apps.googleusercontent.com
  VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS=<cws-client-id>.apps.googleusercontent.com
  VITE_GOOGLE_WEB_OAUTH_CLIENT_ID=<web-client-id>.apps.googleusercontent.com
  VITE_HOSTED_PICKER_MATCH_PATTERN=https://coursesync.me/*
  ```
  `npm run build:cws` and `verify-build.mjs --target=cws` fail if `VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS` is missing or equals the dev client ID.
- **Web Application client (Edge / Brave / Whale):** Add `https://<extension-id>.chromiumapp.org/` under Authorized Redirect URIs and set `VITE_GOOGLE_WEB_OAUTH_CLIENT_ID` in `.env.local`. Never bundle a client secret.

### 4. Create a Restricted Picker API Key
Under **APIs & Services → Credentials → Create Credentials → API Key**:
1. Restrict API access to **Google Picker API** only.
2. Restrict websites (HTTP referrers) to your hosted picker origin (`https://coursesync.me/*`) and `https://docs.google.com/*` (required because Picker renders inside a `docs.google.com` iframe).
3. Set `VITE_GOOGLE_PICKER_API_KEY` in `.env.local`.

### 5. Brand Verification for Production
1. Point your domain at the hosted static pages (`hosted-pages/`), verify domain ownership in Google Search Console, and add the domain under **Authorized Domains**.
2. Submit **Google Auth Platform → Verification centre → Verify Branding** (note: uploading or changing an app logo later triggers a fresh brand review).
