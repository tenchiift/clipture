import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';

const dir = '/Users/tenchii/Projects/clipture/video/launch-film';
const htmlPath = path.join(dir, 'film.html');
const stillsDir = path.join(dir, 'stills');
fs.mkdirSync(stillsDir, { recursive: true });

const browser = await chromium.launch({ headless: true, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1440 }, deviceScaleFactor: 1 });
await page.goto('file://' + htmlPath, { waitUntil: 'networkidle' });

// Render 4 key stills: open (beat 1.5 = 0.75s), glass (beat 15 = 7.5s), stage (beat 27 = 13.5s), wall (beat 47 = 23.5s)
const targets = [
  { name: 'open', t: 0.65 },
  { name: 'glass', t: 7.50 },
  { name: 'stage', t: 13.50 },
  { name: 'wall', t: 23.50 },
];

for (const s of targets) {
  await page.evaluate(async (t) => { await window.seek(t); }, s.t);
  await page.screenshot({ path: path.join(stillsDir, `${s.name}.png`), type: 'png' });
  console.log('Saved', s.name);
}

await browser.close();
