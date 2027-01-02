// WildHavenGames: the main process. It owns the launcher window, the game windows, installs and updates,
// the player's sign-in and the launcher's own updates. The launcher page (renderer/) only talks to it through
// the small, checked API in preload.js.

const { app, BrowserWindow, ipcMain, shell, protocol, net, session, safeStorage, Menu, nativeTheme, nativeImage, dialog, powerSaveBlocker } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { pathToFileURL } = require('url');
const http = require('http');
const crypto = require('crypto');
const { cleanCatalog, cleanNews, httpsUrl } = require('./catalog');
const { Installer } = require('./installer');
const { Api } = require('./api');
const config = require('./config.json');
const { Presence } = require('./discord');
// Discord status ("Playing Copper Crater"): switched on per game by a Discord Application ID in the catalog, or for all games in config.json
const presence = new Presence(config.discordAppId || null);
const ASSET_BASE = String(config.catalogUrl || '').replace(/\/[^/]*$/, '');
const iconUrl = game => (game.icon && game.icon.startsWith('asset:') ? (ASSET_BASE ? ASSET_BASE + '/' + game.icon.slice(6) : null) : game.icon || null);

const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'assets', 'icon-512.png');

// Laptops with two graphics chips: ask for the gaming GPU, not the weak built-in one
app.commandLine.appendSwitch('force_high_performance_gpu');
nativeTheme.themeSource = 'dark';

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'whg', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
]);

// development only: keep test runs apart from a real install
if (!app.isPackaged && process.env.WHG_USER_DATA) app.setPath('userData', process.env.WHG_USER_DATA);

// Settings that have to be in place before the engine starts (the rest load later)
const bootSettings = (() => { try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')); } catch { return {}; } })();
// Memory: in Electron the JavaScript object heap of a page stops at about 4 GB whatever --max-old-space-size says
// (tested Dec 2026: the limit and the crash point stay the same), but typed arrays and SharedArrayBuffers live outside
// it and can use far more (6 GB held in a test). Big game worlds belong in typed arrays; games read this PC's memory
// from WHG.pc.ramGB to decide how much to use.
const RAM_MB = Math.round(os.totalmem() / 1024 / 1024);
// Use the graphics card even when its driver is on Chrome's blocklist, unless the player turned that off in Settings
// (if a driver crashes with it, turning it off and restarting the launcher falls back to the safe path).
if (bootSettings.gpuBlocklistOverride !== false) app.commandLine.appendSwitch('ignore-gpu-blocklist');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;                 // the launcher window
const running = new Map();      // game id -> its BrowserWindow
const gameContents = new Map(); // webContents id -> { id, prebake } for every game window, shown or hidden
let catalog = { games: [] };
let news = { items: [] };
let settings = { fullscreen: true, minimizeOnPlay: true, autoUpdateGames: true, discordPresence: true, gameShortcuts: true, gpuBlocklistOverride: true, libraryDir: null, lastBuild: {} };
let account = null;             // { token, user } or { guest: true, user: { name } }
let launcherUpdate = { state: 'idle' };
let installer, api;
let authCfg = { google: false, googleClientId: null }; // what sign-in options the server has switched on

const userFile = n => path.join(app.getPath('userData'), n);
async function readJson(file, fallback) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; } }
async function writeJson(file, obj) { const t = file + '.tmp'; await fsp.writeFile(t, JSON.stringify(obj, null, 2)); await fsp.rename(t, file); }
const saveSettings = () => writeJson(userFile('settings.json'), settings).catch(() => {});
const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };

// ---------------- library and news: the bundled copy first, then the studio API's if it answers
async function loadLibrary() {
  catalog = cleanCatalog(await readJson(path.join(ROOT, 'assets', 'catalog.json'), {}));
  news = cleanNews(await readJson(path.join(ROOT, 'assets', 'news.json'), {}));
  // newest copies: the studio API if it's set up, otherwise the files in the launcher's GitHub repository,
  // so a game or a news post added there reaches every launcher without a new launcher release
  const getJson = async url => { const r = await net.fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return r.json(); };
  const fromApi = async f => (api.enabled ? f() : Promise.reject(new Error('no api')));
  for (const get of [() => fromApi(() => api.catalog()), () => getJson(config.catalogUrl)]) {
    try { const c = cleanCatalog(await get()); if (c.games.length) { catalog = c; break; } } catch {}
  }
  for (const get of [() => fromApi(() => api.news()), () => getJson(config.newsUrl)]) {
    try { const n = cleanNews(await get()); if (n.items.length) { news = n; break; } } catch {}
  }
}
const gameById = id => catalog.games.find(g => g.id === id);

