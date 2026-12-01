import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './util.js';

export function productRootFrom(moduleUrl) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..');
}

export function referenceRoot(productRoot) {
  return path.resolve(productRoot, '..', 'reference');
}

export function syncAssets(productRoot) {
  const dir = path.join(productRoot, 'public', 'assets');
  const names = ['GolosText.ttf','Golos-OFL.txt','branch.jpg'];
  const missing = names.filter(name => !fs.existsSync(path.join(dir,name)));
  if (missing.length) throw new Error('Missing bundled assets: ' + missing.join(', '));
  return names;
}

export function syncDataFixtures(productRoot) {
  const ref = referenceRoot(productRoot);
  const destDir = path.join(productRoot, 'data');
  fs.mkdirSync(destDir, { recursive: true });
  const copies = [
    [path.join(ref, 'synthetic-bills.json'), path.join(destDir, 'synthetic-bills.json')],
    [path.join(ref, 'tracks', 'T2', 'experiments', 'G3', 'cases.json'), path.join(destDir, 'g3-primary.json')],
    [path.join(ref, 'tracks', 'T2', 'experiments', 'G3', 'reserve', 'cases.json'), path.join(destDir, 'g3-reserve.json')],
  ];
  const copied = [];
  for (const [src, dest] of copies) {
    if (!fs.existsSync(src)) continue;
    const input = fs.readFileSync(src);
    const digest = sha256(input);
    if (!fs.existsSync(dest) || sha256(fs.readFileSync(dest)) !== digest) {
      fs.copyFileSync(src, dest);
      copied.push({ name: path.basename(dest), digest, bytes: input.length });
    }
  }
  return { directory: destDir, copied };
}

export function assetPath(productRoot, name) {
  const local = path.join(productRoot, 'public', 'assets', name);
  if (fs.existsSync(local)) return local;
  const ref = path.join(referenceRoot(productRoot), 'assets', name);
  return fs.existsSync(ref) ? ref : null;
}

export function loadSeedSchema(productRoot) {
  const markdownPath = path.join(referenceRoot(productRoot), 'SEED-SCHEMA.md');
  const samplePath = path.join(productRoot, 'data', 'sample-seed.json');
  return {
    markdownPath: fs.existsSync(markdownPath) ? markdownPath : null,
    samplePath: fs.existsSync(samplePath) ? samplePath : null,
    load(file) {
      const target = file || samplePath;
      if (!target || !fs.existsSync(target)) return null;
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!parsed || parsed.schema !== 'balance.sample-seed/v1' || !Array.isArray(parsed.facilities)) {
        throw new Error('sample seed does not match balance.sample-seed/v1');
      }
      return parsed;
    },
  };
}
