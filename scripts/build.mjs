import { build } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

/**
 * Output directory. Defaults to `dist/`; `COURSESYNC_OUT_DIR` (absolute or relative to the repo
 * root) lets the env matrix build into a temp dir without touching the developer's `dist/`.
 * The directory is emptied before building, so refuse the repo root, its ancestors, and `/`.
 */
function resolveDistDir() {
  const override = process.env.COURSESYNC_OUT_DIR;
  if (!override) return path.join(rootDir, 'dist');
  const resolved = path.resolve(rootDir, override);
  const rel = path.relative(resolved, rootDir);
  const isRootOrAncestor = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (isRootOrAncestor || resolved === path.parse(resolved).root) {
    throw new Error(`COURSESYNC_OUT_DIR must not be the repo root or one of its ancestors: ${resolved}`);
  }
  return resolved;
}

function parseTarget() {
  const arg = process.argv.find((a) => a.startsWith('--target='));
  const target = arg ? arg.split('=')[1] : 'dev';
  if (!['dev', 'cws', 'edge'].includes(target)) {
    throw new Error(`Invalid build target "${target}". Use dev, cws, or edge.`);
  }
  return target;
}

/**
 * Merges `.env.local` under `process.env` (process env wins). Set COURSESYNC_IGNORE_ENV_LOCAL=1
 * to skip `.env.local` entirely (used by scripts/test-env-matrix.mjs for hermetic cells).
 */
function loadEnvLocal() {
  const env = { ...process.env };
  const envPath = path.join(rootDir, '.env.local');
  if (process.env.COURSESYNC_IGNORE_ENV_LOCAL === '1') {
    console.log('[build] COURSESYNC_IGNORE_ENV_LOCAL=1: not reading .env.local');
  } else if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!(key in env)) env[key] = val;
    }
  }
  return env;
}

/**
 * Chrome Extension OAuth client for the manifest. CWS builds MUST use their own client
 * (`VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS`, bound to the store item ID); silently falling
 * back to the dev client would ship an OAuth client bound to the unpacked dev extension ID.
 */
function resolveChromeClientId(target, env) {
  if (target === 'edge') return '';
  if (target === 'dev') return env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID || '';
  const cwsId = (env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS || '').trim();
  const devId = (env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID || '').trim();
  if (!cwsId) {
    throw new Error(
      'target=cws with VITE_ENABLE_GDRIVE=true requires VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS ' +
        '(the Chrome Extension OAuth client registered for the Chrome Web Store item ID). ' +
        'Set it in .env.local or the environment, or build with VITE_ENABLE_GDRIVE=false.'
    );
  }
  if (devId && cwsId === devId) {
    throw new Error(
      'VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS must differ from the dev VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID ' +
        '(the CWS client must be bound to the store extension ID, not the unpacked dev ID).'
    );
  }
  return cwsId;
}

