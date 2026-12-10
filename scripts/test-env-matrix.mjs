import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
// Every cell builds into a throwaway directory: the developer's dist/ and .env.local are never touched
const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coursesync-env-matrix-'));

function runCmd(cmd, args, extraEnv) {
  // Build clean env without inherited VITE_* variables unless explicitly provided
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('VITE_')) cleanEnv[k] = v;
  }
  const merged = {
    ...cleanEnv,
    // Hermetic cells: ignore .env.local (instead of moving it) and write to the temp out dir
    COURSESYNC_IGNORE_ENV_LOCAL: '1',
    COURSESYNC_OUT_DIR: distDir,
    ...extraEnv,
  };
  return spawnSync(cmd, args, {
    cwd: rootDir,
    env: merged,
    encoding: 'utf8',
  });
}

function readDistManifest() {
  return JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'));
}

function getDistJsBundleSizeBytes() {
  let total = 0;
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!p.endsWith('.map')) total += fs.statSync(p).size;
    }
  }
  walk(distDir);
  return total;
}

function distContainsString(needle) {
  let found = false;
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.js') || p.endsWith('.json') || p.endsWith('.html')) {
        if (fs.readFileSync(p, 'utf8').includes(needle)) found = true;
      }
    }
  }
  walk(distDir);
  return found;
}

const results = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const MATRIX_CASES = [
  {
    id: 'ENV-1',
    name: 'dev + GDrive ON + pinned key + Chrome OAuth + Picker key',
    target: 'dev',
    env: {
      VITE_ENABLE_GDRIVE: 'true',
      VITE_DEV_EXTENSION_KEY: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestkey',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
      VITE_HOSTED_PICKER_MATCH_PATTERN: 'https://coursesync.me/*',
      VITE_GOOGLE_PICKER_API_KEY: 'TEST_PICKER_KEY_MATRIX_0001',
    },
    check: (m) => {
      assert(typeof m.key === 'string' && m.key.length > 10, 'dev must include pinned key');
      assert(m.permissions.includes('identity'), 'dev+GDrive must include identity');
      assert(m.host_permissions.includes('https://www.googleapis.com/*'), 'dev+GDrive must include googleapis.com');
      assert(m.oauth2?.client_id === '111111111111-devclient.apps.googleusercontent.com', 'dev oauth2 mismatch');
      assert(m.externally_connectable?.matches?.[0] === 'https://coursesync.me/*', 'picker match missing');
      assert(distContainsString('TEST_PICKER_KEY_MATRIX_0001'), 'picker key not injected');
    },
  },
  {
    id: 'ENV-2',
    name: 'cws + GDrive ON + CWS-specific OAuth Client ID override',
    target: 'cws',
    env: {
      VITE_ENABLE_GDRIVE: 'true',
      VITE_DEV_EXTENSION_KEY: 'SHOULD_BE_STRIPPED',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS: '222222222222-cwsclient.apps.googleusercontent.com',
      VITE_HOSTED_PICKER_MATCH_PATTERN: 'https://coursesync.me/*',
      VITE_GOOGLE_PICKER_API_KEY: 'TEST_PICKER_KEY_MATRIX_0002',
    },
    check: (m) => {
      assert(!('key' in m), 'cws must strip key');
      assert(m.oauth2?.client_id === '222222222222-cwsclient.apps.googleusercontent.com', 'cws must prefer CWS client ID');
      assert(m.oauth2?.scopes?.length === 1 && m.oauth2.scopes[0] === 'https://www.googleapis.com/auth/drive.file', 'scope must be strictly drive.file');
      assert(m.name.length <= 45 && m.description.length <= 132, 'CWS length caps violated');
    },
  },
  {
    id: 'ENV-3',
    name: 'edge + GDrive ON (must strip key AND Chrome-only oauth2)',
    target: 'edge',
    env: {
      VITE_ENABLE_GDRIVE: 'true',
      VITE_DEV_EXTENSION_KEY: 'SHOULD_BE_STRIPPED',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
      VITE_HOSTED_PICKER_MATCH_PATTERN: 'https://coursesync.me/*',
      VITE_GOOGLE_PICKER_API_KEY: 'TEST_PICKER_KEY_MATRIX_0003',
    },
    check: (m) => {
      assert(!('key' in m), 'edge must strip key');
      assert(!('oauth2' in m), 'edge must omit Chrome-only oauth2 block');
      assert(m.permissions.includes('identity'), 'edge+GDrive needs identity for launchWebAuthFlow');
      assert(m.host_permissions.includes('https://www.googleapis.com/*'), 'edge+GDrive needs googleapis.com');
    },
  },
  {
    id: 'ENV-4',
    name: 'cws + GDrive OFF (Pure-Local Zero-OAuth Store Build)',
    target: 'cws',
    env: {
      VITE_ENABLE_GDRIVE: 'false',
    },
    check: (m) => {
      assert(!('key' in m), 'cws must strip key');
      assert(!m.permissions.includes('identity'), 'local build must omit identity');
      assert(!m.host_permissions.includes('https://www.googleapis.com/*'), 'local build must omit googleapis.com');
      assert(!('oauth2' in m), 'local build must omit oauth2');
      assert(!('externally_connectable' in m), 'local build must omit externally_connectable');
    },
  },
  {
    id: 'ENV-5',
    name: 'edge + GDrive OFF (Pure-Local Edge Build)',
    target: 'edge',
    env: {
      VITE_ENABLE_GDRIVE: 'false',
    },
    check: (m) => {
      assert(!('key' in m), 'edge must strip key');
      assert(!m.permissions.includes('identity'), 'local edge build must omit identity');
      assert(!('oauth2' in m), 'local edge build must omit oauth2');
    },
  },
  {
    id: 'ENV-6',
    name: 'cws + GDrive ON + empty Picker API Key (zero AIza in bundle)',
    target: 'cws',
    env: {
      VITE_ENABLE_GDRIVE: 'true',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS: '333333333333-cwsclient.apps.googleusercontent.com',
      VITE_HOSTED_PICKER_MATCH_PATTERN: 'https://coursesync.me/*',
      VITE_GOOGLE_PICKER_API_KEY: '',
    },
    check: (m) => {
      assert(!distContainsString('AIzaSy'), 'empty picker key build must contain zero AIza keys');
      assert(m.permissions.includes('identity'), 'identity still present');
      assert(m.oauth2?.client_id === '333333333333-cwsclient.apps.googleusercontent.com', 'cws must use CWS client ID');
    },
  },
  {
    id: 'ENV-7',
    name: 'dev + GDrive ON + no pinned key (plain unpacked load)',
    target: 'dev',
    env: {
      VITE_ENABLE_GDRIVE: 'true',
      VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
    },
    check: (m) => {
      assert(!('key' in m), 'dev without VITE_DEV_EXTENSION_KEY should omit key');
    },
  },
];

