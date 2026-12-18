// Doc test server — zero dependencies (Node >= 20).
// Serves the app, relays realtime messages between devices (SSE + POST),
// and keeps a PUBLIC profile directory (no phone/email/password ever reaches it).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const APP = path.join(__dirname, 'public', 'index.html');
const MAX_BODY = 512 * 1024;
const MAX_CLIENTS = 500;
fs.mkdirSync(DATA, { recursive: true });
const DIR_FILE = path.join(DATA, 'dir.json');

/* ---------- public directory ---------- */
let dir = {};                       // id -> { pub, th }  (th = sha256 of the owner's secret token)
try { dir = JSON.parse(fs.readFileSync(DIR_FILE, 'utf8')); } catch { dir = {}; }
let saveT = null;
const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => {
  const tmp = DIR_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(dir), err => { if (!err) fs.rename(tmp, DIR_FILE, () => {}); });
}, 500); };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const num = v => (Number.isFinite(+v) ? +v : 0);
function clean(b) {                 // whitelist: nothing private can pass through
  const hide = b.hide && typeof b.hide === 'object' ? b.hide : {};
  const bi = b.birth && typeof b.birth === 'object' ? b.birth : null;
  const o = {
    id: str(b.id, 40), handle: str(b.handle, 16), name: str(b.name, 40), color: str(b.color, 9),
    gender: b.gender === 'f' ? 'f' : 'm', status: 'active', role: str(b.role, 12),
    isPrivate: !!b.isPrivate, bio: str(b.bio, 150), hideLikes: !!b.hideLikes,
    createdAt: num(b.createdAt), activatedAt: num(b.activatedAt), lastSeen: num(b.lastSeen),
    city: str(b.city, 40), lat: num(b.lat), lng: num(b.lng),
    verify: { s: str(b.verify && b.verify.s, 12) },
    hide: { birth: !!hide.birth, followers: !!hide.followers, following: !!hide.following, lastseen: !!hide.lastseen },
    country: b.country && typeof b.country === 'object' ? { ar: str(b.country.ar, 30), en: str(b.country.en, 30) } : null,
    sched: Array.isArray(b.sched) ? b.sched.slice(0, 5).map(x => ({ id: str(x.id, 20), title: str(x.title, 60), at: num(x.at) })) : [],
    following: Array.isArray(b.following) ? b.following.slice(0, 2000).map(x => str(x, 16)).filter(Boolean) : [],
  };
  if (bi) o.birth = { d: num(bi.d), m: num(bi.m), y: o.hide.birth ? 0 : num(bi.y) };
  return o;
}

/* ---------- realtime relay (SSE) ---------- */
const clients = new Map();          // cid -> { res, n, t }
const send = (res, data) => res.write('data: ' + data + '\n\n');
function broadcast(raw, exceptCid) {
  for (const [cid, c] of clients) if (cid !== exceptCid) { try { send(c.res, raw); } catch { clients.delete(cid); } }
}
setInterval(() => { for (const [cid, c] of clients) { try { c.res.write(': hb\n\n'); } catch { clients.delete(cid); } } }, 20000);
setInterval(() => { for (const c of clients.values()) c.n = 0; }, 1000);   // per-client rate window

/* ---------- world map data (real country borders), fetched once and cached ---------- */
const WORLD_FILE = path.join(DATA, 'world.json');
let world = null;
try { world = fs.readFileSync(WORLD_FILE); } catch {}
async function fetchWorld() {
  if (world) return;
  for (const u of ['https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-110m.json', 'https://unpkg.com/world-atlas@2.0.2/countries-110m.json']) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const txt = await r.text(), j = JSON.parse(txt);
      if (!j.arcs || !j.objects) continue;
      world = Buffer.from(txt); fs.writeFileSync(WORLD_FILE, world); console.log('world map cached', world.length); return;
    } catch {}
  }
  setTimeout(fetchWorld, 60000);   // retry later
}
fetchWorld();

