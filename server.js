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
const PEND_FILE = path.join(DATA, 'pend.json');
const TOMB_FILE = path.join(DATA, 'tomb.json');
const CODES_FILE = path.join(DATA, 'codes.json'), PWR_FILE = path.join(DATA, 'pwreq.json');
const MAIL_FILE = path.join(DATA, 'mail.json'), SEED_FILE = path.join(DATA, 'aliaspw.json');
let mail = {}, aliasPw = null;
try { mail = JSON.parse(fs.readFileSync(MAIL_FILE, 'utf8')); } catch {}
try { aliasPw = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')); } catch {}
let mailT = null; const saveMail = () => { clearTimeout(mailT); mailT = setTimeout(() => saveJson(MAIL_FILE, mail), 500); };
let codes = {}, pwreq = {};
try { codes = JSON.parse(fs.readFileSync(CODES_FILE, 'utf8')); } catch {}
try { pwreq = JSON.parse(fs.readFileSync(PWR_FILE, 'utf8')); } catch {}
const saveCodes = () => saveJson(CODES_FILE, codes), savePwr = () => saveJson(PWR_FILE, pwreq);
const TCODE = v => { const c = String(v || '').trim().toUpperCase(); const m = /^DOC-T(\d{2})$/.exec(c); return m && +m[1] >= 1 && +m[1] <= 35 ? c : ''; };
const ACC_FILE = path.join(DATA, 'accts.json');
let tomb = {}; try { tomb = JSON.parse(fs.readFileSync(TOMB_FILE, 'utf8')); } catch { tomb = {}; }
let accts = {}; try { accts = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')); } catch { accts = {}; }   // id -> { id, handle, email, phone, salt, hash, toks[], blob }
const saveJson = (file, obj) => { const tmp = file + '.tmp'; fs.writeFile(tmp, JSON.stringify(obj), err => { if (!err) fs.rename(tmp, file, () => {}); }); };
let accT = null; const persistAcc = () => { clearTimeout(accT); accT = setTimeout(() => saveJson(ACC_FILE, accts), 400); };
const persistTomb = () => saveJson(TOMB_FILE, tomb);
let pend = {};                      // handle(lowercase) -> latest account directive from the admin, kept until the owner acknowledges it
try { pend = JSON.parse(fs.readFileSync(PEND_FILE, 'utf8')); } catch { pend = {}; }
function persistPend() { const tmp = PEND_FILE + '.tmp'; fs.writeFile(tmp, JSON.stringify(pend), err => { if (!err) fs.rename(tmp, PEND_FILE, () => {}); }); }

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
    tc: str(b.tc, 8),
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
const body = (req, lim) => new Promise((ok, no) => {
  let n = 0; const ch = [];
  req.on('data', d => { n += d.length; if (n > (lim || MAX_BODY)) { no(new Error('big')); req.destroy(); } else ch.push(d); });
  req.on('end', () => ok(Buffer.concat(ch).toString('utf8')));
  req.on('error', no);
});
function applyPatchSrv(x, p) {
  if (p.status) x.status = p.status;
  if ('sanction' in p) { if (p.sanction) x.sanction = p.sanction; else delete x.sanction; }
  if ('deletedBy' in p) { if (p.deletedBy) { x.deletedBy = p.deletedBy; x.deletedAt = p.deletedAt || Date.now(); } else { delete x.deletedBy; delete x.deletedAt; } }
  if (p.verify) x.verify = p.verify;
  if ('role' in p) { if (p.role) { x.role = p.role; if (p.perms) x.perms = p.perms; } else { delete x.role; delete x.perms; } }
  if (p.newHandle) x.handle = p.newHandle;
  if (p.premiumPaid) x.premiumPaid = true;
}
const auditFile = path.join(DATA, 'audit.log');
function auditLog(o) { try { fs.appendFileSync(auditFile, JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {} }
const hasAdmin = () => Object.values(accts).some(x => x.admin);
// A test code belongs to the first account that claims it (T35 is reserved: only an admin can grant it).
function effCode(id, raw) { const c = TCODE(raw); if (!c) return { code: '', ok: true };
  if (codes[c] && codes[c] !== id) return { code: '', ok: false };
  if (!codes[c]) { if (c === 'DOC-T35') return { code: '', ok: false }; codes[c] = id; saveCodes(); }
  return { code: c, ok: true }; }
// Initial/trial passwords come from environment variables only (never from the source), are stored hashed (scrypt) and flagged until changed.
async function applySeed(acc) { const pw = process.env.DOC_SEED_ADMIN_PW; if (!pw || !acc || !acc.admin) return; const mark = sha('seed:' + pw);
  if (acc.seedv === mark) return; acc.salt = crypto.randomBytes(16).toString('hex'); acc.hash = await scryptP(pw, acc.salt); acc.seedv = mark; acc.seed = true; acc.must = false; acc.toks = []; acc.sess = []; persistAcc(); auditLog({ act: 'seed-admin-pw', target: acc.handle }); }
async function ensureAliasPw() { const pw = process.env.DOC_SEED_ALIAS_PW; if (!pw) return; const mark = sha('seed:' + pw); if (aliasPw && aliasPw.seedv === mark) return;
  const salt = crypto.randomBytes(16).toString('hex'); aliasPw = { salt, hash: await scryptP(pw, salt), seedv: mark, seed: true }; saveJson(SEED_FILE, aliasPw); auditLog({ act: 'seed-alias-pw' }); }
function claimAdmin(acc, tc) { if (String(tc || '').toUpperCase() === 'DOC-T01' && !hasAdmin()) { acc.admin = true; } }
function uaLabel(req) { const u = String(req.headers['user-agent'] || ''); const os = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Windows/.test(u) ? 'Windows' : /Mac OS X|Macintosh/.test(u) ? 'Mac' : /Linux/.test(u) ? 'Linux' : 'Device'; const br = /Brave/.test(u) ? 'Brave' : /Edg\//.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /Firefox|FxiOS/.test(u) ? 'Firefox' : /Chrome|CriOS/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : 'Browser'; return os + ' · ' + br; }
function touchSess(acc, tok, req) { const h = sha(tok), se = (acc.sess || []).find(x => x.h === h); if (se && Date.now() - se.last > 60000) { se.last = Date.now(); persistAcc(); } }
function authOf(req) { const id = str(req.headers['x-aid'], 40), tok = str(req.headers['x-auth'], 80), acc = accts[id]; if (acc && tok && (acc.toks || []).includes(sha(tok))) { touchSess(acc, tok, req); return acc; } return null; }
const scryptP = (pw, salt) => new Promise((ok, no) => crypto.scrypt(String(pw), salt, 32, (e, k) => (e ? no(e) : ok(k.toString('hex')))));
const tries = new Map();
function throttle(key, max) { const now = Date.now(); let a = tries.get(key); if (!a || now - a.t > 600000) a = { n: 0, t: now }; a.n++; tries.set(key, a); return a.n <= (max || 12); }
setInterval(() => { for (const [, cl] of clients) cl.n = 0; }, 60000);   // per-minute budget, not per-connection lifetime
setInterval(() => { const now = Date.now(); for (const [k, a] of tries) if (now - a.t > 600000) tries.delete(k); }, 300000);
const cleanPhone = v => str(v, 24).replace(/[^0-9+]/g, '');
const mailOk = v => /^[^\s@]{1,64}@[^\s@]{1,100}$/.test(v);

// ---- KYC (Nafath + IBAN owner match). No documents are ever stored; only a boolean outcome + a salted hash of the ID.
const KYC_MODE = (process.env.NAFATH_API_URL && process.env.NAFATH_API_KEY) ? 'live' : (process.env.DOC_KYC_SIM === '0' ? 'off' : 'sim');
const ibanOk = v => { if (!/^SA\d{22}$/.test(v)) return false; const r = v.slice(4) + v.slice(0, 4); let t = ''; for (const ch of r) t += /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch; let m = 0; for (const d of t) m = (m * 10 + +d) % 97; return m === 1; };
const nidOk = v => { if (!/^[12]\d{9}$/.test(v)) return false; let s = 0; for (let i = 0; i < 10; i++) { let d = +v[i]; if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } s += d; } return s % 10 === 0; };
const normAr = v => String(v || '').replace(/[\u064B-\u065F\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[^\u0621-\u064Aa-zA-Z ]/g, ' ').toLowerCase().split(/\s+/).filter(Boolean);
const nameMatch = (a, b) => { const x = normAr(a), y = normAr(b); if (x.length < 2 || y.length < 2) return false; if (x[0] !== y[0] || x[x.length - 1] !== y[y.length - 1]) return false; return x.filter(t => y.includes(t)).length >= Math.min(3, x.length, y.length); };
const ageOf = b => { if (!b || !b.y) return null; const n = new Date(); let a = n.getFullYear() - b.y; if (n.getMonth() + 1 < b.m || (n.getMonth() + 1 === b.m && n.getDate() < b.d)) a--; return a; };
async function kycLookup(acc, nid, iban) {   // returns what Nafath + the IBAN-owner service would return: name + birth only
  if (KYC_MODE === 'live') { const e = new Error('adapter'); e.code = 'adapter'; throw e; }   // real Nafath/bank adapters need government/bank onboarding; see README
  let blob = {}; try { blob = JSON.parse(acc.blob || '{}'); } catch {}
  const name = str(blob.name, 80), birth = blob.birth && typeof blob.birth === 'object' ? { y: +blob.birth.y, m: +blob.birth.m, d: +blob.birth.d } : null;
  return { nafathNid: nid.endsWith('0') ? '0000000000' : nid, nafathName: name, birth, ibanOwner: iban.endsWith('0000') ? 'محمد الاختبار' : name };
}
const SEC = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(self), microphone=(self), geolocation=(self)',
};
function ice() {
  const l = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) l.push({ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
  return l;
}
function appVer() { try { const st = fs.statSync(APP); return crypto.createHash('sha1').update(st.size + ':' + st.mtimeMs).digest('hex').slice(0, 10); } catch { return '0'; } }
function page() {
  let h = fs.readFileSync(APP, 'utf8');
  const inj = '<script>window.DOC_SERVER=1;window.DOC_VER="' + appVer() + '";window.DOC_ICE=' + JSON.stringify(ice()).replace(/</g, '\\u003c') + ';</script>';
  return h.includes('<head>') ? h.replace('<head>', '<head>' + inj) : inj + h;
}

const STATIC = {};
for (const [f, t] of Object.entries({ 'favicon.ico': 'image/x-icon', 'favicon-16.png': 'image/png', 'favicon-32.png': 'image/png', 'favicon-48.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon-1024.png': 'image/png', 'icon.svg': 'image/svg+xml', 'icon-maskable.svg': 'image/svg+xml', 'logo.svg': 'image/svg+xml', 'logo-source.svg': 'image/svg+xml', 'logo-dark.svg': 'image/svg+xml', 'logo.png': 'image/png', 'watermark.svg': 'image/svg+xml', 'watermark.png': 'image/png', 'manifest.webmanifest': 'application/manifest+json' })) STATIC['/' + f] = t;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    for (const k in SEC) res.setHeader(k, SEC[k]);
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page());
    }
    if (req.method === 'GET' && STATIC[u.pathname]) {          // logo / icon files (fixed whitelist, nothing else is served)
      try { const f = fs.readFileSync(path.join(__dirname, 'public', u.pathname.slice(1)));
        res.writeHead(200, { 'content-type': STATIC[u.pathname], 'cache-control': 'public, max-age=3600' }); return res.end(f); }
      catch { res.writeHead(404); return res.end(); }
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
      if (++c.n > 400) return json(res, 429, { error: 'slow-down' });
      const raw = await body(req);
      let m; try { m = JSON.parse(raw); } catch { return json(res, 400, { error: 'json' }); }
      if (!m || typeof m !== 'object' || typeof m.t !== 'string' || m.t.length > 24) return json(res, 400, { error: 'msg' });
      if (m.t === 'adm' || m.t === 'gact' || m.t === 'gcam') {   // authority claims are re-stamped here from the verified session, never taken from the client
        const who = authOf(req); delete m.va; delete m.vs; delete m.vby;
        if (who) { m.vby = who.handle.toLowerCase(); m.vs = (who.admin || who.mod) ? 1 : 0; m.va = who.admin ? 1 : 0; }
      }
      if (m.t === 'thumb' && (typeof m.img !== 'string' || m.img.length > 40000 || !m.img.startsWith('data:image/jpeg;base64,'))) { res.writeHead(204); return res.end(); }   // live preview frames: small JPEG only
      if (m.t === 'gift' && m.an) {   // anonymous support: the real identity is kept for admins only (audit log), never relayed to the host
        const who = authOf(req); m.h = ''; delete m.vby;
        auditLog({ a: 'anon-support', by: who ? who.handle : '(unauthenticated)', sid: str(m.sid, 40), usd: +m.usd || 0 });
      }
      if (m.t === 'srv-id') {
        { const hh = str(m.h, 16).toLowerCase(), owner = Object.values(accts).find(x => x.handle.toLowerCase() === hh), who = authOf(req);
          // a handle that belongs to a server account can only be claimed by that account (or the admin acting as the alias @A)
          if (owner && !(who && (who === owner || (hh === 'a' && who.admin)))) { res.writeHead(204); return res.end(); }
          c.h = hh; }
        if (pend[c.h]) { try { send(c.res, JSON.stringify(pend[c.h])); } catch {} }
        if (mail[c.h] && mail[c.h].length) { const q = mail[c.h]; delete mail[c.h]; saveMail(); const cut = Date.now() - 30 * 864e5; for (const it of q) if (it.t > cut) { try { send(c.res, it.raw); } catch {} } }
        res.writeHead(204); return res.end();
      }
      if (m.t === 'acctdir') {                // staff → account owner: the sender must hold a valid server session of an admin/mod account
        const who = authOf(req);
        if (!who || !(who.admin || who.mod)) return json(res, 403, { error: 'forbidden' });
        const to = str(m.h, 16).toLowerCase(), p = m.patch && typeof m.patch === 'object' ? m.patch : {}, np = {};
        if (!to) return json(res, 400, { error: 'h' });
        const tgt = Object.values(accts).find(x => x.handle.toLowerCase() === to);
        if (tgt && (tgt.admin || tgt === who)) return json(res, 403, { error: 'protected' });
        if (tgt && tgt.mod && !who.admin) return json(res, 403, { error: 'protected' });
        if (!who.admin && (('role' in p) || p.premiumPaid || p.newHandle || p.status === 'deleted')) return json(res, 403, { error: 'admin-only' });
        auditLog({ by: who.handle, to, patch: p });
        if (typeof p.status === 'string') np.status = str(p.status, 10);
        if ('sanction' in p) np.sanction = p.sanction && typeof p.sanction === 'object' ? { type: str(p.sanction.type, 8), reason: str(p.sanction.reason, 200), until: num(p.sanction.until), days: num(p.sanction.days) } : null;
        if ('deletedBy' in p) { np.deletedBy = str(p.deletedBy, 10); np.deletedAt = num(p.deletedAt); }
        if (p.verify && typeof p.verify === 'object') np.verify = { s: str(p.verify.s, 10), free: !!p.verify.free };
        if ('role' in p) { np.role = str(p.role, 6); np.perms = p.perms && typeof p.perms === 'object' ? { approveAccounts: !!p.perms.approveAccounts, reports: !!p.perms.reports } : null; }
        if (typeof p.newHandle === 'string' && /^[A-Za-z0-9\u0621-\u064A]{1,16}$/.test(p.newHandle)) np.newHandle = p.newHandle;
        if (p.premiumPaid) np.premiumPaid = true;
        if (tgt && 'role' in np) { tgt.mod = np.role === 'mod'; persistAcc(); }
        const prev = pend[to] || { patch: {} };
        const d = { t: 'acctdir', h: to, id: str(m.id, 30), by: who.handle, patch: { ...prev.patch, ...np } };
        pend[to] = d; persistPend();
        const acc = Object.values(accts).find(x => x.handle.toLowerCase() === to);        // keep the server copy of the account in step
        if (acc) { try { const bl = JSON.parse(acc.blob || '{}'); applyPatchSrv(bl, np); acc.blob = JSON.stringify(bl); if (np.newHandle && !Object.values(accts).some(x => x !== acc && x.handle.toLowerCase() === np.newHandle.toLowerCase())) acc.handle = np.newHandle; persistAcc(); } catch {} }
        const raw2 = JSON.stringify(d);
        for (const [k, cl] of clients) if (cl.h && cl.h === to) { try { send(cl.res, raw2); } catch { clients.delete(k); } }
        res.writeHead(204); return res.end();
      }
      if (m.t === 'acctack') {
        const to = str(m.h, 16).toLowerCase();
        if (pend[to] && pend[to].id === str(m.id, 30)) { delete pend[to]; persistPend(); }
        res.writeHead(204); return res.end();
      }
      if (m.t === 'dm' || m.t === 'dmreq' || m.t === 'dmacc' || m.t === 'sgift' || m.t === 'visit') {          // private: only to the addressee (stored when offline)
        const to = str(m.to, 16).toLowerCase(), raw2 = JSON.stringify(m); let got = 0;
        for (const [k, cl] of clients) if (k !== cid && cl.h && cl.h === to) { try { send(cl.res, raw2); got++; } catch { clients.delete(k); } }
        if (!got && to && raw2.length < 6000) { const q = (mail[to] = mail[to] || []); q.push({ t: Date.now(), raw: raw2 }); if (q.length > 120) q.splice(0, q.length - 120); saveMail(); }
        res.writeHead(204); return res.end();
      }
      broadcast(JSON.stringify(m), cid);
      res.writeHead(204); return res.end();
    }
    if (req.method === 'GET' && u.pathname === '/api/ver') return json(res, 200, { v: appVer() });
    if (req.method === 'GET' && u.pathname === '/api/dir') {
      return json(res, 200, { list: Object.values(dir).map(r => ({ ...r.pub })), deleted: Object.values(tomb) });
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
      if (tomb[p.id]) { delete tomb[p.id]; persistTomb(); }
      broadcast(JSON.stringify({ t: 'dirchg' }), null);
      return json(res, 200, { ok: true });
    }
    if (u.pathname.startsWith('/api/auth/') && req.method === 'POST') {
      const ip = str(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), 60);
      let b; try { b = JSON.parse(await body(req, 3_000_000)); } catch { return json(res, 400, { error: 'json' }); }
      b = b || {};
      const find = (idv) => { const k = str(idv, 120).toLowerCase(); return Object.values(accts).find(x => x.handle.toLowerCase() === k || x.email === k); };
      const newTok = acc => { const tok = crypto.randomBytes(24).toString('hex'), h = sha(tok); const solo = !acc.admin && !acc.mod && String(acc.handle).toLowerCase() !== 'a' && Object.values(codes).includes(acc.id);   // trial account: one device at a time
        acc.toks = solo ? [h] : [...(acc.toks || []).slice(-7), h]; if (solo && (acc.sess || []).length) auditLog({ by: acc.handle, ev: 'trial-single-device', n: acc.sess.length }); acc.sess = [...(acc.sess || []).filter(x => acc.toks.includes(x.h)), { h, ua: uaLabel(req), t: Date.now(), last: Date.now() }]; return tok; };
      const blobOf = acc => { let bl = {}; try { bl = JSON.parse(acc.blob || '{}'); } catch {} const pd = pend[acc.handle.toLowerCase()]; if (pd) applyPatchSrv(bl, pd.patch); return bl; };
      if (u.pathname === '/api/auth/register') {
        if (!throttle('reg:' + ip, 80)) return json(res, 429, { error: 'slow' });
        const id = str(b.id, 40), handle = str(b.handle, 16), email = str(b.email, 120).toLowerCase(), phone = cleanPhone(b.phone), pw = str(b.pw, 200);
        if (!id || !/^[A-Za-z0-9\u0621-\u064A]{1,16}$/.test(handle) || !mailOk(email) || phone.length < 6 || pw.length < 6) return json(res, 400, { error: 'fields' });
        const cur = accts[id];
        if (cur) {                                    // already known: only the owner (right password) may overwrite it
          if (!throttle('pw:' + id)) return json(res, 429, { error: 'slow' });
          if ((await scryptP(pw, cur.salt)) !== cur.hash) return json(res, 401, { error: 'bad' });
          const ec0 = effCode(id, b.tc); claimAdmin(cur, ec0.code); await applySeed(cur); const tok = newTok(cur); persistAcc(); return json(res, 200, { ok: true, token: tok, admin: !!cur.admin, codeOk: ec0.ok });
        }
        const all = Object.values(accts);
        if (all.some(x => x.handle.toLowerCase() === handle.toLowerCase())) return json(res, 409, { error: 'handle' });
        if (all.some(x => x.email === email)) return json(res, 409, { error: 'email' });
        if (all.some(x => x.phone === phone)) return json(res, 409, { error: 'phone' });
        const salt = crypto.randomBytes(16).toString('hex'), acc = { id, handle, email, phone, salt, hash: await scryptP(pw, salt), toks: [], blob: JSON.stringify(b.acct && typeof b.acct === 'object' ? b.acct : {}), t: Date.now() };
        const ec1 = effCode(id, b.tc); claimAdmin(acc, ec1.code); await applySeed(acc); const tok = newTok(acc); accts[id] = acc; persistAcc();
        return json(res, 200, { ok: true, token: tok, admin: !!acc.admin, codeOk: ec1.ok });
      }
      if (u.pathname === '/api/auth/login') {
        const acc = find(b.id), pw = str(b.pw, 200);
        if (!throttle('lg:' + ip, 150) || !throttle('lg:' + str(b.id, 60).toLowerCase())) return json(res, 429, { error: 'slow' });
        if (!acc) return json(res, 404, { error: 'nouser' });
        if ((await scryptP(pw, acc.salt)) !== acc.hash) return json(res, 401, { error: 'bad' });
        const tok = newTok(acc); persistAcc();
        { const bl = blobOf(acc); if (acc.admin) bl.role = 'admin'; else if (acc.mod) bl.role = 'mod'; else if (bl.role) delete bl.role; return json(res, 200, { ok: true, token: tok, id: acc.id, acct: bl, admin: !!acc.admin, must: !!acc.must, seed: !!acc.seed }); }
      }
      if (u.pathname === '/api/auth/sync') {
        const acc = accts[str(b.id, 40)], tok = str(req.headers['x-auth'], 80);
        if (!acc || !tok || !(acc.toks || []).includes(sha(tok))) return json(res, 401, { error: 'auth' });
        if (!b.acct || typeof b.acct !== 'object') return json(res, 400, { error: 'acct' });
        const a = b.acct, all = Object.values(accts).filter(x => x !== acc);
        if (typeof a.handle === 'string' && /^[A-Za-z0-9\u0621-\u064A]{1,16}$/.test(a.handle) && !all.some(x => x.handle.toLowerCase() === a.handle.toLowerCase())) acc.handle = a.handle;
        const em = str(a.email, 120).toLowerCase(); if (mailOk(em) && !all.some(x => x.email === em)) acc.email = em;
        const ph = cleanPhone(a.phone); if (ph.length >= 6 && !all.some(x => x.phone === ph)) acc.phone = ph;
        const bl = { ...a }; if (acc.admin) bl.role = 'admin'; else if (acc.mod) bl.role = 'mod'; else delete bl.role; const pd = pend[acc.handle.toLowerCase()]; if (pd) applyPatchSrv(bl, pd.patch);   // never let a stale device undo a pending admin action
        acc.blob = JSON.stringify(bl); persistAcc();
        return json(res, 200, { ok: true });
      }
      if (u.pathname === '/api/auth/pwreq') {              // user (after 3 failed tries) asks the admins for a new password
        if (!throttle('pwr:' + ip, 30)) return json(res, 429, { error: 'slow' });
        const acc = find(b.id);
        if (acc && !acc.admin) { pwreq[acc.handle.toLowerCase()] = { handle: acc.handle, name: str((() => { try { return JSON.parse(acc.blob || '{}').name; } catch { return ''; } })(), 60) || acc.handle, t: Date.now() }; savePwr(); }
        return json(res, 200, { ok: true });              // same answer whether or not the account exists
      }
      if (u.pathname === '/api/auth/pwreqs') {
        const who = authOf(req); if (!who || !who.admin) return json(res, 403, { error: 'forbidden' });
        return json(res, 200, { ok: true, list: Object.values(pwreq).sort((a, b2) => a.t - b2.t) });
      }
      if (u.pathname === '/api/auth/pwissue') {
        const who = authOf(req); if (!who || !who.admin) return json(res, 403, { error: 'forbidden' });
        const h = str(b.handle, 16).toLowerCase(), tmp = str(b.temp, 200), acc = Object.values(accts).find(x => x.handle.toLowerCase() === h);
        if (!acc || acc.admin || tmp.length < 6) return json(res, 400, { error: 'bad' });
        acc.salt = crypto.randomBytes(16).toString('hex'); acc.hash = await scryptP(tmp, acc.salt); acc.must = true; acc.toks = []; acc.sess = []; persistAcc();
        delete pwreq[h]; savePwr(); auditLog({ by: who.handle, act: 'pwissue', target: acc.handle });
        return json(res, 200, { ok: true });
      }
      if (u.pathname === '/api/auth/codegrant') {          // admin hands a test code (e.g. T01/T35) to another account, as a plain user
        const who = authOf(req); if (!who || !who.admin) return json(res, 403, { error: 'forbidden' });
        const c = TCODE(b.code), h = str(b.handle, 16).toLowerCase(), acc = Object.values(accts).find(x => x.handle.toLowerCase() === h);
        if (!c || !acc || acc.admin) return json(res, 400, { error: 'bad' });
        codes[c] = acc.id; saveCodes(); auditLog({ by: who.handle, act: 'codegrant', code: c, target: acc.handle });
        return json(res, 200, { ok: true });
      }
      if (u.pathname === '/api/auth/aliascheck') {          // admin proves the alias password before switching to @A
        const who = authOf(req); if (!who || !who.admin) return json(res, 403, { error: 'forbidden' });
        if (!throttle('al:' + who.id, 10)) return json(res, 429, { error: 'slow' });
        await ensureAliasPw(); if (!aliasPw) return json(res, 200, { ok: true, unset: true });
        if ((await scryptP(str(b.pw, 200), aliasPw.salt)) !== aliasPw.hash) return json(res, 401, { error: 'bad' });
        return json(res, 200, { ok: true, seed: !!aliasPw.seed });
      }
      if (u.pathname === '/api/auth/aliaspw') {              // rotate the alias password
        const who = authOf(req); if (!who || !who.admin) return json(res, 403, { error: 'forbidden' });
        const np = str(b.pw, 200); if (np.length < 8) return json(res, 400, { error: 'short' });
        if (aliasPw && (await scryptP(str(b.old, 200), aliasPw.salt)) !== aliasPw.hash) return json(res, 401, { error: 'bad' });
        const salt = crypto.randomBytes(16).toString('hex'); aliasPw = { salt, hash: await scryptP(np, salt), seedv: aliasPw ? aliasPw.seedv : '', seed: false }; saveJson(SEED_FILE, aliasPw); auditLog({ by: who.handle, act: 'alias-pw-change' });
        return json(res, 200, { ok: true });
      }
      if (u.pathname === '/api/auth/pw') {
        const acc = accts[str(b.id, 40)], tok = str(req.headers['x-auth'], 80);
        if (!acc || !tok || !(acc.toks || []).includes(sha(tok))) return json(res, 401, { error: 'auth' });
        if ((await scryptP(str(b.old, 200), acc.salt)) !== acc.hash) return json(res, 401, { error: 'bad' });
        const np = str(b.pw, 200); if (np.length < 6) return json(res, 400, { error: 'short' });
        acc.salt = crypto.randomBytes(16).toString('hex'); acc.hash = await scryptP(np, acc.salt); acc.must = false; acc.seed = false; acc.toks = [sha(tok)]; acc.sess = (acc.sess || []).filter(x => x.h === sha(tok)); persistAcc();
        return json(res, 200, { ok: true });
      }

      if (u.pathname === '/api/auth/kycstatus' || u.pathname === '/api/auth/nafath') {
        const acc = authOf(req); if (!acc) return json(res, 401, { error: 'auth' });
        const k = acc.kyc || {};
        if (u.pathname === '/api/auth/kycstatus') return json(res, 200, { ok: true, mode: KYC_MODE, verified: !!k.ok, minor: !!k.minor, at: k.at || 0 });
        if (req.method !== 'POST') return json(res, 405, { error: 'method' });
        const fail = (code, reason) => { auditLog({ by: acc.handle, ev: 'kyc-fail', code }); return json(res, 200, { ok: false, code, reason }); };
        if (KYC_MODE === 'off') return fail('off', 'التوثيق غير مفعّل حالياً');
        if (k.minor) return fail('minor', 'رُفض التوثيق: صاحب الهوية أقل من 18 سنة، ويُمنع استلام الأموال.');
        if (k.ok) return json(res, 200, { ok: true, already: true, mode: KYC_MODE });
        if (!throttle('kyc:' + acc.handle, 5)) return fail('rate', 'محاولات كثيرة. حاول بعد قليل.');
        const iban = str(b.iban, 40).replace(/\s/g, '').toUpperCase(), nid = str(b.nid, 20).replace(/\s/g, '');
        if (!ibanOk(iban)) return fail('bad-iban', 'رقم الآيبان غير صحيح (SA + 22 رقماً).');
        if (!nidOk(nid)) return fail('bad-id', 'رقم الهوية غير صحيح.');
        let r; try { r = await kycLookup(acc, nid, iban); } catch (e) { return fail('adapter', 'خدمة نفاذ الحقيقية غير موصولة بعد في هذا الخادم.'); }
        if (r.nafathNid !== nid) return fail('id-mismatch', 'رقم الهوية المدخل لا يطابق هوية نفاذ.');
        if (!nameMatch(r.nafathName, r.ibanOwner)) return fail('name-mismatch', 'اسم صاحب الآيبان لا يطابق الاسم في نفاذ. أوقفنا التوثيق.');
        const age = ageOf(r.birth);
        if (age == null) return fail('no-birth', 'تعذّر التحقق من تاريخ الميلاد في نفاذ.');
        if (age < 18) { acc.kyc = { ok: false, minor: true, at: Date.now(), mode: KYC_MODE }; persistAcc(); auditLog({ by: acc.handle, ev: 'kyc-minor' }); return json(res, 200, { ok: false, code: 'minor', reason: 'رُفض التوثيق: صاحب الهوية أقل من 18 سنة، ويُمنع استلام الأموال.' }); }
        acc.kyc = { ok: true, adult: true, at: Date.now(), mode: KYC_MODE, idh: sha(nid + ':' + acc.id), ib: iban.slice(-4) }; persistAcc();
        auditLog({ by: acc.handle, ev: 'kyc-ok', mode: KYC_MODE });
        return json(res, 200, { ok: true, mode: KYC_MODE });
      }
      if (['/api/auth/sessions', '/api/auth/logout-others', '/api/auth/logout', '/api/auth/ping'].includes(u.pathname)) {
        const acc = authOf(req); if (!acc) return json(res, 401, { error: 'auth' });
        const cur = sha(str(req.headers['x-auth'], 80));
        if (u.pathname === '/api/auth/ping') return json(res, 200, { ok: true });
        if (u.pathname === '/api/auth/logout') { acc.toks = (acc.toks || []).filter(x => x !== cur); acc.sess = (acc.sess || []).filter(x => x.h !== cur); persistAcc(); auditLog({ by: acc.handle, ev: 'logout' }); return json(res, 200, { ok: true }); }
        if (u.pathname === '/api/auth/logout-others') { const n = (acc.toks || []).length - 1; acc.toks = [cur]; acc.sess = (acc.sess || []).filter(x => x.h === cur); persistAcc(); auditLog({ by: acc.handle, ev: 'logout-others', n }); return json(res, 200, { ok: true, closed: Math.max(0, n) }); }
        return json(res, 200, { ok: true, sessions: (acc.sess || []).map(x => ({ id: x.h.slice(0, 10), ua: x.ua, t: x.t, last: x.last, current: x.h === cur })).sort((a, b) => b.last - a.last) });
      }
      return json(res, 404, { error: 'not-found' });
    }
    if (req.method === 'POST' && u.pathname === '/api/dir/del') {
      const tok = str(req.headers['x-tok'], 80);
      if (tok.length < 16) return json(res, 401, { error: 'tok' });
      let b; try { b = JSON.parse(await body(req)); } catch { return json(res, 400, { error: 'json' }); }
      const id = str(b && b.id, 40), cur = dir[id];
      if (!cur) return json(res, 200, { ok: true });
      if (cur.th !== sha(tok)) return json(res, 403, { error: 'owner' });
      tomb[id] = { id, handle: cur.pub.handle, name: cur.pub.name, color: cur.pub.color, t: Date.now(), by: str(b.by, 8) === 'admin' ? 'admin' : 'self' }; persistTomb();
      delete dir[id]; persist();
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
(async () => { try { for (const a of Object.values(accts)) await applySeed(a); await ensureAliasPw(); } catch (e) { console.error('seed', e.message); } })();
process.on('SIGTERM', () => { try { fs.writeFileSync(DIR_FILE, JSON.stringify(dir)); fs.writeFileSync(ACC_FILE, JSON.stringify(accts)); fs.writeFileSync(PEND_FILE, JSON.stringify(pend)); fs.writeFileSync(TOMB_FILE, JSON.stringify(tomb)); } catch {} process.exit(0); });
