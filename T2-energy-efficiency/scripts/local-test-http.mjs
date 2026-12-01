// Feed serialized requests through Node's actual HTTP server without a TCP listener.
import { Server } from 'node:http';
import { Duplex } from 'node:stream';

const servers = new Map();
let port = 0;
Server.prototype.listen = function (...args) {
  const id = ++port;
  servers.set(id, this);
  this.address = () => ({ port: id, address: '127.0.0.1' });
  Object.defineProperty(this, 'listening', { configurable: true, value: true });
  this.close = (callback) => {
    servers.delete(id);
    Object.defineProperty(this, 'listening', { configurable: true, value: false });
    queueMicrotask(() => callback?.());
  };
  queueMicrotask(() => args.at(-1)?.());
  return this;
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  const server = servers.get(Number(url.port));
  if (!server || url.hostname !== '127.0.0.1') throw new Error('Missing local test server');
  const headers = new Headers(init.headers);
  headers.set('host', url.host);
  headers.set('connection', 'close');
  const body = Buffer.from(init.body ?? '');
  headers.set('content-length', String(body.length));
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
      final(done) {
        try {
          const bytes = Buffer.concat(chunks);
          const boundary = bytes.indexOf('\r\n\r\n');
          const [statusLine, ...lines] = bytes.subarray(0, boundary).toString().split('\r\n');
          const status = Number(statusLine.split(' ')[1]);
          const responseHeaders = new Headers(lines.map((line) => {
            const colon = line.indexOf(':');
            return [line.slice(0, colon), line.slice(colon + 1).trim()];
          }));
          let payload = bytes.subarray(boundary + 4);
          if (responseHeaders.get('transfer-encoding') === 'chunked') {
            const parts = [];
            while (payload.length) {
              const end = payload.indexOf('\r\n');
              const size = Number.parseInt(payload.subarray(0, end).toString(), 16);
              if (!size) break;
              parts.push(payload.subarray(end + 2, end + 2 + size));
              payload = payload.subarray(end + size + 4);
            }
            payload = Buffer.concat(parts);
          }
          resolve(new Response([204, 304].includes(status) ? null : payload, { status, headers: responseHeaders }));
        } catch (error) { reject(error); }
        done();
      },
    });
    socket.on('error', reject);
    server.emit('connection', socket);
    const head = [`${init.method ?? 'GET'} ${url.pathname}${url.search} HTTP/1.1`, ...Array.from(headers, ([key, value]) => `${key}: ${value}`), '', ''].join('\r\n');
    socket.push(Buffer.concat([Buffer.from(head), body]));
  });
};
