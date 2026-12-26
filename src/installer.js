// Installs, updates and removes "package" games, like a Steam library: download, check, unpack into a fresh
// folder, then switch over. A failed or tampered download never replaces a working copy, and a game that is
// running keeps its files until it closes.
//
// Two sources:
//   zip     a zip at a fixed address with a SHA-256 in the catalog; its version is the catalog's "version"
//   github  a public GitHub repository's branch (downloaded over HTTPS from GitHub); its version is read from
//           the game's own version file inside the download, e.g. Copper Crater's version.json { "b": ... }
//
// Layout on disk (inside the launcher's user data folder):
// Each game gets its own folder in the game library, apart from the launcher (like Steam's library folder):
//   <library>/<Game Name>/installed.json   { version, entry, globals, installedAt }
//   <library>/<Game Name>/<version>/...    the unpacked game
// Where each game went is remembered in locations.json, so changing the library folder later only affects new installs.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const { once } = require('events');
const yauzl = require('yauzl');

const MAX_FILES = 20000;
const MAX_UNPACKED = 8 * 1024 ** 3; // 8 GB
const VER_RE = /^[0-9A-Za-z._-]{1,40}$/;

class Installer {
  // root: where locations.json lives. library(): the folder new games go in. folderName(game): the game's folder name.
  constructor(root, fetchImpl = globalThis.fetch, { library = () => root, folderName = g => g.id } = {}) {
    this.root = root;
    this.fetch = fetchImpl;
    this.library = library;
    this.folderName = folderName;
    this.locFile = path.join(root, 'locations.json');
    try { this.locations = JSON.parse(fs.readFileSync(this.locFile, 'utf8')) || {}; } catch { this.locations = {}; }
    this.busy = new Map();    // id -> AbortController
    this.inUse = new Set();   // ids whose game window is open (old versions wait to be removed)
  }

  dir(id) { return this.locations[id] || path.join(this.root, id); }
  async saveLocations() { await fsp.mkdir(this.root, { recursive: true }); await writeJson(this.locFile, this.locations); }

  async installed(id) {
    try {
      const j = JSON.parse(await fsp.readFile(path.join(this.dir(id), 'installed.json'), 'utf8'));
      if (j && VER_RE.test(j.version || '') && fs.existsSync(path.join(this.dir(id), j.version))) return j;
    } catch {}
    return null;
  }

  // what the launcher shows on the game's button. `latest` is the newest version known (null = unknown/offline)
  async status(game, latest = game.version || null) {
    if (game.type !== 'package') return { state: 'ready' };
    if (this.busy.has(game.id)) return { state: 'installing' };
    const inst = await this.installed(game.id);
    if (!inst) return { state: 'not-installed', size: game.size, latest };
    if (latest && String(latest) !== inst.version) return { state: 'update', installed: inst.version, latest: String(latest), size: game.size };
    return { state: 'installed', installed: inst.version, latest };
  }

