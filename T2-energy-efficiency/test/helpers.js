import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';

export async function startTestApp(t, { seedScale = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-test-'));
  const dbFile = path.join(dir, 'test.sqlite');
  const app = createApp({ dbFile, seedScale });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    try { app.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, port, dbFile, dir };
}

export async function rawRequest(port, method, path, { cookie = null, csrf = null, body = undefined, headers = {} } = {}) {
  const outHeaders = { ...headers };
  if (body !== undefined) outHeaders['content-type'] = 'application/json';
  if (cookie) outHeaders.cookie = cookie;
  if (csrf) outHeaders['x-csrf-token'] = csrf;
  const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method,
    headers: outHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') || '';
  const payload = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, payload };
}

export function cookieFrom(res) {
  const value = res.headers.get('set-cookie') || '';
  return value.split(';')[0];
}

export async function login(port, login, password = 'balans-demo-7302') {
  const res = await rawRequest(port, 'POST', '/session', { body: { login, password } });
  if (res.status !== 200) throw new Error(`login failed for ${login}: ${res.status} ${JSON.stringify(res.payload)}`);
  return { cookie: cookieFrom(res), csrf: res.payload.data.csrfToken, session: res.payload.data };
}

export async function mutate(port, auth, path, body, expectedVersion = 0, operationId = `test-${crypto.randomUUID()}`) {
  return rawRequest(port, 'POST', path, {
    cookie: auth.cookie,
    csrf: auth.csrf,
    body: { operationId, expectedVersion, ...body },
  });
}

export function dataOf(res) {
  if (res.status >= 400) throw new Error(`${res.status}: ${JSON.stringify(res.payload)}`);
  return res.payload.data;
}
