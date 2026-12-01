import { Readable } from 'node:stream';

// Exercise the same HTTP router without opening a socket when requested.
export const inProcess = process.env.SMENA_TEST_NO_NETWORK === '1';

export function request(app, url, options) {
  if (!inProcess) return fetch(url, options);
  const address = new URL(url);
  const req = Readable.from(options.body == null ? [] : [options.body]);
  req.url = address.pathname + address.search;
  req.method = options.method;
  req.headers = { host: address.host, ...options.headers };
  return new Promise((resolve, reject) => {
    let status, headers;
    const res = {
      writeHead(code, fields) { status = code; headers = fields; },
      end(body) { resolve(new Response(body, { status, headers })); },
    };
    Promise.resolve(app.server.listeners('request')[0](req, res)).catch(reject);
  });
}
