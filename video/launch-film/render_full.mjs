import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';

const dir = '/Users/tenchii/Projects/clipture/video/launch-film';
const htmlPath = path.join(dir, 'film.html');
const beatsDir = path.join(dir, 'beats');
fs.mkdirSync(beatsDir, { recursive: true });

const FPS = 60;
const SUBFRAMES = 4;
const DURATION = 27.0;
const TOTAL_FRAMES = Math.round(DURATION * FPS); // 1620 frames -> 6480 subframes

function writeStdout(buf) {
  return new Promise((resolve) => {
    if (!process.stdout.write(buf)) {
      process.stdout.once('drain', resolve);
    } else {
      resolve();
    }
  });
}

const browser = await chromium.launch({
  headless: true,
  args: ['--allow-file-access-from-files']
});
const page = await browser.newPage({
  viewport: { width: 1440, height: 1440 },
  deviceScaleFactor: 1
});
await page.goto('file://' + htmlPath, { waitUntil: 'networkidle' });

const t0 = Date.now();
for (let f = 0; f < TOTAL_FRAMES; f++) {
  for (let s = 0; s < SUBFRAMES; s++) {
    const t = (f + s / SUBFRAMES) / FPS;
    await page.evaluate(async (time) => { await window.seek(time); }, t);
    const buf = await page.screenshot({ type: 'png' });
    await writeStdout(buf);
    if (s === 0 && f % 30 === 0) {
      const beat = Math.round(f / 30);
      fs.writeFileSync(path.join(beatsDir, `beat_${String(beat).padStart(2, '0')}.png`), buf);
    }
  }
  if ((f + 1) % 120 === 0 || f === TOTAL_FRAMES - 1) {
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.error(`Rendered frame ${f + 1}/${TOTAL_FRAMES} (${elapsed}s)`);
  }
}

await browser.close();
console.error('Stream complete.');
