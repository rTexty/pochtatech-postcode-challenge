import { inProcess, request as dispatch } from './dispatch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { exportAudit, verifyAuditObject } from '../src/audit.js';

async function startFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-pickup-test-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const app = await createApp({ dbPath, datasetKey: 'sample' });
  if (!inProcess) await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address()?.port ?? 7301}`;
  t.after(async () => {
    if (!inProcess) await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(pathname, { method = 'GET', body = null, session = null } = {}) {
    const headers = {};
    if (body !== null) headers['content-type'] = 'application/json';
    if (session) {
      headers.cookie = `sid=${session.sid}`;
      headers['x-csrf-token'] = session.csrfToken;
    }
    const res = await dispatch(app, `${base}${pathname}`, { method, headers, body: body === null ? null : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
  }
  async function login(username) {
    const res = await request('/login', { method: 'POST', body: { username, password: `${username}-demo` } });
    assert.equal(res.status, 200);
    const sid = (res.headers.get('set-cookie') ?? '').match(/sid=([^;]+)/)?.[1];
    assert.ok(sid, 'missing session cookie');
    return { sid, ...res.body.data };
  }
  async function shift(session) { return (await request('/shift', { session })).body.data; }
  async function cmd(session, type, args, expected = {}, commandId = crypto.randomUUID()) {
    const current = await shift(session);
    const body = { type, commandId, batchId: current.batchId, expected: { batchRevision: current.revision, ...expected }, args };
    const response = await request('/cmd', { method: 'POST', body, session });
    return { response, body, shift: current };
  }
  return { app, request, login, cmd, shift };
}

function assertOk(out, label) {
  assert.equal(out.response.status, 200, `${label}: ${JSON.stringify(out.response.body)}`);
  return out.response.body.data.result;
}

test('partial pickup reaches a terminal passport through scan, custody, print and paper-control workflow', async (t) => {
  const fx = await startFixture(t);
  const operator = await fx.login('operator');
  const supervisor = await fx.login('supervisor');
  const courier = await fx.login('courier');

  const initial = await fx.shift(operator);
  for (let n = 1; n <= 15; n += 1) {
    const id = `DEMO-${String(n).padStart(2, '0')}`;
    const scanned = assertOk(await fx.cmd(operator, 'scan', { identifier: id, mode: 'wedge' }, {}, `scan-${id}`), `scan ${id}`);
    assert.equal(scanned.outcome, 'certified', `${id}: ${JSON.stringify(scanned)}`);
    const current = await fx.shift(operator);
    const bin = current.bins.find((row) => row.binId === scanned.decision.chosenBinId);
    assert.ok(bin, `bin ${scanned.decision.chosenBinId}`);
    assertOk(await fx.cmd(operator, 'place', { decisionId: scanned.decision.decisionId, binToken: bin.token }, { binRevisions: { [bin.binId]: bin.revision } }, `place-${id}`), `place ${id}`);
  }

  for(const id of ['DEMO-16','DEMO-17','DEMO-18']) assertOk(await fx.cmd(operator,'scan',{identifier:id,mode:'wedge'}),'inspect held item');
  const before=(await fx.request('/pickup',{session:supervisor})).body.data;
  const entries=before.unresolved.map(row=>({itemId:row.itemId,legId:row.legId,ownerId:row.holds[0].ownerId,reason:row.holds[0].code,location:'Зона сверки, полка 2',basis:'Пересчёт учебной смены'}));
  const expiresAt='2026-11-27T17:30:00.000Z';
  assert.equal((await fx.cmd(supervisor,'approvePartial',{entries,expiresAt})).response.body.error.code,'PARTIAL_POLICY_REQUIRED');
  assert.equal((await fx.cmd(operator,'enablePartial',{basis:'audit fixture',validUntil:expiresAt})).response.status,403);
  const policyGrant = assertOk(await fx.cmd(supervisor,'enablePartial',{basis:'local conditional pickup policy',validUntil:expiresAt}),'enable policy');
  const invalid=await fx.cmd(supervisor,'approvePartial',{entries:entries.map((e,i)=>i?e:{...e,legId:'wrong leg'}),expiresAt,policyId:policyGrant.policyId});
  assert.equal(invalid.response.body.error.code,'PARTIAL_MANIFEST_INVALID');
  const falseShelf = entries.map(entry => ({ ...entry, location: 'shelf-observed' }));
  assert.equal((await fx.cmd(supervisor, 'approvePartial', { entries: falseShelf, expiresAt, policyId: policyGrant.policyId })).response.body.error.code, 'PARTIAL_MANIFEST_INVALID');
  assert.equal((await fx.cmd(supervisor, 'approvePartial', { entries, expiresAt, policyId: policyGrant.policyId })).response.body.error.code, 'PARTIAL_MANIFEST_INVALID');
  for (const entry of entries) {
    assertOk(await fx.cmd(courier, 'observe', { kind: 'retained', subjectId: entry.itemId,
      evidence: { legId: entry.legId, location: entry.location, basis: 'synthetic custody witness' } }, { legRevision: 1 }), 'observe retained item');
  }
  const approval=assertOk(await fx.cmd(supervisor,'approvePartial',{entries,expiresAt,policyId:policyGrant.policyId}),'approve actual manifest');

  const afterPlacement = await fx.shift(supervisor);
  const dispatchBins = afterPlacement.bins.filter((bin) => bin.purpose === 'dispatch');
  const labelDocs = [];
  for (const [index, bin] of dispatchBins.entries()) {
    const detail = (await fx.request(`/bin/${encodeURIComponent(bin.binId)}`, { session: supervisor })).body.data;
    const active = detail.placements.filter((row) => row.active);
    const net = active.reduce((sum, row) => sum + row.weightG, 0);
    const inventory = assertOk(await fx.cmd(supervisor, 'observe', {
      kind: 'inventory', subjectId: bin.binId,
      evidence: { binToken: bin.token, itemIds: active.map((row) => row.itemId).sort(), grossG: bin.tareG + net, seal: `SEAL-${bin.number}`, fitObserved: true },
    }, { binRevisions: { [bin.binId]: bin.revision } }, `inventory-${bin.binId}`), `inventory ${bin.token}`);
    const closed = assertOk(await fx.cmd(operator, 'close', { binId: bin.binId, observationId: inventory.observationId }, { binRevisions: { [bin.binId]: bin.revision } }, `close-${bin.binId}`), `close ${bin.token}`);
    labelDocs.push({ docId: closed.labelDocId, bin });
    if (index === 1) assert.equal((await fx.cmd(operator, "form23a", {})).response.body.error.code, "BIN_OPEN");
  }

  const form = assertOk(await fx.cmd(operator, 'form23a', {}, {}, 'form23a-1'), 'form23a');
  assert.equal(assertOk(await fx.cmd(operator, "form23a", {}), "same-input form").docId, form.docId);
  const docs = [...labelDocs.map((row) => ({ ...row, kind: 'label' })), { docId: form.docId, kind: 'form23a', bin: null }];
  for (const doc of docs) {
    let info = (await fx.request(`/doc/${encodeURIComponent(doc.docId)}`, { session: operator })).body.data;
    const printed = assertOk(await fx.cmd(operator, 'print', { docId: doc.docId, mode: 'original', priorCopyId: null }, { docRevision: info.document.revision }, `print-${doc.docId}`), `print ${doc.docId}`);
    const claim = await fx.request(printed.claimPath, { method: 'POST', body: { commandId: `claim-${doc.docId}` }, session: operator });
    assert.equal(claim.status, 200, `claim ${doc.docId}`);
    assert.match(claim.body, /Демонстрация/);
    const repeat = await fx.request(printed.claimPath, { method: 'POST', body: { commandId: `claim-repeat-${doc.docId}` }, session: operator });
    assert.equal(repeat.status, 409);

    const evidence = {
      attemptId: printed.attemptId,
      copies: [{
        copyId: `observed-${doc.docId}`, observedDocId: doc.docId, observedRevision: info.document.revision,
        location: doc.kind === 'label' ? 'attached' : 'pickup', pageNumbers: [1], observedAttemptId: printed.attemptId,
        binToken: doc.bin?.token ?? null,
      }],
      queueStopped: true, printContextClosed: true, priorObservationId: null, basis: 'terminal independent paper inspection',
    };
    const paperObs = assertOk(await fx.cmd(supervisor, 'observe', { kind: 'paper', subjectId: printed.attemptId, evidence }, { docRevision: info.document.revision }, `paper-obs-${doc.docId}`), `paper observation ${doc.docId}`);
    info = (await fx.request(`/doc/${encodeURIComponent(doc.docId)}`, { session: supervisor })).body.data;
    const copy = info.copies.find((row) => row.attemptId === printed.attemptId);
    assert.ok(copy, `created paper copy for ${doc.docId}`);
    assertOk(await fx.cmd(supervisor, 'paperDisposition', {
      attemptId: printed.attemptId, copyId: copy.copyId, observationIds: [paperObs.observationId], disposition: 'effective', basis: 'exact complete set attached/presented',
    }, { docRevision: info.document.revision }, `paper-disp-${doc.docId}`), `paper disposition ${doc.docId}`);
  }

  let pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.equal(pickup.ready, false);
  assert.ok(pickup.unresolved.some((row) => row.identifier === 'DEMO-16'));
  pickup = (await fx.request('/pickup', { session: supervisor })).body.data;
  assert.equal(pickup.ready, false, 'GET /pickup defaults to full scope and must not silently substitute partial approval');

  const handed = assertOk(await fx.cmd(courier, 'handoff', { mode: 'partial', registeredName: 'Курьер Демо', exclusions: [], approvalId: approval.approvalId }, {}, 'handoff-1'), 'handoff');
  assert.match(handed.certificateDigest, /^[0-9a-f]{64}$/);
  assert.equal(handed.passport.handoff.mode, 'partial');
  assert.equal(handed.passport.bins.length, 3);
  assert.equal(handed.passport.due.length, 18);
  assert.deepEqual(handed.passport.exclusionManifest.map(({itemId, legId, ownerId, reason, location, basis}) => ({itemId, legId, ownerId, reason, location, basis})), entries);
  assert.ok(handed.passport.exclusionManifest.every(row => row.holdId && row.deadline && row.authorizedBy && row.authorizedAt));
  assert.equal(handed.passport.bins.reduce((sum, bin) => sum + bin.itemCount, 0), 15);

  const again = await fx.cmd(courier, 'handoff', { mode: 'partial', registeredName: 'Курьер Демо', exclusions: [], approvalId: approval.approvalId }, {}, 'handoff-again');
  assert.equal(again.response.status, 409);
  assert.equal(again.response.body.error.code, 'BATCH_RELEASED');

  const shiftAfter = await fx.shift(courier);
  const audit = exportAudit(fx.app.db, shiftAfter.stream.streamId);
  const qr = `SMENA1:${handed.passport.batchId}:${handed.passport.batchRevision}:${handed.certificateDigest}`;
  const internal = verifyAuditObject(audit);
  assert.equal(internal.ok, true, JSON.stringify(internal.errors));
  assert.match(internal.warnings.join(' '), /Внутренняя проверка/);
  const verified = verifyAuditObject(audit, qr);
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  assert.equal(verified.receiptId, handed.receiptId);
});