/* ---------- http helpers ---------- */
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise((ok, no) => {
  let n = 0; const ch = [];
  req.on('data', d => { n += d.length; if (n > MAX_BODY) { no(new Error('big')); req.destroy(); } else ch.push(d); });
  req.on('end', () => ok(Buffer.concat(ch).toString('utf8')));
  req.on('error', no);
});
const SEC = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(self), microphone=(self), geolocation=(self)',
};
function ice() {
  const l = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) l.push({ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
  return l;
}
function page() {
  let h = fs.readFileSync(APP, 'utf8');
  const inj = '<script>window.DOC_SERVER=1;window.DOC_ICE=' + JSON.stringify(ice()).replace(/</g, '\\u003c') + ';</script>';
  return h.includes('<head>') ? h.replace('<head>', '<head>' + inj) : inj + h;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    for (const k in SEC) res.setHeader(k, SEC[k]);
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page());
    }
    if (req.method === 'GET' && u.pathname === '/api/world') {
      if (!world) return json(res, 404, { error: 'world-not-ready' });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' }); return res.end(world);
    }
    if (u.pathname === '/healthz') return json(res, 200, { ok: true, clients: clients.size, accounts: Object.keys(dir).length, world: !!world });

    if (req.method === 'GET' && u.pathname === '/api/stream') {
      const cid = str(u.searchParams.get('cid'), 40);
      if (!/^[\w-]{6,40}$/.test(cid)) return json(res, 400, { error: 'cid' });
      if (clients.size >= MAX_CLIENTS && !clients.has(cid)) return json(res, 503, { error: 'full' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 2000\n\n');
      const old = clients.get(cid); if (old) { try { old.res.end(); } catch {} }
      clients.set(cid, { res, n: 0 });
      send(res, JSON.stringify({ t: 'srv-hello' }));
      req.on('close', () => { if (clients.get(cid) && clients.get(cid).res === res) clients.delete(cid); });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/send') {
      const cid = str(u.searchParams.get('cid'), 40), c = clients.get(cid);
      if (!c) return json(res, 410, { error: 'not-connected' });
      if (++c.n > 150) return json(res, 429, { error: 'slow-down' });
      const raw = await body(req);
      let m; try { m = JSON.parse(raw); } catch { return json(res, 400, { error: 'json' }); }
      if (!m || typeof m !== 'object' || typeof m.t !== 'string' || m.t.length > 24) return json(res, 400, { error: 'msg' });
      if (m.t === 'srv-id') { c.h = str(m.h, 16).toLowerCase(); res.writeHead(204); return res.end(); }
      if (m.t === 'dm' || m.t === 'dmreq' || m.t === 'dmacc' || m.t === 'sgift') {          // private: only to the addressee
        const to = str(m.to, 16).toLowerCase(), raw2 = JSON.stringify(m);
        for (const [k, cl] of clients) if (k !== cid && cl.h && cl.h === to) { try { send(cl.res, raw2); } catch { clients.delete(k); } }
        res.writeHead(204); return res.end();
      }
      broadcast(JSON.stringify(m), cid);
      res.writeHead(204); return res.end();
    }
    if (req.method === 'GET' && u.pathname === '/api/dir') {
      return json(res, 200, { list: Object.values(dir).map(r => ({ ...r.pub })) });
    }
    if (req.method === 'POST' && u.pathname === '/api/dir/put') {
      const tok = str(req.headers['x-tok'], 80);
      if (tok.length < 16) return json(res, 401, { error: 'tok' });
      let b; try { b = JSON.parse(await body(req)); } catch { return json(res, 400, { error: 'json' }); }
      const p = clean(b || {});
      if (!p.id || !/^[A-Za-z0-9\u0621-\u064A]{1,16}$/.test(p.handle) || p.name.length < 2) return json(res, 400, { error: 'fields' });
      const cur = dir[p.id];
      if (cur && cur.th !== sha(tok)) return json(res, 403, { error: 'owner' });
      const lc = p.handle.toLowerCase();
      if (lc === 'a' && !(cur && cur.pub.handle.toLowerCase() === 'a')) return json(res, 409, { error: 'reserved' });
      for (const r of Object.values(dir)) if (r.pub.id !== p.id && r.pub.handle.toLowerCase() === lc) return json(res, 409, { error: 'handle-taken' });
      dir[p.id] = { pub: p, th: sha(tok) }; persist();
      broadcast(JSON.stringify({ t: 'dirchg' }), null);
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not-found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: 'server' }); else try { res.end(); } catch {}
  }
});
server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log('Doc server on :' + PORT));
process.on('SIGTERM', () => { try { fs.writeFileSync(DIR_FILE, JSON.stringify(dir)); } catch {} process.exit(0); });
