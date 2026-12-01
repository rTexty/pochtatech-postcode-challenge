// Reachability of the command paths the acceptance criteria and C06 name.
// Every failure here is an advertised route that an authorized fixture actor
// cannot execute; the assertion message records the observed refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { login, mutate, request, startApp } from './harness.mjs';

test('C06 · config draft, preview, publish and retire', async (t) => {
  const { port, mode, app } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const it = await login(port, 'it-n');
  const definition = {
    target: 'work',
    type: 'object',
    mandatory: true,
    skills: ['safety'],
    fields: [{ id: 'f-ext', key: 'extinguisher_ok', label: 'Огнетушитель', scalar: 'boolean', required: true, roles: ['operations'] }],
  };
  const created = await mutate(port, it, '/config', {
    kind: 'work', key: 'safety-round', label: 'Обход безопасности', effectiveFrom: '2026-12-05', effectiveTo: null, definition, reason: 'typed schema',
  }, 0, 'cfg-create-ind');
  assert.equal(created.status, 200, `a typed configuration draft must be creatable, got ${created.status} ${JSON.stringify(created.payload?.error)}`);
  const draftId = created.payload.data.result.draftId;
  const preview = await mutate(port, it, `/config/${draftId}/action`, { action: 'preview', previewHash: null, reason: null }, 1, 'cfg-preview-ind');
  assert.equal(preview.status, 200, JSON.stringify(preview.payload));
  const hash = preview.payload.data.result.previewHash;
  const stale = await mutate(port, it, `/config/${draftId}/action`, { action: 'publish', previewHash: 'stale-hash', reason: null }, 1, 'cfg-publish-stale-ind');
  assert.equal(stale.status, 409);
  const published = await mutate(port, it, `/config/${draftId}/action`, { action: 'publish', previewHash: hash, reason: null }, 1, 'cfg-publish-ind');
  assert.equal(published.status, 200, `publishing with the current preview hash must succeed, got ${published.status} ${JSON.stringify(published.payload?.error)}`);
  const configId = published.payload.data.result.configVersionId;
  assert.equal(app.db.prepare('SELECT state FROM config_versions WHERE id=?').get(configId).state, 'published');
  const retired = await mutate(port, it, `/config/${configId}/action`, { action: 'retire', previewHash: null, reason: 'superseded' }, 1, 'cfg-retire-ind');
  assert.equal(retired.status, 200, JSON.stringify(retired.payload));
  assert.equal(app.db.prepare('SELECT state FROM config_versions WHERE id=?').get(configId).state, 'retired');
});

test('C06 · equipment typed fields validate, persist by field-version id and filter by it', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const it = await login(port, 'it-n');
  const bad = await mutate(port, it, '/equipment', {
    facilityId: 'N-03',
    typeVersionId: 'cv-branch-post-1',
    customValues: { access_note: 'ключ у охраны', capacity_limit: 'twelve', next_review: '2026-02-30', landlord_access: 'yes' },
  }, 0, 'eq-bad-ind');
  assert.equal(bad.status, 422);
  const fields = bad.payload.error.details.fields.map((item) => item.field).sort();
  assert.deepEqual(fields, ['fv-capacity-limit-1', 'fv-landlord-access-1', 'fv-next-review-1']);

  const good = await mutate(port, it, '/equipment', {
    facilityId: 'N-03',
    typeVersionId: 'cv-branch-post-1',
    customValues: { 'fv-access-note-1': 'ключ у охраны', 'fv-capacity-limit-1': 12, 'fv-next-review-1': '2027-01-15', 'fv-landlord-access-1': true },
  }, 0, 'eq-good-ind');
  assert.equal(good.status, 200, `field-version ids are the documented customValues keys, got ${good.status} ${JSON.stringify(good.payload?.error)}`);
  const equipmentId = good.payload.data.result.equipmentId;
  const stored = await request(port, 'GET', `/equipment?facilityId=N-03`, { cookie: it.cookie });
  const record = stored.payload.data.items.find((item) => item.id === equipmentId);
  assert.ok(record, 'the created equipment record is readable');
  assert.deepEqual(Object.keys(record.customValues).sort(), ['fv-access-note-1', 'fv-capacity-limit-1', 'fv-landlord-access-1', 'fv-next-review-1']);

  const filtered = await request(port, 'GET', '/equipment?field=fv-landlord-access-1:eq:true', { cookie: it.cookie });
  assert.equal(filtered.status, 200);
  assert.ok(
    filtered.payload.data.items.some((item) => item.id === equipmentId),
    'filtering by the pinned field-version id must find the record that carries it',
  );
});

