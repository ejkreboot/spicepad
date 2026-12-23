import { defineConfig } from 'astro/config';
import vercel from '@astrojs/vercel';

// https://astro.build/config
export default defineConfig({
  // Every page is static; the adapter is for the functions in src/pages/api
  output: 'static',
  adapter: vercel(),
  redirects: {
    '/circuit_editor.html': '/sim',
    '/circuit_editor': '/sim',
  },
  vite: {
    // The chat pane loads the Anthropic SDK on demand; pre-bundle it so the dev
    // server doesn't discover it mid-session and force a reload.
    optimizeDeps: { include: ['@anthropic-ai/sdk'] },
  },
});