  async install(game, onProgress = () => {}) {
    if (game.type !== 'package') throw new Error('Only installable games can be installed');
    if (this.busy.has(game.id)) throw new Error('Already installing');
    const ac = new AbortController();
    this.busy.set(game.id, ac);
    // an installed game updates in place; a new install goes into the library folder
    const gdir = (await this.installed(game.id)) ? this.dir(game.id) : freeFolder(path.join(this.library(), this.folderName(game)));
    const stamp = Date.now().toString(36);
    const zipPath = path.join(gdir, `download-${stamp}.zip`);
    const tmpDir = path.join(gdir, `unpacking-${stamp}`);
    try {
      await fsp.mkdir(gdir, { recursive: true });
      let manifest = null;
      if (game.package.manifest) {
        manifest = await this.manifest(game.package.manifest, ac.signal);
        await this.downloadParts(game.package.manifest, manifest, zipPath, ac.signal, onProgress);
      } else {
        await this.download(game.package, zipPath, ac.signal, onProgress);
      }
      onProgress({ phase: 'unpacking', done: 0, total: 0 });
      await unzip(zipPath, tmpDir, n => onProgress({ phase: 'unpacking', done: n, total: 0 }));

      // a GitHub download wraps everything in one folder (repo-branch/); then take the game's own folder
      let base = tmpDir;
      const top = await fsp.readdir(base, { withFileTypes: true });
      if (game.source && top.length === 1 && top[0].isDirectory()) base = path.join(base, top[0].name);
      if (game.package.root) base = path.join(base, game.package.root);
      if (!base.startsWith(tmpDir) || !fs.existsSync(path.join(base, game.entry))) throw new Error(`The download has no ${game.entry}`);

      let version = manifest ? manifest.version : game.version;
      if (!version) {
        try { version = String(JSON.parse(await fsp.readFile(path.join(base, game.versionFile), 'utf8'))[game.versionKey]); } catch {}
        if (!VER_RE.test(version || '')) version = 'v' + stamp;
      }
      const prev = this.locations[game.id] === gdir ? await this.installed(game.id) : null;
      if (prev && prev.version === version) { onProgress({ phase: 'done' }); return { version, unchanged: true }; }
      const final = path.join(gdir, version);
      await fsp.rm(final, { recursive: true, force: true });
      await fsp.rename(base, final);
      await writeJson(path.join(gdir, 'installed.json'), { id: game.id, name: game.name, version, entry: game.entry, globals: game.globals || {}, installedAt: new Date().toISOString() });
      if (this.locations[game.id] !== gdir) { this.locations[game.id] = gdir; await this.saveLocations(); }
      await this.prune(game.id);
      onProgress({ phase: 'done', version });
      return { version };
    } catch (e) {
      onProgress({ phase: 'error', message: String(e.message || e) });
      throw e;
    } finally {
      this.busy.delete(game.id);
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // remove versions other than the installed one, unless the game is open right now
  async prune(id) {
    if (this.inUse.has(id)) return;
    const inst = await this.installed(id);
    if (!inst) return;
    let names = [];
    try { names = await fsp.readdir(this.dir(id)); } catch { return; }
    for (const n of names) {
      if (n === inst.version || n === 'installed.json' || n === 'cache' || n.endsWith('.ico')) continue;
      await fsp.rm(path.join(this.dir(id), n), { recursive: true, force: true }).catch(() => {});
    }
  }

  cancel(id) { this.busy.get(id)?.abort(); }

  async uninstall(id) {
    if (this.busy.has(id)) throw new Error('Still installing');
    const dir = this.dir(id);
    // only ever delete a folder this launcher made for the game (it holds our installed.json)
    if (fs.existsSync(path.join(dir, 'installed.json'))) await fsp.rm(dir, { recursive: true, force: true });
    delete this.locations[id];
    await this.saveLocations();
  }

  async download(pkg, dest, signal, onProgress) {
    const r = await this.fetch(pkg.url, { signal, redirect: 'follow' });
    if (!r.ok || !r.body) throw new Error(`Download failed (${r.status})`);
    const total = +r.headers.get('content-length') || 0;
    const hash = crypto.createHash('sha256');
    let done = 0, last = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk); done += chunk.length;
        const now = Date.now();
        if (now - last > 150) { last = now; onProgress({ phase: 'downloading', done, total }); }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(r.body), meter, fs.createWriteStream(dest), { signal });
    onProgress({ phase: 'downloading', done, total: total || done });
    if (pkg.sha256 && hash.digest('hex') !== pkg.sha256) throw new Error('The download did not match the catalog (SHA-256 check failed)');
  }

  // a game's build manifest: { version, sha256, size, parts: [{ file, sha256, size }] }
  async manifest(url, signal) {
    const r = await this.fetch(url, { signal, cache: 'no-store' });
    if (!r.ok) throw new Error(`Could not read the game's build list (${r.status})`);
    const m = await r.json();
    if (!m || !VER_RE.test(String(m.version || '')) || !/^[a-f0-9]{64}$/.test(String(m.sha256 || '')) || !Array.isArray(m.parts) || !m.parts.length || m.parts.length > 400) throw new Error('The game\'s build list is not valid');
    for (const p of m.parts) {
      if (!p || !/^[A-Za-z0-9._-]{1,80}$/.test(String(p.file || '')) || !/^[a-f0-9]{64}$/.test(String(p.sha256 || ''))) throw new Error('The game\'s build list is not valid');
    }
    return { version: String(m.version), sha256: m.sha256, size: +m.size || 0, parts: m.parts.map(p => ({ file: p.file, sha256: p.sha256, size: +p.size || 0 })) };
  }

