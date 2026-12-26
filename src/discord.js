// Discord Rich Presence: shows "Playing <game>" on the player's Discord profile while a game is open.
//
// Games run inside the launcher's own process, so Discord's game detection only ever sees WildHavenGames.
// Rich Presence fixes that: the launcher talks to the Discord app on this PC (a local pipe, nothing goes
// over the internet from here) and tells it which game is open, with the game's picture and, when the
// game reports them, its mode and map.
//
// Each game needs a Discord application (made at discord.com/developers). Its name is what Discord shows
// after "Playing", and its Application ID goes in the game's catalog entry ("discord": { "appId": ... })
// or in src/config.json (discordAppId) for every game. The Application ID is public; no secret is needed.
// If Discord isn't running, or no ID is set, this does nothing.
'use strict';
const net = require('net');
const path = require('path');
const os = require('os');

const OP_HANDSHAKE = 0, OP_FRAME = 1, OP_CLOSE = 2, OP_PING = 3, OP_PONG = 4;

function pipePaths() {
  if (process.env.WHG_DISCORD_PIPE) return [process.env.WHG_DISCORD_PIPE]; // tests
  if (process.platform === 'win32') return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
  const dirs = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, process.env.TMP, process.env.TEMP, '/tmp'].filter(Boolean);
  const extra = ['', 'app/com.discordapp.Discord/', 'snap.discord/'];
  const out = [];
  for (const d of dirs) for (const e of extra) for (let i = 0; i < 10; i++) out.push(path.join(d, e, `discord-ipc-${i}`));
  return out;
}

function encode(op, data) {
  const json = Buffer.from(JSON.stringify(data), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32LE(op, 0); head.writeUInt32LE(json.length, 4);
  return Buffer.concat([head, json]);
}

// one connection to Discord for one Application ID
class Connection {
  constructor(appId) { this.appId = appId; this.sock = null; this.ready = false; this.buf = Buffer.alloc(0); this.closed = false; }

  async open() {
    for (const p of pipePaths()) {
      const sock = await new Promise(res => {
        const s = net.createConnection(p);
        const fail = () => { s.destroy(); res(null); };
        s.once('connect', () => { s.off('error', fail); res(s); });
        s.once('error', fail);
        setTimeout(() => (s.connecting ? fail() : null), 1500);
      });
      if (!sock) continue;
      this.sock = sock;
      return new Promise(res => {
        const done = ok => { clearTimeout(t); res(ok); };
        const t = setTimeout(() => { this.close(); done(false); }, 4000);
        sock.on('data', d => this.read(d, done));
        sock.on('error', () => this.close());
        sock.on('close', () => { const was = this.ready; this.ready = false; this.closed = true; done(false); if (was && this.onClose) this.onClose(); });
        sock.write(encode(OP_HANDSHAKE, { v: 1, client_id: this.appId }));
      });
    }
    return false;
  }

  read(d, done) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0), len = this.buf.readUInt32LE(4);
      if (this.buf.length < 8 + len) break;
      let msg = null;
      try { msg = JSON.parse(this.buf.subarray(8, 8 + len).toString('utf8')); } catch {}
      this.buf = this.buf.subarray(8 + len);
      if (op === OP_PING) this.sock.write(encode(OP_PONG, msg));
      else if (op === OP_CLOSE) { this.close(); done(false); }
      else if (op === OP_FRAME && msg && msg.evt === 'READY') { this.ready = true; done(true); }
      else if (op === OP_FRAME && msg && msg.evt === 'ERROR') { /* a bad activity: keep the connection */ }
    }
  }

  setActivity(activity, pid = process.pid) {
    if (!this.ready || !this.sock) return false;
    this.sock.write(encode(OP_FRAME, { cmd: 'SET_ACTIVITY', args: { pid, activity: activity || undefined }, nonce: `${Date.now()}-${Math.random().toString(36).slice(2)}` }));
    return true;
  }

  close() { this.ready = false; this.closed = true; try { this.sock && this.sock.destroy(); } catch {} this.sock = null; }
}

