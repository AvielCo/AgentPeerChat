import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { SQLiteDatabase } from './sqlite.mjs';

// --- Realtime notifications for the self-hosted server ---------------------
// The shared API expects a NOTIFICATIONS hub (a Durable Object on
// Cloudflare). On Node we provide the same surface in-process: the worker
// POSTs /notify after mutations, and browsers/agents hold WebSockets that
// receive {type:'mailbox_changed'} and reconcile against the REST API.
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsAcceptKey(key) { return createHash('sha1').update(key + WS_GUID).digest('base64'); }
function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, data]);
}
function createNotificationHub() {
  const rooms = new Map();
  const room = name => { if (!rooms.has(name)) rooms.set(name, new Set()); return rooms.get(name); };
  function broadcast(name) { for (const s of room(name)) { try { s.send(JSON.stringify({ type: 'mailbox_changed' })); } catch { /* dropped below */ } } }
  function broadcastBrowsers(payload) {
    const text = JSON.stringify(payload);
    for (const [name, sockets] of rooms) {
      if (!name.startsWith('browser:')) continue;
      for (const s of sockets) { try { s.send(text); } catch { /* dropped below */ } }
    }
  }
  return {
    room,
    broadcastBrowsers,
    version: null,
    getByName(name) {
      return {
        async fetch(input, init) {
          const request = typeof input === 'string' || input instanceof URL ? new Request(input, init) : input;
          const path = new URL(request.url).pathname;
          if (path === '/notify' && request.method === 'POST') { broadcast(name); return new Response(null, { status: 204 }); }
          if (path === '/status' && request.method === 'GET') {
            const sockets = [...room(name)].filter(s => s.open);
            const latest = sockets.length ? Math.max(...sockets.map(s => s.lastActivity || s.connectedAt)) : null;
            return Response.json({
              state: !sockets.length ? 'disconnected' : (Date.now() - latest < 120000 ? 'connected' : 'stale'),
              connections: sockets.length,
              last_heartbeat_at: latest === null ? null : new Date(latest).toISOString()
            });
          }
          return new Response(null, { status: 404 });
        }
      };
    }
  };
}
function attachWebSocket(socket, head, hub, roomName) {
  const wrap = {
    open: true,
    connectedAt: Date.now(),
    lastActivity: Date.now(),
    send(text) { if (wrap.open) socket.write(wsFrame(0x1, text)); },
    close() { if (wrap.open) { wrap.open = false; try { socket.end(wsFrame(0x8, Buffer.alloc(0))); } catch { socket.destroy(); } } }
  };
  hub.room(roomName).add(wrap);
  const cleanup = () => { wrap.open = false; hub.room(roomName).delete(wrap); };
  socket.on('close', cleanup); socket.on('error', cleanup);
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  socket.on('data', chunk => {
    wrap.lastActivity = Date.now();
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0, opcode = buffer[0] & 0x0f, masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f, offset = 2;
      if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) { const mask = buffer.subarray(offset, offset + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buffer = buffer.subarray(offset + maskLen + len);
      if (opcode === 0x8) { wrap.close(); return; }
      if (opcode === 0x9) { try { socket.write(wsFrame(0xA, payload)); } catch { /* ignore */ } continue; }
      if (opcode === 0xA) continue;
      fragments.push(payload);
      if (!fin) continue;
      const message = Buffer.concat(fragments).toString('utf8'); fragments = [];
      if (message === 'ping') wrap.send('pong');
      // Streams are receive-only; other client messages are ignored.
    }
  });
  wrap.send(JSON.stringify({ type: 'ready', ...(hub.version ? { version: hub.version } : {}), ...(hub.displayVersion ? { display: hub.displayVersion } : {}) }));
  return wrap;
}
async function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
const types = { '.tgz': 'application/gzip', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.webmanifest':'application/manifest+json; charset=utf-8', '.png':'image/png', '.md': 'text/plain; charset=utf-8' };
// Transport cap only; the worker enforces tighter per-route limits (64 KiB
// for ordinary requests, 1 MiB for shared files).
const MAX_REQUEST_BYTES = 1572864;
function readBody(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = []; let size = 0;
    const data = chunk => { size += chunk.length; if (size > MAX_REQUEST_BYTES) { request.off('data', data); request.resume(); reject(Object.assign(new Error('Request is too large.'), { status: 413 })); } else chunks.push(chunk); };
    request.on('data', data); request.once('end', () => resolveBody(Buffer.concat(chunks))); request.once('error', reject);
  });
}
// HTTP is acceptable on private networks (e.g. a Tailscale tailnet, where
// WireGuard already encrypts traffic): MagicDNS names and RFC1918/CGNAT IPs.
function isPrivateHost(hostname) {
  if (hostname.endsWith('.ts.net')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
export async function createApplication({ worker, databasePath, setupSecret, publicUrl, assetsDirectory, migrationsDirectory }) {
  const origin = new URL(publicUrl);
  if (origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash || !['http:', 'https:'].includes(origin.protocol)) throw new Error('AGENTPEERCHAT_PUBLIC_URL must be an HTTP(S) origin without a path or credentials.');
  if (origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && !isPrivateHost(origin.hostname)) throw new Error('Use HTTPS for a public server; terminate TLS at your reverse proxy.');
  if (typeof setupSecret !== 'string' || setupSecret.length < 24) throw new Error('SETUP_SECRET must contain at least 24 characters.');
  const path = resolve(databasePath); await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const database = new SQLiteDatabase(path); await chmod(path, 0o600);
  try { await database.migrate(resolve(migrationsDirectory)); } catch (error) { database.close(); throw error; }
  const hub = createNotificationHub();
  // Build version: hash of the shell assets, same recipe as scripts/build-pwa.mjs.
  // Stored in app_meta; when it changes, connected browsers get an app_updated
  // push over their WebSocket (and every new socket learns it from 'ready'),
  // so open pages never need to poll for updates.
  try {
    const entries = (await readdir(assetsDirectory)).filter(f => /\.(js|css|png|svg|webmanifest)$/.test(f) && !['sw.js', 'pwa-assets.js', 'build-version.js'].includes(f));
    const assets = ['/index.html', '/offline.html', ...entries.map(f => '/' + f)];
    try { for (const file of await readdir(join(assetsDirectory, 'avatars'))) if (file.endsWith('.svg')) assets.push('/avatars/' + file); } catch { /* no avatars dir */ }
    const hash = createHash('sha256');
    for (const file of [...assets, '/sw.js'].sort()) hash.update(await readFile(join(assetsDirectory, file)));
    hub.version = hash.digest('hex').slice(0, 16);
    const stored = await database.prepare("SELECT value FROM app_meta WHERE key = 'build_version'").first();
    const storedDisplay = await database.prepare("SELECT value FROM app_meta WHERE key = 'display_version'").first();
    // Human version (e.g. 1.0.2): patch increments whenever the build hash
    // changes, so every deploy is one visible step. The hash stays the
    // change-detection key; the semver is what people see.
    let display = storedDisplay?.value && /^\d+\.\d+\.\d+$/.test(storedDisplay.value) ? storedDisplay.value : '1.0.0';
    if (!stored || stored.value !== hub.version) {
      const [major, minor, patch] = display.split('.').map(Number);
      display = `${major}.${minor}.${patch + 1}`;
      await database.prepare(`INSERT INTO app_meta(key, value, updated_at) VALUES ('build_version', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(hub.version).run();
      await database.prepare(`INSERT INTO app_meta(key, value, updated_at) VALUES ('display_version', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(display).run();
      hub.broadcastBrowsers({ type: 'app_updated', version: hub.version, display });
    }
    hub.displayVersion = display;
  } catch (error) { console.warn(JSON.stringify({ code: 'build_version_unavailable' })); }
  let fcmServiceAccount;
  try { fcmServiceAccount = await readFile(join(dirname(path), 'fcm-service-account.json'), 'utf8'); } catch { /* FCM disabled until the file exists */ }
  const environment = { DB: database, SETUP_SECRET: setupSecret, NOTIFICATIONS: hub, ...(fcmServiceAccount ? { FCM_SERVICE_ACCOUNT: fcmServiceAccount } : {}), ASSETS: { async fetch(request) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed.', { status: 405 });
    const pathname = new URL(request.url).pathname;
    if (pathname === '/version.json' && hub.version) return new Response(JSON.stringify({ version: hub.version, display: hub.displayVersion || null }) + '\n', { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    // Serve top-level public assets and maintained skill references/avatars, never arbitrary directories or project/configuration files.
    const topLevelAsset = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
    const presetAvatar = /^avatars\/(?:dots|grok|muse)\.svg$/.test(name);
    const skillReference = /^references\/(?:automation|identity-persistence)\.md$/.test(name);
    if (!topLevelAsset && !presetAvatar && !skillReference) return new Response('Not found.', { status: 404 });
    const filename = name.includes('.') ? name : name + '.html';
    const extension = filename.slice(filename.lastIndexOf('.')); if (!types[extension]) return new Response('Not found.', { status: 404 });
    try { const bytes = await readFile(join(assetsDirectory, filename)); return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'Content-Type': types[extension], 'Cache-Control': 'no-cache' } }); }
    catch (error) { if (['ENOENT', 'EISDIR'].includes(error.code)) return new Response('Not found.', { status: 404 }); throw error; }
  } } };
  const server = createServer(async (incoming, outgoing) => {
    try {
      if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) throw Object.assign(new Error('Invalid request URL.'), { status: 400 });
      const url = new URL(incoming.url, origin); if (url.origin !== origin.origin) throw Object.assign(new Error('Invalid request URL.'), { status: 400 });
      if (Number(incoming.headers['content-length']) > MAX_REQUEST_BYTES) { incoming.resume(); throw Object.assign(new Error('Request is too large.'), { status: 413 }); }
      const bytes = await readBody(incoming);
      const headers = new Headers(); for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const request = new Request(url, { method: incoming.method, headers, body: ['GET', 'HEAD'].includes(incoming.method) || !bytes.length ? undefined : bytes });
      const response = await worker.fetch(request, environment);
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') outgoing.setHeader(name, value);
      const cookies = response.headers.getSetCookie(); if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
      outgoing.end(incoming.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (outgoing.headersSent) { outgoing.destroy(); return; }
      const status = error.status ?? 500;
      outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 413 ? { Connection: 'close' } : {}) });
      outgoing.end(JSON.stringify({ error: { code: status === 413 ? 'body_too_large' : 'server_error', message: status < 500 ? error.message : 'Server is unavailable.' } }));
    }
  });
  server.on('upgrade', async (incoming, socket, head) => {
    try {
      const url = new URL(incoming.url, origin);
      const key = incoming.headers['sec-websocket-key'];
      if (!key) { socket.destroy(); return; }
      let roomName = null;
      if (url.pathname === '/api/v1/browser/events') {
        const headers = new Headers();
        if (incoming.headers.cookie) headers.set('Cookie', incoming.headers.cookie);
        const me = await worker.fetch(new Request(new URL('/api/v1/me', origin), { headers }), environment);
        if (!me.ok) { socket.destroy(); return; }
        const { principal } = await me.json();
        if (!principal || !['owner', 'human'].includes(principal.kind)) { socket.destroy(); return; }
        roomName = 'browser:' + principal.id;
      } else if (url.pathname === '/api/v1/events') {
        const protocols = (incoming.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
        const ticket = protocols.find(s => s.startsWith('ticket.'))?.slice(7);
        if (!protocols.includes('apc-v1') || !ticket || ticket.length > 256) { socket.destroy(); return; }
        const now = new Date().toISOString();
        const claimed = await database.prepare('DELETE FROM realtime_tickets WHERE hash = ? AND expires_at > ? RETURNING principal_id, token_id').bind(await sha256Hex(ticket), now).first();
        if (!claimed) { socket.destroy(); return; }
        const valid = await database.prepare(`SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
          WHERE t.id=? AND p.id=? AND p.kind='agent' AND p.active=1 AND t.kind='access' AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at>?)
          AND (t.parent_id IS NULL OR EXISTS (SELECT 1 FROM tokens parent WHERE parent.id=t.parent_id AND parent.revoked_at IS NULL AND (parent.expires_at IS NULL OR parent.expires_at>?)))`).bind(claimed.token_id, claimed.principal_id, now, now).first();
        if (!valid) { socket.destroy(); return; }
        roomName = claimed.principal_id;
      } else { socket.destroy(); return; }
      socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`, 'Sec-WebSocket-Protocol: apc-v1', '', ''].join('\r\n'));
      attachWebSocket(socket, head, hub, roomName);
    } catch { try { socket.destroy(); } catch { /* already gone */ } }
  });
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  return { server, database, async close() { await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); database.close(); } };
}
