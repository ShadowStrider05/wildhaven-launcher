const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Installer } = require('../src/installer');

// make a zip with Python's zipfile (always present where the tests run), entries given as name -> text
function makeZip(file, entries) {
  const script = 'import sys,json,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w")\nfor k,v in json.loads(sys.argv[2]).items(): z.writestr(k,v)\nz.close()';
  execFileSync('python3', ['-I', '-c', script, file, JSON.stringify(entries)]);
  return fs.readFileSync(file);
}
const fakeFetch = files => async url => {
  const buf = files[url];
  if (!buf) return new Response('nope', { status: 404 });
  return new Response(buf, { headers: { 'content-length': String(buf.length) } });
};

test('install, update and uninstall a package game', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whg-'));
  const z1 = makeZip(path.join(tmp, 'a.zip'), { 'index.html': 'v1', 'js/main.js': 'x' });
  const z2 = makeZip(path.join(tmp, 'b.zip'), { 'index.html': 'v2' });
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const inst = new Installer(path.join(tmp, 'games'), fakeFetch({ 'https://x/a.zip': z1, 'https://x/b.zip': z2 }));
  const g1 = { id: 'demo', type: 'package', version: '1.0', entry: 'index.html', package: { url: 'https://x/a.zip', sha256: sha(z1), size: z1.length } };
  assert.equal((await inst.status(g1)).state, 'not-installed');
  const seen = [];
  await inst.install(g1, p => seen.push(p.phase));
  assert.ok(seen.includes('downloading') && seen.includes('done'));
  assert.equal((await inst.status(g1)).state, 'installed');
  assert.equal(fs.readFileSync(await inst.resolve('demo', '/'), 'utf8'), 'v1');
  assert.ok((await inst.resolve('demo', '/js/main.js')).endsWith(path.join('1.0', 'js', 'main.js')));
  assert.equal(await inst.resolve('demo', '/../../../etc/passwd'), null);
  assert.equal(await inst.resolve('demo', '/%2e%2e/%2e%2e/x'), null);

  const g2 = { ...g1, version: '2.0', package: { url: 'https://x/b.zip', sha256: sha(z2), size: z2.length } };
  assert.equal((await inst.status(g2)).state, 'update');
  await inst.install(g2);
  assert.equal(fs.readFileSync(await inst.resolve('demo', '/index.html'), 'utf8'), 'v2');
  assert.ok(!fs.existsSync(path.join(tmp, 'games', 'demo', '1.0')), 'old version removed');

  await inst.uninstall('demo');
  assert.equal((await inst.status(g2)).state, 'not-installed');
});

test('a download that does not match its SHA-256 is refused and leaves the old copy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whg-'));
  const z = makeZip(path.join(tmp, 'a.zip'), { 'index.html': 'v1' });
  const inst = new Installer(path.join(tmp, 'games'), fakeFetch({ 'https://x/a.zip': z }));
  const g = { id: 'demo', type: 'package', version: '1', entry: 'index.html', package: { url: 'https://x/a.zip', sha256: '0'.repeat(64) } };
  await assert.rejects(inst.install(g), /SHA-256/);
  assert.equal((await inst.status(g)).state, 'not-installed');
});

test('a zip with paths that escape its folder is refused', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whg-'));
  const z = makeZip(path.join(tmp, 'evil.zip'), { 'index.html': 'x', '../../escaped.txt': 'gotcha' });
  const sha = crypto.createHash('sha256').update(z).digest('hex');
  const inst = new Installer(path.join(tmp, 'games'), fakeFetch({ 'https://x/e.zip': z }));
  const g = { id: 'evil', type: 'package', version: '1', entry: 'index.html', package: { url: 'https://x/e.zip', sha256: sha } };
  await assert.rejects(inst.install(g));
  assert.ok(!fs.existsSync(path.join(tmp, 'escaped.txt')) && !fs.existsSync(path.join(tmp, 'games', 'escaped.txt')));
  assert.equal((await inst.status(g)).state, 'not-installed');
});