// the build a web game's site is serving now (Copper Crater's version.json)
async function webBuild(game) {
  if (!game.versionUrl) return null;
  try {
    const r = await net.fetch(game.versionUrl + (game.versionUrl.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    const v = j && j[game.versionKey];
    return v == null ? null : String(v).slice(0, 40);
  } catch { return null; }
}

// the newest version of a game: the catalog's for a zip, the live site's version file for a GitHub game
async function latestVersion(game) {
  if (game.type !== 'package') return null;
  if (game.package && game.package.manifest) {
    try { return (await installer.manifest(game.package.manifest)).version; } catch { return null; }
  }
  return game.version || (await webBuild(game));
}

async function gameStatus(id) {
  const game = gameById(id);
  if (!game) return { state: 'missing' };
  const latest = game.type === 'package' ? await latestVersion(game) : null;
  const s = await installer.status(game, latest);
  s.autoUpdate = !!settings.autoUpdateGames;
  s.running = running.has(id);
  if (game.type === 'web') {
    s.build = await webBuild(game);
    s.online = s.build != null;
    s.lastPlayedBuild = settings.lastBuild[id] || null;
    s.updatedSinceLastPlay = !!(s.build && s.lastPlayedBuild && s.build !== s.lastPlayedBuild);
  }
  return s;
}

// ---------------- this PC, for games that size themselves to it (memory, processor, graphics card)
let gpuName = null;
async function readGpu() {
  try {
    const info = await app.getGPUInfo('complete');
    const r = info?.auxAttributes?.glRenderer || '';
    const m = /ANGLE \(([^,]*),\s*([^,(]*)/.exec(r);
    gpuName = (m ? m[2].replace(/\s+(Direct3D|OpenGL|Vulkan|Metal).*$/i, '') : info?.gpuDevice?.find(d => d.active)?.deviceString || r || '').trim().slice(0, 120) || null;
  } catch {}
}
const pcInfo = () => ({ ramGB: Math.round(RAM_MB / 1024), cpuCores: os.cpus().length, cpuModel: (os.cpus()[0]?.model || '').trim().slice(0, 120), gpu: gpuName, platform: process.platform });

// ---------------- the game library on disk
const defaultLibrary = () => path.join(app.getPath('home'), 'WildHavenGames Games');
const libraryDir = () => settings.libraryDir || defaultLibrary();
const folderName = game => (game.name || game.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim().slice(0, 60) || game.id;
const gameIco = id => path.join(installer.dir(id), 'game.ico');

// the game's own icon (.ico with one 256 px PNG inside), for its window, taskbar button and shortcuts
async function writeGameIcon(game) {
  try {
    const src = game.icon || game.cover;
    let img;
    if (src && src.startsWith('asset:')) img = nativeImage.createFromPath(path.join(ROOT, 'assets', src.slice(6)));
    else if (src) { const r = await net.fetch(src); if (r.ok) img = nativeImage.createFromBuffer(Buffer.from(await r.arrayBuffer())); }
    if (!img || img.isEmpty()) return null;
    const png = img.resize({ width: 256, height: 256, quality: 'best' }).toPNG();
    const head = Buffer.alloc(22);
    head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);       // icon file, one image
    head.writeUInt8(0, 6); head.writeUInt8(0, 7); head.writeUInt8(0, 8); head.writeUInt8(0, 9); // 256x256
    head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12); head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18);
    await fsp.writeFile(gameIco(game.id), Buffer.concat([head, png]));
    return gameIco(game.id);
  } catch { return null; }
}

// Desktop and Start menu shortcuts that start the game straight away (Windows)
function shortcutPaths(game) {
  const name = folderName(game) + '.lnk';
  return [path.join(app.getPath('desktop'), name), path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'WildHavenGames', name)];
}
async function makeShortcuts(game) {
  if (process.platform !== 'win32' || !settings.gameShortcuts) return;
  const icon = fs.existsSync(gameIco(game.id)) ? gameIco(game.id) : process.execPath;
  for (const lnk of shortcutPaths(game)) {
    try {
      await fsp.mkdir(path.dirname(lnk), { recursive: true });
      shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', {
        target: process.execPath, args: `--play=${game.id}`, description: `Play ${game.name}`,
        icon, iconIndex: 0, appUserModelId: 'com.wildhavengames.game.' + game.id, cwd: path.dirname(process.execPath),
      });
    } catch {}
  }
}
async function removeShortcuts(game) {
  if (process.platform !== 'win32') return;
  for (const lnk of shortcutPaths(game)) await fsp.rm(lnk, { force: true }).catch(() => {});
}

// ---------------- game windows
function gamePartition(id) { return 'persist:game-' + id; }

// whg://<game id>/... serves an installed game's files from its folder, always the newest installed build
function ensureGameProtocol(game, ses) {
  if (ses.__whg) return;
  const id = game.id;
  ses.protocol.handle('whg', async req => {
    const u = new URL(req.url);
    if (u.host !== id) return new Response('Not found', { status: 404 });
    // the game asks for its version file about once a minute to look for updates: use that moment to check too
    if (u.pathname === '/' + game.versionFile) checkGameUpdate(id, 60000);
    const file = await installer.resolve(id, u.pathname);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('Not found', { status: 404 });
    // cross-origin isolated (SharedArrayBuffer, threads); credentialless still lets the page load scripts and fonts
    // from the web (three.js, Google Fonts) without them sending special headers
    const r = await net.fetch(pathToFileURL(file).href);
    const h = new Headers(r.headers);
    h.set('cross-origin-opener-policy', 'same-origin');
    h.set('cross-origin-embedder-policy', 'credentialless');
    h.set('cross-origin-resource-policy', 'same-origin');
    return new Response(r.body, { status: r.status, headers: h });
  });
  ses.__whg = true;
}

