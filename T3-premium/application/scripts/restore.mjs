import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function usage() {
  console.error('Usage: node scripts/restore.mjs <backup.sqlite> <destination.sqlite> [--force]');
  process.exit(2);
}

const [backup, destination, ...flags] = process.argv.slice(2);
if (!backup || !destination) usage();
const force = flags.includes('--force');
const backupPath = path.resolve(backup);
const destinationPath = path.resolve(destination);
if (!fs.existsSync(backupPath)) throw new Error(`backup not found: ${backupPath}`);
if (fs.existsSync(destinationPath) && !force) throw new Error(`destination exists; pass --force only after preserving it: ${destinationPath}`);

const bytes = fs.readFileSync(backupPath);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const manifestPath = `${backupPath}.manifest.json`;
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.sha256 && manifest.sha256 !== sha256) throw new Error(`backup checksum mismatch: expected ${manifest.sha256}, got ${sha256}`);
}
fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
if (force) {
  fs.rmSync(destinationPath, { force: true });
  fs.rmSync(`${destinationPath}-wal`, { force: true });
  fs.rmSync(`${destinationPath}-shm`, { force: true });
}
fs.copyFileSync(backupPath, destinationPath);
console.log(JSON.stringify({ restoredAt: new Date().toISOString(), backupPath, destinationPath, bytes: bytes.length, sha256, verifiedManifest: fs.existsSync(manifestPath) }));
