const fs = require('fs');
const path = require('path');

// Idempotent fix for @ktamas77/abletonlink@1.2.3.
// Replaces fragile patch-package application in CI (line-ending/hunk issues).
const root = path.join(__dirname, '..');
const pkgDir = path.join(root, 'node_modules', '@ktamas77', 'abletonlink');
if (!fs.existsSync(pkgDir)) {
  console.log('[abletonlink-patch] package not installed, skipping');
  process.exit(0);
}

const files = {
  'binding.gyp': path.join(__dirname, 'patches', 'binding.gyp'),
  'index.js': path.join(__dirname, 'patches', 'index.js'),
  'src/abletonlink.cc': path.join(__dirname, 'patches', 'src__abletonlink.cc'),
};

for (const [rel, src] of Object.entries(files)) {
  const dest = path.join(pkgDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log('[abletonlink-patch] patched', rel);
}
console.log('[abletonlink-patch] done');