test('C06 · a published branch accepts a dated revision and rejects overlap', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const manager = await login(port, 'manager-n');
  const regional = await login(port, 'regional-n');
  const revision = {
    name: 'ОПС Северное N-03',
    typeVersionId: 'cv-branch-post-1',
    address: 'ул. Лесная, 3, Северный район',
    areaM2: 200,
    floors: 1,
    hours: { mon: [{ from: '09:00', to: '18:00' }], tue: [{ from: '09:00', to: '18:00' }], wed: [{ from: '09:00', to: '18:00' }], thu: [{ from: '09:00', to: '18:00' }], fri: [{ from: '09:00', to: '18:00' }], sat: [], sun: [] },
    responsibleIds: ['u-manager-n'],
    timeZone: 'Europe/Moscow',
    effectiveFrom: '2026-12-01',
    effectiveTo: null,
    reason: 'dated area revision',
    climateBand: 'Dfb',
    customValues: {},
  };
  const current = await request(port, 'GET', '/branches/N-03', { cookie: manager.cookie });
  const version = current.payload.data.version;
  const draft = await mutate(port, manager, '/branches/N-03/version', revision, version, 'branch-version-ind');
  assert.equal(
    draft.status,
    200,
    `a published branch must accept a dated draft revision, got ${draft.status} ${JSON.stringify(draft.payload?.error)}`,
  );
  const draftId = draft.payload.data.result.draftId;
  const conflicting = await mutate(port, manager, '/branches/N-03/version', { ...revision, effectiveFrom: '2026-01-01' }, version, 'branch-version-overlap-ind');
  assert.equal(conflicting.status, 409, 'stale drafts conflict');
  const published = await mutate(port, regional, '/branches/N-03/publish', { draftId }, draft.payload.data.version, 'branch-version-publish-ind');
  assert.equal(published.status, 200, JSON.stringify(published.payload));
});

test('C06 · metering segments, invoice receipt and duplicate supplier invoice', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const segment = await mutate(port, ops, '/meters/m-n03-water/segments', {
    from: '2026-12-10T00:00:00.000Z', to: null, factor: '1', rolloverModulus: '1000', closingEvidenceId: 'ev-branch-photo-n03', openingEvidenceId: 'ev-branch-photo-n03',
  }, 1, 'meter-segment-ind');
  assert.equal(segment.status, 422, 'a branch photo cannot serve as a scoped closing and opening instrument');

  const invoiceBody = {
    periodFrom: '2026-12-01',
    periodTo: '2027-01-01',
    invoiceNumber: 'INV-P1-DEC-2026',
    evidenceId: 'ev-terms-generic',
    lines: [{ lineKey: '1', quantity: '100', unit: 'kWh', amountK: 61000, intervalRefs: [] }],
  };
  const created = await mutate(port, ops, '/accounts/P1/invoices', invoiceBody, 0, 'invoice-create-ind');
  assert.equal(created.status, 200, `an authorized operator must be able to book a received invoice, got ${created.status} ${JSON.stringify(created.payload?.error)}`);
  const duplicate = await mutate(port, ops, '/accounts/P1/invoices', invoiceBody, 0, 'invoice-duplicate-ind');
  assert.equal(duplicate.status, 409, 'a duplicate supplier invoice number for the account and period conflicts');
});

