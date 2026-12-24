// WildHaven API: the small server behind the launcher. One Cloudflare Worker with one D1 database, inside the
// free plan. It serves:
//   GET  /catalog          the game library (JSON, edited with PUT /admin/catalog)
//   GET  /news             news and patch notes
//   GET  /auth/config      what sign-in options are on      -> { google, googleClientId }
//   POST /auth/register    { email, password, username }   -> { token, user }
//   POST /auth/login       { login (email or username), password } -> { token, user }
//   POST /auth/google      { code, codeVerifier, redirectUri } from the launcher's Google sign-in -> { token, user }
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
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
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
const publicUser = u => ({ id: u.id, username: u.username, name: u.username, email: u.email || null, google: !!u.google_sub, createdAt: u.created_at });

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
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email.trim())) return fail(400, "Enter a real email address");
  if (!USER_RE.test(username || '')) return fail(400, 'Player names are 3 to 24 letters, numbers, dots, dashes or underscores');
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) return fail(400, 'Passwords need at least 8 characters');
  if (await limited(db, 'signup:' + ip(req), SIGNUP_LIMIT, SIGNUP_WINDOW)) return fail(429, 'Too many new accounts from here. Try again later.');
  const em = email.trim();
  if (await db.prepare('SELECT 1 FROM users WHERE email_lower = ?').bind(em.toLowerCase()).first()) return fail(409, 'There is already an account with that email. Sign in instead.');
  if (await db.prepare('SELECT 1 FROM users WHERE username_lower = ?').bind(username.toLowerCase()).first()) return fail(409, 'That player name is taken');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt);
  const r = await db.prepare('INSERT INTO users (username, username_lower, email, email_lower, pass_hash, pass_salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *')
    .bind(username, username.toLowerCase(), em, em.toLowerCase(), b64u(hash), b64u(salt), now()).first();
  await note(db, 'signup:' + ip(req));
  return json({ token: await newSession(db, r.id), user: publicUser(r) }, 201);
}

async function login(req, env) {
  const db = env.DB;
  const j = await body(req);
  const who = typeof j.login === 'string' ? j.login.trim() : typeof j.username === 'string' ? j.username.trim() : '';
  const password = j.password;
  if (!who || typeof password !== 'string' || password.length > 200) return fail(400, 'Enter your email (or player name) and password');
  const kU = 'login:u:' + who.toLowerCase(), kI = 'login:i:' + ip(req);
  if (await limited(db, kU, FAIL_LIMIT, FAIL_WINDOW) || await limited(db, kI, FAIL_LIMIT * 3, FAIL_WINDOW)) return fail(429, 'Too many tries. Wait 15 minutes and try again.');
  const u = await db.prepare('SELECT * FROM users WHERE email_lower = ? OR username_lower = ?').bind(who.toLowerCase(), who.toLowerCase()).first();
  // hash even when there's no such account (or it only uses Google), so the answer takes the same time either way
  const got = await pbkdf2(password, u && u.pass_salt ? fromB64u(u.pass_salt) : new Uint8Array(16));
  if (!u || !u.pass_hash || !same(got, fromB64u(u.pass_hash))) {
    await note(db, kU); await note(db, kI);
    return fail(401, u && !u.pass_hash ? 'This account signs in with Google. Use "Sign in with Google".' : 'Wrong email, player name or password');
  }
  return json({ token: await newSession(db, u.id), user: publicUser(u) });
}

// Sign in with Google. The launcher opens Google in the player's browser (with PKCE) and receives a one-time code on
// 127.0.0.1; it sends that here, and the server swaps it for the player's Google identity using the OAuth client's
// secret, which never leaves the server.
async function google(req, env) {
  const db = env.DB;
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return fail(503, "Google sign-in isn't switched on yet");
  const { code, codeVerifier, redirectUri } = await body(req);
  if (typeof code !== 'string' || code.length > 2000 || typeof codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)
    || typeof redirectUri !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{2,5}\/callback$/.test(redirectUri)) return fail(400, 'Bad sign-in request');
  if (await limited(db, 'google:' + ip(req), 30, FAIL_WINDOW)) return fail(429, 'Too many tries. Wait 15 minutes and try again.');
  await note(db, 'google:' + ip(req));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: 'authorization_code' }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || typeof t.id_token !== 'string') return fail(401, 'Google sign-in did not go through. Try again.');
  // the ID token came straight from Google over HTTPS, so its contents can be read without a separate signature check
  let c;
  try { c = JSON.parse(new TextDecoder().decode(fromB64u(t.id_token.split('.')[1]))); } catch { return fail(401, 'Google sign-in did not go through. Try again.'); }
  if (c.aud !== env.GOOGLE_CLIENT_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(c.iss) || !c.sub || (c.exp && c.exp < now())) return fail(401, 'Google sign-in did not go through. Try again.');
  const email = c.email_verified && typeof c.email === 'string' ? c.email : null;

  let u = await db.prepare('SELECT * FROM users WHERE google_sub = ?').bind(String(c.sub)).first();
  if (!u && email) {
    // an existing email-and-password account with the same verified email: link Google to it
    u = await db.prepare('SELECT * FROM users WHERE email_lower = ?').bind(email.toLowerCase()).first();
    if (u) { await db.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(String(c.sub), u.id).run(); u.google_sub = String(c.sub); }
  }
  if (!u) {
    // a new player: their player name starts from their Google name, made unique
    const base = (String(c.given_name || c.name || (email || 'player').split('@')[0]).replace(/[^A-Za-z0-9_.-]/g, '') || 'player').slice(0, 18).padEnd(3, '0');
    let name = base;
    for (let i = 0; i < 20 && await db.prepare('SELECT 1 FROM users WHERE username_lower = ?').bind(name.toLowerCase()).first(); i++) name = base + Math.floor(1000 + Math.random() * 9000);
    u = await db.prepare('INSERT INTO users (username, username_lower, email, email_lower, google_sub, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
      .bind(name, name.toLowerCase(), email, email ? email.toLowerCase() : null, String(c.sub), now()).first();
  }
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
  if (m === 'GET' && p === '/auth/config') return json({ google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET), googleClientId: env.GOOGLE_CLIENT_ID || null });
  if (m === 'POST' && p === '/auth/register') return register(req, env);
  if (m === 'POST' && p === '/auth/google') return google(req, env);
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