function lockDownSession(ses, allowOrigin) {
  const ok = new Set(['pointerLock', 'fullscreen', 'clipboard-sanitized-write', 'keyboardLock']);
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(ok.has(perm)));
  ses.setPermissionCheckHandler((_wc, perm) => ok.has(perm));
  ses.on('will-download', e => e.preventDefault());
  ses.__allowOrigin = allowOrigin;
}

function openExternal(url) { const u = httpsUrl(url); if (u) shell.openExternal(u); }

async function play(id) {
  const game = gameById(id);
  if (!game) throw new Error('Unknown game');
  if (running.has(id)) { const w = running.get(id); if (w.isMinimized()) w.restore(); w.focus(); return; }

  if (game.launch === 'exe') return playNative(game);
  const partition = gamePartition(id);
  const ses = session.fromPartition(partition);
  let startUrl, origin, globals = {};
  if (game.type === 'web') {
    startUrl = game.url; origin = new URL(game.url).origin;
  } else {
    const inst = await installer.installed(id);
    if (!inst) throw new Error('Install the game first');
    globals = inst.globals || {};
    origin = `whg://${id}`;
    startUrl = `whg://${id}/${inst.entry || 'index.html'}`;
    ensureGameProtocol(game, ses);
  }
  lockDownSession(ses, origin);

  const who = account?.user?.name || account?.user?.username || null;
  const launcherInfo = { isLauncher: true, launcher: app.getVersion(), launcherVersion: app.getVersion(), player: who, guest: !!account?.guest, pc: pcInfo() };
  if (prebakeRuns.has(id)) prebakeRuns.get(id).cancel(); // playing now matters more than preparing ahead
  const gw = new BrowserWindow({
    width: 1600, height: 900, minWidth: 960, minHeight: 600, show: false,
    backgroundColor: '#000000', title: game.name, icon: fs.existsSync(gameIco(id)) ? gameIco(id) : ICON, autoHideMenuBar: true,
    fullscreen: !!settings.fullscreen,
    webPreferences: {
      partition, preload: path.join(__dirname, 'game-preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      backgroundThrottling: false, spellcheck: false,
      additionalArguments: ['--whg-env=' + Buffer.from(JSON.stringify({ globals, launcherInfo, cache: game.type === 'package' })).toString('base64')],
    },
  });
  gw.setMenu(null);
  const wcId = gw.webContents.id;
  gameContents.set(wcId, { id, prebake: false });
  gw.on('closed', () => { gameContents.delete(wcId); releaseAwake(wcId); });
  // on Windows the game gets its own taskbar button and icon, apart from the launcher
  if (process.platform === 'win32' && fs.existsSync(gameIco(id))) {
    try { gw.setAppDetails({ appId: 'com.wildhavengames.game.' + id, appIconPath: gameIco(id), relaunchCommand: `"${process.execPath}" --play=${id}`, relaunchDisplayName: game.name }); } catch {}
  }
  running.set(id, gw);
  installer.inUse.add(id);

  // the game stays on its own site; anything else opens in the player's normal browser
  gw.webContents.on('will-navigate', (e, url) => { if (sameOrigin(url, origin)) return; e.preventDefault(); openExternal(url); });
  gw.webContents.on('will-redirect', (e, url) => { if (!sameOrigin(url, origin)) { e.preventDefault(); openExternal(url); } });
  gw.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  gw.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { e.preventDefault(); gw.setFullScreen(!gw.isFullScreen()); }
    else if (input.key === 'F5') { e.preventDefault(); gw.webContents.reload(); }
    else if (!app.isPackaged && input.key === 'I' && input.control && input.shift) { gw.webContents.toggleDevTools(); }
  });
  gw.once('ready-to-show', () => gw.show());
  gw.on('page-title-updated', e => e.preventDefault());
  gw.on('closed', async () => {
    presence.stop(id);
    running.delete(id);
    installer.inUse.delete(id);
    installer.prune(id).catch(() => {});
    if (needsPrebake.has(id)) setTimeout(() => prebake(gameById(id)), 3000);
    send('game:closed', id);
    if (win && !win.isDestroyed() && !startedFromShortcut) { if (win.isMinimized()) win.restore(); win.show(); }
    startedFromShortcut = false;
  });

  if (game.type === 'web') {
    const b = await webBuild(game);
    if (b) { settings.lastBuild[id] = b; saveSettings(); }
  }
  presence.start({ ...game, iconUrl: iconUrl(game) });
  await gw.loadURL(startUrl).catch(err => { if (!gw.isDestroyed()) gw.loadURL('data:text/html,' + encodeURIComponent(offlinePage(game, err))); });
  if (settings.minimizeOnPlay && win && !win.isDestroyed()) win.minimize();
  send('game:started', id);
}

