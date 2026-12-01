import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = path.resolve(root, '..');
const copies = [
  ['reference/assets/GolosText.ttf', 'public/assets/GolosText.ttf'],
  ['reference/assets/Golos-OFL.txt', 'public/assets/Golos-OFL.txt'],
  ['reference/assets/parcel.jpg', 'public/assets/parcel.jpg'],
  ['reference/PRICE-BAND.md', 'fixtures/PRICE-BAND.md'],
  ['reference/tracks/T3/experiments/G3/cases.json', 'fixtures/g3/cases.json'],
  ['reference/tracks/T3/experiments/G3/policy.py', 'fixtures/g3/policy.py'],
  ['reference/tracks/T3/experiments/G3/adjudicate_funnel.py', 'fixtures/g3/adjudicate_funnel.py'],
  ['reference/tracks/T3/experiments/G3/config.json', 'fixtures/g3/config.json'],
  ['reference/tracks/T3/experiments/G3/RESULTS.md', 'fixtures/g3/RESULTS.md'],
  ['reference/tracks/T3/experiments/G3/results/decisions.jsonl', 'fixtures/g3/decisions.jsonl'],
  ['reference/tracks/T3/experiments/G3/results/summary.json', 'fixtures/g3/summary.json'],
  ['reference/tracks/T3/experiments/G3/results/slices.json', 'fixtures/g3/slices.json'],
  ['reference/tracks/T3/experiments/G3/results/funnel_check.json', 'fixtures/g3/funnel_check.json'],
  ['reference/tracks/T3/experiments/G3/results/calendar_anchor.json', 'fixtures/g3/calendar_anchor.json']
];

export function copyReferenceAssets({ quiet = true } = {}) {
  const copied = [];
  const missing = [];
  for (const [from, to] of copies) {
    const src = path.join(sourceRoot, from);
    const dst = path.join(root, to);
    if (!fs.existsSync(src)) {
      missing.push(from);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push({ from, to, bytes: fs.statSync(dst).size });
    if (!quiet) console.log(`copied ${from} -> ${to} (${fs.statSync(dst).size} bytes)`);
  }
  return { copied, missing };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = copyReferenceAssets({ quiet: false });
  if (result.missing.length) {
    console.error(`missing reference inputs: ${result.missing.join(', ')}`);
    process.exitCode = 1;
  }
}
