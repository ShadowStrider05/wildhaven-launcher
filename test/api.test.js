// The WildHaven API worker, run in Node against an in-memory SQLite database that behaves like D1.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../api/schema.sql'), 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { prepare: sql => stmt(sql) };
}
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url');

test('email sign-up, sign-in, and Google sign-in that links to the same account', async () => {
  const worker = (await import('../api/src/index.js')).default;
  const env = { DB: fakeD1(), GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'shh' };
  const call = (method, p, body, token) => worker.fetch(new Request('https://api.test' + p, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env).then(async r => ({ status: r.status, ...(await r.json()) }));

  assert.deepEqual(await call('GET', '/auth/config'), { status: 200, google: true, googleClientId: 'cid.apps.googleusercontent.com' });
  const reg = await call('POST', '/auth/register', { email: 'Sam@Example.com', password: 'longenough', username: 'Sam' });
  assert.equal(reg.status, 201);
  assert.equal((await call('POST', '/auth/login', { login: 'sam@example.com', password: 'longenough' })).status, 200);
  assert.equal((await call('POST', '/auth/login', { login: 'SAM', password: 'longenough' })).status, 200);

  // Google answers the code swap with an ID token for the same, verified email
  let sent;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent = { url, body: String(init.body) };
    return new Response(JSON.stringify({ id_token: 'h.' + b64u({ iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, sub: 'g-123', email: 'sam@example.com', email_verified: true, given_name: 'Sam', exp: Math.floor(Date.now() / 1000) + 600 }) + '.s' }));
  };
  try {
    const verifier = 'v'.repeat(64);
    const g = await call('POST', '/auth/google', { code: 'abc', codeVerifier: verifier, redirectUri: 'http://127.0.0.1:51234/callback' });
    assert.equal(g.status, 200);
    assert.equal(g.user.id, reg.user.id, 'linked to the email account');
    assert.equal(g.user.google, true);
    assert.equal(sent.url, 'https://oauth2.googleapis.com/token');
    assert.match(sent.body, /client_secret=shh/);
    assert.match(sent.body, new RegExp('code_verifier=' + verifier));
    assert.equal((await call('GET', '/auth/me', null, g.token)).user.username, 'Sam');

    // a token meant for another app is refused
    globalThis.fetch = async () => new Response(JSON.stringify({ id_token: 'h.' + b64u({ iss: 'accounts.google.com', aud: 'someone-else', sub: 'x' }) + '.s' }));
    assert.equal((await call('POST', '/auth/google', { code: 'abc', codeVerifier: verifier, redirectUri: 'http://127.0.0.1:51234/callback' })).status, 401);
    // and redirect addresses other than this computer's loopback are refused
    assert.equal((await call('POST', '/auth/google', { code: 'abc', codeVerifier: verifier, redirectUri: 'https://evil.example/callback' })).status, 400);
  } finally { globalThis.fetch = realFetch; }
});
