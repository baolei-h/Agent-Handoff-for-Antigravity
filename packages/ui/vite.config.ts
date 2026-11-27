import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '../../dist');

function emitAuxHtmlPlugin(): Plugin {
  return {
    name: 'aha-emit-aux-html',
    closeBundle() {
      const workbenchPath = path.join(outDir, 'workbench.html');
      const auxPath = path.join(outDir, 'aux.html');
      if (!fs.existsSync(workbenchPath)) return;
      const html = fs.readFileSync(workbenchPath, 'utf8');
      const injection = '<script>window.__AHA_VIEW__="aux";</script>';
      const headEnd = html.lastIndexOf('</head>');
      const auxHtml = headEnd >= 0
        ? `${html.slice(0, headEnd)}${injection}${html.slice(headEnd)}`
        : `${injection}${html}`;
      fs.writeFileSync(auxPath, auxHtml, 'utf8');
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [react(), viteSingleFile(), emitAuxHtmlPlugin()],
  build: {
    outDir,
    emptyOutDir: false,
    target: 'es2022',
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, 'workbench.html'),
    },
  },
});
