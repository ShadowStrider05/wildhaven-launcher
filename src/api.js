// Talks to the studio API (the Cloudflare Worker in api/). It serves the game catalog, the news and player
// accounts. When no API address is set, or it can't be reached, the launcher falls back to the catalog and news
// it ships with, and players can still play as a guest.

const TIMEOUT = 8000;

class Api {
  constructor(base, fetchImpl = globalThis.fetch) {
    this.base = (base || '').replace(/\/+$/, '');
    this.fetch = fetchImpl;
  }
  get enabled() { return /^https:\/\//.test(this.base) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(this.base); }

  async call(method, p, { body, token } = {}) {
    if (!this.enabled) throw Object.assign(new Error('Accounts are not set up yet'), { code: 'offline' });
    const headers = { accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    let r;
    try {
      r = await this.fetch(this.base + p, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT) });
    } catch {
      throw Object.assign(new Error("Can't reach the WildHaven servers"), { code: 'offline' });
    }
    let j = null;
    try { j = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error((j && j.error) || `Server error (${r.status})`), { code: r.status === 401 ? 'auth' : 'server', status: r.status });
    return j;
  }

  catalog() { return this.call('GET', '/catalog'); }
  news() { return this.call('GET', '/news'); }
  authConfig() { return this.call('GET', '/auth/config'); }
  login(login, password) { return this.call('POST', '/auth/login', { body: { login, password } }); }
  register(email, password, username) { return this.call('POST', '/auth/register', { body: { email, password, username } }); }
  google(code, codeVerifier, redirectUri) { return this.call('POST', '/auth/google', { body: { code, codeVerifier, redirectUri } }); }
  me(token) { return this.call('GET', '/auth/me', { token }); }
  logout(token) { return this.call('POST', '/auth/logout', { token }); }
}

module.exports = { Api };
