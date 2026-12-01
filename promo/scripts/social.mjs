// Render the X profile images as PNG files, with one bundle and one browser.
//
//   node scripts/social.mjs   -> out/social/parry-x-logo.png, parry-x-logo-dark.png, parry-x-banner.png, preview-on-x.png
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { bundle } from '@remotion/bundler';
import { openBrowser, renderStill, selectComposition } from '@remotion/renderer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'out/social');

/** Composition id -> file name. Sizes are set where the compositions are registered. */
const STILLS = [
  ['XAvatar', 'parry-x-logo.png'],
  ['XAvatarDark', 'parry-x-logo-dark.png'],
  ['XBanner', 'parry-x-banner.png'],
  // Roughly how X lays the two out together: a check, not an upload.
  ['XPreview', 'preview-on-x.png'],
];

fs.mkdirSync(outDir, { recursive: true });
const serveUrl = await bundle({ entryPoint: path.join(root, 'src/index.ts'), publicDir: path.join(root, 'public') });
const browser = await openBrowser('chrome');
try {
  for (const [id, file] of STILLS) {
    const composition = await selectComposition({ serveUrl, id, puppeteerInstance: browser });
    const output = path.join(outDir, file);
    await renderStill({ composition, serveUrl, output, imageFormat: 'png', puppeteerInstance: browser, overwrite: true });
    const kb = Math.round(fs.statSync(output).size / 1024);
    console.log(`${file}  ${composition.width}x${composition.height}  ${kb} KB`);
  }
} finally {
  await browser.close({ silent: true });
}
process.exit(0);
