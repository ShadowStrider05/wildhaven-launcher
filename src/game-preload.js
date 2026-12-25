// Runs before a game's own scripts. It hands the game a few things and nothing else:
//   window.WHG          { isLauncher, launcherVersion, player, guest, pc, cache, prebake, keepAwake, setActivity } (see README: The WHG API)
//     cache.get(key) / cache.put(key, data)   keep ready-made data (such as built maps) in the game's install folder,
//                                             so it doesn't have to be made again; key: letters, digits, . _ - only
//     prebake                                 true when the launcher opened the game only to prepare that data
//     prebakeDone()                           the game calls this when it has finished preparing
//   window.<GLOBAL>     values from the catalog for an installed game, e.g. CC_LOBBY (which lobby server to use)
const { contextBridge, ipcRenderer } = require('electron');

let env = { globals: {}, launcherInfo: {} };
try {
  const arg = process.argv.find(a => a.startsWith('--whg-env='));
  if (arg) {
    const b64 = arg.slice(10);
    const json = typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64').toString('utf8') : new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    env = JSON.parse(json);
  }
} catch {}

const KEY = /^[A-Za-z0-9._-]{1,100}$/;
const cache = env.cache ? {
  get: key => (KEY.test(String(key)) ? ipcRenderer.invoke('gamecache:get', String(key)) : Promise.resolve(null)),
  put: (key, data) => (KEY.test(String(key)) ? ipcRenderer.invoke('gamecache:put', String(key), data) : Promise.resolve(false)),
  delete: key => (KEY.test(String(key)) ? ipcRenderer.invoke('gamecache:delete', String(key)) : Promise.resolve(false)),
  list: () => ipcRenderer.invoke('gamecache:list'),
  size: () => ipcRenderer.invoke('gamecache:size'),
} : null;

try {
  contextBridge.exposeInMainWorld('WHG', {
    ...env.launcherInfo,
    cache,
    prebake: !!env.prebake,
    prebakeDone: ok => ipcRenderer.invoke('gamecache:prebake-done', ok !== false),
    prebakeProgress: (text, k) => ipcRenderer.invoke('gamecache:prebake-progress', String(text || '').slice(0, 80), Number(k) || 0),
    keepAwake: on => ipcRenderer.invoke('game:keep-awake', !!on),
    // what the player is doing, shown on their Discord profile under "Playing <game>" (short text; sent at most every 15 s)
    setActivity: a => ipcRenderer.invoke('game:activity', a && typeof a === 'object' ? { details: String(a.details ?? '').slice(0, 128), state: String(a.state ?? '').slice(0, 128), partySize: +a.partySize || 0, partyMax: +a.partyMax || 0 } : null),
  });
} catch {}
for (const [k, v] of Object.entries(env.globals || {})) {
  if (/^[A-Z][A-Z0-9_]{0,30}$/.test(k) && k !== 'WHG') { try { contextBridge.exposeInMainWorld(k, v); } catch {} }
}
