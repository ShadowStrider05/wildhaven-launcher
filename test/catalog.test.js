const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { cleanCatalog, cleanNews } = require('../src/catalog');

test('the bundled catalog has Copper Crater as an installable game from its GitHub repo', () => {
  const c = cleanCatalog(JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/catalog.json'))));
  assert.equal(c.games.length, 1);
  const g = c.games[0];
  assert.equal(g.id, 'copper-crater');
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
