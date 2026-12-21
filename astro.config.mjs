import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
  output: 'static',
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
