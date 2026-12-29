const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Sessions, THREAD_ID } = require('./sessions.cjs');

const HOST = '127.0.0.1';
const PORT = 47934;
const SERVICE = 'codex-session-meter-v1';
const FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/browser-bridge.js', ['browser-bridge.js', 'text/javascript; charset=utf-8']],
  ['/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
]);

function send(response, status, type, body) {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "frame-ancestors 'none'",
  });
  response.end(body);
}

function json(response, status, body) {
  send(response, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

function panelServer(sessions = new Sessions()) {
  let pending = Promise.resolve();
  const server = createServer(async (request, response) => {
    if (request.headers.host !== `${HOST}:${server.address().port}` || request.method !== 'GET') {
      json(response, 403, { error: 'Request rejected' });
      return;
    }
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (url.pathname === '/health') {
        json(response, 200, { service: SERVICE });
        return;
      }
      if (url.pathname === '/api/snapshot') {
        if (request.headers['x-codex-session-meter'] !== '1' ||
          request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') {
          json(response, 403, { error: 'Request rejected' });
          return;
        }
        const thread = url.searchParams.get('thread');
        if (!thread || !THREAD_ID.test(thread)) {
          json(response, 400, { error: 'A Codex conversation ID is required' });
          return;
        }
        const next = pending.then(() => sessions.snapshot(thread));
        pending = next.catch(() => {});
        const { selected, stats, unavailable } = await next;
        json(response, 200, { threads: [], selected, stats, unavailable });
        return;
      }
      const asset = FILES.get(url.pathname);
      if (asset) {
        const [file, type] = asset;
        send(response, 200, type, await fs.readFile(path.join(__dirname, file)));
        return;
      }
      json(response, 404, { error: 'Not found' });
    } catch {
      json(response, 500, { error: 'Panel unavailable' });
    }
  });
  return server;
}

if (require.main === module) panelServer().listen(PORT, HOST);

module.exports = { panelServer, HOST, PORT, SERVICE };
