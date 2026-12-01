import test from 'node:test';
import assert from 'node:assert/strict';
import { login, rawRequest, startTestApp } from './helpers.js';

async function brief(port, user) {
  const response = await rawRequest(port, 'GET', '/brief', { cookie: user.cookie });
  assert.equal(response.status, 200);
  return response.payload.data;
}

test('brief is role-aware, compact, evidence-grounded, and never internal-errors finance users', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 1 });
  const manager = await login(port, 'manager-n');
  const employee = await login(port, 'employee-n');
  const poster = await login(port, 'poster-n');

  const managerBrief = await brief(port, manager);
  assert.equal(managerBrief.mode, 'deterministic_evidence_synthesis');
  assert.ok(managerBrief.actions.length <= 3);
  assert.ok(managerBrief.actions.some((action) => action.kind === 'case'));
  assert.ok(managerBrief.actions[0].cta.path.startsWith('/'));
  assert.ok(managerBrief.narrative[0].length > 20);

  const employeeBrief = await brief(port, employee);
  assert.equal(employeeBrief.title, 'Что сделать в этой смене');
  assert.ok(employeeBrief.actions.some((action) => action.kind === 'readings'));

  const posterBrief = await brief(port, poster);
  assert.ok(Array.isArray(posterBrief.actions));
});
