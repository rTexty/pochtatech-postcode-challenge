#!/usr/bin/env node
import fs from 'node:fs';
import { verifyAuditObject } from './audit.js';

const [file, qr] = process.argv.slice(2);
if (!file) {
  console.error('Usage: npm run verify-audit -- <export.json> [QR text]');
  process.exit(2);
}
let audit;
try {
  audit = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`Cannot read audit export: ${error.message}`);
  process.exit(2);
}
const result = verifyAuditObject(audit, qr ?? null, { seedRoot: process.env.SMENA_AUDIT_SEED_ROOT });
console.log(JSON.stringify({
  ok: result.ok,
  mode: result.mode,
  streamId: result.streamId,
  receiptId: result.receiptId,
  terminalHash: result.terminalHash,
  counters: result.counters,
  warnings: result.warnings,
  errors: result.errors,
}, null, 2));
process.exit(result.ok ? 0 : 1);
