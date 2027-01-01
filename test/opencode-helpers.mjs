import http from 'node:http';

const handlers = new WeakMap();

/**
 * Answer the fixed low ports of an OpenCode fixture with its `fetch`-style handler, over the real loopback transport.
 * Requests to ephemeral ports still reach their own servers. A test's latest handler answers all its fixtures.
 * Returns the fixture without the handler.
 */
export async function serveOpenCode(t, { fetch, ...opencode }) {
  const started = handlers.has(t);
  handlers.set(t, fetch);
  if (started) return opencode;
  const server = http.createServer(async (req, res) => {
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    res.on('error', () => {});
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await handlers.get(t)(`http://${req.headers.host}${req.url}`, {
        method: req.method, headers: req.headers, signal: closed.signal,
        ...(chunks.length ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { req.socket.destroy(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const request = http.request;
  t.mock.method(http, 'request', (options, respond) => {
    if (options.port >= 10_000) return request(options, respond);
    const host = options.host.includes(':') ? `[${options.host}]` : options.host;
    return request({ ...options, host: '127.0.0.1', port, headers: { Host: `${host}:${options.port}`, ...options.headers } }, respond);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return opencode;
}