test('a GitHub game installs from the repo zip, takes its version from version.json, and updates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whg-'));
  const url = 'https://codeload.github.com/o/r/zip/refs/heads/main';
  const files = {};
  const inst = new Installer(path.join(tmp, 'games'), async u => fakeFetch(files)(u));
  const g = { id: 'cc', type: 'package', entry: 'index.html', source: { github: 'o/r' }, versionFile: 'version.json', versionKey: 'b',
    package: { url, sha256: null, root: 'public' } };
  files[url] = makeZip(path.join(tmp, '1.zip'), { 'r-main/README.md': 'x', 'r-main/public/index.html': 'one', 'r-main/public/version.json': '{"b":"100"}' });
  await inst.install(g);
  assert.deepEqual(await inst.status(g, '100'), { state: 'installed', installed: '100', latest: '100' });
  assert.equal(fs.readFileSync(await inst.resolve('cc', '/'), 'utf8'), 'one');
  assert.equal(await inst.resolve('cc', '/../README.md'), null);

  files[url] = makeZip(path.join(tmp, '2.zip'), { 'r-main/public/index.html': 'two', 'r-main/public/version.json': '{"b":"101"}' });
  assert.equal((await inst.status(g, '101')).state, 'update');
  inst.inUse.add('cc'); // the game is open: the old build stays on disk until it closes
  await inst.install(g);
  assert.equal(fs.readFileSync(await inst.resolve('cc', '/index.html'), 'utf8'), 'two');
  assert.ok(fs.existsSync(path.join(tmp, 'games', 'cc', '100')));
  fs.mkdirSync(path.join(tmp, 'games', 'cc', 'cache')); fs.writeFileSync(path.join(tmp, 'games', 'cc', 'cache', 'map.bin'), 'x');
  inst.inUse.delete('cc'); await inst.prune('cc');
  assert.ok(!fs.existsSync(path.join(tmp, 'games', 'cc', '100')));
  assert.ok(fs.existsSync(path.join(tmp, 'games', 'cc', 'cache', 'map.bin')), 'prepared data is kept');
});

test('a native game installs from a manifest of parts and updates when the manifest changes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whg-'));
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const zip = makeZip(path.join(tmp, 'g.zip'), { 'Game.exe': 'MZ fake program', 'Game.pck': 'data'.repeat(500) });
  // split into three parts like the build does
  const cut = [0, 700, 1400, zip.length];
  const parts = [];
  const files = {};
  for (let i = 0; i < 3; i++) {
    const b = zip.subarray(cut[i], cut[i + 1]);
    parts.push({ file: `game.zip.00${i}`, size: b.length, sha256: sha(b) });
    files[`https://cdn.example/game.zip.00${i}`] = b;
  }
  const manifest = { v: 1, version: '0.1.7', exe: 'Game.exe', size: zip.length, sha256: sha(zip), parts };
  files['https://cdn.example/manifest.json'] = Buffer.from(JSON.stringify(manifest));
  const inst = new Installer(path.join(tmp, 'games'), fakeFetch(files));
  const g = { id: 'native', name: 'Native', type: 'package', launch: 'exe', entry: 'Game.exe', package: { manifest: 'https://cdn.example/manifest.json', sha256: null, root: '' } };
  const r = await inst.install(g);
  assert.equal(r.version, '0.1.7');
  const got = await inst.installed('native');
  assert.equal(got.entry, 'Game.exe');
  assert.equal(fs.readFileSync(path.join(inst.dir('native'), '0.1.7', 'Game.exe'), 'utf8'), 'MZ fake program');
  assert.equal((await inst.status(g, '0.1.8')).state, 'update');

  // a part that has been tampered with is refused and the installed copy stays
  files['https://cdn.example/game.zip.001'] = Buffer.from('x'.repeat(700));
  manifest.version = '0.1.8';
  files['https://cdn.example/manifest.json'] = Buffer.from(JSON.stringify(manifest));
  await assert.rejects(inst.install(g), /SHA-256/);
  assert.equal((await inst.installed('native')).version, '0.1.7');
});
