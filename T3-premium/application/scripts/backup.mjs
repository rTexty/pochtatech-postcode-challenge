import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function usage() {
  console.error('Usage: node scripts/backup.mjs <source.sqlite> <backup.sqlite>');
  process.exit(2);
}

const [source, target] = process.argv.slice(2);
if (!source || !target) usage();
const sourcePath = path.resolve(source);
const targetPath = path.resolve(target);
if (!fs.existsSync(sourcePath)) throw new Error(`source database not found: ${sourcePath}`);
if (fs.existsSync(targetPath)) throw new Error(`backup target already exists: ${targetPath}`);
fs.mkdirSync(path.dirname(targetPath), { recursive: true });

const escapedTarget = targetPath.replaceAll("'", "''");
const db = new DatabaseSync(sourcePath);
try {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`VACUUM INTO '${escapedTarget}'`);
} finally {
  db.close();
}
const bytes = fs.readFileSync(targetPath);
const manifest = {
  createdAt: new Date().toISOString(),
  sourcePath,
  backupPath: targetPath,
  bytes: bytes.length,
  sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  method: 'sqlite VACUUM INTO consistent copy'
};
fs.writeFileSync(`${targetPath}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest));
