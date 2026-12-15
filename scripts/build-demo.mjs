import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'hosted-pages', 'demo');

async function run() {
  console.log('[build-demo] Building interactive web playground into hosted-pages/demo/ ...');
  await build({
    configFile: false,
    root: rootDir,
    base: './',
    publicDir: false,
    plugins: [react()],
    define: {
      __ENABLE_GDRIVE__: JSON.stringify(true),
      __DEFAULT_PICKER_API_KEY__: JSON.stringify(''),
      __DEFAULT_WEB_OAUTH_CLIENT_ID__: JSON.stringify(''),
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: false,
      target: 'es2022',
      rollupOptions: {
        input: path.join(rootDir, 'demo/index.html'),
      },
    },
  });

  // Vite places demo/index.html at hosted-pages/demo/demo/index.html when root=rootDir;
  // hoist it to hosted-pages/demo/index.html and fix `./assets/` relative reference cleanly.
  const nestedHtml = path.join(outDir, 'demo', 'index.html');
  const topHtml = path.join(outDir, 'index.html');
  if (fs.existsSync(nestedHtml)) {
    const html = fs.readFileSync(nestedHtml, 'utf8').replace(/\.\.\/assets\//g, './assets/');
    fs.writeFileSync(topHtml, html, 'utf8');
    fs.rmSync(path.join(outDir, 'demo'), { recursive: true, force: true });
  }

  // Copy brand icons so chrome.runtime.getURL('icons/icon48.png') renders cleanly
  const iconsSrc = path.join(rootDir, 'public', 'icons');
  const iconsDst = path.join(outDir, 'icons');
  fs.mkdirSync(iconsDst, { recursive: true });
  for (const name of ['icon48.png', 'icon128.png']) {
    const srcFile = path.join(iconsSrc, name);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(iconsDst, name));
    }
  }

  console.log('[build-demo] Success: hosted-pages/demo/index.html ready!');
}

run().catch((err) => {
  console.error('[build-demo] Failed:', err);
  process.exit(1);
});
