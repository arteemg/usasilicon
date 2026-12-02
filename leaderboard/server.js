'use strict';
/* Shared leaderboard for the competition in ../index.html.

   GET    /scores          the top rows, best first: {scores:[{n,x,s,t}], total}
   POST   /scores          one finished game {n,x,s,t,k}; keeps each player's best; answers {best,rank,top,total}
   DELETE /scores?key=...  remove one player (moderation); needs "Authorization: Bearer <ADMIN_TOKEN>"
   GET    /health          for Railway's health check

   n = name, x = X handle (may be empty), s = score, t = time in milliseconds, k = misses.
   A player is one row: keyed by handle when there is one ("@handle"), else by name ("n:name"), both lower-cased.

   No dependencies. The board is one JSON file on the Railway volume, held in memory and rewritten on every change.

   The game runs in the visitor's browser, so a score cannot be proved. The checks below only keep out results the game
   could not produce (a score outside 0 to MAX_SCORE, an impossibly fast time) and slow down flooding. The score is
   not checked against the misses, so a change to the game's scoring needs no change here. */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(os.tmpdir(), 'usasilicon-leaderboard');
const FILE = path.join(DIR, 'board.json');
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://arteemg.github.io').split(',').map((s) => s.trim()).filter(Boolean);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

/* The game's best possible score: 14 answers (10 box names, 4 orange arrows) at 10 points each. */
const MAX_SCORE = Number(process.env.MAX_SCORE) || 140;
const MIN_MS = 15 * 1000;             /* nobody places 10 names and draws 4 arrows by hand in under 15 seconds */
const MAX_MS = 6 * 60 * 60 * 1000;
const KEEP = 1000;                    /* players stored */
const SHOW = 50;                      /* rows sent to the page */
const BODY_LIMIT = 2048;
const POSTS_PER_WINDOW = 10;          /* per address */
const WINDOW_MS = 10 * 60 * 1000;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

let board = [];

function keyOf(e) { return e.x ? '@' + e.x.toLowerCase() : 'n:' + e.n.toLowerCase(); }
function order(a, b) { return b.s - a.s || a.t - b.t || a.d - b.d; }
function stored(e) {
  return e && typeof e.n === 'string' && e.n && typeof e.x === 'string' && Number.isFinite(e.s) && Number.isFinite(e.t);
}

function load() {
  let text;
  try { text = fs.readFileSync(FILE, 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') console.error('cannot read ' + FILE + ': ' + err.message); return; }
  try {
    const a = JSON.parse(text);
    if (!Array.isArray(a)) throw new Error('not a list');
    board = a.filter(stored).sort(order);
  } catch (err) {
    /* keep the unreadable file aside instead of overwriting it with an empty board */
    const aside = FILE + '.bad-' + Date.now();
    console.error('cannot parse ' + FILE + ' (' + err.message + '); moved to ' + aside);
    try { fs.renameSync(FILE, aside); } catch (e) { console.error('cannot move it: ' + e.message); }
  }
}

function persist() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(board));
  fs.renameSync(tmp, FILE);           /* a rename is atomic, so a crash cannot leave half a file */
}

/* Turns a posted game into a row, or returns the reason it is refused. */
function check(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'expected an object';
  const n = typeof b.n === 'string'
    ? b.n.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const x = typeof b.x === 'string' ? b.x.trim().replace(/^@/, '') : '';
  if (!n || n.length > 24) return 'name must be 1 to 24 characters';
  if (x && !HANDLE.test(x)) return 'X handle must be up to 15 letters, numbers or underscores';
  if (!Number.isInteger(b.k) || b.k < 0 || b.k > 100000) return 'misses must be a whole number';
  if (!Number.isInteger(b.s) || b.s < 0 || b.s > MAX_SCORE) return 'score must be a whole number from 0 to ' + MAX_SCORE;
  if (!Number.isFinite(b.t) || b.t < MIN_MS || b.t > MAX_MS) return 'time is out of range';
  return { n: n, x: x, s: b.s, t: Math.round(b.t), k: b.k, d: Date.now() };
}

function record(e) {
  const k = keyOf(e);
  const old = board.find((o) => keyOf(o) === k);
  const best = !old || e.s > old.s || (e.s === old.s && e.t < old.t);
  if (best) {
    const next = board.filter((o) => keyOf(o) !== k);
    next.push(e);
    next.sort(order);
    const before = board;
    board = next.slice(0, KEEP);
    try { persist(); } catch (err) { board = before; throw err; }
  }
  return { best: best, rank: board.findIndex((o) => keyOf(o) === k) + 1, top: best ? e.s : old.s, total: board.length };
}

const posts = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (posts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  const over = recent.length >= POSTS_PER_WINDOW;
  if (!over) recent.push(now);
  posts.set(ip, recent);
  return over;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of posts) if (!times.some((t) => now - t < WINDOW_MS)) posts.delete(ip);
}, WINDOW_MS).unref();

function clientIp(req) {
  return req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}

function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function readJson(req, done) {
  let size = 0;
  let over = false;
  const parts = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > BODY_LIMIT) { if (!over) { over = true; done('too large'); } return; }
    parts.push(chunk);
  });
  req.on('end', () => {
    if (over) return;
    try { done(null, JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (err) { done('not JSON'); }
  });
  req.on('error', () => { if (!over) { over = true; done('read error'); } });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = req.headers.origin || '';
  const allowed = ORIGINS.includes(origin);
  const head = { 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' };
  if (allowed) head['Access-Control-Allow-Origin'] = origin;
  const send = (code, body) => {
    res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, head));
    res.end(JSON.stringify(body));
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, Object.assign({
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    }, head));
    res.end();
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    send(200, { ok: true, players: board.length });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/scores') {
    send(200, {
      scores: board.slice(0, SHOW).map((e) => ({ n: e.n, x: e.x, s: e.s, t: e.t })),
      total: board.length
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/scores') {
    if (!allowed) { send(403, { error: 'origin not allowed' }); return; }
    if (limited(clientIp(req))) { send(429, { error: 'too many scores from this address; try again later' }); return; }
    readJson(req, (err, body) => {
      if (err) { send(err === 'too large' ? 413 : 400, { error: err }); return; }
      const e = check(body);
      if (typeof e === 'string') { send(400, { error: e }); return; }
      try { send(200, record(e)); }
      catch (failure) { console.error('cannot save: ' + failure.message); send(500, { error: 'could not save' }); }
    });
    return;
  }
  if (req.method === 'DELETE' && url.pathname === '/scores') {
    if (!isAdmin(req)) { send(401, { error: 'not authorised' }); return; }
    const k = String(url.searchParams.get('key') || '').toLowerCase();
    const before = board;
    board = board.filter((o) => keyOf(o) !== k);
    const removed = before.length - board.length;
    if (removed) {
      try { persist(); }
      catch (failure) { board = before; console.error('cannot save: ' + failure.message); send(500, { error: 'could not save' }); return; }
    }
    send(200, { removed: removed, total: board.length });
    return;
  }
  send(404, { error: 'not found' });
});

load();
server.listen(PORT, '0.0.0.0', () => {
  console.log('leaderboard listening on ' + PORT + '; ' + board.length + ' players; data in ' + DIR + '; origins ' + ORIGINS.join(', '));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