const clip = (s, n = 128) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : '');

// what the game may report (WHG.setActivity): short text only
function cleanReport(r) {
  if (!r || typeof r !== 'object') return {};
  const out = { details: clip(r.details), state: clip(r.state) };
  const size = Number(r.partySize), max = Number(r.partyMax);
  if (Number.isInteger(size) && Number.isInteger(max) && size > 0 && max >= size && max <= 1000) out.party = [size, max];
  return out;
}

// the activity Discord gets: the game's picture, how long it's been open, and what the game reported
function buildActivity(game, report, startedAt) {
  const d = game.discord || {};
  const r = cleanReport(report);
  const a = { timestamps: { start: Math.floor(startedAt / 1000) }, instance: false };
  // what the game reported, or the catalog's lines for games that report nothing (such as a native .exe)
  const details = r.details || clip(d.details), state = r.state || clip(d.state);
  if (details && details.length >= 2) a.details = details;
  if (state && state.length >= 2) a.state = state;
  if (r.party) a.party = { size: r.party };
  const large = d.largeImage || game.iconUrl;
  if (large) a.assets = { large_image: large, large_text: clip(d.largeText || game.name) };
  return a;
}

// keeps one game's presence up to date; Discord allows about one update every 15 seconds, so updates wait their turn
class Presence {
  constructor(defaultAppId = null) { this.defaultAppId = defaultAppId; this.conn = null; this.current = null; this.enabled = true; this.timer = null; this.lastSent = 0; this.retry = null; }

  appIdFor(game) { const id = (game && game.discord && game.discord.appId) || this.defaultAppId; return /^\d{15,22}$/.test(String(id || '')) ? String(id) : null; }

  // pid: the process Discord ties the status to (a native game's own process; by default the launcher)
  start(game, pid = process.pid) {
    this.current = { game, report: {}, startedAt: Date.now(), pid };
    this.push(true);
  }
  report(gameId, report) {
    if (!this.current || this.current.game.id !== gameId) return;
    this.current.report = report && typeof report === 'object' ? { ...report } : {};
    this.push();
  }
  stop(gameId) {
    if (!this.current || (gameId && this.current.game.id !== gameId)) return;
    const cur = this.current;
    this.current = null;
    clearTimeout(this.timer); this.timer = null;
    clearTimeout(this.retry); this.retry = null;
    if (this.conn) { this.conn.setActivity(null, cur ? cur.pid : process.pid); const c = this.conn; this.conn = null; setTimeout(() => c.close(), 500); }
  }
  setEnabled(on) { this.enabled = !!on; if (!on && this.conn) { this.conn.setActivity(null); this.conn.close(); this.conn = null; } else if (on) this.push(true); }

  push(now = false) {
    if (!this.enabled || !this.current) return;
    const wait = now ? 0 : Math.max(0, this.lastSent + 15000 - Date.now());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.send().catch(() => {}), wait);
  }
  async send() {
    if (!this.enabled || !this.current) return;
    const { game } = this.current;
    const appId = this.appIdFor(game);
    if (!appId) return;
    if (!this.conn || this.conn.closed || this.conn.appId !== appId) {
      if (this.conn) this.conn.close();
      this.conn = new Connection(appId);
      this.conn.onClose = () => { if (this.current) { clearTimeout(this.retry); this.retry = setTimeout(() => this.push(true), 30000); } }; // Discord closed or restarted
      const ok = await this.conn.open();
      if (!ok) { this.conn = null; clearTimeout(this.retry); this.retry = setTimeout(() => this.push(true), 60000); return; } // Discord not open: try again in a minute
      if (!this.current || this.current.game !== game) return;
    }
    this.conn.setActivity(buildActivity(game, this.current.report, this.current.startedAt), this.current.pid);
    this.lastSent = Date.now();
  }
}

module.exports = { Presence, Connection, buildActivity, cleanReport, encode, pipePaths, OP_HANDSHAKE, OP_FRAME };
