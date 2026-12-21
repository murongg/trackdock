import { readFileSync } from 'node:fs';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'openpanel-tracker',
      generateBundle() {
        const sdk = (file: string) => readFileSync(path.resolve(__dirname, 'node_modules/@openpanel/web', file), 'utf8');
        const license = '/*' + sdk('LICENSE') + '*/\n';
        // Never let an omitted apiUrl send a self-hosted project's data to the SDK cloud default.
        const tracker = `
(() => {
  const base = new URL('.', document.currentScript?.src || window.location.href);
  const patchOptions = (raw) => {
    const options = { ...(raw || {}) };
    options.apiUrl = (options.apiUrl || base.href).replace(/\\/+$/, '') || base.origin;
    if (options.sessionReplay?.enabled) {
      // Leave room for escaping the JSON string inside Trackdock's 1 MiB request limit.
      options.sessionReplay = {
        maxPayloadBytes: 480 * 1024,
        ...options.sessionReplay,
        scriptUrl: options.sessionReplay.scriptUrl || new URL('op1-replay.js', base).href,
      };
    }
    return options;
  };
  const boot = () => {
    ${sdk('dist/src/tracker.global.js')}
  };
  const q = Array.isArray(window.op?.q) ? window.op.q : null;
  const initIdx = q ? q.findIndex((item) => item && item[0] === 'init') : -1;
  if (initIdx >= 0) {
    // tracker.global.js shifts q[0] as the init call, so move patched init to index 0 while preserving other queued calls.
    const [initCall] = q.splice(initIdx, 1);
    q.unshift(['init', patchOptions(initCall[1])]);
    boot();
  } else if (typeof window.op === 'function' && !document.currentScript?.getAttribute?.('data-client-id')) {
    const pending = Array.isArray(window.op.q) ? window.op.q : [];
    const deferred = function (...args) {
      if (args[0] === 'init') {
        delete window.__tdOpDeferred;
        pending.unshift(['init', patchOptions(args[1])]);
        window.op = Object.assign(() => {}, { q: pending });
        boot();
        return;
      }
      pending.push(args);
    };
    deferred.q = pending;
    window.op = deferred;
    window.__tdOpDeferred = true;
  }
})();`;
        this.emitFile({ type: 'asset', fileName: 'op1.js', source: license + tracker });
        this.emitFile({ type: 'asset', fileName: 'op1-replay.js', source: license + sdk('dist/src/replay.global.js') });
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
            return 'vendor-react';
          }
          if (id.includes('/@tanstack/')) {
            return 'vendor-tanstack';
          }
          if (id.includes('/motion/') || id.includes('/framer-motion/')) {
            return 'vendor-motion';
          }
          if (id.includes('/d3-geo/') || id.includes('/topojson-client/') || id.includes('/world-atlas/')) {
            return 'vendor-map';
          }
          if (
            id.includes('/lucide-react/') ||
            id.includes('/@iconify/') ||
            id.includes('/@iconify-icons/')
          ) {
            return 'vendor-icons';
          }
          if (id.includes('/@floating-ui/')) {
            return 'vendor-floating';
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/healthz': 'http://127.0.0.1:3000',
      '/track': 'http://127.0.0.1:3000',
      '/e': 'http://127.0.0.1:3000',
      '/ingest': 'http://127.0.0.1:3000',
      '/v1': 'http://127.0.0.1:3000',
    },
  },
});