test('C06 · case stages, wrong-stage refusal and landlord referral', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const manager = await login(port, 'manager-n');
  const created = await mutate(port, manager, '/cases', { invoiceId: 'inv-b-current', compareInvoiceId: 'inv-b-prior' }, 0, 'case-new-ind');
  assert.equal(created.status, 200);
  const triage = await mutate(port, manager, `/cases/${created.payload.data.entityId}/action`, { action: 'triage', reason: 'triage now' }, created.payload.data.version, 'case-triage-ind');
  assert.equal(triage.status, 200);
  const wrongStage = await mutate(port, manager, '/cases/case-a-price/action', { action: 'approve', reason: 'skip ahead' }, 1, 'case-wrong-stage-ind');
  assert.equal(wrongStage.status, 409, `an out-of-stage action is a conflict, got ${wrongStage.status} ${JSON.stringify(wrongStage.payload?.error)}`);
  const declineNoReason = await mutate(port, manager, '/cases/case-a-price/action', { action: 'propose', disposition: 'decline' }, 1, 'case-decline-ind');
  assert.equal(declineNoReason.status, 200, JSON.stringify(declineNoReason.payload));
  const approveDecline = await mutate(port, manager, '/cases/case-a-price/action', { action: 'approve' }, 2, 'case-decline-approve-ind');
  assert.equal(approveDecline.status, 422, 'approving a decline without a reason is a field validation failure');
  const attach = await mutate(port, manager, '/cases/case-b-water/action', { action: 'attach_evidence', evidenceIds: ['ev-b-flow', 'ev-b-lease'] }, 1, 'case-referral-evidence-ind');
  assert.equal(attach.status, 200);
  const propose = await mutate(port, manager, '/cases/case-b-water/action', { action: 'propose', disposition: 'decline' }, attach.payload.data.version, 'case-referral-propose-ind');
  assert.equal(propose.status, 200);
  const approve = await mutate(port, manager, '/cases/case-b-water/action', { action: 'approve', reason: 'wrong payer' }, propose.payload.data.version, 'case-referral-approve-ind');
  assert.equal(approve.status, 200);
  const referral = await mutate(port, manager, '/cases/case-b-water/action', {
    action: 'refer', reason: 'landlord clause', recipientId: 'u-manager-n', evidenceIds: ['ev-b-lease'],
  }, approve.payload.data.version, 'case-refer-ind');
  assert.equal(referral.status, 200, `landlord referral must be reachable for the owning manager, got ${referral.status} ${JSON.stringify(referral.payload?.error)}`);
  const referralId = referral.payload.data.result.referralId;
  const printable = await request(port, 'GET', `/cases/case-b-water/referrals/${referralId}`, { cookie: manager.cookie });
  assert.equal(printable.status, 200, 'the referral evidence view must resolve');
  assert.equal(printable.payload.data.payer, 'landlord');
});

test('C06 · work schedule, independent review and verification', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const ops = await login(port, 'ops-n');
  const employee = await login(port, 'employee-n');
  const manager = await login(port, 'manager-n');

  const allowed = await mutate(port, ops, '/work/work-verification-1/action', {
    action: 'schedule', scheduledAt: '2026-12-05T12:00:00.000Z', assigneeId: 'u-ops-n', reason: 'same day',
  }, 1, 'work-schedule-ind');
  assert.equal(allowed.status, 200, `operations must be able to reschedule within the deadline, got ${allowed.status} ${JSON.stringify(allowed.payload?.error)}`);
  const pastDeadline = await mutate(port, ops, '/work/work-verification-1/action', {
    action: 'schedule', scheduledAt: '2026-12-06T12:00:00.000Z', assigneeId: 'u-ops-n', reason: 'delayed',
  }, 2, 'work-schedule-late-ind');
  assert.equal(pastDeadline.status, 409, 'mandatory verification cannot move past its deadline');

  const completed = await mutate(port, employee, '/work/work-cleaning-1/action', {
    action: 'complete', reason: 'cleaned', evidenceIds: ['ev-completion-photo'],
  }, 1, 'work-complete-ind');
  assert.equal(completed.status, 200, JSON.stringify(completed.payload));
  const selfReview = await mutate(port, employee, '/work/work-cleaning-1/action', { action: 'review', reason: 'self review' }, 2, 'work-self-review-ind');
  assert.ok([403, 409].includes(selfReview.status), 'the person who completed the work cannot review it');
  const review = await mutate(port, manager, '/work/work-cleaning-1/action', { action: 'review', reason: 'independent review' }, 2, 'work-review-ind');
  assert.equal(review.status, 200, `an independent manager must be able to review a completion, got ${review.status} ${JSON.stringify(review.payload?.error)}`);

  const pairs = Array.from({ length: 12 }, (_, index) => ({ month: `2026-${String(index + 1).padStart(2, '0')}`, effectPercent: -11 + (index % 3) - 1, baseline: 100 }));
  const verify = await mutate(port, ops, '/work/work-repair-verified/action', {
    action: 'verify', reason: 'paired evidence', evidenceIds: ['ev-completion-photo'], verificationInputs: { materialityPercent: 9, pairs },
  }, 2, 'work-verify-ind');
  assert.equal(verify.status, 200, `operations must be able to verify a completed repair, got ${verify.status} ${JSON.stringify(verify.payload?.error)}`);
  assert.equal(verify.payload.data.result.verification.state, 'confirmed');
  assert.equal(verify.payload.data.result.verification.materialityPercent, 8);
  const hold = await mutate(port, ops, '/work/work-repair-near-boundary/action', { action: 'verify' }, 2, 's8-near-boundary');
  assert.equal(hold.status, 200);
  assert.equal(hold.payload.data.result.verification.state, 'effect_size_not_confirmed');
  assert.equal(hold.payload.data.result.verification.effectMeanPercent, -11);
  assert.ok(Math.abs(hold.payload.data.result.verification.upperPercent + 8.9908) < 0.0001);
});

