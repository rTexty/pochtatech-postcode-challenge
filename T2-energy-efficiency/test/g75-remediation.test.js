import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startTestApp, login, rawRequest, mutate, dataOf } from './helpers.js';

test('G7.5 startup shell is meaningful before modules and has independent recovery', async (t) => {
  const { port } = await startTestApp(t);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /Энергетические расчёты отделений/);
  assert.match(html, /id="boot-login"/);
  assert.match(html, /boot-fallback\.js/);
  assert.match(html, /JavaScript отключён/);
  assert.match(html, /Диагностика запуска/);
  assert.match(html, /не запустился/);
  assert.match(html, /Повторить запуск/);
  assert.match(html, /id="boot-login"[^>]*hidden/);
  assert.match(html, /Форма входа скрыта/);
  const fallback = fs.readFileSync(new URL('../public/boot-fallback.js', import.meta.url), 'utf8');
  assert.match(fallback, /fetch\('\/api\/session'/);
  assert.match(fallback, /не запустился/);
  assert.match(fallback, /removeAttribute\('hidden'\)/);
  assert.match(fallback, /Первичный запрос к локальному API не выполнен/);
  assert.match(fallback, /res\.status===401/);
  assert.match(fallback, /showLoginForm\(\)/);
  assert.match(fallback, /форма скрыта/);
  assert.match(fallback, /Повторить запуск/);
  assert.match(fallback, /Аварийное рабочее место/);
  assert.match(fallback, /\/today/);
  assert.match(fallback, /\/readings/);
  assert.match(fallback, /recovery-history/);
  assert.match(fallback, /не вводите то же показание повторно/);
});

test('G7.5 recovery desk receives enough meter state to submit a reading without modules', async (t) => {
  const { port } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const today = await rawRequest(port, 'GET', '/today', { cookie: employee.cookie });
  assert.equal(today.status, 200);
  const gas = today.payload.data.dueReadings.find((row) => row.meterId === 'm-n03-gas');
  assert.ok(gas, 'fixture gas meter is due');
  assert.ok(Number.isInteger(gas.meterVersion), JSON.stringify(gas));
});

