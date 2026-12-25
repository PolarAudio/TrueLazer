const fs = require('fs');
const path = require('path');

// Copy optional NDI native artifacts into the packaged app when they exist.
// NDI native wrapper is currently Windows-only; mac/linux builds should still package.
exports.default = async function afterPack(context) {
  const srcDir = path.join(context.packager.projectDir, 'native', 'build', 'Release');
  if (!fs.existsSync(srcDir)) {
    console.log('[afterPack] No native build artifacts found, skipping NDI copy.');
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const resourcesDir = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${appName}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');

  const destDir = path.join(resourcesDir, 'app.asar.unpacked', 'native', 'build', 'Release');
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    const stat = fs.statSync(src);
    if (stat.isFile()) fs.copyFileSync(src, dest);
  }
  console.log('[afterPack] Copied native build artifacts from', srcDir, 'to', destDir);
};