// a native game (Windows .exe, e.g. a Godot game): start the program from its install folder and treat it as
// running until it exits, so updates wait and Discord shows it
async function playNative(game) {
  const id = game.id;
  const inst = await installer.installed(id);
  if (!inst) throw new Error('Install the game first');
  const dir = path.join(installer.dir(id), inst.version);
  const exe = path.resolve(dir, inst.entry || game.entry);
  if (!exe.startsWith(dir + path.sep) || !fs.existsSync(exe)) throw new Error('The game files are missing; reinstall the game');
  const { spawn } = require('child_process');
  const args = settings.fullscreen ? ['--fullscreen'] : [];
  const child = spawn(exe, args, { cwd: dir, detached: false, stdio: 'ignore', windowsHide: false });
  const handle = { native: true, isMinimized: () => false, restore() {}, focus() {} };
  running.set(id, handle);
  installer.inUse.add(id);
  if (prebakeRuns.has(id)) prebakeRuns.get(id).cancel();
  presence.start({ ...game, iconUrl: iconUrl(game) }, child.pid || process.pid); // Discord ties the status to the game's own process
  let ended = false;
  const done = () => {
    if (ended) return; ended = true;
    presence.stop(id);
    running.delete(id);
    installer.inUse.delete(id);
    installer.prune(id).catch(() => {});
    send('game:closed', id);
    if (win && !win.isDestroyed() && !startedFromShortcut) { if (win.isMinimized()) win.restore(); win.show(); }
    startedFromShortcut = false;
  };
  child.on('exit', done);
  child.on('error', err => { done(); dialog.showErrorBox(game.name, `The game could not start: ${err.message}`); });
  if (settings.minimizeOnPlay && win && !win.isDestroyed()) win.minimize();
  send('game:started', id);
}

function sameOrigin(url, origin) { try { return new URL(url).origin === origin || url.startsWith(origin + '/'); } catch { return false; } }

