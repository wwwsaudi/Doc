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

/* ---------- profile photos + posts (photos/videos) stored on the server so other accounts can see them ---------- */
const MEDIA_DIR = path.join(DATA, 'media'), AV_DIR = path.join(DATA, 'av'), POSTS_FILE = path.join(DATA, 'posts.json');
try { fs.mkdirSync(MEDIA_DIR, { recursive: true }); fs.mkdirSync(AV_DIR, { recursive: true }); } catch {}
let postsIdx = {}; try { postsIdx = JSON.parse(fs.readFileSync(POSTS_FILE, 'utf8')); } catch { postsIdx = {}; }
const savePosts = () => saveJson(POSTS_FILE, postsIdx);
const readBin = (req, lim) => new Promise((ok, no) => { let n = 0; const ch = []; req.on('data', d => { n += d.length; if (n > lim) { no(new Error('big')); req.destroy(); } else ch.push(d); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', no); });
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
    tc: str(b.tc, 8), isAlias: b.isAlias === true,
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
  if (p.warn) x.warnings = [...(x.warnings || []), p.warn];
  if (p.unwarn) x.warnings = [];
  if ('idv' in p) x.idv = !!p.idv;
  if ('partner' in p) x.partner = !!p.partner;
  if (p.refund) { x.refunds = (x.refunds || 0) + 1; x.tierReset = Date.now(); if (x.refunds >= 2) x.supBlocked = true; }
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

/* ---------- r39: presence log, stream counters, web push ---------- */
const TZ_OFF = 3 * 3600e3;                                   // Saudi Arabia = UTC+3, no DST
const PRES_FILE = path.join(DATA, 'presence.json');
const wnow = {};                                              // accountId -> { h, sid, vis, t }
let pres = { s: [], v: [] };                                 // s: sessions, v: who opened the log and when
try { pres = JSON.parse(fs.readFileSync(PRES_FILE, 'utf8')); } catch {}
if (!pres || !Array.isArray(pres.s)) pres = { s: [], v: [] };
if (!Array.isArray(pres.v)) pres.v = [];
let presT = null; const savePres = () => { clearTimeout(presT); presT = setTimeout(() => saveJson(PRES_FILE, pres), 800); };
const PMODE = () => (process.env.DOC_MODE === 'launch' ? 'launch' : 'trial');
const isStaffRole = a => !!a && (a.admin === true || a.alias === true);   // decided by the role flag stored on the server account, never by a fixed handle
const HB_GAP = +process.env.DOC_HB_GAP || 75e3, presOpen = new Map();
for (const x of pres.s) if (!x.c) presOpen.set(x.a + '|' + x.d, x);
function presSweep(now) { let ch = 0; for (const [k, x] of presOpen) if (now - x.l > HB_GAP) { x.c = 1; x.e = x.l; presOpen.delete(k); ch = 1; } if (ch) savePres(); }
setInterval(() => presSweep(Date.now()), Math.min(15000, Math.max(500, HB_GAP / 3)));
function presAdd(acc, dev, s, l, extra) { const x = { i: crypto.randomBytes(5).toString('hex'), a: acc.id, h: acc.handle, d: dev, s, l, e: 0, c: 0, m: PMODE(), ...extra }; pres.s.push(x); if (pres.s.length > 300000) pres.s.splice(0, pres.s.length - 300000); return x; }
function presOp(acc, b, now) {
  const dev = str(b.dev, 24) || 'x', key = acc.id + '|' + dev; presSweep(now);
  const cur = presOpen.get(key);
  if (b.op === 'open') {
    if (cur) { cur.c = 1; cur.e = Math.min(now, cur.l); presOpen.delete(key); }
    const x = presAdd(acc, dev, now, now); presOpen.set(key, x); savePres(); return { ok: true, now };
  }
  if (b.op === 'hb') {
    if (cur && now - cur.l <= HB_GAP) cur.l = now; else { if (cur) { cur.c = 1; cur.e = cur.l; } const x = presAdd(acc, dev, now, now); presOpen.set(key, x); }
    savePres(); return { ok: true, now };
  }
  if (b.op === 'close') { if (cur) { cur.c = 1; cur.l = now; cur.e = now; presOpen.delete(key); savePres(); } return { ok: true, now }; }
  if (b.op === 'batch') {          // offline stretches reported later: clamped to server time, bounded, de-duplicated
    let n = 0;
    for (const g of (Array.isArray(b.segs) ? b.segs : []).slice(0, 20)) {
      let s = num(g && g.s), e = num(g && g.e); if (!s || !e) continue;
      e = Math.min(e, now); s = Math.min(s, e);
      if (e - s < 1000 || e - s > 12 * 3600e3 || now - s > 14 * 864e5) continue;
      if (pres.s.some(x => x.a === acc.id && x.d === dev && Math.abs(x.s - s) < 2000)) continue;
      presAdd(acc, dev, s, e, { e, c: 1, o: 1 }); n++;
    }
    if (n) savePres(); return { ok: true, n, now };
  }
  return null;
}
const dayKey = t => new Date(t + TZ_OFF).toISOString().slice(0, 10);
const dayStart = t => Math.floor((t + TZ_OFF) / 864e5) * 864e5 - TZ_OFF;
function unionMs(list, from, to) {        // total time covered by the intervals (overlaps counted once), clipped to [from, to]
  const iv = list.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  let tot = 0, cs = null, ce = null; for (const [a, b] of iv) { if (cs === null) { cs = a; ce = b; } else if (a <= ce) ce = Math.max(ce, b); else { tot += ce - cs; cs = a; ce = b; } } if (cs !== null) tot += ce - cs; return tot;
}
function presReport(target, from, to, now) {
  presSweep(now);
  const mine = pres.s.filter(x => x.a === target.id), iv = mine.map(x => [x.s, x.c ? (x.e || x.l) : x.l]);
  const days = {}; for (const [a, b] of iv) for (let d = dayStart(a); d < b; d += 864e5) days[dayKey(d + 1)] = days[dayKey(d + 1)] || [];
  const dayList = Object.keys(days).sort().reverse().map(k => { const st = Date.parse(k + 'T00:00:00Z') - TZ_OFF; return { d: k, ms: unionMs(iv, st, st + 864e5), n: mine.filter(x => x.s < st + 864e5 && (x.c ? (x.e || x.l) : x.l) > st).length }; });
  const wk = dayStart(now) - ((new Date(now + TZ_OFF).getUTCDay()) * 864e5);      // week starts Sunday
  const open = mine.filter(x => !x.c).sort((a, b) => b.l - a.l)[0], last = mine.reduce((m, x) => Math.max(m, x.l || 0), 0);
  const rows = mine.filter(x => x.s <= to && (x.c ? (x.e || x.l) : x.l) >= from).sort((a, b) => b.s - a.s).slice(0, 400).map(x => ({ i: x.i, s: x.s, e: x.c ? (x.e || x.l) : 0, l: x.l, ms: Math.max(0, (x.c ? (x.e || x.l) : x.l) - x.s), m: x.m, o: x.o ? 1 : 0, d: x.d.slice(0, 6) }));
  return { h: target.handle, now, online: !!(open && now - open.l <= HB_GAP), last, mode: PMODE(),
    totals: { today: unionMs(iv, dayStart(now), now), week: unionMs(iv, wk, now), all: unionMs(iv, 0, now), range: unionMs(iv, from, to) },
    days: dayList.slice(0, 120), sessions: rows, views: pres.v.filter(v => v.tg === target.id).slice(-10).reverse().map(v => ({ by: v.by, t: v.t })) };
}

const CFG_FILE = path.join(DATA, 'cfg.json'); let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) || {}; } catch {}
let botsOff = cfg.botsOff === true;                                 // admin switch: stop all simulated (bot) activity for everyone
const saveCfg = () => { try { fs.writeFileSync(CFG_FILE, JSON.stringify({ botsOff })); } catch {} };
if (!cfg.mk) { cfg.mk = crypto.randomBytes(16).toString('hex'); saveCfg(); }
const mkTok = id => crypto.createHmac('sha256', cfg.mk).update(String(id)).digest('hex').slice(0, 20);
const dirByHandle = h => Object.values(dir).find(r => r.pub.handle.toLowerCase() === h);
const BC_FILE = path.join(DATA, 'bcount.json'); let bcnt = {}; try { bcnt = JSON.parse(fs.readFileSync(BC_FILE, 'utf8')) || {}; } catch {}
const BC_MS = (+process.env.DOC_BC_MS || 15 * 60e3);               // a stream counts once its host has been connected for this long (default 15 min, server clock)
const SX = new Map(), sxHost = new Map();                     // per-stream counters: new adds, waiting cast requests
const sxSnap = (sid, st, extra) => JSON.stringify({ t: 'sxc', sid, adds: st.adds.size, q: st.q.length, ...(st.host ? { bn: bcnt[st.host] || 0 } : {}), ...extra });
setInterval(() => { const cut = Date.now() - 12 * 3600e3; for (const [sid, st] of SX) if (st.t < cut) { SX.delete(sid); if (sxHost.get(st.host) === sid) sxHost.delete(st.host); } }, 600000);
function sxOp(m, h) {
  const op = str(m.op, 8), sid = str(m.sid, 40);
  if (op === 'start' && sid && h) { const ex = SX.get(sid); if (ex && ex.host === h) { broadcast(sxSnap(sid, ex), null); return; } const old = sxHost.get(h); if (old && old !== sid) SX.delete(old); const st = { host: h, adds: new Set(), pre: new Set(), q: [], t: Date.now(), last: Date.now(), live: 0, counted: false }; SX.set(sid, st); sxHost.set(h, sid); broadcast(sxSnap(sid, st), null); return; }
  if (op === 'end') { const st = SX.get(sid); if (st && st.host === h) { broadcast(sxSnap(sid, { adds: new Set(), q: [] }, { end: 1 }), null); SX.delete(sid); if (sxHost.get(h) === sid) sxHost.delete(h); } return; }
  if (op === 'view') { const st = SX.get(sid); if (st && h && m.pre && !st.adds.has(h) && st.pre.size < 200000) st.pre.add(h); return; }
  if (op === 'follow') {
    const to = str(m.to, 16).toLowerCase(), s2 = sxHost.get(to), st = s2 && SX.get(s2); if (!st || !h || h === to) return;
    const before = st.adds.size;
    if (m.on) { if (!st.pre.has(h) && st.adds.size < 200000) st.adds.add(h); } else if (st.adds.has(h)) st.adds.delete(h); else st.pre.add(h);
    if (st.adds.size !== before) broadcast(sxSnap(s2, st), null); return;
  }
  if (op === 'qset') { const st = SX.get(sid); if (!st || st.host !== h) return; const seen = new Set(); st.q = (Array.isArray(m.list) ? m.list : []).slice(0, 60).map(x => ({ h: str(x && x.h, 20).toLowerCase(), n: str(x && x.n, 40) })).filter(x => x.h && !seen.has(x.h) && seen.add(x.h)); broadcast(sxSnap(sid, st), null); }
}

setInterval(() => {                                               // completed-stream counter: counted once per stream, on the server clock, only while the host stays connected
  const now = Date.now(); let ch = false;
  for (const [sid, st] of SX) {
    const dt = Math.min(now - (st.last || now), 15000); st.last = now;
    if (st.counted || !st.host) continue;
    if ([...clients.values()].some(cl => cl.h === st.host)) st.live += dt;
    if (st.live >= BC_MS) { st.counted = true; bcnt[st.host] = (bcnt[st.host] || 0) + 1; ch = true; broadcast(JSON.stringify({ t: 'bcn', h: st.host, n: bcnt[st.host] }), null); broadcast(sxSnap(sid, st), null); }
  }
  if (ch) { try { fs.writeFileSync(BC_FILE, JSON.stringify(bcnt)); } catch {} }
}, 5000);

const VAPID_FILE = path.join(DATA, 'vapid.json'); let vapid = null;
try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch {}
if (!vapid) { const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), jw = kp.publicKey.export({ format: 'jwk' }); vapid = { priv: kp.privateKey.export({ format: 'pem', type: 'pkcs8' }), pub: Buffer.concat([Buffer.from([4]), Buffer.from(jw.x, 'base64url'), Buffer.from(jw.y, 'base64url')]).toString('base64url') }; try { fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid), { mode: 0o600 }); } catch {} }
const b64u = b => Buffer.from(b).toString('base64url');
function vapidAuth(endpoint) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), p = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'https://doc-0owy.onrender.com' }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key: crypto.createPrivateKey(vapid.priv), dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + h + '.' + p + '.' + b64u(sig) + ', k=' + vapid.pub;
}
function encryptPush(sub, payload) {                                        // RFC 8291 (aes128gcm)
  const ua = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url'), ec = crypto.createECDH('prime256v1'); ec.generateKeys();
  const asPub = ec.getPublicKey(), ikm = Buffer.from(crypto.hkdfSync('sha256', ec.computeSecret(ua), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32)), salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const ci = crypto.createCipheriv('aes-128-gcm', cek, nonce), ct = Buffer.concat([ci.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), ci.final(), ci.getAuthTag()]);
  const hd = Buffer.alloc(21); salt.copy(hd, 0); hd.writeUInt32BE(4096, 16); hd[20] = 65; return Buffer.concat([hd, asPub, ct]);
}
async function notifyPush(acc, msg) {
  const subs = acc.push || [], payload = JSON.stringify({ ...msg, badge: acc.unread || 0 });
  for (const sub of subs.slice()) {
    try {
      const r = await fetch(sub.endpoint, { method: 'POST', headers: { 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high', authorization: vapidAuth(sub.endpoint) }, body: encryptPush(sub, payload), signal: AbortSignal.timeout(10000) });
      if (r.status === 404 || r.status === 410) { acc.push = (acc.push || []).filter(x => x.endpoint !== sub.endpoint); persistAcc(); }
    } catch {}
  }
}
const PUSH_TXT = { dm: ['✉', 'رسالة جديدة'], dmreq: ['✉', 'طلب مراسلة'], dmacc: ['✉', 'تم قبول طلب المراسلة'], sgift: ['🎁', 'وصلتك هدية'], visit: ['👤', 'زيارة لملفك'], follow: ['➕', 'متابع جديد'] };
function pushUnread(acc, m) {              // recipient has no open app: count it on the server, keep it for the in-app list, push it
  const tx = PUSH_TXT[m.t]; if (!tx) return;
  if (m.t === 'visit' && m.anon) return;                                   // an anonymous visit shows nothing (same rule as in the app)
  const who = m.t === 'visit' ? { h: str(m.by, 16), n: str(m.name, 30) } : m.t === 'follow' ? { h: str(m.h, 16), n: str(m.n, 30) } : { h: '', n: str(m.fromName, 30) };
  acc.unread = Math.min(9999, (acc.unread || 0) + 1);
  if (m.t === 'follow' && who.h) { acc.inbox = [...(acc.inbox || []), { id: crypto.randomBytes(6).toString('hex'), t: m.t, h: who.h, n: who.n, time: Date.now() }].slice(-60); }
  persistAcc();
  const body = (who.n ? who.n : '') + (who.h && (m.t === 'visit' || m.t === 'follow') ? ' @' + who.h : '');   // title = the event, body = who (no repeated app name)
  notifyPush(acc, { title: tx[0] + ' ' + tx[1], body: body || tx[1], tag: 'doc-' + m.t + '-' + (who.h || 'x') });
}
const STATIC = {};
for (const [f, t] of Object.entries({ 'favicon.ico': 'image/x-icon', 'favicon-16.png': 'image/png', 'favicon-32.png': 'image/png', 'favicon-48.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon-1024.png': 'image/png', 'icon.svg': 'image/svg+xml', 'icon-maskable.svg': 'image/svg+xml', 'logo.svg': 'image/svg+xml', 'logo-source.svg': 'image/svg+xml', 'logo-dark.svg': 'image/svg+xml', 'logo.png': 'image/png', 'watermark.svg': 'image/svg+xml', 'watermark.png': 'image/png', 'manifest.webmanifest': 'application/manifest+json', 'sw.js': 'text/javascript; charset=utf-8' })) STATIC['/' + f] = t;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    for (const k in SEC) res.setHeader(k, SEC[k]);
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page());
    }
    if (req.method === 'GET' && STATIC[u.pathname]) {          // logo / icon files (fixed whitelist, nothing else is served)
      try { const f = fs.readFileSync(path.join(__dirname, 'public', u.pathname.slice(1)));
        res.writeHead(200, { 'content-type': STATIC[u.pathname], 'cache-control': u.pathname === '/sw.js' ? 'no-cache' : 'public, max-age=3600', ...(u.pathname === '/sw.js' ? { 'service-worker-allowed': '/' } : {}) }); return res.end(f); }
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
      if (m.t === 'kick' || m.t === 'block' || m.t === 'gmute' || m.t === 'gend' || m.t === 'gno' || m.t === 'ncmute' || m.t === 'nmute') {   // immunity: no host/moderator action may target the admin or the alias @A
        const tg = str(m.h, 40).toLowerCase(), who0 = authOf(req);
        const prot = tg === 'a' || Object.values(accts).some(x => x.admin === true && x.handle.toLowerCase() === tg);
        if (prot && !(who0 && who0.admin)) { auditLog({ a: 'immunity-blocked', t: m.t, to: tg, by: who0 ? who0.handle : '(none)' }); res.writeHead(204); return res.end(); }
      }
      if (m.t === 'thumb' && (typeof m.img !== 'string' || m.img.length > 40000 || !m.img.startsWith('data:image/jpeg;base64,'))) { res.writeHead(204); return res.end(); }   // live preview frames: small JPEG only
      if (m.t === 'gift' && m.an) {   // anonymous support: the real identity is kept for admins only (audit log), never relayed to the host
        const who = authOf(req); m.h = ''; delete m.vby;
        auditLog({ a: 'anon-support', by: who ? who.handle : '(unauthenticated)', sid: str(m.sid, 40), usd: +m.usd || 0 });
      }
      if (m.t === 'sxev') {                   // stream counters (new adds / waiting cast requests): identity comes from the verified connection
        const hh = c.h || str(m.h, 16).toLowerCase(); sxOp(m, hh); res.writeHead(204); return res.end();
      }
      if (m.t === 'follow' && m.on && m.to) { const to = str(m.to, 16).toLowerCase(); if (![...clients.values()].some(cl => cl.h === to)) { const ta = Object.values(accts).find(x => x.handle.toLowerCase() === to); if (ta) pushUnread(ta, m); } }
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
        if (p.warn && typeof p.warn === 'object') np.warn = { reason: str(p.warn.reason, 200), time: num(p.warn.time) || Date.now() };
        if (p.unwarn) np.unwarn = true;
        if ('idv' in p || 'partner' in p || p.refund) { if (!who.admin) return json(res, 403, { error: 'admin-only' }); if ('idv' in p) np.idv = !!p.idv; if ('partner' in p) np.partner = !!p.partner; if (p.refund) np.refund = true; }
        if (tgt && 'role' in np) { tgt.mod = np.role === 'mod'; persistAcc(); }
        const prev = pend[to] || { patch: {} };
        const d = { t: 'acctdir', h: to, id: str(m.id, 30), by: who.handle, patch: { ...prev.patch, ...np } };
        pend[to] = d; persistPend();
        const acc = Object.values(accts).find(x => x.handle.toLowerCase() === to);        // keep the server copy of the account in step
        if (acc) { try { const bl = JSON.parse(acc.blob || '{}'); applyPatchSrv(bl, np); acc.blob = JSON.stringify(bl); if (np.newHandle && !Object.values(accts).some(x => x !== acc && x.handle.toLowerCase() === np.newHandle.toLowerCase())) acc.handle = np.newHandle; persistAcc(); } catch {} }
        if ('idv' in np || 'partner' in np) { const dr = Object.values(dir).find(r => r.pub.handle.toLowerCase() === to); if (dr) { if ('idv' in np) dr.pub.idv = np.idv; if ('partner' in np) dr.pub.partner = np.partner; persist(); } broadcast(JSON.stringify({ t: 'dirchg' }), null); }
        if (np.verify) { const dr = Object.values(dir).find(r => r.pub.handle.toLowerCase() === to); if (dr) { dr.pub.verify = { s: np.verify.s }; persist(); } broadcast(JSON.stringify({ t: 'verchg', h: to, v: np.verify.s === 'approved' }), null); broadcast(JSON.stringify({ t: 'dirchg' }), null); }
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
        if (!got && to) { const ta = Object.values(accts).find(x => x.handle.toLowerCase() === to); if (ta) pushUnread(ta, m); }
        if (!got && to && raw2.length < 6000) { const q = (mail[to] = mail[to] || []); q.push({ t: Date.now(), raw: raw2 }); if (q.length > 120) q.splice(0, q.length - 120); saveMail(); }
        res.writeHead(204); return res.end();
      }
      broadcast(JSON.stringify(m), cid);
      res.writeHead(204); return res.end();
    }
    if (req.method === 'GET' && u.pathname === '/api/ver') return json(res, 200, { v: appVer(), bo: botsOff });
    if (req.method === 'GET' && u.pathname === '/api/push/key') return json(res, 200, { key: vapid.pub });
    if (req.method === 'GET' && u.pathname === '/api/bc') { const hh = str(u.searchParams.get('h'), 16).toLowerCase(); return json(res, 200, { n: bcnt[hh] || 0 }); }
    if (req.method === 'GET' && u.pathname === '/api/sx') { const st = SX.get(str(u.searchParams.get('sid'), 40)); return json(res, 200, st ? { adds: st.adds.size, q: st.q.length, bn: bcnt[st.host] || 0 } : { adds: 0, q: 0 }); }
    if (req.method === 'GET' && u.pathname === '/api/av') {
      const r = dirByHandle(str(u.searchParams.get('h'), 16).toLowerCase());
      if (!r || !r.pub.avatar) { res.writeHead(404); return res.end(); }
      try { const b = fs.readFileSync(path.join(AV_DIR, r.pub.id.replace(/[^\w-]/g, '') + '.jpg')); res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=300' }); return res.end(b); } catch { res.writeHead(404); return res.end(); }
    }
    if (req.method === 'POST' && u.pathname === '/api/post/put') {
      const h = str(u.searchParams.get('h'), 16).toLowerCase(), id = str(u.searchParams.get('id'), 40), kind = u.searchParams.get('kind') === 'video' ? 'video' : 'photo';
      const own = dirByHandle(h); if (!own || own.th !== sha(str(req.headers['x-tok'], 80)) || !/^[\w-]{1,40}$/.test(id)) return json(res, 403, { error: 'owner' });
      let buf; try { buf = await readBin(req, 64 * 1024 * 1024); } catch { return json(res, 413, { error: 'big' }); }
      if (!buf.length) return json(res, 400, { error: 'empty' });
      const hid = sha(h + '|' + id).slice(0, 24), mime = str(req.headers['content-type'], 40) || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
      if (!/^(image|video)\//.test(mime)) return json(res, 400, { error: 'type' });
      fs.writeFileSync(path.join(MEDIA_DIR, hid), buf);
      const l = (postsIdx[h] = postsIdx[h] || []), e = { id, hid, kind, mime, title: str(u.searchParams.get('title'), 120), time: num(u.searchParams.get('t')) || Date.now(), vis: str(u.searchParams.get('vis'), 10) || 'public' };
      const i = l.findIndex(x => x.id === id); if (i >= 0) l[i] = e; else l.push(e); savePosts();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/post/del') {
      const h = str(u.searchParams.get('h'), 16).toLowerCase(), id = str(u.searchParams.get('id'), 40);
      const own = dirByHandle(h); if (!own || own.th !== sha(str(req.headers['x-tok'], 80))) return json(res, 403, { error: 'owner' });
      const l = postsIdx[h] || [], e = l.find(x => x.id === id); if (e) { try { fs.unlinkSync(path.join(MEDIA_DIR, e.hid)); } catch {} postsIdx[h] = l.filter(x => x !== e); savePosts(); }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && u.pathname === '/api/posts') {
      const h = str(u.searchParams.get('h'), 16).toLowerCase(), pubr = dirByHandle(h);
      if (!pubr) return json(res, 200, { list: [] });
      const who = authOf(req), mine = who && who.handle.toLowerCase() === h, staff = who && who.admin;
      let ok = !pubr.pub.isPrivate || mine || staff;
      if (!ok && who) { const me2 = dirByHandle(who.handle.toLowerCase()); ok = !!(me2 && (me2.pub.following || []).some(x => String(x).toLowerCase() === h)); }
      if (!ok) return json(res, 200, { list: [], locked: true });
      const list = (postsIdx[h] || []).filter(e => mine || staff || e.vis === 'public').map(e => ({ id: e.id, kind: e.kind, title: e.title, time: e.time, vis: e.vis, u: '/api/media/' + e.hid + '?k=' + mkTok(e.hid) }));
      return json(res, 200, { list, ids: mine ? (postsIdx[h] || []).map(e => e.id) : undefined });
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/media/')) {
      const hid = u.pathname.slice(11).replace(/[^\w-]/g, '');
      if (u.searchParams.get('k') !== mkTok(hid)) { res.writeHead(403); return res.end(); }
      let e = null; for (const l of Object.values(postsIdx)) { e = l.find(x => x.hid === hid); if (e) break; }
      const fp = path.join(MEDIA_DIR, hid); if (!e || !fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
      const st = fs.statSync(fp), rg = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      const hd = { 'content-type': e.mime, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
      if (rg) { let a = rg[1] === '' ? Math.max(0, st.size - +rg[2]) : +rg[1], b = rg[1] !== '' && rg[2] !== '' ? Math.min(+rg[2], st.size - 1) : st.size - 1; if (rg[1] === '') b = st.size - 1; if (a > b || a >= st.size) { res.writeHead(416, { 'content-range': 'bytes */' + st.size }); return res.end(); }
        res.writeHead(206, { ...hd, 'content-range': 'bytes ' + a + '-' + b + '/' + st.size, 'content-length': b - a + 1 }); return fs.createReadStream(fp, { start: a, end: b }).pipe(res); }
      res.writeHead(200, { ...hd, 'content-length': st.size }); return fs.createReadStream(fp).pipe(res);
    }
    if (req.method === 'GET' && u.pathname === '/api/dir') {
      return json(res, 200, { list: Object.values(dir).map(r => ({ ...r.pub })), deleted: Object.values(tomb) });
    }
    if (req.method === 'POST' && u.pathname === '/api/dir/put') {
      const tok = str(req.headers['x-tok'], 80);
      if (tok.length < 16) return json(res, 401, { error: 'tok' });
      let b; try { b = JSON.parse(await body(req)); } catch { return json(res, 400, { error: 'json' }); }
      const p = clean(b || {});
      if (!p.id || !/^[A-Za-z0-9\u0621-\u064A]{1,16}$/.test(p.handle) || (p.name.length < 2 && p.handle.toLowerCase() !== 'a')) return json(res, 400, { error: 'fields' });
      const cur = dir[p.id];
      if (cur && cur.th !== sha(tok)) return json(res, 403, { error: 'owner' });
      const lc = p.handle.toLowerCase();
      if (lc === 'a') { const wa = authOf(req); if (!(wa && wa.admin) && !(cur && cur.pub.handle.toLowerCase() === 'a')) return json(res, 409, { error: 'reserved' }); p.isAlias = true; p.role = ''; } else p.isAlias = false;
      for (const r of Object.values(dir)) if (r.pub.id !== p.id && r.pub.handle.toLowerCase() === lc) return json(res, 409, { error: 'handle-taken' });
      if (cur) { p.idv = cur.pub.idv === true; p.partner = cur.pub.partner === true; } else { p.idv = false; p.partner = false; }
      if (typeof b.avatarData === 'string' && b.avatarData.startsWith('data:image/jpeg;base64,') && b.avatarData.length < 120000) {
        const bin = Buffer.from(b.avatarData.slice(23), 'base64'); try { fs.writeFileSync(path.join(AV_DIR, p.id.replace(/[^\w-]/g, '') + '.jpg'), bin); p.avatar = '/api/av?h=' + encodeURIComponent(p.handle) + '&v=' + sha(bin).slice(0, 8); } catch {}
      } else if (b.avatarData === '') { p.avatar = ''; } else if (cur && cur.pub.avatar) { p.avatar = cur.pub.avatar; }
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
      if (['/api/auth/pres', '/api/auth/presq', '/api/auth/presall', '/api/auth/watch', '/api/auth/wnow', '/api/auth/push', '/api/auth/unread', '/api/auth/inbox', '/api/auth/botsoff'].includes(u.pathname)) {
        const acc = authOf(req); if (!acc) return json(res, 401, { error: 'auth' });
        const now = Date.now();
        if (u.pathname === '/api/auth/botsoff') { if (!isStaffRole(acc)) return json(res, 403, { error: 'forbidden' }); botsOff = b.v === true; saveCfg(); broadcast(JSON.stringify({ t: 'botsoff', v: botsOff }), null); return json(res, 200, { v: botsOff }); }
        if (u.pathname === '/api/auth/watch') {     // where I am watching + who may see it (the rule is enforced in /wnow, never by the client)
          const sid = str(b && b.sid, 40), vis = ['all', 'following', 'followers', 'none'].includes(b && b.vis) ? b.vis : 'all';
          if (!throttle('watch:' + acc.id, 60 * 6)) return json(res, 429, { error: 'slow' });
          if (!sid) delete wnow[acc.id]; else wnow[acc.id] = { h: acc.handle.toLowerCase(), sid, vis, t: now };
          return json(res, 200, { ok: true });
        }
        if (u.pathname === '/api/auth/wnow') {      // for each asked handle: the stream they are in, only if THEY allow ME to see it
          const hs = (Array.isArray(b && b.hs) ? b.hs : []).slice(0, 300).map(x => str(x, 16).toLowerCase()), out = [];
          const myD = dirByHandle(acc.handle.toLowerCase()), myFol = new Set(((myD && myD.pub.following) || []).map(x => String(x).toLowerCase()));
          for (const w of Object.values(wnow)) {
            if (now - w.t > 90e3) continue; if (!hs.includes(w.h)) continue; if (w.h === acc.handle.toLowerCase()) { out.push({ h: w.h, sid: w.sid }); continue; }
            const td = dirByHandle(w.h), tFol = new Set(((td && td.pub.following) || []).map(x => String(x).toLowerCase()));
            const ok = w.vis === 'all' || (w.vis === 'following' && tFol.has(acc.handle.toLowerCase())) || (w.vis === 'followers' && myFol.has(w.h));
            if (ok) out.push({ h: w.h, sid: w.sid });
          }
          return json(res, 200, { w: out });
        }
        if (u.pathname === '/api/auth/pres') {
          if (!throttle('pres:' + acc.id, 60 * 8)) return json(res, 429, { error: 'slow' });
          const r = presOp(acc, b || {}, now); return r ? json(res, 200, r) : json(res, 400, { error: 'op' });
        }
        if (u.pathname === '/api/auth/presq') {            // only accounts holding the admin/alias role flag; every opening is logged with who and when
          if (!isStaffRole(acc)) { auditLog({ by: acc.handle, ev: 'pres-denied' }); return json(res, 403, { error: 'forbidden' }); }
          const hh = str(u.searchParams.get('h'), 16).toLowerCase(), tg = Object.values(accts).find(x => x.handle.toLowerCase() === hh);
          if (!tg) return json(res, 404, { error: 'nouser' });
          const from = num(u.searchParams.get('from')) || dayStart(now), to = num(u.searchParams.get('to')) || now;
          pres.v.push({ by: acc.handle, tg: tg.id, t: now }); if (pres.v.length > 5000) pres.v.splice(0, pres.v.length - 5000); savePres(); auditLog({ by: acc.handle, ev: 'pres-view', to: tg.handle });
          return json(res, 200, presReport(tg, from, to, now));
        }
        const nmOf = x => { const d = dirByHandle(x.handle.toLowerCase()); return (d && d.pub.name) || x.name || x.handle; };
        if (u.pathname === '/api/auth/presall') {          // staff only: everyone's sessions (admin/alias excluded), newest first
          if (!isStaffRole(acc)) { auditLog({ by: acc.handle, ev: 'presall-denied' }); return json(res, 403, { error: 'forbidden' }); }
          const q = str(u.searchParams.get('q'), 40).toLowerCase(), from = num(u.searchParams.get('from')) || 0, to = num(u.searchParams.get('to')) || now;
          auditLog({ by: acc.handle, ev: 'presall-view' });
          const list = Object.values(accts).filter(x => !isStaffRole(x) && x.handle.toLowerCase() !== 'doc' && x.handle.toLowerCase() !== 'a' && (!q || x.handle.toLowerCase().includes(q) || String(nmOf(x)).toLowerCase().includes(q)))
            .map(x => { const r = presReport(x, from, to, now); return { h: x.handle, name: nmOf(x), online: r.online, last: r.last, total: r.totals.range, sessions: r.sessions.slice(0, 40).map(z => ({ s: z.s, e: z.e, ms: z.ms })) }; })
            .filter(x => x.last || !q).sort((a, b) => (b.online - a.online) || (b.last - a.last)).slice(0, 200);
          return json(res, 200, { list, now });
        }
        if (u.pathname === '/api/auth/push') {
          if (b && b.off) { acc.push = (acc.push || []).filter(x => x.endpoint !== str(b.endpoint, 600)); persistAcc(); return json(res, 200, { ok: true }); }
          const sb = b && b.sub, ep = str(sb && sb.endpoint, 600), k = sb && sb.keys;
          if (!(/^https:\/\//.test(ep) || (process.env.DOC_PUSH_TEST === '1' && /^http:\/\/127\.0\.0\.1:\d+\//.test(ep))) || !k || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || Buffer.from(k.p256dh, 'base64url').length !== 65) return json(res, 400, { error: 'sub' });
          acc.push = [...(acc.push || []).filter(x => x.endpoint !== ep), { endpoint: ep, keys: { p256dh: str(k.p256dh, 120), auth: str(k.auth, 40) }, t: now }].slice(-5); persistAcc(); return json(res, 200, { ok: true, unread: acc.unread || 0 });
        }
        if (u.pathname === '/api/auth/inbox') {       // events that arrived while the app was closed (visits / new followers); read once, then cleared
          const l = acc.inbox || []; acc.inbox = []; persistAcc(); return json(res, 200, { l });
        }
        if (u.pathname === '/api/auth/unread') {
          const n = Math.max(0, Math.min(9999, Math.floor(num(b && b.n)))); acc.unread = n; persistAcc();
          const raw = JSON.stringify({ t: 'badge', h: acc.handle.toLowerCase(), n }); for (const [k, cl] of clients) if (cl.h === acc.handle.toLowerCase()) { try { send(cl.res, raw); } catch { clients.delete(k); } }
          return json(res, 200, { ok: true, n });
        }
      }
      if (['/api/auth/sessions', '/api/auth/logout-others', '/api/auth/logout', '/api/auth/ping'].includes(u.pathname)) {
        const acc = authOf(req); if (!acc) return json(res, 401, { error: 'auth' });
        const cur = sha(str(req.headers['x-auth'], 80));
        if (u.pathname === '/api/auth/ping') return json(res, 200, { ok: true });
        if (u.pathname === '/api/auth/logout') { { const dv = str(req.headers['x-dev'], 24); for (const [kk, x] of presOpen) if (kk === acc.id + '|' + dv) { x.c = 1; x.e = Date.now(); x.l = x.e; presOpen.delete(kk); } savePres(); } acc.toks = (acc.toks || []).filter(x => x !== cur); acc.sess = (acc.sess || []).filter(x => x.h !== cur); persistAcc(); auditLog({ by: acc.handle, ev: 'logout' }); return json(res, 200, { ok: true }); }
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
