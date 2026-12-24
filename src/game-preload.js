// Runs before a game's own scripts. It hands the game a few read-only values and nothing else:
//   window.WHG          { launcher, player, guest }  so a game can tell it runs in the launcher
//   window.<GLOBAL>     values from the catalog for an installed game, e.g. CC_LOBBY (which lobby server to use)
const { contextBridge } = require('electron');

let env = { globals: {}, launcherInfo: {} };
try {
  const arg = process.argv.find(a => a.startsWith('--whg-env='));
  if (arg) {
    const b64 = arg.slice(10);
    const json = typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64').toString('utf8') : new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    env = JSON.parse(json);
  }
} catch {}

try { contextBridge.exposeInMainWorld('WHG', Object.freeze({ ...env.launcherInfo })); } catch {}
for (const [k, v] of Object.entries(env.globals || {})) {
  if (/^[A-Z][A-Z0-9_]{0,30}$/.test(k) && k !== 'WHG') { try { contextBridge.exposeInMainWorld(k, v); } catch {} }
}
