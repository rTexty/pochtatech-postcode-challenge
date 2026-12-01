import test from 'node:test';
import assert from 'node:assert/strict';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

test('regional operations manager assigns case ownership and linked outcome work without leaking money to oversight-only roles', async (t) => {
  const { port } = await startTestApp(t);
  const manager = await login(port, 'manager-n');
  const regional = await login(port, 'regional-n');
  const path = '/network?resource=water&periodFrom=2026-11-01&periodTo=2026-12-01';

  const managerRows = dataOf(await rawRequest(port, 'GET', path, { cookie: manager.cookie })).items;
  const managerCase = managerRows.find((row) => row.facilityId === 'N-B');
  assert.equal(managerCase.caseId, 'case-b-water');
  assert.equal(managerCase.caseDeltaK, 300000);

  const regionalRows = dataOf(await rawRequest(port, 'GET', path, { cookie: regional.cookie })).items;
  const regionalCase = regionalRows.find((row) => row.facilityId === 'N-B');
  assert.equal(regionalCase.caseId, 'case-b-water');
  assert.equal(regionalCase.caseDeltaK, null);
  assert.equal(regionalCase.casePayer, null);

  const invalid = await mutate(port, manager, '/cases/case-b-water/action', {
    action: 'assign', ownerId: 'u-employee-n', dueAt: '2026-12-10T09:00:00.000Z', reason: 'недостаточно полномочий',
  }, 1);
  assert.equal(invalid.status, 422);

  const assigned = dataOf(await mutate(port, manager, '/cases/case-b-water/action', {
    action: 'assign', ownerId: 'u-manager-n', dueAt: '2026-12-10T09:00:00.000Z', reason: 'региональный разбор',
  }, 1));
  assert.equal(assigned.result.ownerId, 'u-manager-n');
  assert.equal(assigned.result.state, 'evidence_requested');

  const work = dataOf(await mutate(port, manager, '/work', {
    facilityId: 'N-B', typeVersionId: 'cv-work-repair-1', equipmentId: null, caseId: 'case-b-water',
    teamId: 'team-north-1', assigneeId: 'u-employee-n', scheduledAt: '2026-12-06T09:00:00.000Z',
    dueAt: '2026-12-07T09:00:00.000Z', minutes: 120, skill: 'plumbing', mandatoryReason: null, customValues: {},
  }));
  assert.equal(work.result.state, 'planned');

  const branch = dataOf(await rawRequest(port, 'GET', '/branches/N-B', { cookie: manager.cookie }));
  assert.deepEqual(branch.meters.map((meter) => meter.id), ['m-b-water']);

  const item = dataOf(await rawRequest(port, 'GET', '/cases/case-b-water', { cookie: manager.cookie }));
  assert.equal(item.ownerName, 'Ольга Крылова');
  assert.equal(item.dueAt, '2026-12-10T09:00:00.000Z');
  assert.deepEqual(item.work.map((row) => row.id), [work.entityId]);
  assert.ok(item.allowedActions.includes('assign'));
});
