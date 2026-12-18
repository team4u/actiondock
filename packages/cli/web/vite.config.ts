import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';

const root = import.meta.dirname;

export default defineConfig({
  root,
  base: './',
  publicDir: false,
  resolve: {
    alias: { '@helmx/protocol/browser': join(root, 'src/helmx-protocol.ts') },
  },
  plugins: [{
    name: 'helmx-ui-license',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'helmx-ui.LICENSE.txt', source: readFileSync(join(root, 'src/vendor/helmx/LICENSE')) });
    },
  }],
  build: {
    outDir: join(root, '../dist/web'),
    emptyOutDir: true,
    manifest: true,
    modulePreload: { polyfill: false },
    rolldownOptions: {
      input: { console: join(root, 'console.html'), secret: join(root, 'secret.html') },
    },
  },
});
