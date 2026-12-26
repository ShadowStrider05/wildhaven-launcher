// The game library. A catalog is a small JSON file listing the studio's games. The launcher ships with one
// (assets/catalog.json) and, when the studio API is set up, fetches the current one from it. Adding a game is
// adding an entry: nothing about any game is written into the launcher's code.
//
// Two kinds of game:
//   "web"     the game lives on a website and keeps itself up to date (Copper Crater). The launcher opens it in
//             its own game window, with a saved profile so settings, key bindings and the browser cache stay.
//   "package" the launcher downloads a zip, checks its SHA-256, unpacks it and runs it from disk. Updates are a
//             new "version" and package in the catalog, a push to the game's GitHub repository, or a new build in
//             the game's manifest ("manifestUrl"). With "launch": "exe" the entry is a Windows program (a Godot
//             game, say) that the launcher starts instead of opening a game window.

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const VER_RE = /^[0-9A-Za-z._-]{1,40}$/;

function httpsUrl(u) {
  try { const x = new URL(u); return x.protocol === 'https:' ? x.href : null; } catch { return null; }
}
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
// an image is either a file bundled with the launcher (assets/...) or an https address
function image(v) {
  if (typeof v !== 'string' || !v) return null;
  if (/^https:\/\//.test(v)) return httpsUrl(v);
  if (/^[a-z0-9/_.-]+$/i.test(v) && !v.includes('..') && !v.startsWith('/')) return 'asset:' + v;
  return null;
}

// Discord Rich Presence for a game: its Discord application (the name Discord shows after "Playing") and picture
function cleanDiscord(d) {
  if (!d || typeof d !== 'object') return null;
  const appId = /^\d{15,22}$/.test(String(d.appId || '')) ? String(d.appId) : null;
  const largeImage = typeof d.largeImage === 'string' && (/^[a-z0-9_-]{1,32}$/.test(d.largeImage) ? d.largeImage : httpsUrl(d.largeImage)) || null;
  const largeText = str(d.largeText, 60);
  const details = str(d.details, 128), state = str(d.state, 128); // shown when the game reports nothing itself
  return appId || largeImage ? { appId, largeImage, largeText, details, state } : null;
}

function cleanGame(g) {
  if (!g || typeof g !== 'object' || !ID_RE.test(g.id || '')) return null;
  const out = {
    id: g.id,
    name: str(g.name, 60) || g.id,
    tagline: str(g.tagline, 140),
    developer: str(g.developer, 60),
    description: str(g.description, 2000),
    tags: Array.isArray(g.tags) ? g.tags.filter(t => typeof t === 'string').slice(0, 8).map(t => t.slice(0, 20)) : [],
    cover: image(g.cover),
    // a wide picture for the game page and the library's top banner; the cover (3:4) stays the library tile
    banner: image(g.banner),
    icon: image(g.icon),
    needsInternet: !!g.needsInternet,
    discord: cleanDiscord(g.discord),
    hidden: !!g.hidden,
  };
  if (g.type === 'web') {
    const url = httpsUrl(g.url);
    if (!url) return null;
    Object.assign(out, { type: 'web', url, versionUrl: httpsUrl(g.versionUrl), versionKey: str(g.versionKey, 20) || 'version' });
  } else if (g.type === 'package') {
    const entry = str(g.entry, 120) || 'index.html';
    if (entry.includes('..') || entry.startsWith('/')) return null;
    // prebake: after each install or update the launcher opens the game hidden, once, to prepare data such as built maps
    const common = { type: 'package', entry, size: Number.isFinite(+g.size) ? +g.size : 0, globals: cleanGlobals(g.globals), webUrl: httpsUrl(g.webUrl), prebake: g.prebake === true, prebakeMinutes: Number.isFinite(+g.prebakeMinutes) ? Math.min(180, Math.max(1, +g.prebakeMinutes)) : 20 };
    const src = g.source || {};
    // a native game (a Windows .exe) instead of a web page: the launcher starts the program itself
    if (g.launch === 'exe') {
      if (!/^[A-Za-z0-9 _.-]{1,80}\.exe$/i.test(entry)) return null;
      common.launch = 'exe';
    }
    if (g.manifestUrl) {
      // the game's builds come from a manifest: { version, sha256, size, parts: [{ file, sha256, size }] }; the
      // parts sit next to it and are joined into one zip (hosts like Cloudflare Pages cap a file at 25 MB)
      const manifest = httpsUrl(g.manifestUrl);
      if (!manifest) return null;
      Object.assign(out, common, { package: { manifest, sha256: null, root: '' } });
      if (!out.size && Number.isFinite(+g.size)) out.size = +g.size;
    } else if (src.github) {
      // the game's files straight from a public GitHub repository: every push the site gets, players get too.
      // The version is read from versionUrl (the live site) and from the same file inside the download.
      const versionUrl = httpsUrl(g.versionUrl);
      if (!/^[A-Za-z0-9_.-]{1,40}\/[A-Za-z0-9_.-]{1,100}$/.test(src.github) || !versionUrl) return null;
      const branch = /^[A-Za-z0-9_./-]{1,100}$/.test(src.branch || '') && !String(src.branch).includes('..') ? src.branch : 'main';
      const sub = typeof src.path === 'string' && /^[A-Za-z0-9_./-]{0,200}$/.test(src.path) && !src.path.includes('..') ? src.path.replace(/^\/+|\/+$/g, '') : '';
      const versionFile = typeof g.versionFile === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(g.versionFile) && !g.versionFile.includes('..') ? g.versionFile : 'version.json';
      Object.assign(out, common, {
        source: { github: src.github, branch, path: sub },
        package: { url: `https://codeload.github.com/${src.github}/zip/refs/heads/${branch}`, sha256: null, root: sub },
        versionUrl, versionKey: str(g.versionKey, 20) || 'version', versionFile,
      });
    } else {
      // a zip at a fixed address, checked against its SHA-256; a new release is a new version and package
      const p = g.package || {};
      const url = httpsUrl(p.url);
      if (!url || !SHA_RE.test(String(p.sha256 || '').toLowerCase()) || !VER_RE.test(String(g.version || ''))) return null;
      Object.assign(out, common, {
        version: String(g.version),
        package: { url, sha256: p.sha256.toLowerCase(), root: typeof p.root === 'string' && !p.root.includes('..') ? p.root.replace(/^\/+|\/+$/g, '') : '' },
      });
      if (!out.size && Number.isFinite(+p.size)) out.size = +p.size;
    }
  } else return null;
  return out;
}

function cleanGlobals(g) {
  const out = {};
  if (!g || typeof g !== 'object') return out;
  for (const [k, v] of Object.entries(g)) {
    if (/^[A-Z][A-Z0-9_]{0,30}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) out[k] = typeof v === 'string' ? v.slice(0, 500) : v;
  }
  return out;
}

function cleanCatalog(raw) {
  const games = [];
  const seen = new Set();
  for (const g of (raw && Array.isArray(raw.games) ? raw.games : [])) {
    const c = cleanGame(g);
    if (c && !seen.has(c.id)) { seen.add(c.id); games.push(c); }
  }
  return { games };
}

// news items, shown as plain text (never as HTML)
function cleanNews(raw) {
  const items = [];
  for (const n of (raw && Array.isArray(raw.items) ? raw.items : [])) {
    if (!n || typeof n.title !== 'string') continue;
    const date = /^\d{4}-\d{2}-\d{2}/.test(n.date || '') ? String(n.date).slice(0, 10) : '';
    items.push({
      id: str(String(n.id ?? ''), 60),
      game: typeof n.game === 'string' && ID_RE.test(n.game) ? n.game : null,
      tag: ['update', 'patch', 'studio', 'event', 'news'].includes(n.tag) ? n.tag : 'news',
      date,
      time: typeof n.time === 'string' && !isNaN(Date.parse(n.time)) && /^\d{4}-\d{2}-\d{2}T/.test(n.time) ? new Date(n.time).toISOString() : '',
      build: n.build == null ? '' : str(String(n.build), 40),
      title: str(n.title, 140),
      body: str(n.body, 6000),
      link: httpsUrl(n.link),
    });
  }
  // newest first: by time where a post has one (hourly patch notes), otherwise by day
  const when = n => n.time || (n.date ? n.date + 'T00:00:00.000Z' : '');
  items.sort((a, b) => when(b).localeCompare(when(a)));
  return { items: items.slice(0, 100) };
}

module.exports = { cleanCatalog, cleanGame, cleanNews, cleanGlobals, httpsUrl };