try {
  for (const tc of MATRIX_CASES) {
    const t0 = Date.now();
    const buildRes = runCmd('node', ['scripts/build.mjs', `--target=${tc.target}`], tc.env);
    if (buildRes.status !== 0) {
      throw new Error(`${tc.id} build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
    }
    const verRes = runCmd('node', ['scripts/verify-build.mjs', `--target=${tc.target}`], tc.env);
    if (verRes.status !== 0) {
      throw new Error(`${tc.id} verify-build failed:\n${verRes.stdout}\n${verRes.stderr}`);
    }
    const manifest = readDistManifest();
    tc.check(manifest);
    const sizeKiB = (getDistJsBundleSizeBytes() / 1024).toFixed(1);
    const ms = Date.now() - t0;
    results.push({ id: tc.id, name: tc.name, status: 'PASS', sizeKiB, ms });
    console.log(`[PASS] ${tc.id} (${tc.name}) — ${sizeKiB} KiB uncompressed (${ms}ms)`);
  }

  // ENV-8: Negative CWS/OAuth Policy Compliance Guard Suite
  const baseManifest = readDistManifest();
  const negativeCases = [
    { label: 'forbidden tabs perm', mutate: (m) => ({ ...m, permissions: [...m.permissions, 'tabs'] }) },
    { label: 'overbroad <all_urls>', mutate: (m) => ({ ...m, host_permissions: [...m.host_permissions, '<all_urls>'] }) },
    { label: 'sensitive drive.readonly scope', mutate: (m) => ({ ...m, oauth2: { client_id: 'x', scopes: ['https://www.googleapis.com/auth/drive.readonly'] } }) },
    { label: 'broad github.io externally_connectable', mutate: (m) => ({ ...m, externally_connectable: { matches: ['https://*.github.io/*'] } }) },
    { label: 'unsafe-eval CSP', mutate: (m) => ({ ...m, content_security_policy: { extension_pages: "script-src 'self' 'unsafe-eval';" } }) },
    { label: 'CWS description > 132 chars', mutate: (m) => ({ ...m, description: 'A'.repeat(133) }) },
    { label: 'key leaked into cws target', target: 'cws', mutate: (m) => ({ ...m, key: 'LEAKED' }) },
    { label: 'oauth2 leaked into edge target', target: 'edge', mutate: (m) => ({ ...m, oauth2: { client_id: 'x', scopes: ['https://www.googleapis.com/auth/drive.file'] } }) },
    {
      label: 'cws GDrive manifest carrying the dev OAuth client',
      target: 'cws',
      env: { VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com' },
      mutate: (m) => ({ ...m, key: undefined, permissions: [...new Set([...m.permissions, 'identity'])], oauth2: { client_id: '111111111111-devclient.apps.googleusercontent.com', scopes: ['https://www.googleapis.com/auth/drive.file'] } }),
    },
    {
      label: 'cws GDrive manifest without oauth2',
      target: 'cws',
      mutate: (m) => ({ ...m, key: undefined, permissions: [...new Set([...m.permissions, 'identity'])], oauth2: undefined }),
    },
  ];

  for (const neg of negativeCases) {
    const mutated = neg.mutate(structuredClone(baseManifest));
    fs.writeFileSync(path.join(distDir, 'manifest.json'), JSON.stringify(mutated, null, 2));
    const v = runCmd('node', ['scripts/verify-build.mjs', `--target=${neg.target ?? 'cws'}`], neg.env ?? {});
    assert(v.status !== 0, `Negative compliance guard FAILED to reject: ${neg.label}`);
  }
  results.push({ id: 'ENV-8', name: `Negative CWS/OAuth policy guards (${negativeCases.length} rules rejected)`, status: 'PASS', sizeKiB: '-', ms: 0 });
  console.log(`[PASS] ENV-8 — All ${negativeCases.length} CWS/OAuth policy violations strictly rejected!`);

  // ENV-9: cws + GDrive store builds must FAIL (not silently fall back) without a distinct CWS OAuth client
  const failingBuilds = [
    {
      label: 'cws + GDrive with only the dev client ID (missing _CWS)',
      env: {
        VITE_ENABLE_GDRIVE: 'true',
        VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
      },
      expect: 'VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS',
    },
    {
      label: 'cws + GDrive with _CWS equal to the dev client ID',
      env: {
        VITE_ENABLE_GDRIVE: 'true',
        VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID: '111111111111-devclient.apps.googleusercontent.com',
        VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS: '111111111111-devclient.apps.googleusercontent.com',
      },
      expect: 'must differ',
    },
  ];
  for (const fb of failingBuilds) {
    const r = runCmd('node', ['scripts/build.mjs', '--target=cws'], fb.env);
    assert(r.status !== 0, `Build should have failed: ${fb.label}`);
    assert(`${r.stdout}\n${r.stderr}`.includes(fb.expect), `Build failure for "${fb.label}" lacks a clear message`);
  }
  results.push({ id: 'ENV-9', name: `cws OAuth client guards (${failingBuilds.length} misconfigured builds refused)`, status: 'PASS', sizeKiB: '-', ms: 0 });
  console.log(`[PASS] ENV-9 — cws + GDrive builds refuse missing/dev-equal CWS OAuth client IDs`);
} finally {
  // Only the temp out dir was written; dist/ and .env.local are untouched
  fs.rmSync(distDir, { recursive: true, force: true });
}

console.log(`\nENV MATRIX SUMMARY: ${results.length}/${results.length} PASSED`);
