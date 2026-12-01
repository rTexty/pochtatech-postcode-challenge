import { Readable } from 'node:stream';

export async function startTransport(server) {
  if (process.env.T3_DIRECT_TRANSPORT === '1') {
    const handler = server.listeners('request')[0];
    return {
      base: 'http://127.0.0.1',
      fetch: (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
        const request = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
        const target = new URL(url);
        Object.assign(request, { method, headers, url: target.pathname + target.search });
        let status;
        const responseHeaders = new Headers();
        const response = {
          writeHead(code, values) {
            status = code;
            for (const [key, value] of Object.entries(values)) {
              for (const item of [value].flat()) responseHeaders.append(key, item);
            }
          },
          end(data) { resolve(new Response(data, { status, headers: responseHeaders })); }
        };
        Promise.resolve(handler(request, response)).catch(reject);
      }),
      async close() {}
    };
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    fetch,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}
