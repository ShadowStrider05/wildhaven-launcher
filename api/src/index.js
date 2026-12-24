// WildHaven API: the small server behind the launcher. One Cloudflare Worker with one D1 database, inside the
// free plan. It serves:
//   GET  /catalog          the game library (JSON, edited with PUT /admin/catalog)
//   GET  /news             news and patch notes
//   POST /auth/register    { username, password, email? }  -> { token, user }
//   POST /auth/login       { username, password }          -> { token, user }
//   GET  /auth/me          (Authorization: Bearer <token>) -> { user }
//   POST /auth/logout      (Authorization: Bearer <token>)
// and, only with the ADMIN_KEY secret:
//   POST   /admin/news        { title, body, game?, tag?, date?, link? }
//   DELETE /admin/news/<id>
//   PUT    /admin/catalog     the whole catalog JSON
//
// Passwords are stored only as PBKDF2-SHA256 hashes with a random salt per account. Sign-in tokens are random
// and only their SHA-256 is stored, so a copy of the database holds neither passwords nor working tokens.

const ITER = 100000;               // PBKDF2 rounds (the most Workers allow)
const SESSION_DAYS = 60;
const USER_RE = /^[A-Za-z0-9_.-]{3,24}$/;
const FAIL_LIMIT = 10, FAIL_WINDOW = 15 * 60;   // sign-in attempts per username and per address
const SIGNUP_LIMIT = 5, SIGNUP_WINDOW = 60 * 60; // new accounts per address per hour

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const now = () => Math.floor(Date.now() / 1000);
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
});
const fail = (status, error) => json({ error }, status);

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, key, 256));
}
async function sha256(s) { return b64u(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
const publicUser = u => ({ id: u.id, username: u.username, name: u.username, createdAt: u.created_at });

async function body(req) { try { const j = await req.json(); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
const ip = req => req.headers.get('cf-connecting-ip') || 'unknown';

// count an event in a time window; true if it is over the limit
async function limited(db, key, limit, windowSec) {
  const t = now();
  await db.prepare('DELETE FROM attempts WHERE at < ?').bind(t - 24 * 3600).run();
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE key = ? AND at > ?').bind(key, t - windowSec).first();
  return n >= limit;
}
const note = (db, key) => db.prepare('INSERT INTO attempts (key, at) VALUES (?, ?)').bind(key, now()).run();

async function newSession(db, userId) {
  const token = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256(token), userId, now(), now() + SESSION_DAYS * 86400).run();
  return token;
}
async function sessionUser(db, req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const row = await db.prepare('SELECT u.*, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .bind(await sha256(m[1]), now()).first();
  return row || null;
}

async function register(req, env) {
  const db = env.DB;
  const { username, password, email } = await body(req);
  if (!USER_RE.test(username || '')) return fail(400, 'Usernames are 3 to 24 letters, numbers, dots, dashes or underscores');
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) return fail(400, 'Passwords need at least 8 characters');
  if (email != null && email !== '' && (typeof email !== 'string' || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return fail(400, "That email address doesn't look right");
  if (await limited(db, 'signup:' + ip(req), SIGNUP_LIMIT, SIGNUP_WINDOW)) return fail(429, 'Too many new accounts from here. Try again later.');
  const taken = await db.prepare('SELECT 1 FROM users WHERE username_lower = ?').bind(username.toLowerCase()).first();
  if (taken) return fail(409, 'That username is taken');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt);
  const r = await db.prepare('INSERT INTO users (username, username_lower, email, pass_hash, pass_salt, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
    .bind(username, username.toLowerCase(), email || null, b64u(hash), b64u(salt), now()).first();
  await note(db, 'signup:' + ip(req));
  return json({ token: await newSession(db, r.id), user: publicUser(r) }, 201);
}

async function login(req, env) {
  const db = env.DB;
  const { username, password } = await body(req);
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 200) return fail(400, 'Enter your username and password');
  const kU = 'login:u:' + username.toLowerCase(), kI = 'login:i:' + ip(req);
  if (await limited(db, kU, FAIL_LIMIT, FAIL_WINDOW) || await limited(db, kI, FAIL_LIMIT * 3, FAIL_WINDOW)) return fail(429, 'Too many tries. Wait 15 minutes and try again.');
  const u = await db.prepare('SELECT * FROM users WHERE username_lower = ?').bind(username.toLowerCase()).first();
  // hash even when the user doesn't exist, so the answer takes the same time either way
  const got = await pbkdf2(password, u ? fromB64u(u.pass_salt) : new Uint8Array(16));
  if (!u || !same(got, fromB64u(u.pass_hash))) { await note(db, kU); await note(db, kI); return fail(401, 'Wrong username or password'); }
  return json({ token: await newSession(db, u.id), user: publicUser(u) });
}

async function admin(req, env) {
  const key = env.ADMIN_KEY;
  const got = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  return !!key && key.length >= 24 && same(enc.encode(got), enc.encode(key));
}

async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const db = env.DB;

  if (m === 'GET' && p === '/') return json({ ok: true, service: 'WildHaven API' });
  if (m === 'GET' && p === '/catalog') {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'catalog'").first();
    return new Response(row ? row.value : '{"v":1,"games":[]}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  }
  if (m === 'GET' && p === '/news') {
    const { results } = await db.prepare('SELECT id, game, tag, date, title, body, link FROM news ORDER BY date DESC, id DESC LIMIT 50').all();
    return json({ v: 1, items: results }, 200, { 'cache-control': 'public, max-age=60' });
  }
  if (m === 'POST' && p === '/auth/register') return register(req, env);
  if (m === 'POST' && p === '/auth/login') return login(req, env);
  if (m === 'GET' && p === '/auth/me') {
    const u = await sessionUser(db, req);
    return u ? json({ user: publicUser(u) }) : fail(401, 'Signed out');
  }
  if (m === 'POST' && p === '/auth/logout') {
    const u = await sessionUser(db, req);
    if (u) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(u.token_hash).run();
    return json({ ok: true });
  }

  if (p.startsWith('/admin/')) {
    if (!(await admin(req, env))) return fail(401, 'Admin key needed');
    if (m === 'POST' && p === '/admin/news') {
      const n = await body(req);
      if (typeof n.title !== 'string' || !n.title.trim()) return fail(400, 'A title is needed');
      const date = /^\d{4}-\d{2}-\d{2}$/.test(n.date || '') ? n.date : new Date().toISOString().slice(0, 10);
      const tag = ['update', 'studio', 'event', 'news'].includes(n.tag) ? n.tag : 'news';
      const r = await db.prepare('INSERT INTO news (game, tag, date, title, body, link) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
        .bind(typeof n.game === 'string' ? n.game.slice(0, 40) : null, tag, date, n.title.slice(0, 140), String(n.body || '').slice(0, 6000), typeof n.link === 'string' && n.link.startsWith('https://') ? n.link.slice(0, 500) : null).first();
      return json({ id: r.id }, 201);
    }
    const del = /^\/admin\/news\/(\d+)$/.exec(p);
    if (m === 'DELETE' && del) { await db.prepare('DELETE FROM news WHERE id = ?').bind(+del[1]).run(); return json({ ok: true }); }
    if (m === 'PUT' && p === '/admin/catalog') {
      const text = await req.text();
      let c; try { c = JSON.parse(text); } catch { return fail(400, 'Not valid JSON'); }
      if (!c || !Array.isArray(c.games) || text.length > 200000) return fail(400, 'A catalog needs a "games" list');
      await db.prepare("INSERT INTO settings (key, value) VALUES ('catalog', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(text).run();
      return json({ ok: true, games: c.games.length });
    }
  }
  return fail(404, 'Not found');
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch (e) { console.error(e); return fail(500, 'Something went wrong on the server'); }
  },
  // tidy expired sign-ins once a day
  async scheduled(_ev, env) { await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()).run(); },
};