function offlinePage(game, err) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset="utf-8"><title>${esc(game.name)}</title><body style="background:#14130f;color:#efe8d8;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0">
  <div style="max-width:480px;text-align:center"><h2 style="color:#e39a5f">${esc(game.name)} couldn't load</h2>
  <p>${game.needsInternet ? 'This game needs an internet connection. Check that you are online, then press F5 to try again.' : 'Press F5 to try again.'}</p>
  <p style="color:#b8ae98;font-size:13px">${esc(err && err.message || '')}</p></div></body>`;
}

// ---------------- installing and updating games (Steam-style: updates download by themselves)
async function installGame(game) {
  const r = await installer.install(game, p => send('game:progress', { id: game.id, ...p }));
  if (!r.unchanged || !fs.existsSync(gameIco(game.id))) { await writeGameIcon(game); await makeShortcuts(game); }
  if (!r.unchanged) {
    // data made for the old build doesn't fit the new one; make it again ahead of time
    await fsp.rm(cacheDir(game.id), { recursive: true, force: true }).catch(() => {});
    if (game.prebake) { needsPrebake.add(game.id); if (!running.has(game.id)) prebake(game); }
  }
  send('game:installed', { id: game.id, version: r.version });
  return r;
}
const lastCheck = new Map();
// look for a newer version of an installed game and fetch it in the background
async function checkGameUpdate(id, minGap = 0) {
  const game = gameById(id);
  if (!game || game.type !== 'package' || !settings.autoUpdateGames) return;
  if (Date.now() - (lastCheck.get(id) || 0) < minGap || installer.busy.has(id)) return;
  lastCheck.set(id, Date.now());
  const inst = await installer.installed(id);
  if (!inst) return;
  const latest = await latestVersion(game);
  if (latest && latest !== inst.version) await installGame(game).catch(() => {});
}
async function checkAllGameUpdates() { for (const g of catalog.games) await checkGameUpdate(g.id).catch(() => {}); }

// ---------------- ready-made game data (built maps and the like), kept in the game's install folder
const cacheDir = id => path.join(installer.dir(id), 'cache');
const CACHE_KEY = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_ENTRY = 1024 ** 3, MAX_CACHE = 8 * 1024 ** 3; // 1 GB an entry, 8 GB a game
async function cacheSize(id) {
  let total = 0, files = 0;
  try { for (const n of await fsp.readdir(cacheDir(id))) { try { total += (await fsp.stat(path.join(cacheDir(id), n))).size; files++; } catch {} } } catch {}
  return { bytes: total, files };
}
const needsPrebake = new Set();   // games whose data should be prepared once they're closed
const prebakeRuns = new Map();    // game id -> { cancel }
function gameFor(e) { return gameContents.get(e.sender.id) || null; }

ipcMain.handle('gamecache:get', async (e, key) => {
  const g = gameFor(e); if (!g || !CACHE_KEY.test(String(key))) return null;
  try { const b = await fsp.readFile(path.join(cacheDir(g.id), key)); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); } catch { return null; }
});
ipcMain.handle('gamecache:put', async (e, key, data) => {
  const g = gameFor(e); if (!g || !CACHE_KEY.test(String(key))) return false;
  const buf = data instanceof ArrayBuffer ? Buffer.from(data) : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : typeof data === 'string' ? Buffer.from(data, 'utf8') : null;
  if (!buf || buf.length > MAX_ENTRY || !(await installer.installed(g.id))) return false;
  const dir = cacheDir(g.id);
  await fsp.mkdir(dir, { recursive: true });
  let total = 0; for (const n of await fsp.readdir(dir)) { try { total += (await fsp.stat(path.join(dir, n))).size; } catch {} }
  if (total + buf.length > MAX_CACHE) return false;
  const tmp = path.join(dir, key + '.tmp' + process.pid);
  await fsp.writeFile(tmp, buf); await fsp.rename(tmp, path.join(dir, key));
  return true;
});
ipcMain.handle('gamecache:delete', async (e, key) => {
  const g = gameFor(e); if (!g || !CACHE_KEY.test(String(key))) return false;
  await fsp.rm(path.join(cacheDir(g.id), key), { force: true }); return true;
});
ipcMain.handle('gamecache:list', async e => {
  const g = gameFor(e); if (!g) return [];
  const out = [];
  try { for (const n of await fsp.readdir(cacheDir(g.id))) { if (!CACHE_KEY.test(n)) continue; try { out.push({ key: n, size: (await fsp.stat(path.join(cacheDir(g.id), n))).size }); } catch {} } } catch {}
  return out;
});
ipcMain.handle('gamecache:size', async e => { const g = gameFor(e); return g ? (await cacheSize(g.id)).bytes : 0; });
// keep the PC awake (no sleep, no throttling) while a game asks, such as while it hosts a match
const awake = new Map(); // webContents id -> powerSaveBlocker id
// the game says what the player is doing, for Discord: { details: 'Frontline · Calder Basin', state: 'In a match' }
ipcMain.handle('game:activity', (e, report) => {
  const g = gameFor(e); if (!g || g.prebake) return false;
  presence.report(g.id, report);
  return true;
});
ipcMain.handle('game:keep-awake', (e, on) => {
  const g = gameFor(e); if (!g) return false;
  const was = awake.get(e.sender.id);
  if (on && was == null) awake.set(e.sender.id, powerSaveBlocker.start('prevent-app-suspension'));
  if (!on && was != null) { powerSaveBlocker.stop(was); awake.delete(e.sender.id); }
  return !!on;
});
function releaseAwake(wcId) { const b = awake.get(wcId); if (b != null) { powerSaveBlocker.stop(b); awake.delete(wcId); } }
ipcMain.handle('gamecache:prebake-progress', (e, text, k) => { const g = gameFor(e); if (g?.prebake) send('game:progress', { id: g.id, phase: 'preparing', text, done: Math.max(0, Math.min(1, k)), total: 1 }); });
ipcMain.handle('gamecache:prebake-done', (e, ok) => { const g = gameFor(e); if (g?.prebake) prebakeRuns.get(g.id)?.finish(ok); });

// open the game hidden, once, so it can prepare its data (the game sees WHG.prebake and calls WHG.prebakeDone())
async function prebake(game) {
  if (!game || !game.prebake || prebakeRuns.has(game.id) || running.has(game.id)) return;
  const inst = await installer.installed(game.id);
  if (!inst) return;
  needsPrebake.delete(game.id);
  const partition = gamePartition(game.id);
  ensureGameProtocol(game, session.fromPartition(partition));
  const pw = new BrowserWindow({
    show: false, width: 1280, height: 720, paintWhenInitiallyHidden: true,
    webPreferences: {
      partition, preload: path.join(__dirname, 'game-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: ['--whg-env=' + Buffer.from(JSON.stringify({ globals: inst.globals || {}, launcherInfo: { isLauncher: true, launcher: app.getVersion(), launcherVersion: app.getVersion(), pc: pcInfo() }, cache: true, prebake: true })).toString('base64')],
    },
  });
  pw.webContents.setAudioMuted(true);
  pw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pw.webContents.on('will-navigate', (ev, url) => { if (!url.startsWith(`whg://${game.id}/`)) ev.preventDefault(); });
  gameContents.set(pw.webContents.id, { id: game.id, prebake: true });
  const wcId = pw.webContents.id;
  send('game:progress', { id: game.id, phase: 'preparing', text: 'Starting', done: 0, total: 1 });
  await new Promise(resolve => {
    const t = setTimeout(() => finish(false), (game.prebakeMinutes || 20) * 60000);
    let over = false;
    function finish() { if (over) return; over = true; clearTimeout(t); prebakeRuns.delete(game.id); gameContents.delete(wcId); if (!pw.isDestroyed()) pw.destroy(); resolve(); }
    prebakeRuns.set(game.id, { finish, cancel: () => { needsPrebake.add(game.id); finish(); } });
    pw.webContents.on('render-process-gone', () => finish());
    pw.loadURL(`whg://${game.id}/${inst.entry || 'index.html'}`).catch(() => finish());
  });
  send('game:progress', { id: game.id, phase: 'done' });
}

