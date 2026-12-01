#!/usr/bin/env node
// Live acceptance QA for the assistant stream against REAL local Ollama.
// Requires: ollama serve running, gemma4:e4b + numind/nuextract3:Q4_K_M pulled.
// Usage: node scripts/assistant-live-qa.mjs [--image path.png] [--audio path.wav] [--pdf path.pdf]
// Exit 0 = all checks passed. Prints a compact PASS/FAIL report.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const IMAGE = opt('--image');
const AUDIO = opt('--audio');
const PDF = opt('--pdf');
const OLLAMA = process.env.BALANCE_ASSISTANT_OLLAMA_BASE || 'http://127.0.0.1:11434';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// --- 1. Ollama reachability -------------------------------------------------
let tags;
try {
  const res = await fetch(`${OLLAMA}/api/tags`);
  tags = res.ok ? await res.json() : null;
} catch { tags = null; }
const modelNames = (tags?.models ?? []).map((m) => m.name);
check('ollama reachable', Boolean(tags), OLLAMA);
check('chat model present', modelNames.some((n) => n.startsWith('gemma4')), modelNames.join(', '));
check('extract model present', modelNames.some((n) => n.includes('nuextract')), modelNames.join(', '));
if (!tags) process.exit(1);

// --- 2. App + auth ----------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-qa-'));
const app = createApp({ dbFile: path.join(dir, 'qa.sqlite'), seedScale: 0 });
await new Promise((resolve, reject) => {
  app.server.once('error', reject);
  app.server.listen(0, '127.0.0.1', resolve);
});
const port = app.server.address().port;
const base = `http://127.0.0.1:${port}/api`;

async function call(method, p, { cookie: c, csrf: t, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (c) headers.cookie = c;
  if (t) headers['x-csrf-token'] = t;
  const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: res.status, json, headers: res.headers };
}
const sess = await call('POST', '/session', { body: { login: 'manager-n', password: 'balans-demo-7302' } });
const authCookie = (sess.headers.get('set-cookie') || '').split(';')[0];
const csrf = sess.json?.data?.csrfToken;
let opSeq = 0;
const op = (operation, body = {}, expectedVersion = 0) =>
  call('POST', `/balance/assistant/${operation}`, {
    cookie: authCookie, csrf,
    body: { operationId: `qa-${Date.now()}-${opSeq++}`, expectedVersion, ...body },
  });

// --- 3. status / tools ------------------------------------------------------
const status = await op('status');
check('status op', status.status === 200 && status.json?.data?.available === true, JSON.stringify(status.json?.data ?? status.json).slice(0, 160));
const tools = await op('tools');
check('tools op', tools.status === 200 && tools.json?.data?.tools?.length === 8);

// --- 4. grounded chat (typed tool loop, real inference) ---------------------
const chat = await op('chat', { message: 'Call the network.query tool now with region "north", resource "electricity", periodFrom "2025-11-01", periodTo "2025-11-30", then summarize the consumption in one short answer.' });
const chatData = chat.json?.data?.result;
check('chat completed', chat.status === 200 && chatData?.status === 'completed', `status=${chat.status} run=${chatData?.status}`);
check('chat produced answer', Boolean(chatData?.answer && chatData.answer.length > 20), (chatData?.answer ?? '').slice(0, 120));
check('chat used typed tools', Array.isArray(chatData?.tools) && chatData.tools.length > 0, `tools=${JSON.stringify(chatData?.tools)}`);
const runTrace = chatData?.runId ? await op('runs', { runId: chatData.runId }) : null;
check('run trace persisted', runTrace?.status === 200 && Array.isArray(runTrace.json?.data?.trace), '');

// --- 5. text extraction -> human confirm -> real reading --------------------
const empLogin = await call('POST', '/session', { body: { login: 'employee-n', password: 'balans-demo-7302' } });
const empCookie = (empLogin.headers.get('set-cookie') || '').split(';')[0];
const empCsrf = empLogin.json?.data?.csrfToken;
const empOp = (operation, body = {}, expectedVersion = 0) =>
  call('POST', `/balance/assistant/${operation}`, {
    cookie: empCookie, csrf: empCsrf,
    body: { operationId: `qa-emp-${Date.now()}-${opSeq++}`, expectedVersion, ...body },
  });