test('C06 · a typed signed claim uploaded through evidence can back a settlement post', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const poster = await login(port, 'poster-n');
  const manager = await login(port, 'manager-n');
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  const claim = {
    issuerId: 'supplier-n', documentNumber: 'P1-REV-900', documentVersion: '1', lineKey: '9',
    accountId: 'P1', invoiceLineId: 'il-P1-energy', periodFrom: '2026-11-01', periodTo: '2026-12-01',
    payer: 'post', quantity: '100', unit: 'kWh', amountK: -1050,
  };
  const uploaded = await mutate(port, manager, '/evidence', {
    parentKind: 'invoice_line', parentId: 'il-P1-energy', kind: 'signed_instrument', date: '2026-12-01',
    fileName: 'rev.pdf', mime: 'application/pdf', base64: pdf.toString('base64'), signer: 'supplier', claims: [claim],
  }, 0, 'evidence-claim-ind');
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.payload));
  const evidenceId = uploaded.payload.data.result.evidenceId;
  const created = await mutate(port, maker, '/adjustments', {
    invoiceLineId: 'il-P1-energy', payer: 'post', amountK: -1050, evidenceIds: [evidenceId], reason: 'signed instrument', reversesEntryId: 'en-p1-credit',
  }, 0, 'evidence-claim-adj-ind');
  const adjustmentId = created.payload.data.result.adjustmentId;
  const approved = await mutate(port, checker, `/adjustments/${adjustmentId}/approve`, { evidenceIds: [evidenceId], reason: 'verified' }, 1, 'evidence-claim-ap-ind');
  const posted = await mutate(port, poster, `/adjustments/${adjustmentId}/post`, {
    approvalId: approved.payload.data.result.approvalId, settlementEvidenceId: evidenceId, documentLineKey: '9',
  }, 2, 'evidence-claim-post-ind');
  assert.equal(
    posted.status,
    200,
    `an approved typed claim must be postable without a hidden review flag, got ${posted.status} ${JSON.stringify(posted.payload?.error)}`,
  );
});

test('C06 · dated terms can be drafted and published on an account', async (t) => {
  const { port, mode } = await startApp(t);
  t.diagnostic(`startup mode: ${mode}`);
  const maker = await login(port, 'maker-n');
  const regional = await login(port, 'regional-n');
  const draft = await mutate(port, maker, '/accounts/P1/terms', {
    kind: 'tariff',
    effectiveFrom: '2027-01-01',
    effectiveTo: null,
    evidenceIds: ['ev-terms-generic'],
    terms: { menuId: '2027-base', category: 'small-business', unit: 'kWh', fixedK: '0', demand: null, eligibility: null,
      energy: { accumulation: 'slice', registers: [{ register: 'day', tiers: [{ through: null, rateK: '700' }] }] },
      vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' } },
    reason: '2027 tariff',
  }, 0, 'terms-draft-ind');
  assert.equal(draft.status, 200, JSON.stringify(draft.payload));
  const published = await mutate(port, regional, '/accounts/P1/terms/publish', { draftId: draft.payload.data.result.draftId }, draft.payload.data.version, 'terms-publish-ind');
  assert.equal(published.status, 200, JSON.stringify(published.payload));
});