// ---------------- account
async function loadAccount() {
  try {
    const buf = await fsp.readFile(userFile('account.bin'));
    if (!safeStorage.isEncryptionAvailable()) return;
    const saved = JSON.parse(safeStorage.decryptString(buf));
    if (saved.guest) { account = { guest: true, user: { name: String(saved.name || 'Guest').slice(0, 24) } }; return; }
    if (!saved.token) return;
    account = { token: saved.token, user: saved.user || null };
    try { const me = await api.me(saved.token); account.user = me.user; } catch (e) { if (e.code === 'auth') { account = null; await forgetAccount(); } }
  } catch {}
}
async function saveAccount() {
  if (!account || !safeStorage.isEncryptionAvailable()) return; // never write a sign-in to disk unencrypted
  const data = account.guest ? { guest: true, name: account.user.name } : { token: account.token, user: account.user };
  await fsp.writeFile(userFile('account.bin'), safeStorage.encryptString(JSON.stringify(data)));
}
async function forgetAccount() { await fsp.rm(userFile('account.bin'), { force: true }); }
const publicAccount = () => (account ? { guest: !!account.guest, user: account.user } : null);

// Sign in with Google, the way Google asks desktop apps to: the player signs in to Google in their own browser,
// Google sends a one-time code back to a tiny web server the launcher runs on 127.0.0.1 for that minute, and the
// WildHaven server swaps the code for their account. PKCE ties the code to this launcher, the state to this request.
let googleWait = null;
async function signInWithGoogle() {
  if (!authCfg.google) { try { authCfg = await api.authConfig(); } catch {} }
  if (!authCfg.google || !authCfg.googleClientId) throw new Error("Google sign-in isn't switched on yet");
  googleWait?.cancel();
  const b64u = b => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const verifier = b64u(crypto.randomBytes(48));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const state = b64u(crypto.randomBytes(24));
  const page = (title, text) => `<!doctype html><meta charset="utf-8"><title>WildHavenGames™</title><body style="background:#14130f;color:#efe8d8;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h2 style="color:#e39a5f">${title}</h2><p>${text}</p></div></body>`;
  const { code, redirectUri } = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ok ? page("You're signed in", 'You can close this tab and go back to WildHavenGames™.') : page('Sign-in stopped', 'Nothing was changed. You can close this tab and try again in the launcher.'));
      finish(ok ? null : new Error(u.searchParams.get('error') === 'access_denied' ? 'Google sign-in was cancelled' : 'Google sign-in did not go through'), u.searchParams.get('code'));
    });
    const timer = setTimeout(() => finish(new Error('Google sign-in timed out. Try again.')), 5 * 60000);
    let redirect;
    function finish(err, code) { clearTimeout(timer); server.close(); googleWait = null; err ? reject(err) : resolve({ code, redirectUri: redirect }); }
    googleWait = { cancel: () => finish(new Error('Google sign-in was cancelled')) };
    server.on('error', e => finish(e));
    server.listen(0, '127.0.0.1', () => {
      redirect = `http://127.0.0.1:${server.address().port}/callback`;
      const q = new URLSearchParams({ client_id: authCfg.googleClientId, redirect_uri: redirect, response_type: 'code', scope: 'openid email profile', code_challenge: challenge, code_challenge_method: 'S256', state, prompt: 'select_account' });
      shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + q);
    });
  });
  const r = await api.google(code, verifier, redirectUri);
  account = { token: r.token, user: r.user }; await saveAccount();
  if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  return publicAccount();
}