const extract = await empOp('extract', {
  target: 'meter_reading', meterId: 'm-n03-e',
  text: 'Показания счётчика электроэнергии: 1300,5 кВт·ч, дата 04.12.2026, серийный номер Меркурий-234',
});
const ext = extract.json?.data?.result;
check('text extract staged', extract.status === 200 && ext?.status === 'draft', `status=${extract.status} err=${JSON.stringify(extract.json?.error ?? '')}`);
check('decimal comma normalized', ext?.fields?.value === '1300.5', `value=${ext?.fields?.value}`);
check('unit canonicalized', ext?.fields?.unit === 'kWh', `unit=${ext?.fields?.unit}`);

let confirmed = null;
if (ext?.extractionId) {
  confirmed = await empOp('confirm', { extractionId: ext.extractionId, corrections: {} }, ext.version ?? 1);
  const c = confirmed.json?.data?.result;
  check('human confirm committed', confirmed.status === 200 && c?.status === 'confirmed' && Boolean(c?.readingId), `status=${confirmed.status} err=${JSON.stringify(confirmed.json?.error ?? '')}`);
  if (c?.readingId) {
    const row = app.db.prepare('SELECT meter_id, value, status FROM readings WHERE id=?').get(c.readingId);
    check('domain reading persisted', Boolean(row), JSON.stringify(row ?? ''));
  }
  const dup = await empOp('confirm', { extractionId: ext.extractionId, corrections: {} }, confirmed.json?.data?.version ?? 2);
  check('double confirm rejected', dup.status === 409, `status=${dup.status}`);
}

// --- 6. media extraction (image / audio / pdf when fixtures provided) --------
const mediaTargets = [
  ['image', IMAGE, 'image/png'],
  ['audio', AUDIO, 'audio/wav'],
  ['pdf', PDF, 'application/pdf'],
];
for (const [label, file, mime] of mediaTargets) {
  if (!file || !fs.existsSync(file)) {
    console.log(`SKIP ${label} extraction — no --${label} fixture provided`);
    continue;
  }
  const bytes = fs.readFileSync(file);
  const res = await empOp('extract', {
    target: 'meter_reading', meterId: 'm-n03-e', observedAt: '2026-12-04T00:00:00.000Z',
    media: { mime, fileName: path.basename(file), base64: bytes.toString('base64') },
  });
  const d = res.json?.data?.result;
  check(`${label} media extract`, res.status === 200 && d?.status === 'draft', `status=${res.status} err=${JSON.stringify(res.json?.error ?? '').slice(0, 140)}`);
  if (d?.status === 'draft') {
    console.log(`     ${label} fields: ${JSON.stringify(d.fields)} warnings=${JSON.stringify(d.warnings?.map((w) => w.code) ?? [])} model=${d.model}`);
    check(`${label} produced a value`, d.fields?.value !== null, `value=${d.fields?.value}`);
  }
}

// --- 7. scope negative -------------------------------------------------------
const south = await call('POST', '/session', { body: { login: 'employee-s', password: 'balans-demo-7302' } });
const southCookie = (south.headers.get('set-cookie') || '').split(';')[0];
const southCsrf = south.json?.data?.csrfToken;
const scoped = await call('POST', '/balance/assistant/extract', {
  cookie: southCookie, csrf: southCsrf,
  body: { operationId: `qa-s-${Date.now()}`, expectedVersion: 0, target: 'meter_reading', meterId: 'm-n03-e', text: 'показание 100' },
});
check('cross-region extract denied', [403, 404].includes(scoped.status), `status=${scoped.status}`);

// --- report ------------------------------------------------------------------
await new Promise((resolve) => app.server.close(resolve));
try { app.db.close(); } catch {}
fs.rmSync(dir, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
