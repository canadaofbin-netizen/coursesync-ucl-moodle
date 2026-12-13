# Security Policy

## Reporting a Vulnerability

If you discover a security or privacy issue in **CourseSync for UCL Moodle (Unofficial)** — such as an OAuth token handling bug, Picker origin validation bypass, or unexpected file deletion — please report it privately before opening a public issue:

- **Private Report:** [Open a GitHub Security Advisory](https://github.com/canadaofbin-netizen/coursesync-ucl-moodle/security/advisories/new)
- **Include:** Browser and version, extension version, destination mode (Downloads / Local folder / Google Drive), and clear reproduction steps.

## Security Boundaries

- CourseSync operates solely inside your browser with no developer-operated backend servers.
- Moodle access relies on your existing browser session (`credentials: 'include'`); passwords and session cookies are never read or stored.
- Google Drive integration requests only the non-sensitive `https://www.googleapis.com/auth/drive.file` scope.
- Never commit `.env.local`, API keys, OAuth client secrets, or personal Moodle cookies/files to issues or pull requests.