// ---------------- the launcher's own updates (electron-updater; only in an installed build with a release feed)
function setupLauncherUpdates() {
  if (!app.isPackaged || !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) { launcherUpdate = { state: 'not-configured' }; return null; }
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const set = s => { launcherUpdate = s; send('launcher:update', s); };
  autoUpdater.on('checking-for-update', () => set({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => set({ state: 'up-to-date', checkedAt: Date.now() }));
  autoUpdater.on('update-available', i => set({ state: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', p => set({ ...launcherUpdate, state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => set({ state: 'ready', version: i.version }));
  autoUpdater.on('error', err => {
    const msg = String(err && err.message || err);
    // no release published yet (or the release page isn't public): nothing to update to
    if (/404|Unable to find latest version|No published versions/i.test(msg)) set({ state: 'up-to-date', checkedAt: Date.now() });
    else set({ state: 'error', message: msg.slice(0, 200) });
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, Math.max(5, config.updateCheckMinutes || 30) * 60000);
  return autoUpdater;
}
let autoUpdater = null;

// ---------------- IPC: only the launcher window may call these
function handle(ch, fn) {
  ipcMain.handle(ch, async (e, ...args) => {
    if (!win || e.sender !== win.webContents) throw new Error('Not allowed');
    return fn(...args);
  });
}
function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), studio: config.studio, accounts: api.enabled, google: !!authCfg.google, platform: process.platform }));
  handle('library:get', async () => {
    const assetUrl = v => (v && v.startsWith('asset:') ? 'app://launcher/assets/' + v.slice(6) : v);
    return catalog.games.filter(g => !g.hidden).map(g => ({ ...g, cover: assetUrl(g.cover), banner: assetUrl(g.banner), icon: assetUrl(g.icon) }));
  });
  handle('library:refresh', async () => { await loadLibrary(); return true; });
  handle('news:get', () => news.items);
  handle('game:status', id => gameStatus(String(id)));
  handle('game:play', id => play(String(id)));
  handle('game:install', async id => {
    const game = gameById(String(id));
    if (!game) throw new Error('Unknown game');
    await installGame(game);
    return gameStatus(game.id);
  });
  handle('game:cancel', id => installer.cancel(String(id)));
  handle('game:uninstall', async id => {
    id = String(id);
    if (running.has(id)) throw new Error('Close the game first');
    const game = gameById(id);
    if (game) await removeShortcuts(game);
    await installer.uninstall(id);
    return gameStatus(id);
  });
  handle('game:show-folder', async id => { const inst = await installer.installed(String(id)); if (inst) shell.openPath(installer.dir(String(id))); });
  handle('library:choose-folder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose where games are installed', defaultPath: libraryDir(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return libraryDir();
    settings.libraryDir = r.filePaths[0]; saveSettings(); return libraryDir();
  });
  handle('game:clear-data', async id => {
    if (running.has(id)) throw new Error('Close the game first');
    await session.fromPartition(gamePartition(String(id))).clearStorageData();
    return true;
  });
  handle('settings:get', () => ({ discordPresence: settings.discordPresence !== false, fullscreen: settings.fullscreen, minimizeOnPlay: settings.minimizeOnPlay, autoUpdateGames: settings.autoUpdateGames, gameShortcuts: settings.gameShortcuts, gpuBlocklistOverride: settings.gpuBlocklistOverride !== false, gpuNeedsRestart: (settings.gpuBlocklistOverride !== false) !== (bootSettings.gpuBlocklistOverride !== false), libraryDir: libraryDir(), windows: process.platform === 'win32', pc: pcInfo() }));
  handle('cache:list', async () => {
    const out = [];
    for (const g of catalog.games) if (g.type === 'package' && (await installer.installed(g.id))) out.push({ id: g.id, name: g.name, ...(await cacheSize(g.id)) });
    return out;
  });
  handle('cache:clear', async id => {
    id = String(id); const game = gameById(id);
    if (running.has(id)) throw new Error('Close the game first');
    prebakeRuns.get(id)?.cancel();
    await fsp.rm(cacheDir(id), { recursive: true, force: true });
    if (game?.prebake) needsPrebake.add(id);
    return true;
  });
  handle('cache:rebuild', id => { const g = gameById(String(id)); if (g?.prebake && !running.has(g.id)) prebake(g); return true; });
  handle('settings:set', s => {
    if (typeof s?.gameShortcuts === 'boolean') settings.gameShortcuts = s.gameShortcuts;
    if (typeof s?.discordPresence === 'boolean') { settings.discordPresence = s.discordPresence; presence.setEnabled(s.discordPresence); }
    if (typeof s?.gpuBlocklistOverride === 'boolean') settings.gpuBlocklistOverride = s.gpuBlocklistOverride;
    if (typeof s?.autoUpdateGames === 'boolean') { settings.autoUpdateGames = s.autoUpdateGames; if (s.autoUpdateGames) checkAllGameUpdates(); }
    if (typeof s?.fullscreen === 'boolean') settings.fullscreen = s.fullscreen;
    if (typeof s?.minimizeOnPlay === 'boolean') settings.minimizeOnPlay = s.minimizeOnPlay;
    saveSettings(); return true;
  });
  handle('account:get', () => publicAccount());
  handle('account:google', () => signInWithGoogle());
  handle('account:google-cancel', () => { googleWait?.cancel(); });
  handle('account:login', async (login, password) => {
    const r = await api.login(String(login || ''), String(password || ''));
    account = { token: r.token, user: r.user }; await saveAccount(); return publicAccount();
  });
  handle('account:register', async (email, password, username) => {
    const r = await api.register(String(email || ''), String(password || ''), String(username || ''));
    account = { token: r.token, user: r.user }; await saveAccount(); return publicAccount();
  });
  handle('account:guest', async name => {
    const n = String(name || '').trim().replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 24) || 'Guest';
    account = { guest: true, user: { name: n } }; await saveAccount(); return publicAccount();
  });
  handle('account:logout', async () => {
    if (account?.token) await api.logout(account.token).catch(() => {});
    account = null; await forgetAccount(); return null;
  });
  handle('launcher:update-state', () => launcherUpdate);
  handle('launcher:check-update', () => { autoUpdater?.checkForUpdates().catch(() => {}); return launcherUpdate; });
  handle('launcher:install-update', () => { if (launcherUpdate.state === 'ready') autoUpdater?.quitAndInstall(false, true); });
  handle('open:external', url => openExternal(url));
  handle('app:restart', () => { app.relaunch(); app.exit(0); });
}