test('G7.5 scoped reading history exposes actor and operation for recovery after reload', async (t) => {
  const { port } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const body = { register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1100', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null };
  const operationId = 'recovery-history-operation-regression';
  const written = dataOf(await mutate(port, employee, '/meters/m-n03-water/readings', body, 1, operationId));
  const list = dataOf(await rawRequest(port, 'GET', '/meters/m-n03-water/readings', { cookie: employee.cookie }));
  const row = list.items.find((item) => item.id === written.result.readingId);
  assert.equal(row.actorId, 'u-employee-n');
  assert.equal(row.operationId, operationId);
  const foreign = await login(port, 'employee-s');
  assert.equal((await rawRequest(port, 'GET', '/meters/m-n03-water/readings', { cookie: foreign.cookie })).status, 404);
});


test('G7.5 heat network has two representative synthetic invoice-backed examples', async (t) => {
  const { port } = await startTestApp(t);
  const regional = await login(port, 'regional-n');
  const res = await rawRequest(port, 'GET', '/network?resource=heat&periodFrom=2026-11-01&periodTo=2026-12-01&compareFrom=2026-10-01&compareTo=2026-11-01&all=1', { cookie: regional.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const rows = res.payload.data.items.filter((row) => ['N-H1', 'N-H2'].includes(row.facilityId));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.coverage.valid, true);
    assert.equal(row.coverage.applicable, true);
    assert.ok(row.payableK > 0, JSON.stringify(row));
    assert.ok(row.quantity !== null);
    assert.ok(row.sourceRefs.some((ref) => ref.kind === 'invoice' || ref.kind === 'reading' || ref.kind === 'network_fact'));
  }
  assert.deepEqual(rows.map((row) => [row.facilityId, row.quantity, row.payableK]), [['N-H1', '2', 400000], ['N-H2', '1.5', 300000]]);
});

test('G7.5 security officer grant workflow is bounded, expiring, revocable and audited', async (t) => {
  const { port } = await startTestApp(t);
  const security = await login(port, 'security-n');
  const audit = await rawRequest(port, 'GET', '/audit', { cookie: security.cookie });
  assert.equal(audit.status, 200);
  const broad = await mutate(port, security, '/grants', { userId: 'u-manager-n', capability: 'network.read', scope: { region: 'north' }, validTo: null, reason: 'too broad' });
  assert.equal(broad.status, 403);
  const issued = await mutate(port, security, '/grants', { userId: 'u-manager-n', capability: 'visitors.write', scope: { region: 'north' }, validTo: '2027-01-01T00:00:00.000Z', reason: 'временная делегированная загрузка посещаемости' });
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  const grantId = issued.payload.data.result.grantId;
  const revoke = await mutate(port, security, `/grants/${encodeURIComponent(grantId)}/revoke`, { reason: 'срок необходимости истёк' }, 1);
  assert.equal(revoke.status, 200, JSON.stringify(revoke.payload));
  const events = await rawRequest(port, 'GET', `/audit?entityId=${encodeURIComponent(grantId)}`, { cookie: security.cookie });
  assert.equal(events.status, 200);
  assert.ok(events.payload.data.items.some((row) => row.type === 'grant.changed'));
});


test('G7.5 administrator manages only bounded grants while security keeps independent audit', async (t) => {
  const { port } = await startTestApp(t);
  const [admin, security, employee] = await Promise.all(['it-n', 'security-n', 'employee-n'].map((name) => login(port, name)));
  assert.equal(admin.session.login, 'it-n');
  assert.equal((await rawRequest(port, 'GET', '/audit', { cookie: admin.cookie })).status, 403);
  const broad = await mutate(port, admin, '/grants', { userId: 'u-employee-n', capability: 'network.read', scope: { region: 'north' }, reason: 'too broad' });
  assert.equal(broad.status, 403);
  const foreign = await mutate(port, admin, '/grants', { userId: 'u-employee-s', capability: 'visitors.write', scope: { region: 'north' }, reason: 'foreign recipient' });
  assert.equal(foreign.status, 403);
  const visitors = () => mutate(port, employee, '/branches/N-03/visitors', {
    periodFrom: '2027-04-01', periodTo: '2027-05-01', count: 21, reason: 'Administrator delegation regression',
  });
  assert.equal((await visitors()).status, 403);
  const issued = await mutate(port, admin, '/grants', {
    userId: 'u-employee-n', capability: 'visitors.write', scope: { region: 'north' },
    validTo: '2027-01-01T00:00:00.000Z', reason: 'temporary administrator delegation',
  });
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  const grantId = issued.payload.data.result.grantId;
  const directory = dataOf(await rawRequest(port, 'GET', `/grants?capability=visitors.write&actor=employee-n`, { cookie: admin.cookie }));
  const row = directory.items.find((item) => item.id === grantId);
  assert.equal(row.createdBy, 'u-it-n');
  assert.equal(row.validTo, '2027-01-01T00:00:00.000Z');
  assert.equal((await visitors()).status, 200);
  const revoke = await mutate(port, admin, `/grants/${encodeURIComponent(grantId)}/revoke`, { reason: 'administrator delegation ended' }, 1);
  assert.equal(revoke.status, 200, JSON.stringify(revoke.payload));
  assert.equal((await visitors()).status, 403);
  const audit = dataOf(await rawRequest(port, 'GET', `/audit?entityId=${encodeURIComponent(grantId)}`, { cookie: security.cookie }));
  assert.deepEqual(audit.items.filter((item) => item.type === 'grant.changed').map((item) => [item.actorId, item.payload.action]),
    [['u-it-n', 'create'], ['u-it-n', 'revoke']]);
});


test('G7.5 recovery feedback and reminder actions are unambiguous in source and API state', async (t) => {
  const fallback = fs.readFileSync(new URL('../public/boot-fallback.js', import.meta.url), 'utf8');
  assert.equal((fallback.match(/id="recovery-message"/g) || []).length, 1);
  assert.match(fallback, /aria-live="polite"/);
  assert.match(fallback, /submitButton\.disabled=true/);
  assert.match(fallback, /loadRecoveryData\(true\)\.then\(function\(\)\{setRecoveryMessage\(message/);
  assert.match(fallback, /allowedActions/);
  assert.match(fallback, /подтверждение недоступно/);
  const { port } = await startTestApp(t);
  const employee = await login(port, 'employee-n');
  const today = dataOf(await rawRequest(port, 'GET', '/today', { cookie: employee.cookie }));
  const rows = Object.fromEntries(today.reminders.map((row) => [row.workId, row]));
  assert.equal(rows['work-cleaning-1'].mine, true);
  assert.ok(rows['work-cleaning-1'].allowedActions.includes('acknowledge'));
  for (const id of ['work-maintenance-1', 'work-verification-1']) {
    assert.equal(rows[id].mine, false);
    assert.equal(rows[id].assigneeId, 'u-ops-n');
    assert.ok(!rows[id].allowedActions.includes('acknowledge'));
  }
});


test('G7.5 recognized seed .1 database boots without reseeding and preserves user history across restart', async (t) => {
  const first = await startTestApp(t);
  const employee = await login(first.port, 'employee-n');
  const body = { register: 'main', observedAt: '2026-12-01T09:00:00.000Z', value: '1100', unit: 'm3', source: 'manual', evidenceIds: [], supersedesId: null };
  const written = dataOf(await mutate(first.port, employee, '/meters/m-n03-water/readings', body, 1, 'legacy-user-reading-regression'));
  const readingId = written.result.readingId;
  const dbFile = first.dbFile;
  const countRows = (db) => Object.fromEntries(['users', 'readings', 'events', 'accounts', 'network_facts'].map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const before = countRows(first.app.db);
  await new Promise((resolve) => first.app.server.close(resolve));
  first.app.db.close();
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = new DatabaseSync(dbFile);
  legacy.prepare('UPDATE meta SET value=? WHERE key=?').run('t2-balance-seed-2026-11-27.1', 'seedVersion');
  legacy.exec('PRAGMA foreign_keys=OFF');
  legacy.prepare(`DELETE FROM facilities WHERE id IN ('N-H1','N-H2')`).run();
  legacy.exec('PRAGMA foreign_keys=ON');
  legacy.close();

  const { createApp } = await import('../src/server.js');
  const reopen = async () => {
    const app = createApp({ dbFile, seedScale: 0 });
    await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
    return app;
  };
  const second = await reopen();
  const port = second.server.address().port;
  const relogin = await login(port, 'employee-n');
  const readings = dataOf(await rawRequest(port, 'GET', '/meters/m-n03-water/readings', { cookie: relogin.cookie }));
  assert.ok(readings.items.some((row) => row.id === readingId && row.unit === 'm3'));
  assert.deepEqual(countRows(second.db), before);
  assert.equal(second.db.prepare('SELECT value FROM meta WHERE key=?').get('seedVersion').value, 't2-balance-seed-2026-11-27.1');
  assert.equal(second.db.prepare(`SELECT COUNT(*) AS n FROM facilities WHERE id IN ('N-H1','N-H2')`).get().n, 0);
  await new Promise((resolve) => second.server.close(resolve));
  second.db.close();

  const third = await reopen();
  t.after(async () => { await new Promise((resolve) => third.server.close(resolve)); third.db.close(); });
  assert.deepEqual(countRows(third.db), before);
  assert.equal(third.db.prepare(`SELECT COUNT(*) AS n FROM facilities WHERE id IN ('N-H1','N-H2')`).get().n, 0);
});

test('G7.5 fresh seed .2 database contains heat examples once after restart', async (t) => {
  const first = await startTestApp(t);
  const dbFile = first.dbFile;
  assert.equal(first.app.db.prepare(`SELECT COUNT(*) AS n FROM facilities WHERE id IN ('N-H1','N-H2')`).get().n, 2);
  await new Promise((resolve) => first.app.server.close(resolve));
  first.app.db.close();
  const { createApp } = await import('../src/server.js');
  const reopened = createApp({ dbFile, seedScale: 0 });
  await new Promise((resolve, reject) => { reopened.server.once('error', reject); reopened.server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await new Promise((resolve) => reopened.server.close(resolve)); reopened.db.close(); });
  assert.equal(reopened.db.prepare(`SELECT COUNT(*) AS n FROM facilities WHERE id IN ('N-H1','N-H2')`).get().n, 2);
  assert.equal(reopened.db.prepare(`SELECT COUNT(*) AS n FROM meters WHERE id IN ('m-nh1-heat','m-nh2-heat')`).get().n, 2);
});


test('G7.5 unsupported or incomplete seed versions fail closed without relabeling', async (t) => {
  const makeLegacyFile = async (version, mutateDb) => {
    const started = await startTestApp(t);
    const dbFile = started.dbFile;
    await new Promise((resolve) => started.app.server.close(resolve));
    started.app.db.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbFile);
    db.prepare('UPDATE meta SET value=? WHERE key=?').run(version, 'seedVersion');
    if (mutateDb) mutateDb(db);
    db.close();
    return dbFile;
  };
  const { createApp } = await import('../src/server.js');
  const future = await makeLegacyFile('t2-balance-seed-2099-01-01.9');
  assert.throws(() => createApp({ dbFile: future, seedScale: 0 }), /unsupported or incomplete seed version/);
  {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(future);
    assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get('seedVersion').value, 't2-balance-seed-2099-01-01.9');
    db.close();
  }
  const incomplete = await makeLegacyFile('t2-balance-seed-2026-11-27.1', (db) => {
    db.exec('PRAGMA foreign_keys=OFF');
    db.prepare(`DELETE FROM meters WHERE id='m-n03-water'`).run();
    db.exec('PRAGMA foreign_keys=ON');
  });
  assert.throws(() => createApp({ dbFile: incomplete, seedScale: 0 }), /unsupported or incomplete seed version/);
  {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(incomplete);
    assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get('seedVersion').value, 't2-balance-seed-2026-11-27.1');
    db.close();
  }
});
