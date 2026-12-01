import test from 'node:test';
import assert from 'node:assert/strict';
import { login, rawRequest, startTestApp } from './helpers.js';

test('report builder asks clarification and produces deterministic scoped reports', async (t) => {
  const { port } = await startTestApp(t, { seedScale: 1 });
  const manager = await login(port, 'manager-n');
  const ask = (body) => rawRequest(port, 'POST', '/report-query', { cookie: manager.cookie, csrf: manager.csrf, body });
  const ambiguous = await ask({ prompt: 'Найди пропуски данных по объектам' });
  assert.equal(ambiguous.status, 200);
  assert.equal(ambiguous.payload.data.status, 'clarification');
  assert.ok(ambiguous.payload.data.choices.some((choice) => choice.id === 'water'));
  const report = await ask({ prompt: 'Используй ресурс вода', reportState: { kind: 'coverage', resource: 'water' } });
  assert.equal(report.status, 200);
  assert.equal(report.payload.data.status, 'report');
  assert.ok(report.payload.data.columns.length >= 4);
  assert.ok(Array.isArray(report.payload.data.rows));
  assert.equal(report.payload.data.resource, 'water');
});
