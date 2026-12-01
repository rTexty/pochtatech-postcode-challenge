import http from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, login, mutate, rawRequest, dataOf } from './helpers.js';

// Fake local Ollama: /api/tags + /api/chat. Rule-based canned responses so the
// full assistant pipeline (tool loop, extraction, persistence) runs without a
// real model. The assistant stream reads BALANCE_ASSISTANT_OLLAMA_BASE live.
async function startFakeOllama(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'fake-chat' }, { name: 'fake-extract' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        const reply = fakeChat(body);
        res.end(JSON.stringify(reply));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base, requests };
}

function fakeChat(body) {
  const base = { role: 'assistant', prompt_eval_count: 10, eval_count: 20, total_duration: 1_000_000 };
  if (body.format?.type === 'object') {
    return { ...base, message: { role: 'assistant', content: JSON.stringify({
      value: '1245,6', unit: 'кВт·ч', register: 'day', observedAt: '04.12.2026', serial: 'Меркурий-234', confidence: 'high',
    }) } };
  }
  const hasToolResult = (body.messages ?? []).some((m) => m.role === 'tool');
  if (hasToolResult) {
    return { ...base, message: { role: 'assistant', content: 'Grounded answer built from tool results.' } };
  }
  const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
  const text = String(lastUser?.content ?? '');
  const tool = (name, args) => ({ ...base, message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] } });
  if (/подготов|prepare|черновик|draft/i.test(text)) {
    return tool('prepare.reading', { meterId: 'm-n03-e', observedAt: '2026-12-03T00:00:00.000Z', value: '1300.5' });
  }
  if (/расход|consumption|network|север/i.test(text)) {
    return tool('network.query', { region: 'north' });
  }
  return { ...base, message: { role: 'assistant', content: 'Plain assistant answer without tools.' } };
}

async function withOllama(t, base, fn) {
  const prev = process.env.BALANCE_ASSISTANT_OLLAMA_BASE;
  process.env.BALANCE_ASSISTANT_OLLAMA_BASE = base;
  t.after(() => {
    if (prev === undefined) delete process.env.BALANCE_ASSISTANT_OLLAMA_BASE;
    else process.env.BALANCE_ASSISTANT_OLLAMA_BASE = prev;
  });
  return fn();
}

const post = (port, auth, op, body, expectedVersion = 0) =>
  mutate(port, auth, `/balance/assistant/${op}`, body, expectedVersion);

test('assistant status and tools are reachable and describe the bounded catalog', async (t) => {
  const fake = await startFakeOllama(t);
  const { port } = await startTestApp(t);
  const auth = await login(port, 'manager-n');
  await withOllama(t, fake.base, async () => {
    const status = dataOf(await post(port, auth, 'status', {}));
    assert.equal(status.available, true);
    assert.equal(status.inference, 'ollama');
    assert.ok(status.models.includes('fake-chat'));
    const tools = dataOf(await post(port, auth, 'tools', {}));
    assert.equal(new Set(tools.tools.map(tool=>tool.name)).size,16);
    assert.ok(tools.tools.some(tool=>tool.name==='prepare.program' && tool.level==='prepare'));
    assert.deepEqual(tools.authority, ['read', 'compute', 'prepare', 'commit']);
    assert.ok(tools.tools.every((tool) => ['read', 'compute', 'prepare'].includes(tool.level)));
  });
});

test('chat completes a plain run and persists trace + conversation', async (t) => {
  const fake = await startFakeOllama(t);
  const { port, app } = await startTestApp(t);
  const auth = await login(port, 'manager-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'chat', { message: 'hello assistant' }));
    assert.equal(res.result.status, 'completed');
    assert.equal(res.result.answer, 'Plain assistant answer without tools.');
    assert.equal(res.result.conversationVersion, 1);
    const run = app.db.prepare('SELECT * FROM assistant_runs WHERE id=?').get(res.result.runId);
    assert.ok(run, 'run row persisted');
    const managerId = app.db.prepare("SELECT id FROM users WHERE login='manager-n'").get().id;
    assert.equal(run.actor_id, managerId);
    assert.ok(run.trace_json.includes('round'));
    const conv = app.db.prepare('SELECT * FROM assistant_conversations WHERE id=?').get(res.result.conversationId);
    assert.equal(conv.version, 1);
    // Second turn on the same conversation uses expectedVersion=1.
    const second = dataOf(await post(port, auth, 'chat', { message: 'again', conversationId: res.result.conversationId }, 1));
    assert.equal(second.result.conversationVersion, 2);
    // Stale version rejected.
    const stale = await post(port, auth, 'chat', { message: 'x', conversationId: res.result.conversationId }, 1);
    assert.equal(stale.status, 409);
  });
});

test('chat tool loop calls scoped read tools and records trace', async (t) => {
  const fake = await startFakeOllama(t);
  const { port } = await startTestApp(t);
  const auth = await login(port, 'manager-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'chat', { message: 'Какой расход электроэнергии на севере?' }));
    assert.equal(res.result.status, 'completed');
    assert.ok(res.result.tools.includes('network.query'), `tools: ${res.result.tools}`);
    assert.equal(res.result.answer, 'Grounded answer built from tool results.');
    const run = dataOf(await post(port, auth, 'runs', { runId: res.result.runId }));
    assert.ok(run.trace.some((round) => round.toolResults?.some((r) => r.name === 'network.query' && (r.ok === true || r.result?.ok === true))));
  });
});

