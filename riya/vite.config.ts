import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {createLogger, defineConfig} from 'vite';

const defaultLogger = createLogger();
const isBenignWsReset = (
  msg: string,
  err?: { code?: string; message?: string } | null,
): boolean => {
  const code = err?.code || '';
  const combined = `${msg} ${code} ${err?.message || ''}`;
  return (
    (combined.includes('ws proxy error') || combined.includes('ws proxy socket error')) &&
    (combined.includes('ECONNRESET') || combined.includes('ECONNABORTED') || combined.includes('EPIPE'))
  );
};

export default defineConfig(() => {
  return {
    build: {
      // Prevent `npm run build` from deleting sibling release bundles under dist/release/.
      emptyOutDir: false,
    },
    customLogger: {
      ...defaultLogger,
      error(msg, options) {
        if (isBenignWsReset(msg, options?.error)) {
          return;
        }
        defaultLogger.error(msg, options);
      },
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    // Pre-bundle pre-installed React hook libraries at boot so lazy discovery
    // with HMR disabled cannot split React across mismatched .vite/deps hashes.
    optimizeDeps: {
      entries: ['index.html'],
      include: ['react', 'react-dom', 'react-dom/client', 'lucide-react'],
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      // Ignore non-frontend workspace directories (vendor, backups, Python runtime, logs)
      // so chokidar does not saturate CPU or stall Vite page loads on Windows.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: [
                '**/vendor/**',
                '**/dist/**',
                '**/logs/**',
                '**/memory/**',
                '**/security/**',
                '**/core/**',
                '**/dashboard/**',
                '**/actions/**',
                '**/config/**',
                '**/docs/**',
                '**/models/**',
                '**/plugins/**',
                '**/skills/**',
                '**/tests/**',
                '**/jarvish new version/**',
                '**/repair_backup/**',
                '**/agency_integration_backup_*/**',
                '**/.backups_*/**',
                '**/.pytest_cache/**',
                '**/__pycache__/**',
                '**/.qoder/**',
                '**/.aistudio/**',
              ],
            },
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
          ws: true,
          configure: (proxy) => {
            const isBenignReset = (err: NodeJS.ErrnoException) =>
              err?.code === 'ECONNRESET' || err?.code === 'ECONNABORTED' || err?.code === 'EPIPE';
            proxy.on('error', (err) => {
              if (!isBenignReset(err as NodeJS.ErrnoException)) {
                console.warn('[vite] api proxy error:', err.message);
              }
            });
            proxy.on('proxyReqWs', (_proxyReq, _req, socket) => {
              socket.on('error', (err) => {
                if (!isBenignReset(err as NodeJS.ErrnoException)) {
                  console.warn('[vite] ws proxy socket error:', err.message);
                }
              });
            });
          },
        },
        '/security': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
        '/uploads': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
        '/static': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
      },
    },
  };
});
