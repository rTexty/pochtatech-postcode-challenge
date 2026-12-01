import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, login, mutate, rawRequest, dataOf } from './helpers.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64');
const PDF = Buffer.from('%PDF-1.4 synthetic signed instrument').toString('base64');

const collab = (port, auth, operation, body, expectedVersion = 0, operationId = `collab-${crypto.randomUUID()}`) =>
  mutate(port, auth, `/balance/collaboration/${operation}`, body, expectedVersion, operationId);

const collabRead = (port, auth, operation, body = {}) =>
  rawRequest(port, 'POST', `/balance/collaboration/${operation}`, { cookie: auth.cookie, csrf: auth.csrf, body });

const external = (port, operation, body) =>
  rawRequest(port, 'POST', `/balance/collaboration/${operation}`, { body });

function pdfClaims(overrides = {}) {
  return [{
    issuerId: 'supplier-n', documentNumber: 'OCT-ADJ-001', documentVersion: '1', lineKey: 'adj-line-1',
    accountId: 'OCT-1', invoiceLineId: 'il-OCT-1-energy',
    periodFrom: '2026-10-01', periodTo: '2026-11-01', payer: 'post',
    quantity: '100', unit: 'kWh', amountK: 1000,
    ...overrides,
  }];
}

test('collaboration: index, room, scoped invite, external evidence, review and reconcile', async (t) => {
  const { port, app } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const employee = await login(port, 'employee-n');
  const maker = await login(port, 'maker-n');

  const index = dataOf(await collabRead(port, manager, 'index'));
  const twin = index.items.find((item) => item.id === 'case-twin-water');
  assert.ok(twin, 'case-twin-water visible in index');
  assert.equal(twin.canManage, true);
  assert.equal(twin.collaboration.workStates.awaiting_verification, 2);

  const south = await login(port, 'employee-s');
  const southDenied = await collabRead(port, south, 'index');
  assert.equal(southDenied.status, 403, 'south employee without case grants denied');
  app.db.prepare(`INSERT INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,created_by,created_at,seq)
    VALUES('grant-test-south-triage','u-employee-s','triage.read','{"region":"south"}','2026-01-01',NULL,NULL,NULL,'test','2026-01-01',900)`).run();
  const indexSouth = dataOf(await collabRead(port, south, 'index'));
  assert.ok(!indexSouth.items.some((item) => item.id === 'case-twin-water'), 'north case hidden from south reader');

  const denied = await collabRead(port, employee, 'index');
  assert.equal(denied.status, 403);

  const room = dataOf(await collabRead(port, manager, 'room', { caseId: 'case-twin-water' }));
  assert.equal(room.case.id, 'case-twin-water');
  assert.equal(room.case.version, 1);
  assert.ok(room.work.some((work) => work.id === 'work-repair-verified'));
  assert.ok(room.allowedActions.includes('invite'));
  assert.ok(Array.isArray(room.timeline));

  const forbiddenRoom = await collabRead(port, maker, 'room', { caseId: 'case-twin-water' });
  assert.equal(forbiddenRoom.status, 404, 'finance maker without case read gets not-found room');

  const invited = dataOf(await collab(port, manager, 'invite', {
    caseId: 'case-twin-water', kind: 'contractor', label: 'Подрядчик Иванов',
    workId: 'work-repair-verified',
    scope: { ops: ['view', 'submit'], workId: 'work-repair-verified' },
  }, 1, 'invite-contractor-1'));
  const participantId = invited.result.participantId;
  const token = invited.result.token;
  assert.equal(typeof token, 'string');
  assert.equal(token.length, 43);
  assert.equal(invited.result.workId, 'work-repair-verified');

  const replayInvite = await rawRequest(port, 'POST', '/balance/collaboration/invite', {
    cookie: manager.cookie, csrf: manager.csrf,
    body: { operationId: 'invite-contractor-1', expectedVersion: 1, caseId: 'case-twin-water', kind: 'contractor', label: 'Подрядчик Иванов', workId: 'work-repair-verified', scope: { ops: ['view', 'submit'], workId: 'work-repair-verified' } },
  });
  assert.equal(replayInvite.status, 200);
  assert.equal(replayInvite.payload.data.entityId, participantId);

  const anonymousView = await external(port, 'external-view', { token, operationId: 'ext-view-1' });
  assert.equal(anonymousView.status, 200, JSON.stringify(anonymousView.payload));
  const view = anonymousView.payload.data.result;
  assert.equal(view.case.id, 'case-twin-water');
  assert.equal(view.case.deltaK, undefined, 'contractor scope hides financial buckets');
  assert.equal(view.case.buckets, undefined);
  assert.equal(view.participant.id, participantId);
  assert.deepEqual(view.participant.scope.ops, ['view', 'submit']);
  assert.equal(view.work.length, 1);
  assert.equal(view.work[0].id, 'work-repair-verified');
  assert.equal(view.work[0].state, 'awaiting_verification');
  assert.equal(view.work[0].verification.state, 'confirmed', 'independent verification computed from frozen protocol');
  assert.ok(!view.timeline.some((event) => event.actorId), 'external timeline redacts internal actors');

  const badToken = await external(port, 'external-view', { token: 'A'.repeat(43), operationId: 'ext-view-bad' });
  assert.equal(badToken.status, 404);
  const malformedToken = await external(port, 'external-view', { token: 'short', operationId: 'ext-view-bad2' });
  assert.equal(malformedToken.status, 404);

  const submitted = await external(port, 'external-submit', {
    token, operationId: 'ext-submit-1', kind: 'completion_photo',
    fileName: 'remont-final.jpg', mime: 'image/jpeg', base64: JPEG,
    note: 'работы по устранению утечки завершены', workId: 'work-repair-verified',
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.payload));
  const submission = submitted.payload.data.result;
  assert.equal(submission.state, 'pending_review');
  assert.equal(submission.workId, 'work-repair-verified');
  assert.ok(submission.evidenceId);

  const replaySubmit = await external(port, 'external-submit', {
    token, operationId: 'ext-submit-1', kind: 'completion_photo',
    fileName: 'remont-final.jpg', mime: 'image/jpeg', base64: JPEG,
    note: 'работы по устранению утечки завершены', workId: 'work-repair-verified',
  });
  assert.equal(replaySubmit.status, 200);
  assert.equal(replaySubmit.payload.data.entityId, submitted.payload.data.entityId, 'idempotent replay returns same submission');

  const conflictingSubmit = await external(port, 'external-submit', {
    token, operationId: 'ext-submit-1', kind: 'act',
    fileName: 'akt.pdf', mime: 'application/pdf', base64: PDF,
    note: 'different payload', workId: 'work-repair-verified',
  });
  assert.equal(conflictingSubmit.status, 409, 'same operationId with different payload conflicts');

  const viewAfterSubmit = dataOf(await external(port, 'external-view', { token, operationId: 'ext-view-2' })).result ?? null;
  const roomAfter = dataOf(await collabRead(port, manager, 'room', { caseId: 'case-twin-water' }));
  assert.equal(roomAfter.counts.pendingSubmissions, 1);
  const link = roomAfter.links.find((row) => row.participantId === participantId);
  assert.equal(link.status, 'reported');
  assert.equal(link.role, 'contractor');

  const reviewed = dataOf(await collab(port, manager, 'review-submission', {
    evidenceId: submission.evidenceId, verdict: 'accept', note: 'фото подтверждает объём работ',
  }, 0, 'review-sub-1'));
  assert.equal(reviewed.result.verdict, 'accept');
  const roomReviewed = dataOf(await collabRead(port, manager, 'room', { caseId: 'case-twin-water' }));
  assert.equal(roomReviewed.counts.pendingSubmissions, 0);
  assert.equal(roomReviewed.submissions[0].review.verdict, 'accept');
  assert.ok(roomReviewed.submissions[0].evidence.reviewedBy, 'accepted evidence is marked reviewed');

  const decided = dataOf(await collab(port, manager, 'decide-link', {
    linkId: link.id, verdict: 'accept', note: 'подрядчик подтверждён',
  }, link.version, 'decide-link-1'));
  assert.equal(decided.result.status, 'accepted');

  const observer = dataOf(await collab(port, manager, 'invite', {
    caseId: 'case-twin-water', kind: 'other', label: 'Наблюдатель Тестовый',
    scope: { ops: ['view'] },
  }, 1, 'invite-observer-1'));
  const observerToken = observer.result.token;
  const observerView = dataOf(await external(port, 'external-view', { token: observerToken, operationId: 'ext-view-obs' }));
  assert.equal(observerView.result.work.length, 2, 'case-scoped observer sees both linked work rows');
  const observerSubmit = await external(port, 'external-submit', {
    token: observerToken, operationId: 'ext-submit-obs', kind: 'report',
    fileName: 'note.pdf', mime: 'application/pdf', base64: PDF, note: 'x',
  });
  assert.equal(observerSubmit.status, 403, 'view-only scope cannot submit');

  const revoked = dataOf(await collab(port, manager, 'revoke', {
    participantId: observer.result.participantId, reason: 'доступ больше не нужен',
  }, observer.version, 'revoke-obs-1'));
  assert.equal(revoked.result.status, 'revoked');
  const afterRevoke = await external(port, 'external-view', { token: observerToken, operationId: 'ext-view-obs-2' });
  assert.equal(afterRevoke.status, 410);

  const scopedOther = dataOf(await collab(port, manager, 'invite', {
    caseId: 'case-b-water', kind: 'contractor', label: 'Подрядчик Б',
    scope: { ops: ['view', 'submit'] },
  }, 1, 'invite-other-case'));
  const otherView = dataOf(await external(port, 'external-view', { token: scopedOther.result.token, operationId: 'ext-view-other' }));
  assert.equal(otherView.result.case.id, 'case-b-water', 'token is bound to its own case');
  const crossSubmit = await external(port, 'external-submit', {
    token: scopedOther.result.token, operationId: 'ext-submit-cross', kind: 'report',
    fileName: 'x.pdf', mime: 'application/pdf', base64: PDF, note: 'x', workId: 'work-repair-verified',
  });
  assert.ok(crossSubmit.status >= 400 && crossSubmit.status < 500, 'foreign work rejected');

  const expired = dataOf(await collab(port, manager, 'invite', {
    caseId: 'case-b-water', kind: 'other', label: 'Просроченный',
    scope: { ops: ['view'] }, ttlHours: 1,
  }, 1, 'invite-expiring'));
  app.db.prepare("UPDATE collab_participants SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(expired.result.participantId);
  const expiredView = await external(port, 'external-view', { token: expired.result.token, operationId: 'ext-view-exp' });
  assert.equal(expiredView.status, 410);

  const reconciliation = dataOf(await collab(port, manager, 'reconcile', { caseId: 'case-twin-water' }, 0, 'reconcile-1'));
  assert.equal(reconciliation.result.caseId, 'case-twin-water');
  assert.ok(['consistent', 'discrepancies'].includes(reconciliation.result.state));
  assert.equal(reconciliation.result.participants >= 1, true);

  const reopenDenied = await collab(port, manager, 'reopen', { caseId: 'case-twin-water', reason: 'проверка' }, 1, 'reopen-1');
  assert.equal(reopenDenied.status, 409, 'evidenced case cannot be reopened');

  app.db.prepare("UPDATE cases SET status='closed', disposition='physical' WHERE id='case-b-water'").run();
  const reopened = dataOf(await collab(port, manager, 'reopen', {
    caseId: 'case-b-water', reason: 'выявлено новое обстоятельство, нужен повторный триаж',
  }, 1, 'reopen-b-water'));
  assert.equal(reopened.result.status, 'triage');
  assert.equal(reopened.result.from, 'closed');
  const reopenedCase = app.db.prepare('SELECT status,disposition,version FROM cases WHERE id=?').get('case-b-water');
  assert.equal(reopenedCase.status, 'triage');
  assert.equal(reopenedCase.disposition, null);
  assert.equal(reopenedCase.version, 2);
  const revision = app.db.prepare('SELECT COUNT(*) AS n FROM case_revisions WHERE case_id=?').get('case-b-water').n;
  assert.ok(revision >= 1, 'reopen snapshots a case revision');

  const roomFinal = dataOf(await collabRead(port, manager, 'room', { caseId: 'case-twin-water' }));
  assert.ok(roomFinal.reconciliations.length >= 1);
  assert.ok(roomFinal.timeline.some((event) => event.type === 'collab.evidence.submitted'));
  assert.ok(roomFinal.timeline.some((event) => event.type === 'collab.reconciliation.recorded'));

  const roomB = dataOf(await collabRead(port, manager, 'room', { caseId: 'case-b-water' }));
  assert.ok(roomB.timeline.some((event) => event.type === 'collab.case.reopened'), 'reopen event recorded');
});

test('collaboration: staged financial decision reuses finance authorities end-to-end', async (t) => {
  const { port, app } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const maker = await login(port, 'maker-n');
  const checker = await login(port, 'checker-n');
  const poster = await login(port, 'poster-n');

  const ops=await login(port,'ops-n');
  const targetScope=JSON.stringify({region:'north',accountId:'ACC-TWIN-W'});
  for (const [actor,cap] of [['maker','finance.propose'],['checker','finance.approve'],['poster','finance.post']]) {
    for (const capability of [cap,'accounts.read','evidence.read']) {
      app.db.prepare('INSERT INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq) VALUES(?,?,?,?,?,?,0)')
        .run('fixture-'+actor+capability,'u-'+actor+'-n',capability,targetScope,'2025-01-01','2025-01-01');
    }
  }
  const invoice=dataOf(await mutate(port,ops,'/accounts/ACC-TWIN-W/invoices',{periodFrom:'2026-11-01',periodTo:'2026-12-01',
    invoiceNumber:'TWIN-OVERCHARGE',lines:[{lineKey:'1',quantity:'130',unit:'m3',amountK:1302000,
      intervalRefs:[{meterId:'m-twin-water',register:'main',fromReadingId:'rd-twin-1100',toReadingId:'rd-twin-1230'}]}]}));
  const lineId=app.db.prepare('SELECT id FROM invoice_lines WHERE invoice_id=?').get(invoice.entityId).id;
  const freshCase=dataOf(await mutate(port,manager,'/cases',{invoiceId:invoice.entityId,compareInvoiceId:'inv-twin-prior'}));
  const caseId=freshCase.entityId;
  const route='/cases/'+caseId+'/action';
  const evidenceUpload=dataOf(await mutate(port,manager,'/evidence',{parentKind:'invoice_line',parentId:lineId,kind:'signed_instrument',
    date:'2026-12-01',fileName:'water-adjustment.pdf',mime:'application/pdf',base64:PDF,signer:'Fixture supplier',documentRef:'WATER-1',
    claims:pdfClaims({accountId:'ACC-TWIN-W',invoiceLineId:lineId,periodFrom:'2026-11-01',periodTo:'2026-12-01',unit:'m3',quantity:'130'})}));
  const instrumentId=evidenceUpload.result.evidenceId;
  const wrongCase=await collab(port,maker,'decision-prepare',{caseId:'case-twin-water',invoiceLineId:lineId,payer:'post',amountK:1000,evidenceIds:[instrumentId],reason:'Foreign line'},1);
  assert.equal(wrongCase.status,404);
  const early=await collab(port,maker,'decision-prepare',{caseId,invoiceLineId:lineId,payer:'post',amountK:1000,evidenceIds:[instrumentId],reason:'Unapproved case'},1);
  assert.equal(early.status,409);
  dataOf(await mutate(port,checker,'/evidence/'+instrumentId+'/attest',{payer:'post',amountK:1000}));
  const triage=dataOf(await mutate(port,manager,route,{action:'triage'},freshCase.version));
  const proposal=dataOf(await mutate(port,manager,route,{action:'propose',disposition:'adjust'},triage.version));
  const gate=dataOf(await mutate(port,manager,route,{action:'approve',evidenceIds:[instrumentId]},proposal.version));
  const caseVersion=gate.version;

  const prepared = dataOf(await collab(port, maker, 'decision-prepare', {
    caseId, invoiceLineId: lineId, payer: 'post',
    amountK: 1000, evidenceIds: [instrumentId],
    reason: 'корректировка по результатам обследования case-twin-water',
  }, caseVersion, 'decision-prepare-1'));
  const decisionId = prepared.result.decisionId;
  const adjustmentId = prepared.result.adjustmentId;
  assert.equal(prepared.result.state, 'proposed');
  assert.equal(prepared.version, 1);

  const replayPrepare = await rawRequest(port, 'POST', '/balance/collaboration/decision-prepare', {
    cookie: maker.cookie, csrf: maker.csrf,
    body: { operationId: 'decision-prepare-1', expectedVersion: caseVersion, caseId, invoiceLineId: lineId, payer: 'post', amountK: 1000, evidenceIds: [instrumentId], reason: 'корректировка по результатам обследования case-twin-water' },
  });
  assert.equal(replayPrepare.status, 200);
  assert.equal(replayPrepare.payload.data.entityId, decisionId, 'idempotent prepare does not duplicate decision');

  const selfApprove = await collab(port, maker, 'decision-approve', {
    decisionId, evidenceIds: [instrumentId], reason: 'self check',
  }, 1, 'decision-self-approve');
  assert.equal(selfApprove.status, 403, 'maker cannot approve own decision');

  const noGrantApprove = await collab(port, manager, 'decision-approve', {
    decisionId, evidenceIds: [instrumentId], reason: 'no finance grant',
  }, 1, 'decision-manager-approve');
  assert.equal(noGrantApprove.status, 403);

  const approved = dataOf(await collab(port, checker, 'decision-approve', {
    decisionId, evidenceIds: [instrumentId], reason: 'инструмент сверен с актом',
  }, 1, 'decision-approve-1'));
  assert.equal(approved.result.state, 'approved');
  assert.ok(approved.result.approvalId);
  assert.equal(approved.version, 2);

  const prepared2 = dataOf(await collab(port, maker, 'decision-prepare', {
    caseId, invoiceLineId: lineId, payer: 'post',
    amountK: 500, evidenceIds: [instrumentId],
    reason: 'второе staged решение',
  }, caseVersion, 'decision-prepare-2'));
  const decision2 = prepared2.result.decisionId;

  const disputed = dataOf(await collab(port, checker, 'decision-dispute', {
    decisionId: decision2, reason: 'требуется дополнительное подтверждение', evidenceIds: [],
  }, 1, 'decision-dispute-2'));
  assert.equal(disputed.result.state, 'disputed');

  const resumed = dataOf(await collab(port, checker, 'decision-resume', {
    decisionId: decision2, reason: 'подтверждение получено', evidenceIds: [],
  }, 2, 'decision-resume-2'));
  assert.equal(resumed.result.state, 'proposed');

  const staleApprove = await collab(port, checker, 'decision-approve', {
    decisionId: decision2, evidenceIds: [instrumentId], reason: 'stale version',
  }, 1, 'decision-approve-stale');
  assert.equal(staleApprove.status, 409, 'stale expectedVersion rejected');


  const posted = dataOf(await collab(port, poster, 'decision-post', {
    decisionId, approvalId: approved.result.approvalId,
    settlementEvidenceId: instrumentId, documentLineKey: 'adj-line-1',
  }, 2, 'decision-post-1'));
  assert.equal(posted.result.state, 'posted');
  assert.ok(posted.result.entryId);
  assert.equal(posted.result.amountK, 1000);
  assert.equal(posted.version, 3);

  const reconciliation = dataOf(await collab(port, manager, 'reconcile', { caseId }, 0, 'reconcile-after-post'));
  const rec = reconciliation.result;
  assert.ok(rec.adjustments.some((row) => row.id === adjustmentId), 'staged adjustment listed in reconciliation');
  const postedEntry = (rec.payerEntries.post?.entries || []).find((entry) => entry.adjustmentId === adjustmentId);
  assert.ok(postedEntry, 'posted decision entry appears under post payer');
  assert.equal(postedEntry.adjustmentCaseId, caseId, 'collab decision entry resolves to this case');
  assert.ok(!rec.discrepancies.some((item) => item.code === 'entries_outside_case' && item.refs.entryIds?.includes(postedEntry.id)),
    'collab decision entry is not flagged as foreign');

  const disputePosted = await collab(port, checker, 'decision-dispute', {
    decisionId, reason: 'поздний спор', evidenceIds: [],
  }, 3, 'decision-dispute-posted');
  assert.equal(disputePosted.status, 409, 'posted decision cannot be disputed');

  const badPayer = await collab(port, maker, 'decision-prepare', {
    caseId, invoiceLineId: lineId, payer: 'landlord',
    amountK: 100, evidenceIds: [], reason: 'no rights',
  }, caseVersion, 'decision-prepare-bad');
  assert.ok([403,409,422].includes(badPayer.status), 'payer without entitlement rejected');
  assert.equal(app.db.prepare('SELECT status FROM cases WHERE id=?').get(caseId).status,'posted');
});