async function run() {
  const target = parseTarget();
  const distDir = resolveDistDir();
  const env = loadEnvLocal();
  const isProd = target !== 'dev';
  const gdriveEnabled = env.VITE_ENABLE_GDRIVE === 'true';
  // Validate before building so a misconfigured store build fails fast and leaves dist/ untouched
  const chromeClientId = gdriveEnabled ? resolveChromeClientId(target, env) : '';

  console.log(`[build] Building CourseSync for UCL Moodle (target=${target})...`);

  // Pass 1: Build HTML pages (popup, options, offscreen) + copy public/icons
  await build({
    root: rootDir,
    publicDir: path.join(rootDir, 'public'),
    plugins: [react()],
    define: {
      __BUILD_TARGET__: JSON.stringify(target),
      __ENABLE_GDRIVE__: JSON.stringify(env.VITE_ENABLE_GDRIVE === 'true'),
      __DEFAULT_PICKER_API_KEY__: JSON.stringify(env.VITE_GOOGLE_PICKER_API_KEY || ''),
      __DEFAULT_WEB_OAUTH_CLIENT_ID__: JSON.stringify(env.VITE_GOOGLE_WEB_OAUTH_CLIENT_ID || ''),
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      sourcemap: !isProd,
      target: 'chrome120',
      rollupOptions: {
        input: {
          popup: path.join(rootDir, 'popup/index.html'),
          options: path.join(rootDir, 'options/index.html'),
          offscreen: path.join(rootDir, 'offscreen/offscreen.html'),
        },
        output: {
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash].[ext]',
        },
      },
    },
  });

  // Pass 2: Build self-contained Service Worker ES module
  await build({
    root: rootDir,
    publicDir: false,
    define: {
      __BUILD_TARGET__: JSON.stringify(target),
      __ENABLE_GDRIVE__: JSON.stringify(env.VITE_ENABLE_GDRIVE === 'true'),
      __DEFAULT_PICKER_API_KEY__: JSON.stringify(env.VITE_GOOGLE_PICKER_API_KEY || ''),
      __DEFAULT_WEB_OAUTH_CLIENT_ID__: JSON.stringify(env.VITE_GOOGLE_WEB_OAUTH_CLIENT_ID || ''),
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: !isProd,
      target: 'chrome120',
      rollupOptions: {
        input: path.join(rootDir, 'src/background/serviceWorker.ts'),
        output: {
          format: 'es',
          entryFileNames: 'background/serviceWorker.js',
          inlineDynamicImports: true,
        },
      },
    },
  });

  // Pass 2B: Build self-contained passive content script bridge for https://moodle.ucl.ac.uk/*
  await build({
    root: rootDir,
    publicDir: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: !isProd,
      target: 'chrome120',
      rollupOptions: {
        input: path.join(rootDir, 'src/content/moodleBridge.ts'),
        output: {
          format: 'iife',
          entryFileNames: 'content/moodleBridge.js',
          inlineDynamicImports: true,
        },
      },
    },
  });

  // Pass 2C: Build MAIN-world same-origin fetch relay for https://moodle.ucl.ac.uk/*
  await build({
    root: rootDir,
    publicDir: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: !isProd,
      target: 'chrome120',
      rollupOptions: {
        input: path.join(rootDir, 'src/content/moodleMainFetch.ts'),
        output: {
          format: 'iife',
          entryFileNames: 'content/moodleMainFetch.js',
          inlineDynamicImports: true,
        },
      },
    },
  });

  // Pass 3: Compile manifest.json per target
  const templatePath = path.join(rootDir, 'manifest.template.json');
  const manifest = JSON.parse(fs.readFileSync(templatePath, 'utf8'));

  // Stable Extension ID key ONLY in dev when provided via .env.local; ALWAYS stripped in cws & edge
  if (target === 'dev' && env.VITE_DEV_EXTENSION_KEY) {
    manifest.key = env.VITE_DEV_EXTENSION_KEY;
  } else {
    delete manifest.key;
  }

  // Phase 2 Google Drive OAuth & Picker config (only emitted when enabled & configured)
  if (gdriveEnabled) {
    if (!manifest.permissions.includes('identity')) {
      manifest.permissions.push('identity');
    }
    if (!manifest.host_permissions.includes('https://www.googleapis.com/*')) {
      manifest.host_permissions.push('https://www.googleapis.com/*');
    }
    // Chrome Extension native OAuth2 applies to dev & cws; Edge uses Web Client ID via launchWebAuthFlow
    if (chromeClientId) {
      manifest.oauth2 = {
        client_id: chromeClientId,
        scopes: ['https://www.googleapis.com/auth/drive.file'],
      };
    } else {
      delete manifest.oauth2;
    }
    if (env.VITE_HOSTED_PICKER_MATCH_PATTERN) {
      manifest.externally_connectable = {
        matches: env.VITE_HOSTED_PICKER_MATCH_PATTERN.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
  }

  fs.writeFileSync(
    path.join(distDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );

  console.log(`[build] Success: ${path.relative(rootDir, distDir) || distDir} ready for target=${target}`);
}

run().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