// ---------------- the launcher window
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 780, minWidth: 980, minHeight: 620, show: false,
    backgroundColor: '#14130f', title: 'WildHavenGames™ Launcher', icon: ICON,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#14130f', symbolColor: '#efe8d8', height: 38 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
  });
  win.setMenu(null);
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://launcher/')) { e.preventDefault(); openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('before-input-event', (e, input) => {
    if (!app.isPackaged && input.type === 'keyDown' && input.key === 'I' && input.control && input.shift) win.webContents.toggleDevTools();
  });
  win.once('ready-to-show', async () => {
    const id = playArg(process.argv);
    if (id && (await playFromShortcut(id))) { win.showInactive(); win.minimize(); return; }
    win.show();
  });
  win.on('closed', () => { win = null; });
  win.loadURL('app://launcher/renderer/index.html');
}

// a game's Desktop or Start menu shortcut starts the launcher with --play=<game id>
let startedFromShortcut = false;
const playArg = argv => { const a = (argv || []).find(x => /^--play=[a-z0-9-]{1,40}$/.test(x)); return a ? a.slice(7) : null; };
async function playFromShortcut(id) {
  const game = gameById(id);
  if (!game) return false;
  if (game.type === 'package' && !(await installer.installed(id))) return false; // not installed: show the launcher instead
  startedFromShortcut = true;
  try { await play(id); return true; } catch { startedFromShortcut = false; return false; }
}
app.on('second-instance', async (_e, argv) => {
  const id = playArg(argv);
  if (id && (await playFromShortcut(id))) return;
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
});
app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  // app://launcher/... serves the launcher's own files, nothing outside them
  protocol.handle('app', req => {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const full = path.resolve(ROOT, rel);
    const okDir = ['renderer', 'assets'].some(d => full.startsWith(path.join(ROOT, d) + path.sep));
    if (u.host !== 'launcher' || !okDir || !fs.existsSync(full)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(full).href);
  });
  lockDownSession(session.defaultSession, 'app://launcher');

  settings = { ...settings, ...(await readJson(userFile('settings.json'), {})) };
  settings.lastBuild ||= {};
  presence.enabled = settings.discordPresence !== false;
  installer = new Installer(path.join(app.getPath('userData'), 'games'), (url, opts) => net.fetch(url, opts), { library: libraryDir, folderName });
  api = new Api(process.env.WHG_API || config.apiBase, (url, opts) => net.fetch(url, opts));
  registerIpc();
  readGpu();
  await Promise.all([loadLibrary(), loadAccount(), api.enabled ? api.authConfig().then(c => { authCfg = c || authCfg; }).catch(() => {}) : null]);
  createWindow();
  autoUpdater = setupLauncherUpdates();
  for (const g of catalog.games) installer.prune(g.id).catch(() => {});
  setTimeout(checkAllGameUpdates, 5000);
  setInterval(checkAllGameUpdates, 10 * 60000);
  if (!app.isPackaged && process.env.WHG_SMOKE_PREBAKE) setTimeout(() => prebake(gameById(process.env.WHG_SMOKE_PREBAKE)), 1000);
  if (!app.isPackaged && process.env.WHG_SMOKE) smoke(process.env.WHG_SMOKE);
});

// development only: open each screen, save a picture of it, and quit (npm run smoke)
async function smoke(dir) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await new Promise(r => win.webContents.once('did-finish-load', r));
  await fsp.mkdir(dir, { recursive: true });
  const errs = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) errs.push(e.message); });
  if (process.env.WHG_SMOKE_JS) await win.webContents.executeJavaScript(process.env.WHG_SMOKE_JS).catch(e => errs.push(String(e)));
  for (const view of (process.env.WHG_SMOKE_VIEWS || 'library,game,news,updates,settings,login').split(',')) {
    await win.webContents.executeJavaScript(
      view === 'game' ? 'openGame(GAMES[0])' : view === 'login' ? "show('library'); openLogin()" : `document.querySelector('#login').hidden = true; show(${JSON.stringify(view)})`);
    await wait(2500);
    const img = await win.webContents.capturePage();
    await fsp.writeFile(path.join(dir, view + '.png'), img.toPNG());
  }
  if (process.env.WHG_SMOKE_PLAY) {
    await win.webContents.executeJavaScript(`whg.play(${JSON.stringify(process.env.WHG_SMOKE_PLAY)})`).catch(e => errs.push(String(e)));
    await wait(+process.env.WHG_SMOKE_PLAY_WAIT || 15000);
    const gw = running.get(process.env.WHG_SMOKE_PLAY);
    if (gw) {
      await fsp.writeFile(path.join(dir, 'game-window.png'), (await gw.webContents.capturePage()).toPNG());
      const probe = await gw.webContents.executeJavaScript('({ href: location.href, title: document.title, whg: window.WHG ? { player: WHG.player || null, cache: !!WHG.cache, prebake: !!WHG.prebake } : null, raw: document.title, lobby: window.CC_LOBBY || null, build: window.CC_BUILD || null, err: document.getElementById("err")?.textContent || "" })').catch(e => String(e));
      await fsp.writeFile(path.join(dir, 'game-probe.json'), JSON.stringify(probe, null, 2));
    }
  }
  await fsp.writeFile(path.join(dir, 'errors.json'), JSON.stringify(errs, null, 2));
  app.quit();
}
