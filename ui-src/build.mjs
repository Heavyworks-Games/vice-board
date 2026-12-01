// Bundles the React UI into ui/dist (committed: Vice installs modules without building them).
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await esbuild.build({
  absWorkingDir: root,
  entryPoints: ['ui-src/main.jsx'],
  bundle: true,
  minify: true,
  sourcemap: false,
  format: 'iife',
  target: ['chrome120'],
  outdir: 'ui/dist',
  entryNames: 'app',
  jsx: 'automatic',
  loader: { '.js': 'jsx' },
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'eof',
  logLevel: 'info',
});

// Cache-bust: Chromium can keep the old stylesheet / script for the vice-module:// scheme across
// reloads, so index.html references the bundles with a content hash.
import fs from 'node:fs';
import crypto from 'node:crypto';
const hash = (f) => crypto.createHash('sha1').update(fs.readFileSync(path.join(root, f))).digest('hex').slice(0, 10);
const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Board</title>
    <link rel="stylesheet" href="dist/app.css?v=${hash('ui/dist/app.css')}" />
  </head>
  <body>
    <div id="root"></div>
    <script src="dist/app.js?v=${hash('ui/dist/app.js')}"></script>
  </body>
</html>
`;
fs.writeFileSync(path.join(root, 'ui', 'index.html'), html);
