// Render a set of frames as stills, with one bundle and one browser.
//
//   node scripts/stills.mjs 0 60 126 130          -> out/stills/f0000.jpg ...
//   node scripts/stills.mjs --scale=1 --png 126    -> full-size PNG
//   node scripts/stills.mjs --range=120:140:2      -> every 2nd frame from 120 to 140
//   node scripts/stills.mjs --comp=FontTest 0
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { bundle } from '@remotion/bundler';
import { openBrowser, renderStill, selectComposition } from '@remotion/renderer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : fallback;
};
const scale = Number(opt('scale', '0.5'));
const png = args.includes('--png');
const comp = opt('comp', 'ParryPromo');
const outDir = path.resolve(root, opt('out', 'out/stills'));
const frames = args.filter((a) => /^\d+$/.test(a)).map(Number);
const range = opt('range', null);
if (range) {
  const [a, b, step = '1'] = range.split(':');
  for (let f = Number(a); f <= Number(b); f += Number(step)) frames.push(f);
}
if (frames.length === 0) {
  console.error('No frames given.');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const serveUrl = await bundle({ entryPoint: path.join(root, 'src/index.ts'), publicDir: path.join(root, 'public') });
const browser = await openBrowser('chrome');
try {
  const composition = await selectComposition({ serveUrl, id: comp, puppeteerInstance: browser });
  for (const frame of frames) {
    const name = `f${String(frame).padStart(4, '0')}.${png ? 'png' : 'jpg'}`;
    await renderStill({
      composition,
      serveUrl,
      frame,
      output: path.join(outDir, name),
      imageFormat: png ? 'png' : 'jpeg',
      ...(png ? {} : { jpegQuality: 88 }),
      scale,
      puppeteerInstance: browser,
      overwrite: true,
    });
    console.log(name);
  }
} finally {
  await browser.close({ silent: true });
}
process.exit(0);