  // fetch every part in order into one zip, checking each part and then the whole file
  async downloadParts(manifestUrl, m, dest, signal, onProgress) {
    const total = m.size || m.parts.reduce((a, p) => a + p.size, 0);
    const whole = crypto.createHash('sha256');
    const out = fs.createWriteStream(dest);
    let done = 0, last = 0;
    try {
      for (const p of m.parts) {
        const url = new URL(p.file, manifestUrl).href;
        if (!url.startsWith('https:')) throw new Error('Game downloads must use https');
        const r = await this.fetch(url, { signal, redirect: 'follow' });
        if (!r.ok || !r.body) throw new Error(`Download failed (${r.status})`);
        const h = crypto.createHash('sha256');
        for await (const chunk of Readable.fromWeb(r.body)) {
          if (signal.aborted) throw new Error('Cancelled');
          h.update(chunk); whole.update(chunk); done += chunk.length;
          if (!out.write(chunk)) await once(out, 'drain');
          const now = Date.now();
          if (now - last > 150) { last = now; onProgress({ phase: 'downloading', done, total }); }
        }
        if (h.digest('hex') !== p.sha256) throw new Error('A download part did not match the build list (SHA-256 check failed)');
      }
    } finally {
      await new Promise(res => out.end(res));
    }
    onProgress({ phase: 'downloading', done, total: total || done });
    if (whole.digest('hex') !== m.sha256) throw new Error('The download did not match the build list (SHA-256 check failed)');
  }

  // the file a game asks for, as a path on disk, or null if it is outside the game's folder.
  // It always answers from the newest installed version, so a running game picks up an update at its next reload.
  async resolve(id, urlPath) {
    const inst = await this.installed(id);
    if (!inst) return null;
    const base = path.join(this.dir(id), inst.version);
    let rel;
    try { rel = decodeURIComponent(urlPath.replace(/^\/+/, '')); } catch { return null; }
    if (!rel) rel = inst.entry || 'index.html';
    else if (rel.endsWith('/')) rel += 'index.html';
    const full = path.resolve(base, rel);
    if (full !== base && !full.startsWith(base + path.sep)) return null;
    return full;
  }
}

// a folder that is empty, missing, or already ours, so nothing of the player's is ever mixed in or removed
function freeFolder(dir) {
  for (let i = 1; ; i++) {
    const d = i === 1 ? dir : `${dir} (${i})`;
    if (!fs.existsSync(d) || fs.existsSync(path.join(d, 'installed.json'))) return d;
    try { if (fs.readdirSync(d).length === 0) return d; } catch {}
  }
}

async function writeJson(file, obj) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fsp.rename(tmp, file);
}

// unpack a zip, refusing any entry that would land outside `dest` (zip slip), links, and zip bombs
function unzip(zipPath, dest, onEntry = () => {}) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (err, zip) => {
      if (err) return reject(err);
      let count = 0, bytes = 0;
      const fail = e => { zip.close(); reject(e); };
      zip.on('error', reject);
      zip.on('end', () => resolve(count));
      zip.on('entry', entry => {
        const name = entry.fileName;
        const full = path.resolve(dest, name);
        if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..') || (full !== dest && !full.startsWith(dest + path.sep))) return fail(new Error('Unsafe path in download: ' + name));
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) return fail(new Error('Links are not allowed in a game download'));
        if (++count > MAX_FILES) return fail(new Error('Too many files in download'));
        bytes += entry.uncompressedSize;
        if (bytes > MAX_UNPACKED) return fail(new Error('Download unpacks too large'));
        if (/\/$/.test(name)) { fs.mkdir(full, { recursive: true }, e => (e ? fail(e) : zip.readEntry())); return; }
        fs.mkdir(path.dirname(full), { recursive: true }, e => {
          if (e) return fail(e);
          zip.openReadStream(entry, (e2, rs) => {
            if (e2) return fail(e2);
            pipeline(rs, fs.createWriteStream(full)).then(() => { onEntry(count); zip.readEntry(); }, fail);
          });
        });
      });
      zip.readEntry();
    });
  });
}

module.exports = { Installer, unzip };
