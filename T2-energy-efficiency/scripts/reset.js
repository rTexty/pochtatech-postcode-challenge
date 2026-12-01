import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { productRootFrom, syncAssets, syncDataFixtures } from '../src/assets.js';
import { openDatabase } from '../src/db.js';
import { seedIfNeeded } from '../src/seed.js';

const productRoot = productRootFrom(new URL('../src/assets.js', import.meta.url).href);
const target = process.env.BALANCE_DB || path.join(productRoot, 'var', 'balance.sqlite');
if (!target.endsWith('.sqlite') || target.includes('..')) {
  console.error('unsafe database target');
  process.exit(1);
}
if (process.env.BALANCE_MODE === 'operational' || process.env.NODE_ENV === 'production') throw Error('reset requires a stopped demonstration database');
for (const suffix of ['-wal','-shm','-journal']) if (fs.existsSync(target+suffix)) throw Error('existing SQLite sidecar requires operator inspection');
if (fs.existsSync(target)) {
  if (!fs.lstatSync(target).isFile()) throw Error('stop the demo writer before resetting');
  const prior = new DatabaseSync(target,{readOnly:true});
  try {
    const mode=prior.prepare("SELECT value FROM meta WHERE key='runtimeMode'").get()?.value;
    const fixture=prior.prepare("SELECT value FROM meta WHERE key='fixtureId'").get()?.value;
    if ((mode && mode!=='demo') || !fixture?.startsWith('T2-FIXTURE-')) throw Error('reset refuses a non-demo database');
  } finally { prior.close(); }
  fs.rmSync(target);
}
syncAssets(productRoot);
syncDataFixtures(productRoot);
const db = openDatabase(target);
seedIfNeeded(db, productRoot, { scale: Number(process.env.BALANCE_SCALE || 38000) });
db.close();
console.log(`reset complete: ${target}`);
