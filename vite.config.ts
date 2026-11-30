import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { substituteRetention } from './scripts/substitute-retention';
import { RETENTION_DAYS } from './src/shared/retention';

// Writes the retention period into privacy.html from the one constant (US-23.9, US-23.10), so the
// page cannot drift from the 30-day cron. Only privacy.html is touched. A leftover placeholder
// makes `substituteRetention` throw, which fails the build.
function retentionPlugin(): Plugin {
  return {
    name: 'privacy-retention',
    transformIndexHtml(html, ctx) {
      const name = basename(ctx.filename);
      if (name !== 'privacy.html') return html;
      return substituteRetention(html, RETENTION_DAYS);
    },
  };
}

export default defineConfig({
  build: {
    // Safari 15 is the browser floor (design D1).
    target: ['es2020', 'safari15'],
    cssTarget: 'safari15',
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        privacy: fileURLToPath(new URL('./privacy.html', import.meta.url)),
        deck: fileURLToPath(new URL('./src/web/deck/deck.html', import.meta.url)),
      },
    },
    // No data: URIs, because the CSP treats img-src and font-src differently for them.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  plugins: [retentionPlugin()],
});
