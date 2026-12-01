// Two independent Node threads drive the HTTP settlement path against one SQLite file.
import { parentPort, workerData } from 'node:worker_threads';
import { createApp } from '../src/server.js';

const { dbFile, gate, path, body, session, operationId } = workerData;
const app = createApp({ dbFile, seedScale: 0 });
try {
  await new Promise((resolve, reject) => app.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const signal = new Int32Array(gate);
  parentPort.postMessage({ ready: true });
  Atomics.wait(signal, 0, 0, 10000);
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api${path}/post`, {
    method: 'POST',
    headers: { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, operationId, expectedVersion: 2 }),
  });
  parentPort.postMessage({ status: response.status, payload: await response.json() });
} finally {
  if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
  app.db.close();
}