test('chat prepare.reading stages a draft; confirm commits a real reading', async (t) => {
  const fake = await startFakeOllama(t);
  const { port, app } = await startTestApp(t);
  const auth = await login(port, 'employee-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'chat', { message: 'подготовь показание счётчика' }));
    assert.equal(res.result.drafts.length, 1);
    const draftId = res.result.drafts[0].extractionId;
    const draft = dataOf(await post(port, auth, 'extractions', { extractionId: draftId }));
    assert.equal(draft.status, 'draft');
    assert.equal(draft.fields.value, '1300.5');
    const confirm = dataOf(await post(port, auth, 'confirm', { extractionId: draftId, corrections: {} }, draft.version));
    assert.equal(confirm.result.status, 'confirmed');
    assert.ok(confirm.result.readingId, 'real reading id returned');
    const reading = app.db.prepare('SELECT * FROM readings WHERE id=?').get(confirm.result.readingId);
    assert.ok(reading, 'domain readings row exists');
    assert.equal(reading.meter_id, 'm-n03-e');
    // Second confirm conflicts (no longer a draft).
    const again = await post(port, auth, 'confirm', { extractionId: draftId, corrections: {} }, confirm.version);
    assert.equal(again.status, 409);
  });
});

test('extract normalizes locale decimals, stages draft, confirm commits', async (t) => {
  const fake = await startFakeOllama(t);
  const { port, app } = await startTestApp(t);
  const auth = await login(port, 'employee-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'extract', {
      target: 'meter_reading', meterId: 'm-n03-e',
      text: 'Показания счётчика Меркурий-234: 1245,6 кВт·ч на 04.12.2026',
    }));
    assert.equal(res.result.status, 'draft');
    assert.equal(res.result.fields.value, '1245.6');
    assert.equal(res.result.fields.unit, 'kWh');
    assert.equal(res.result.fields.observedAt, '2026-12-04T00:00:00.000Z');
    assert.equal(res.result.epistemic, 'ai_extracted_unverified');
    const confirm = dataOf(await post(port, auth, 'confirm', {
      extractionId: res.result.extractionId,
      corrections: { serial: 'Меркурий-234' },
    }, res.result.version ?? 1));
    assert.equal(confirm.result.status, 'confirmed');
    assert.ok(app.db.prepare('SELECT id FROM readings WHERE id=?').get(confirm.result.readingId));
  });
});

test('reject marks draft rejected and blocks confirm', async (t) => {
  const fake = await startFakeOllama(t);
  const { port } = await startTestApp(t);
  const auth = await login(port, 'employee-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'extract', {
      target: 'meter_reading', meterId: 'm-n03-e', text: 'показание 999 кВт·ч',
    }));
    const rej = dataOf(await post(port, auth, 'reject', { extractionId: res.result.extractionId, reason: 'bad photo' }, res.result.version ?? 1));
    assert.equal(rej.result.status, 'rejected');
    const confirm = await post(port, auth, 'confirm', { extractionId: res.result.extractionId, corrections: {} }, rej.version);
    assert.equal(confirm.status, 409);
  });
});

test('expired extraction cannot be confirmed', async (t) => {
  const fake = await startFakeOllama(t);
  const { port, app } = await startTestApp(t);
  const auth = await login(port, 'employee-n');
  await withOllama(t, fake.base, async () => {
    const res = dataOf(await post(port, auth, 'extract', {
      target: 'meter_reading', meterId: 'm-n03-e', text: 'показание 555 кВт·ч',
    }));
    app.db.prepare("UPDATE assistant_extractions SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(res.result.extractionId);
    const confirm = await post(port, auth, 'confirm', { extractionId: res.result.extractionId, corrections: {} }, res.result.version ?? 1);
    assert.equal(confirm.status, 409);
    const view = dataOf(await post(port, auth, 'extractions', { extractionId: res.result.extractionId }));
    assert.equal(view.status, 'expired');
  });
});

test('scope enforcement: south employee cannot extract north meter', async (t) => {
  const fake = await startFakeOllama(t);
  const { port } = await startTestApp(t);
  const auth = await login(port, 'employee-s');
  await withOllama(t, fake.base, async () => {
    const res = await post(port, auth, 'extract', {
      target: 'meter_reading', meterId: 'm-n03-e', text: 'показание 100 кВт·ч',
    });
    assert.ok([403, 404].includes(res.status), `expected 403/404 got ${res.status}`);
  });
});

test('inference outage surfaces explicit error, not fabricated answer', async (t) => {
  const { port } = await startTestApp(t);
  const auth = await login(port, 'manager-n');
  await withOllama(t, 'http://127.0.0.1:1', async () => {
    const res = await post(port, auth, 'chat', { message: 'hello' });
    assert.equal(res.status, 503);
    assert.equal(res.payload.error.code, 'inference_unavailable');
  });
});
