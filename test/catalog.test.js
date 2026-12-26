const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { cleanCatalog, cleanNews } = require('../src/catalog');

test('the bundled catalog has Copper Crater as an installable game from its GitHub repo', () => {
  const c = cleanCatalog(JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/catalog.json'))));
  assert.equal(c.games.length, 2);
  const g = c.games.find(x => x.id === 'copper-crater');
  assert.ok(g);
  const ow = c.games.find(x => x.id === 'open-world');
  assert.equal(ow.launch, 'exe');
  assert.equal(ow.package.manifest, 'https://whg-open-world.pages.dev/manifest.json');
  assert.equal(g.type, 'package');
  assert.equal(g.package.url, 'https://codeload.github.com/ShadowStrider05/copper-crater/zip/refs/heads/main');
  assert.equal(g.package.root, 'public');
  assert.equal(g.versionUrl, 'https://coppercrater.pages.dev/version.json');
  assert.equal(g.globals.CC_LOBBY, 'https://coppercrater-lobby.national-justice.workers.dev');
  assert.equal(g.cover, 'asset:covers/copper-crater.jpg');
});

test('bad entries are dropped, good ones kept', () => {
  const sha = 'a'.repeat(64);
  const c = cleanCatalog({ games: [
    { id: 'ok-web', type: 'web', url: 'https://example.com/play' },
    { id: 'http-web', type: 'web', url: 'http://example.com/' },
    { id: 'Bad Id', type: 'web', url: 'https://example.com/' },
    { id: 'pkg', type: 'package', version: '1.0.0', package: { url: 'https://cdn.example.com/pkg.zip', sha256: sha }, globals: { CC_LOBBY: 'https://lobby', evil: 'x', WINDOW: { a: 1 } } },
    { id: 'pkg-nohash', type: 'package', version: '1.0.0', package: { url: 'https://cdn.example.com/pkg.zip' } },
    { id: 'pkg-escape', type: 'package', version: '1', entry: '../x.html', package: { url: 'https://a/b.zip', sha256: sha } },
    { id: 'ok-web', type: 'web', url: 'https://dupe.example/' },
    { id: 'cover-escape', type: 'web', url: 'https://example.com/', cover: '../../secret.png' },
  ] });
  assert.deepEqual(c.games.map(g => g.id), ['ok-web', 'pkg', 'cover-escape']);
  assert.deepEqual(c.games[1].globals, { CC_LOBBY: 'https://lobby' });
  assert.equal(c.games[2].cover, null);
});

test('news is sorted newest first and links must be https', () => {
  const n = cleanNews({ items: [
    { title: 'old', date: '2026-01-01', link: 'javascript:alert(1)' },
    { title: 'new', date: '2026-12-01', tag: 'update', link: 'https://x.example/' },
    { nope: true },
  ] });
  assert.deepEqual(n.items.map(i => i.title), ['new', 'old']);
  assert.equal(n.items[1].link, null);
  assert.equal(n.items[0].tag, 'update');
});

test('patch notes keep their tag, build and time, newest first', () => {
  const { items } = cleanNews({ items: [
    { id: 'old', tag: 'update', date: '2026-12-23', title: 'Old' },
    { id: 'p1', tag: 'patch', date: '2026-12-24', time: '2026-12-24T02:07:00Z', build: 17980, title: 'First' },
    { id: 'p2', tag: 'patch', date: '2026-12-24', time: '2026-12-24T03:07:00Z', build: '17981', title: 'Second' },
    { id: 'bad', tag: 'patch', date: '2026-12-24', time: 'soon', title: 'Bad time' },
  ] });
  assert.deepEqual(items.map(n => n.id), ['p2', 'p1', 'bad', 'old']);
  assert.equal(items[0].tag, 'patch'); assert.equal(items[0].build, '17981'); assert.equal(items[0].time, '2026-12-24T03:07:00.000Z');
  assert.equal(items[2].time, '');
});

test('a native game from a build manifest is accepted; a bad exe name is not', () => {
  const { cleanCatalog } = require('../src/catalog');
  const c = cleanCatalog({ v: 1, games: [
    { id: 'open-world', name: 'Open World', type: 'package', launch: 'exe', entry: 'WHGOpenWorld.exe', manifestUrl: 'https://x.pages.dev/manifest.json' },
    { id: 'bad-exe', name: 'Bad', type: 'package', launch: 'exe', entry: '../evil.exe', manifestUrl: 'https://x.pages.dev/manifest.json' },
    { id: 'bad-url', name: 'Bad', type: 'package', launch: 'exe', entry: 'Game.exe', manifestUrl: 'http://x/manifest.json' },
  ] });
  assert.deepEqual(c.games.map(g => g.id), ['open-world']);
  assert.equal(c.games[0].launch, 'exe');
  assert.equal(c.games[0].package.manifest, 'https://x.pages.dev/manifest.json');
});

test('a game can have a wide banner beside its 3:4 cover', () => {
  const { cleanCatalog } = require('../src/catalog');
  const c = cleanCatalog(JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/catalog.json'))));
  const ow = c.games.find(x => x.id === 'open-world');
  assert.equal(ow.cover, 'asset:covers/open-world.jpg');
  assert.equal(ow.banner, 'asset:covers/open-world-wide.jpg');
  assert.equal(c.games.find(x => x.id === 'copper-crater').banner, null);
});
