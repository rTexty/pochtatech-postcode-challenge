import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeServer, resetDemo } from '../src/server.js';
import { all, MIGRATIONS } from '../src/db.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pochta-t3-platform-verify-'));
const sourceDb = path.join(dir, 'source.sqlite');
const backupDb = path.join(dir, 'backup.sqlite');
const restoredDb = path.join(dir, 'restored.sqlite');
const evidence = { startedAt: new Date().toISOString(), checks: {}, artifacts: {} };

try {
  resetDemo(sourceDb);
  evidence.checks.deterministicReset = 'ok';

  const backupOutput = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts', 'backup.mjs'), sourceDb, backupDb], { encoding: 'utf8' }));
  evidence.artifacts.backupManifest = `${backupDb}.manifest.json`;
  evidence.checks.backup = backupOutput.sha256 ? 'ok' : 'missing-sha256';

  const restoreOutput = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts', 'restore.mjs'), backupDb, restoredDb], { encoding: 'utf8' }));
  evidence.checks.restore = restoreOutput.sha256 === backupOutput.sha256 ? 'ok' : 'checksum-mismatch';

  const { server, db } = makeServer({ dbPath: restoredDb, port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function json(route) {
    const response = await fetch(`${base}${route}`);
    return { status: response.status, body: await response.json() };
  }
  const health = await json('/api/v2/health');
  const ready = await json('/api/v2/ready');
  const version = await json('/api/v2/meta/version');
  const paymentProviders = await json('/api/v2/billing/payment-providers');
  evidence.checks.health = health.status === 200 && health.body.data.status === 'ok' ? 'ok' : 'failed';
  evidence.checks.readiness = ready.status === 200 && ready.body.data.status === 'ready' ? 'ok' : 'failed';
  evidence.checks.version = version.status === 200 && version.body.data.contractVersion ? 'ok' : 'failed';
  evidence.checks.paymentBoundary = paymentProviders.status === 200 && paymentProviders.body.data.productionEnabled === false && paymentProviders.body.data.silentFallback === false ? 'ok' : 'failed';
  evidence.checks.migrations = JSON.stringify(all(db, 'SELECT id FROM schema_migration ORDER BY id').map((x) => x.id)) === JSON.stringify(MIGRATIONS.map((x) => x.id)) ? 'ok' : 'failed';
  evidence.observed = {
    healthStatus: health.status,
    readinessStatus: ready.status,
    readinessChecks: ready.body.data.checks,
    contractVersion: version.body.data.contractVersion,
    schemaVersion: version.body.data.schemaVersion,
    paymentProvider: paymentProviders.body.data.selectedProvider
  };
  await new Promise((resolve) => server.close(resolve));
  db.close();
  evidence.status = Object.values(evidence.checks).every((x) => x === 'ok') ? 'pass' : 'fail';
} catch (error) {
  evidence.status = 'fail';
  evidence.error = error.message;
} finally {
  evidence.finishedAt = new Date().toISOString();
  evidence.temporaryWorkspace = dir;
  console.log(JSON.stringify(evidence, null, 2));
  if (evidence.status !== 'pass') process.exitCode = 1;
}
