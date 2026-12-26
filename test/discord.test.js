const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');

// a stand-in for the Discord app: answers the handshake with READY and records what it's sent
function fakeDiscord(sockPath) {
  const got = [];
  const server = net.createServer(s => {
    let buf = Buffer.alloc(0);
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8) {
        const op = buf.readUInt32LE(0), len = buf.readUInt32LE(4);
        if (buf.length < 8 + len) break;
        const msg = JSON.parse(buf.subarray(8, 8 + len).toString());
        buf = buf.subarray(8 + len);
        got.push({ op, msg });
        if (op === 0) { const j = Buffer.from(JSON.stringify({ cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } })); const h = Buffer.alloc(8); h.writeUInt32LE(1, 0); h.writeUInt32LE(j.length, 4); s.write(Buffer.concat([h, j])); }
      }
    });
  });
  return new Promise(r => server.listen(sockPath, () => r({ server, got })));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('shows the game on Discord, then what the game reports, and clears it on close', async t => {
  // Windows uses named pipes, like the real Discord app; elsewhere a socket file
  const sock = process.platform === 'win32' ? `\\\\?\\pipe\\whg-discord-test-${process.pid}` : path.join(os.tmpdir(), `whg-discord-${process.pid}.sock`);
  if (process.platform !== 'win32') { try { fs.unlinkSync(sock); } catch {} }
  process.env.WHG_DISCORD_PIPE = sock;
  const { server, got } = await fakeDiscord(sock);
  const { Presence } = require('../src/discord');
  const p = new Presence(null);
  t.after(() => { p.stop(); server.close(); });
  const game = { id: 'copper-crater', name: 'Copper Crater', discord: { appId: '123456789012345678' }, iconUrl: 'https://example.com/icon.png' };
  p.start(game);
  await sleep(300);
  assert.equal(got[0].op, 0);
  assert.equal(got[0].msg.client_id, '123456789012345678');
  const first = got[1].msg;
  assert.equal(first.cmd, 'SET_ACTIVITY');
  assert.equal(first.args.activity.assets.large_image, 'https://example.com/icon.png');
  assert.equal(first.args.activity.assets.large_text, 'Copper Crater');
  assert.ok(first.args.activity.timestamps.start > 0);
  // a report waits for Discord's limit of one update every 15 seconds
  p.lastSent = Date.now() - 15000;
  p.report('copper-crater', { details: 'Frontline · Calder Basin', state: 'In a match', partySize: 1, partyMax: 4 });
  await sleep(300);
  const second = got[2].msg.args.activity;
  assert.equal(second.details, 'Frontline · Calder Basin');
  assert.equal(second.state, 'In a match');
  assert.deepEqual(second.party.size, [1, 4]);
  p.stop('copper-crater');
  await sleep(200);
  assert.equal(got[3].msg.args.activity, undefined); // cleared
});

test('does nothing without an Application ID', async () => {
  const { Presence } = require('../src/discord');
  const p = new Presence(null);
  assert.equal(p.appIdFor({ id: 'x', name: 'X' }), null);
  assert.equal(new Presence('123456789012345678').appIdFor({ id: 'x' }), '123456789012345678');
  assert.equal(p.appIdFor({ id: 'x', discord: { appId: 'not-a-number' } }), null);
});

test('reports from the game are trimmed', () => {
  const { cleanReport, buildActivity } = require('../src/discord');
  const r = cleanReport({ details: 'x'.repeat(300), state: 'a\nb', partySize: 9, partyMax: 4 });
  assert.equal(r.details.length, 128); assert.equal(r.state, 'a b'); assert.equal(r.party, undefined);
  const a = buildActivity({ name: 'G', discord: { largeImage: 'logo' } }, { details: 'x' }, 1000);
  assert.equal(a.details, undefined); // Discord needs at least 2 characters
  assert.equal(a.assets.large_image, 'logo');
});

test('a native game: its own process, and the catalog lines when it reports nothing', () => {
  const { buildActivity } = require('../src/discord');
  const a = buildActivity({ name: 'No Jurisdiction', discord: { details: 'Exploring the open world', state: 'Pre release' } }, {}, 1000);
  assert.equal(a.details, 'Exploring the open world'); assert.equal(a.state, 'Pre release');
  const b = buildActivity({ name: 'G', discord: { details: 'Default' } }, { details: 'Reported' }, 1000);
  assert.equal(b.details, 'Reported');
  const { Presence } = require('../src/discord');
  const p = new Presence(null); p.enabled = false; p.start({ id: 'x', name: 'X' }, 4242);
  assert.equal(p.current.pid, 4242);
});
