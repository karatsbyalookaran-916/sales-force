// Local host adapter: serves the static app and maps node:http onto the shared route table.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUser, openDatabase, sqliteStore } from '../lib/store-sqlite.mjs';
import { handle } from '../lib/routes.mjs';
import { MAX_BODY_BYTES, readCookie, MUTATION_RETENTION_MS, ACTIVITY_RETENTION_MS, fail, digest, isSessionToken, newSessionToken, SESSION_MS } from '../lib/core.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const STATIC = /^(app\/[a-zA-Z0-9.-]+|fonts\/[a-zA-Z0-9.-]+\.woff2|karats-pdf-libs\/[a-zA-Z0-9.-]+\.js|Karats-Elite-Plan-Brochure-source\.html|Karats-Smart-Capital-Calculator\.html|sw\.js|manifest\.webmanifest)$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const PREVIEW_PAGES = new Set(['Karats-Elite-Plan-Brochure-source.html', 'Karats-Smart-Capital-Calculator.html']);

export function makeServer(db, { livePreview = false, demo = false } = {}) {
  if (demo && (db || process.env.APP_ORIGIN)) throw new Error('Demo mode requires a separate local database.');
  db ??= demo ? openDatabase(resolve(root, 'data/demo.sqlite')) : openDatabase();
  const store = sqliteStore(db);
  const demoEmail = 'demo@example.test';
  const demoUser = demo && (db.prepare('SELECT id FROM users WHERE email=?').get(demoEmail)
    || createUser(db, { name: 'Local Demo', email: demoEmail, password: randomUUID(), role: 'admin' }));
  const sessionCookie = demo ? 'karats_demo_session' : 'karats_session';
  let previewVersion = randomUUID();
  const previewWatchers = livePreview ? ['', 'app', 'fonts', 'karats-pdf-libs'].map(directory => {
    const watcher = watch(resolve(root, directory), { persistent: false }, (_event, file) => {
      const name = [directory, file].filter(Boolean).join('/');
      if (!file || STATIC.test(name)) previewVersion = randomUUID();
    });
    watcher.on('error', error => console.error('Preview file watcher:', error.message));
    return watcher;
  }) : [];
  // The local server is long-running, so it does its own upkeep. The hosted app has no
  // background loop and relies on the scheduled /api/maintenance route instead.
  const sweep = setInterval(() => {
    const now = new Date();
    Promise.resolve(store.maintenance({
      now,
      mutationsBefore: new Date(now.getTime() - MUTATION_RETENTION_MS),
      activityBefore: new Date(now.getTime() - ACTIVITY_RETENTION_MS)
    })).catch(error => console.error('maintenance failed:', error.message));
  }, 60000);
  sweep.unref();

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, 'http://localhost');
      const fromLocalBrowser = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
        && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '');
      if (demo && !fromLocalBrowser) fail(403, 'The demo is only available on localhost');
      const preview = livePreview && fromLocalBrowser;

      if (!url.pathname.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(req.method)) fail(405, 'Method not allowed');
        if (preview && url.pathname === '/__karats-preview') return send(200, { version: previewVersion });
        const name = url.pathname === '/' ? 'app/index.html' : decodeURIComponent(url.pathname.slice(1));
        if (!STATIC.test(name)) fail(404, 'Not found');
        const version = preview && PREVIEW_PAGES.has(name) ? previewVersion : '';
        const bytes = await readFile(resolve(root, name)).catch(() => fail(404, 'Not found'));
        const content = version
          ? bytes.toString('utf8').replace('</body>', `<script src="/app/live-preview.js" data-version="${version}"></script>\n</body>`)
          : bytes;
        res.writeHead(200, { 'Content-Type': TYPES[extname(name)] || 'application/octet-stream', 'Cache-Control': preview ? 'no-store' : 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }

      if (req.method !== 'GET') {
        const origin = process.env.APP_ORIGIN || `http://${req.headers.host}`;
        if (req.headers.origin !== origin || req.headers['x-karats-request'] !== '1') fail(403, 'Request origin is not allowed');
      }

      let body = {};
      if (['POST', 'PUT'].includes(req.method)) {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > MAX_BODY_BYTES) fail(413, 'Request too large'); }
        try { body = JSON.parse(raw || '{}'); } catch { fail(400, 'Invalid JSON'); }
        if (!body || Array.isArray(body) || typeof body !== 'object') fail(400, 'Invalid request');
      }

      // First-run setup is offered only to a browser on this machine, never once an account exists.
      const localSetup = fromLocalBrowser && !process.env.APP_ORIGIN;
      let token = readCookie(req.headers.cookie, sessionCookie);
      if (demoUser && req.method === 'GET' && url.pathname === '/api/me' && req.headers['x-karats-request'] === '1') {
        const now = new Date();
        if (!isSessionToken(token) || !(await store.userBySession(digest(token), now))) {
          token = newSessionToken();
          await store.createSession(digest(token), demoUser.id, new Date(now.getTime() + SESSION_MS));
          res.setHeader('Set-Cookie', `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
        }
      }

      const result = await handle({
        method: req.method,
        path: url.pathname.replace(/^\/api/, ''),
        query: Object.fromEntries(url.searchParams),
        body,
        token,
        clientId: req.socket.remoteAddress || '',
        authorization: req.headers.authorization || ''
      }, {
        store,
        setupAvailable: async () => localSetup && !(await store.hasAnyUser()),
        cronSecret: process.env.CRON_SECRET
      });

      if (result.cookie) {
        const secure = process.env.APP_ORIGIN?.startsWith('https:') ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${sessionCookie}=${result.cookie.value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${result.cookie.maxAge}${secure}`);
      }
      send(result.status, result.body);
    } catch (error) {
      if (!error.status) console.error(error);
      if (res.headersSent) { res.end(); return; }
      send(error.status || 500, error.status ? { error: error.message, ...(error.extra || {}) } : { error: 'The server could not complete this request' });
    }
  });
  server.on('close', () => {
    clearInterval(sweep);
    previewWatchers.forEach(watcher => watcher.close());
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = process.argv.includes('--demo');
  const port = demo ? 4174 : Number(process.env.PORT || 4173);
  makeServer(undefined, { demo, livePreview: !process.env.APP_ORIGIN })
    .listen(port, demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1', () => console.log(`KARATS ${demo ? 'demo' : 'workspace'}: http://localhost:${port}`));
}
