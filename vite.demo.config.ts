import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: __dirname,
  publicDir: path.join(__dirname, 'public'),
  plugins: [
    react(),
    {
      name: 'rewrite-root-to-demo',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url === '/' || req.url?.startsWith('/?')) {
            req.url = req.url.replace(/^\/(\?|$)/, '/demo/index.html$1');
          }
          next();
        });
      },
    },
  ],
  define: {
    __ENABLE_GDRIVE__: JSON.stringify(true),
    __DEFAULT_PICKER_API_KEY__: JSON.stringify(''),
    __DEFAULT_WEB_OAUTH_CLIENT_ID__: JSON.stringify(''),
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: true,
  },
});
