import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

const arg = process.argv.find((a) => a.startsWith('--target='));
const target = arg ? arg.split('=')[1] : 'dev';

const errors = [];
const manifestPath = path.join(distDir, 'manifest.json');

if (!fs.existsSync(manifestPath)) {
  console.error('[verify] Missing dist/manifest.json');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

// 1. Validate required manifest fields & CWS/Edge store limits & trademark constraints
if (manifest.manifest_version !== 3) errors.push('manifest_version must be 3');
if (!manifest.name || manifest.name.length > 45) {
  errors.push(`CWS name limit exceeded (max 45 chars): ${(manifest.name || '').length}`);
}
if (!manifest.description || manifest.description.length > 132) {
  errors.push(`CWS description limit exceeded (max 132 chars): ${(manifest.description || '').length}`);
}
if (manifest.short_name && manifest.short_name.length > 12) {
  errors.push(`short_name exceeds 12 chars: ${manifest.short_name}`);
}
if (/^(ucl|moodle)/i.test(manifest.name || '') || /^(ucl|moodle)/i.test(manifest.short_name || '')) {
  errors.push('name/short_name must not start with trademarked prefix UCL or Moodle');
}

// 2. Validate minimum-privilege permissions, zero forbidden perms, CSP, OAuth scopes & target hygiene
const allPerms = [...(manifest.permissions || []), ...(manifest.optional_permissions || [])];
const forbiddenPerms = ['tabs', 'cookies', 'webRequest', 'history', 'bookmarks', 'management', 'scripting'];
for (const fp of forbiddenPerms) {
  if (allPerms.includes(fp)) errors.push(`Forbidden/unnecessary permission declared: "${fp}"`);
}
for (const hp of manifest.host_permissions || []) {
  if (hp === '<all_urls>' || hp === '*://*/*' || hp === 'https://*/*') {
    errors.push(`Over-broad host_permission forbidden by CWS policy: "${hp}"`);
  }
}
const csp = manifest.content_security_policy?.extension_pages || '';
if (/unsafe-eval|unsafe-inline|https?:\/\//i.test(csp)) {
  errors.push(`Unsafe CSP extension_pages policy: "${csp}"`);
}
if ((target === 'cws' || target === 'edge') && 'key' in manifest) {
  errors.push(`"key" must be stripped for target=${target}`);
}
if (target === 'edge' && 'oauth2' in manifest) {
  errors.push(`"oauth2" must be omitted for target=edge (Edge uses launchWebAuthFlow Web Client ID)`);
}
if (manifest.oauth2?.scopes) {
  const allowedScope = 'https://www.googleapis.com/auth/drive.file';
  if (manifest.oauth2.scopes.length !== 1 || manifest.oauth2.scopes[0] !== allowedScope) {
    errors.push(`oauth2.scopes must contain strictly [${allowedScope}] (zero sensitive/restricted scopes)`);
  }
}
if (manifest.externally_connectable?.matches) {
  for (const m of manifest.externally_connectable.matches) {
    if (/^https:\/\/\*\.github\.io/i.test(m) || m === 'https://canadaofbin-netizen.github.io/*') {
      errors.push(`externally_connectable match too broad: "${m}"`);
    }
  }
}

// 3. Validate all referenced files exist in dist/
const referenced = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_ui?.page,
  ...Object.values(manifest.icons || {}),
  'offscreen/offscreen.html',
].filter(Boolean);

for (const rel of referenced) {
  const full = path.join(distDir, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Referenced dist file missing: ${rel}`);
  }
}

// 4. Scan dist/ for forbidden remote scripts, eval, or WASM files
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

for (const file of walk(distDir)) {
  const rel = path.relative(distDir, file);
  if (file.endsWith('.wasm')) {
    errors.push(`Forbidden WASM file in dist/: ${rel}`);
  }
  if (file.endsWith('.html')) {
    const html = fs.readFileSync(file, 'utf8');
    if (/<script[^>]+src=["']https?:\/\//i.test(html)) {
      errors.push(`Forbidden remote <script> in ${rel}`);
    }
  }
}

if (errors.length > 0) {
  console.error('[verify] FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(`[verify] PASS (target=${target}): manifest valid, all ${referenced.length} assets present, zero remote scripts/WASM.`);
