import path from 'node:path';
import { openDatabase, all, MIGRATIONS } from '../src/db.js';

const dbPath = path.resolve(process.env.PREMIUM_DB || process.env.T3_DB_PATH || path.join('data', 't3.sqlite'));
const db = openDatabase(dbPath);
const rows = all(db, 'SELECT id, title, checksum, appliedAt FROM schema_migration ORDER BY id');
console.log(JSON.stringify({
  database: dbPath,
  userVersion: db.prepare('PRAGMA user_version').get().user_version,
  expectedMigrations: MIGRATIONS.map(({ id, title }) => ({ id, title })),
  appliedMigrations: rows
}, null, 2));
db.close();
