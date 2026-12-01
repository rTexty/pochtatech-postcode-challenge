// Local synthetic HI-03 fixture. All workflow writes go through HTTP.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEMO_PASSWORD = 'balans-demo-7302';
const facilityId = 'N-TWIN';
const caseId = 'case-twin-water';
const file = new URL('../public/assets/branch.jpg', import.meta.url);
const effects = [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6];
const risks = { weather: false, hours: false, occupancy: false, offset: false, meterChange: false,
  controlIntervention: false, serialDependence: false };

export function grantFixtureAssignee(db) {
  const add = db.prepare(`INSERT OR IGNORE INTO grants(id,user_id,capability,scope_json,valid_from,created_by,created_at,seq)
    VALUES (?, 'u-employee-n', ?, ?, ?, 'measurement-fixture', ?, 0)`);
  const at = new Date().toISOString();
  for (const capability of ['work.complete', 'evidence.write']) {
    add.run('hi03-fixture-' + capability, capability, JSON.stringify({ facilityId }), at, at);
  }
}

function pdf(claim) {
  const lines = ['SYNTHETIC HI-03 INSTRUMENT', ...JSON.stringify(claim, null, 2).split('\n')];
  const escaped = (s) => s.replace(/[\\()]/g, '\\$&');
  const chunks = Array.from({ length: Math.ceil(lines.length / 60) }, (_, i) => lines.slice(i * 60, (i + 1) * 60));
  const doc = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${chunks.length} /Kids [${chunks.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'];
  chunks.forEach((lines, i) => {
    const stream = `BT /F1 8 Tf 11 TL 36 750 Td ${lines.map((s) => `(${escaped(s)}) Tj T*`).join('\n')} ET\n`;
    doc.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  });
  let bytes = '%PDF-1.4\n';
  const offsets = doc.map((obj, i) => {
    const offset = Buffer.byteLength(bytes);
    bytes += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return offset;
  });
  const start = Buffer.byteLength(bytes);
  bytes += `xref\n0 ${doc.length + 1}\n0000000000 65535 f \n${offsets.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')}`;
  return Buffer.from(bytes + `trailer\n<< /Size ${doc.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`).toString('base64');
}

export function fixtureInstrument(claim, date, tag = '') {
  return {
    parentKind: 'work', parentId: claim.workId, kind: claim.kind, date, fileName: claim.kind + '.pdf',
    mime: 'application/pdf', base64: pdf(claim), signer: 'Synthetic Operations Ledger', documentRef: `${claim.workId}/${claim.kind}/${claim.phase ?? 'plan'}${tag}`,
    claims: [claim],
  };
}

function fixtureClaims(workId, protocolId, phase, indices) {
  const common = { workId, caseId, protocolId, phase, unit: 'm3' };
  const month = (i) => `${phase === 'pre' ? 2025 : 2027}-${String(i + 1).padStart(2, '0')}`;
  const row = (i, kind) => ({ month: month(i), sourceRef: `${workId}/${kind}/${month(i)}` });
  return [{ ...common, kind: 'measurement_observations', rows: indices.map((i) => ({
    month: month(i), treatedSourceRef: row(i, 'treated-reading').sourceRef,
    controlSourceRef: row(i, 'control-reading').sourceRef, treated: phase === 'pre' ? 100 : 100 + effects[i], control: 90,
  })) }, { ...common, kind: 'measurement_service', rows: indices.map((i) => ({
    ...row(i, 'service'), treated: 1000, control: 1000, treatedExposure: 200, controlExposure: 200, risks,
  })) }];
}

export async function exerciseMeasurement({ port = 7302, login = localLogin, mutate = localMutate,
  rawRequest = localRequest, dataOf = localData, checkpoint = async () => {}, count = 12, materialityPercent = 8, stopAfter } = {}) {
  const [manager, employee, ops, it] = await Promise.all(
    ['manager-n', 'employee-n', 'ops-n', 'it-n'].map((name) => login(port, name)));
  const send = (user, path, body, version, id) => mutate(port, user, path, body, version, id);
  const commit = async (...args) => dataOf(await send(...args));
  const created = await commit(manager, '/work', {
    facilityId, caseId, typeVersionId: 'cv-work-repair-1', teamId: 'team-north-2', assigneeId: 'u-employee-n',
    scheduledAt: '2026-12-05T08:00:00.000Z', dueAt: '2026-12-05T09:00:00.000Z', minutes: 30, skill: 'plumbing', customValues: {},
  });
  const workId = created.result.workId;
  const workPath = '/work/' + workId;
  const actionPath = workPath + '/action';
  const measurementPath = workPath + '/measurement';
  const photo = await commit(employee, '/evidence', { parentKind: 'work', parentId: workId, kind: 'completion_photo',
    date: '2026-12-05', fileName: 'fixture.jpg', mime: 'image/jpeg', base64: readFileSync(file).toString('base64') });
  const completed = await commit(employee, actionPath, { action: 'complete', evidenceIds: [photo.result.evidenceId] }, created.version);
  const reviewed = await commit(manager, actionPath, { action: 'review' }, completed.version);
  const plan = fixtureInstrument({ kind: 'measurement_plan', workId, caseId,
    treatedMeterId: 'm-twin-water', controlMeterId: 'm-n03-water', unit: 'm3',
    preFrom: '2025-01', preTo: '2026-01', postFrom: '2027-01', postTo: '2028-01',
    admitBy: '2028-02-10', materialityPercent, serviceMinimum: 1000,
    serviceMetric: 'monthly completed counter transactions', exposureMetric: 'hours open per month',
    matchRationale: 'Synthetic matched offices with identical exposure and service; control had no intervention.',
  }, '2026-12-05');
  const context = { workId, manager, employee, ops, it, reviewed, plan, send, commit, workPath, actionPath, measurementPath };
  await checkpoint('reviewed', context);
  const planUploadOp = 'hi03-upload-' + workId;
  const uploaded = await commit(ops, '/evidence', plan, 0, planUploadOp);
  const planId = uploaded.result.evidenceId;
  const approvalBody = { action: 'approve', evidenceIds: [planId] };
  const approvalOp = 'hi03-approve-' + workId;
  const uploadedContext = { ...context, approvalBody, approvalOp, planId, planUploadOp };
  await checkpoint('uploaded', uploadedContext);
  if (stopAfter === 'uploaded') return uploadedContext;
  const approved = await commit(manager, measurementPath, approvalBody, reviewed.version, approvalOp);
  const collect = (phase, indices, date, tag) => fixtureClaims(workId, planId, phase, indices)
    .map((claim) => fixtureInstrument(claim, date, tag));
  const upload = async (instruments) => {
    const receipts = await Promise.all(instruments.map((body) => commit(ops, '/evidence', body)));
    return { action: 'admit', evidenceIds: receipts.map((r) => r.result.evidenceId) };
  };
  const indices = Array.from({ length: 12 }, (_, i) => i);
  await checkpoint('approved', { ...uploadedContext, approved, collect, upload });
  const pre = await upload(collect('pre', indices, '2026-01-01'));
  const baseline = await commit(manager, measurementPath, pre, approved.version);
  await commit(it, '/demo/clock', { now: '2028-01-05T09:00:00.000Z' });
  const post = await upload(collect('post', indices.slice(0, count), '2028-01-02'));
  await checkpoint('post-uploaded', { ...context, collect, upload, baseline, post, approved, approvalBody, approvalOp });
  const admissionOp = 'hi03-admit-post-' + workId;
  const admitted = await commit(manager, measurementPath, post, baseline.version, admissionOp);
  await checkpoint('post-admitted', { ...context, collect, upload, post, baseline, admitted, admissionOp, approved, approvalBody, approvalOp });
  const verified = await commit(ops, actionPath, { action: 'verify' }, admitted.version);
  const detail = dataOf(await rawRequest(port, 'GET', workPath, { cookie: ops.cookie }));
  return { workId, version: verified.version, result: verified.result, detail };
}

async function localRequest(port, method, path, { cookie, csrf, body } = {}) {
  const headers = { ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}) };
  const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: response.status, headers: response.headers, payload: await response.json() };
}
function localData(response) {
  if (response.status >= 400) throw new Error(`${response.status} ${JSON.stringify(response.payload)}`);
  return response.payload.data;
}
async function localLogin(port, login) {
  const response = await localRequest(port, 'POST', '/session', { body: { login, password: DEMO_PASSWORD } });
  const data = localData(response);
  return { cookie: response.headers.get('set-cookie').split(';')[0], csrf: data.csrfToken };
}
function localMutate(port, user, path, fields, expectedVersion = 0, operationId = 'hi03-' + crypto.randomUUID()) {
  return localRequest(port, 'POST', path, { ...user, body: { ...fields, expectedVersion, operationId } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--bootstrap' && process.argv[3]) {
    const db = new DatabaseSync(process.argv[3]);
    try { grantFixtureAssignee(db); } finally { db.close(); }
  } else if (process.argv[2] === '--run') {
    const { workId, result } = await exerciseMeasurement({
      port: Number(process.argv[3] ?? 7302), materialityPercent: Number(process.argv[4] ?? 8),
    });
    console.log(JSON.stringify({ url: `/work/${workId}`, ...result }, null, 2));
  } else {
    throw new Error('Usage: node src/measurement-fixture.js --bootstrap <fresh seeded SQLite path> | --run [port] [threshold]');
  }
}
