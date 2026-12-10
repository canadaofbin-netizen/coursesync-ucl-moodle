import { build } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

function parseTarget() {
  const arg = process.argv.find((a) => a.startsWith('--target='));
  const target = arg ? arg.split('=')[1] : 'dev';
  if (!['dev', 'cws', 'edge'].includes(target)) {
    throw new Error(`Invalid build target "${target}". Use dev, cws, or edge.`);
  }
  return target;
}

function loadEnvLocal() {
  const env = { ...process.env };
  const envPath = path.join(rootDir, '.env.local');
  if (fs.existsSync(envPath)) {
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

async function run() {
  const target = parseTarget();
  const env = loadEnvLocal();
  const isProd = target !== 'dev';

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
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      sourcemap: !isProd,
      target: 'chrome117',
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
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: !isProd,
      target: 'chrome117',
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
  if (env.VITE_ENABLE_GDRIVE === 'true') {
    if (!manifest.permissions.includes('identity')) {
      manifest.permissions.push('identity');
    }
    if (!manifest.host_permissions.includes('https://www.googleapis.com/*')) {
      manifest.host_permissions.push('https://www.googleapis.com/*');
    }
    // Chrome Extension native OAuth2 applies to dev & cws; Edge uses Web Client ID via launchWebAuthFlow
    const chromeClientId =
      target === 'cws'
        ? env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID_CWS || env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID
        : target === 'dev'
          ? env.VITE_GOOGLE_CHROME_OAUTH_CLIENT_ID
          : '';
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

  console.log(`[build] Success: dist/ ready for target=${target}`);
}

run().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
