import fs from 'node:fs';
import path from 'node:path';
import { productRootFrom, syncAssets, syncDataFixtures } from '../src/assets.js';
import { openDatabase } from '../src/db.js';
import { seedIfNeeded } from '../src/seed.js';

const productRoot = productRootFrom(new URL('../src/assets.js', import.meta.url).href);
const target = process.env.BALANCE_DB || path.join(productRoot, 'var', 'balance.sqlite');
if (!target.endsWith('.sqlite') || target.includes('..')) {
  console.error('unsafe database target');
  process.exit(1);
}
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(`${target}${suffix}`, { force: true }); } catch {}
}
syncAssets(productRoot);
syncDataFixtures(productRoot);
const db = openDatabase(target);
seedIfNeeded(db, productRoot, { scale: Number(process.env.BALANCE_SCALE || 38000) });
db.close();
console.log(`reset complete: ${target}`);
