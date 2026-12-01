import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Publish a verified, self-contained WAL-consistent image only to a fresh name.
export async function copyVerifiedDatabase(source, destination, {restore = false} = {}) {
  if (!source || !destination) throw Error('Usage: node scripts/database-copy.js SOURCE NEW_DESTINATION');
  if (['', '-wal', '-shm', '-journal'].some(suffix => existsSync(destination + suffix))) throw Error('destination already in use');
  const db = new DatabaseSync(source, { readOnly:true });
  let staging;
  try {
    db.prepare('SELECT value FROM meta LIMIT 1').get();
    staging = mkdtempSync(path.join(path.dirname(destination), '.balance-copy-'));
    const snapshot = path.join(staging, 'copy.db');
    db.prepare('VACUUM INTO ?').run(snapshot);
    const check = new DatabaseSync(snapshot, {readOnly:!restore});
    try {
      if (restore) {
        // The published file must contain the revocations independently of any WAL sidecar.
        check.exec('PRAGMA journal_mode=DELETE');
        check.prepare('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL').run(new Date().toISOString());
      }
      if (check.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
          check.prepare('PRAGMA foreign_key_check').get()) throw Error('snapshot integrity check failed');
    } finally { check.close(); }
    chmodSync(snapshot,0o600);
    linkSync(snapshot, destination);
  } finally {
    db.close();
    if (staging) rmSync(staging,{recursive:true, force:true});
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination, option, ...extra] = process.argv.slice(2);
  if (extra.length || (option && option !== '--restore')) throw Error('Usage: node scripts/database-copy.js SOURCE NEW_DESTINATION [--restore]');
  await copyVerifiedDatabase(source, destination, {restore:option === '--restore'});
}
