// The launcher page. Everything it shows comes from the main process through window.whg (see src/preload.js).
// Text from the catalog and news is always put on the page as text, never as HTML.
'use strict';

const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') Object.assign(n.style, v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
};
const bg = url => (url ? { backgroundImage: `url("${String(url).replace(/["\\]/g, '')}")` } : {});
const fmtDate = d => { if (!d) return ''; const x = new Date(d + 'T12:00:00'); return isNaN(x) ? d : x.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
const fmtWhen = n => { if (!n.time) return fmtDate(n.date); const x = new Date(n.time); return isNaN(x) ? fmtDate(n.date) : x.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const TAGS = { update: 'Update', patch: 'Patch notes', studio: 'Studio', event: 'Event', news: 'News' };
const fmtSize = b => (!b ? '' : b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + ' MB');

let INFO = {}, GAMES = [], NEWS = [], ACCOUNT = null, current = null, newsFilter = 'all';
const progress = {}; // id -> last progress event

function toast(msg, ms = 3500) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms); }

function show(view) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === 'v-' + view));
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('on', b.dataset.view === view || (view === 'game' && b.dataset.view === 'library')));
  $('#main').scrollTop = 0;
  if (view === 'library') renderLibrary();
  if (view === 'news') { renderNews(); markNewsSeen(); }
  if (view === 'updates') renderUpdates();
  if (view === 'settings') renderSettings();
}
document.querySelectorAll('.nav').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));

// ---------------- the button that plays, installs or updates a game, kept in step with its status
async function playArea(game) {
  const box = el('div');
  const draw = async () => {
    const s = await whg.status(game.id);
    const p = progress[game.id];
    box.replaceChildren();
    const row = el('div', { class: 'playrow' });
    let line;
    const preparing = p && p.phase === 'preparing';
    if (s.state === 'installing' || (p && !preparing && p.phase !== 'done' && p.phase !== 'error')) {
      const pct = p && p.total ? Math.round((p.done / p.total) * 100) : null;
      row.append(el('button', { class: 'btn big', disabled: true, text: p?.phase === 'unpacking' ? 'Unpacking…' : 'Downloading…' }),
        el('button', { class: 'btn ghost', text: 'Cancel', onclick: () => whg.cancel(game.id) }));
      box.append(row, el('div', { class: 'bar' }, el('i', { style: { width: (pct ?? 5) + '%' } })),
        el('div', { class: 'stat', text: p && p.total ? `${fmtSize(p.done)} of ${fmtSize(p.total)}` : p && p.done && p.phase === 'downloading' ? `${fmtSize(p.done)} downloaded` : '' }));
      return;
    }
    if (s.running) {
      row.append(el('button', { class: 'btn big', text: 'Playing', onclick: () => whg.play(game.id) }));
      line = el('span', { class: 'stat', text: 'The game is open in its own window.' });
    } else if (s.state === 'not-installed') {
      row.append(el('button', { class: 'btn primary big', text: 'Install', onclick: () => install(game) }));
      line = el('span', { class: 'stat', text: s.size ? `About ${fmtSize(s.size)} to download` : '' });
    } else if (s.state === 'update') {
      row.append(el('button', { class: 'btn primary big', text: 'Update', onclick: () => install(game) }),
        el('button', { class: 'btn', text: 'Play old version', onclick: () => play(game) }));
      line = el('span', { class: 'stat' }, 'Build ', el('b', { text: s.latest }), ` is out (you have ${s.installed})`);
    } else if (preparing && s.state === 'installed') {
      row.append(el('button', { class: 'btn primary big', text: 'Play', onclick: () => play(game) }));
      box.append(row, el('div', { class: 'bar' }, el('i', { style: { width: Math.max(3, Math.round((p.done || 0) * 100)) + '%' } })),
        el('div', { class: 'stat', text: `Preparing maps so they load faster${p.text ? ': ' + p.text : ''}. You can play now.` }));
      return;
    } else {
      row.append(el('button', { class: 'btn primary big', text: 'Play', onclick: () => play(game) }));
      if (game.type === 'web') {
        line = s.online
          ? el('span', { class: 'stat' }, el('span', { class: 'ok', text: '● Online' }), '  ·  build ', el('b', { text: s.build }),
            s.updatedSinceLastPlay ? el('span', { class: 'new', text: '  ·  new since you last played' }) : '',
            el('br'), 'Always the newest version. It updates itself, even mid-session at the next break.')
          : el('span', { class: 'stat' }, el('span', { class: 'bad', text: '● Offline' }), '  ·  this game needs an internet connection');
      } else line = el('span', { class: 'stat' }, el('span', { class: 'ok', text: '● Installed' }), '  ·  build ', el('b', { text: s.installed }),
        s.autoUpdate ? '  ·  updates by itself' : '  ·  automatic updates are off');
    }
    box.append(row, el('div', { style: { marginTop: '10px' } }, line));
  };
  box.redraw = draw;
  await draw();
  return box;
}
const areas = new Map(); // game id -> play areas on screen
async function mountPlay(game) { const a = await playArea(game); if (!areas.has(game.id)) areas.set(game.id, new Set()); areas.get(game.id).add(a); return a; }
function redraw(id) { for (const a of areas.get(id) || []) if (a.isConnected) a.redraw(); else areas.get(id).delete(a); }

async function play(game) {
  try { await whg.play(game.id); } catch (e) { toast(cleanErr(e)); }
  redraw(game.id);
}
const installing = new Set();
async function install(game) {
  progress[game.id] = { phase: 'downloading', done: 0, total: 0 };
  installing.add(game.id);
  redraw(game.id);
  try { await whg.install(game.id); delete progress[game.id]; toast(`${game.name} is ready to play`); }
  catch (e) { delete progress[game.id]; if (!/abort/i.test(String(e))) toast(cleanErr(e)); }
  installing.delete(game.id);
  redraw(game.id);
}
const cleanErr = e => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

whg.onProgress(p => { progress[p.id] = p; if (p.phase === 'done' || p.phase === 'error') delete progress[p.id]; redraw(p.id); });
whg.onInstalled(({ id, version }) => { const g = GAMES.find(x => x.id === id); if (g && !installing.has(id)) toast(`${g.name} updated to build ${version}`); redraw(id); });
whg.onGameStarted(id => redraw(id));
whg.onGameClosed(id => redraw(id));

// ---------------- library
async function renderLibrary() {
  const v = $('#v-library');
  v.replaceChildren();
  if (!GAMES.length) { v.append(el('p', { class: 'empty', text: 'No games in the library yet.' })); return; }
  const feat = GAMES[0];
  v.append(el('div', { class: 'hero', style: bg(feat.banner || feat.cover) },
    el('div', { class: 'in' },
      el('div', { class: 'tag', text: feat.developer || INFO.studio }),
      el('h1', { text: feat.name }),
      el('p', { text: feat.tagline }),
      await mountPlay(feat),
      el('div', { class: 'chips' }, feat.tags.map(t => el('span', { class: 'chip', text: t }))))));
  v.append(el('h2', { class: 'sec', text: 'Your games' }));
  const grid = el('div', { class: 'grid' });
  for (const g of GAMES) {
    grid.append(el('button', { class: 'tile', onclick: () => openGame(g) },
      el('div', { class: 'img', style: bg(g.cover) }),
      el('div', { class: 'meta' }, el('h3', { text: g.name }), el('small', { text: g.tags.slice(0, 3).join(' · ') }))));
  }
  grid.append(el('div', { class: 'tile soon' }, el('div', { class: 'img', text: 'MORE SOON' }),
    el('div', { class: 'meta' }, el('h3', { text: 'Coming soon' }), el('small', { text: 'More WildHavenGames™ titles' }))));
  v.append(grid);
}

async function openGame(game) {
  current = game;
  const v = $('#v-game');
  v.replaceChildren();
  const gameNews = NEWS.filter(n => n.game === game.id).slice(0, 4);
  const s = await whg.status(game.id);
  v.append(
    el('div', { class: 'hero', style: bg(game.banner || game.cover) },
      el('div', { class: 'in' }, el('div', { class: 'tag', text: game.developer || INFO.studio }), el('h1', { text: game.name }),
        el('p', { text: game.tagline }), await mountPlay(game))),
    el('div', { class: 'cols' },
      el('div', {},
        el('h2', { class: 'sec', text: 'About' }), el('p', { style: { color: 'var(--dim)', marginTop: 0, userSelect: 'text' }, text: game.description }),
        el('h2', { class: 'sec', style: { marginTop: '24px' }, text: 'Latest news' }),
        gameNews.length ? el('div', { class: 'news' }, gameNews.map(postEl)) : el('p', { class: 'empty', text: 'No news for this game yet.' })),
      el('aside', {},
        el('div', { class: 'panel' },
          el('h3', { text: 'Details' }),
          el('dl', { class: 'kv' },
            el('dt', { text: 'Developer' }), el('dd', { text: game.developer || INFO.studio }),
            el('dt', { text: 'Type' }), el('dd', { text: game.type === 'web' ? 'Online, always up to date' : 'Installed game' }),
            game.type === 'web' ? [el('dt', { text: 'Build' }), el('dd', { text: s.build || 'unknown (offline)' })] : [el('dt', { text: 'Version' }), el('dd', { text: s.installed || 'not installed' })],
            el('dt', { text: 'Tags' }), el('dd', { text: game.tags.join(', ') })),
          el('div', { class: 'links' },
            game.type === 'web' ? el('button', { class: 'btn ghost', text: 'Open in your browser', onclick: () => whg.openExternal(game.url) }) : null,
            el('button', { class: 'btn ghost', text: 'Reset game settings and saves', onclick: () => resetData(game) }),
            game.type === 'package' && s.installed ? el('button', { class: 'btn ghost', text: 'Show game folder', onclick: () => whg.showFolder(game.id) }) : null,
            game.type === 'package' && s.installed ? el('button', { class: 'btn ghost', text: 'Uninstall', onclick: () => uninstall(game) }) : null)))));
  show('game');
}
async function resetData(game) {
  if (!confirm(`Reset ${game.name}'s settings, key bindings and saved data on this PC? This can't be undone.`)) return;
  try { await whg.clearData(game.id); toast('Game data reset'); } catch (e) { toast(cleanErr(e)); }
}
async function uninstall(game) {
  if (!confirm(`Uninstall ${game.name}? You can install it again later.`)) return;
  try { await whg.uninstall(game.id); toast(`${game.name} uninstalled`); openGame(game); } catch (e) { toast(cleanErr(e)); }
}

// ---------------- news
// a dot on News when posts arrive that this player hasn't seen
const newsKey = n => n.time || n.date || '';
function newsDot() {
  const seen = localStorage.getItem('newsSeen') || '';
  const newest = NEWS.reduce((m, n) => (newsKey(n) > m ? newsKey(n) : m), '');
  if (!seen && newest) localStorage.setItem('newsSeen', newest); // first start: nothing is "new"
  $('#newsDot').hidden = !seen || !(newest > seen) || $('#v-news').classList.contains('on');
}
function markNewsSeen() {
  const newest = NEWS.reduce((m, n) => (newsKey(n) > m ? newsKey(n) : m), '');
  if (newest) localStorage.setItem('newsSeen', newest);
  $('#newsDot').hidden = true;
}
function postEl(n) {
  const g = GAMES.find(x => x.id === n.game);
  // paragraphs, and "• " lines as a list (hourly patch notes are a list of changes)
  const parts = [];
  for (const par of n.body.split(/\n\s*\n/)) {
    const m = par.match(/^\s*[•*-]\s+(.*)$/s);
    if (m) { const last = parts[parts.length - 1]; const li = el('li', { text: m[1].trim() }); if (last && last.tagName === 'UL') last.append(li); else parts.push(el('ul', {}, li)); }
    else if (par.trim()) parts.push(el('p', { text: par }));
  }
  return el('article', { class: 'post' + (n.tag === 'patch' ? ' patch' : '') },
    el('div', { class: 'top' }, el('span', { class: 't', text: TAGS[n.tag] || 'News' }),
      g ? el('span', { text: g.name }) : null, n.build ? el('span', { text: 'Build ' + n.build }) : null, el('span', { text: fmtWhen(n) })),
    el('h3', { text: n.title }),
    parts,
    n.link ? el('button', { class: 'btn ghost', text: 'Read more', onclick: () => whg.openExternal(n.link) }) : null);
}
function renderNews() {
  const v = $('#v-news');
  v.replaceChildren(el('div', { class: 'vhead' }, el('div', {}, el('h1', { text: 'News' }), el('p', { text: 'From WildHavenGames Studio™' }))));
  const opts = [['all', 'All'], ['patch', 'Patch notes'], ['update', 'Updates'], ...GAMES.map(g => [g.id, g.name]), ['studio', 'Studio']];
  v.append(el('div', { class: 'filters' }, opts.map(([k, label]) => el('button', { class: newsFilter === k ? 'on' : '', text: label, onclick: () => { newsFilter = k; renderNews(); } }))));
  const list = NEWS.filter(n => newsFilter === 'all' || n.tag === newsFilter || n.game === newsFilter);
  v.append(list.length ? el('div', { class: 'news' }, list.map(postEl)) : el('p', { class: 'empty', text: 'Nothing here yet.' }));
}

// ---------------- updates
let LUPD = { state: 'idle' };
function launcherUpdateEl() {
  const s = LUPD;
  const text = {
    'not-configured': 'Automatic launcher updates turn on in the installed version once a release feed is set up.',
    idle: 'Not checked yet.', checking: 'Checking for a new launcher version…', 'up-to-date': 'The launcher is up to date.',
    downloading: `Downloading launcher ${s.version || ''} (${s.percent || 0}%)…`, ready: `Launcher ${s.version} is ready. Restart to finish updating.`,
    error: "Couldn't check for launcher updates. It will try again later.",
  }[s.state] || '';
  return el('div', { class: 'row' },
    el('div', { class: 'l' }, el('img', { src: '../assets/icon-small.png', alt: '' }),
      el('div', {}, el("b", { text: `WildHavenGames™ Launcher ${INFO.version}` }), el('div', { class: 'stat', text }))),
    s.state === 'ready' ? el('button', { class: 'btn primary', text: 'Restart and update', onclick: () => whg.installUpdate() })
      : s.state === 'not-configured' ? null : el('button', { class: 'btn', text: 'Check now', disabled: s.state === 'checking' || s.state === 'downloading', onclick: async () => { LUPD = await whg.checkUpdate(); renderUpdates(); } }));
}
async function renderUpdates() {
  const v = $('#v-updates');
  const panel = el('div', { class: 'panel' }, launcherUpdateEl());
  v.replaceChildren(el('div', { class: 'vhead' }, el('div', {}, el('h1', { text: 'Updates' }), el('p', { text: 'The launcher and your games' }))),
    el('h2', { class: 'sec', text: 'Versions' }), panel);
  for (const g of GAMES) {
    const s = await whg.status(g.id);
    let text, btn = null;
    if (g.type === 'web') text = s.online ? `Build ${s.build}. Updates itself on the website${s.updatedSinceLastPlay ? '. New since you last played.' : '.'}` : 'Offline right now.';
    else if (s.state === 'update') { text = `Build ${s.latest} is out (you have ${s.installed}).`; btn = el('button', { class: 'btn primary', text: 'Update', onclick: () => { show('library'); install(g); } }); }
    else if (s.state === 'installed') text = `Build ${s.installed}, up to date.${s.autoUpdate ? ' New builds download by themselves.' : ' Automatic updates are off in Settings.'}`;
    else if (s.state === 'installing') text = 'Downloading an update…';
    else text = 'Not installed.';
    panel.append(el('div', { class: 'row' }, el('div', { class: 'l' }, el('img', { src: g.icon || g.cover || '', alt: '' }), el('div', {}, el('b', { text: g.name }), el('div', { class: 'stat', text }))), btn));
  }
  const notes = NEWS.filter(n => n.tag === 'update' || n.tag === 'patch').slice(0, 20);
  v.append(el('h2', { class: 'sec', style: { marginTop: '24px' }, text: 'Patch notes' }),
    notes.length ? el('div', { class: 'news' }, notes.map(postEl)) : el('p', { class: 'empty', text: 'No patch notes yet.' }));
}
// a dot on Updates when the launcher is ready to restart, or a game has a new build waiting (automatic updates off)
let gameUpdateWaiting = false;
const updDot = () => { $('#updDot').hidden = LUPD.state !== 'ready' && !gameUpdateWaiting; };
async function checkWaiting() {
  const st = await Promise.all(GAMES.filter(g => g.type === 'package').map(g => whg.status(g.id).catch(() => ({}))));
  gameUpdateWaiting = st.some(s => s.state === 'update' && !s.autoUpdate);
  updDot();
}
whg.onLauncherUpdate(s => { LUPD = s; updDot(); if ($('#v-updates').classList.contains('on')) renderUpdates(); });

// ---------------- settings
async function renderSettings() {
  const st = await whg.getSettings();
  const sw = (key, title, sub) => el('div', { class: 'toggle' }, el('div', {}, el('b', { text: title }), el('small', { text: sub })),
    el('button', { class: 'switch' + (st[key] ? ' on' : ''), 'aria-pressed': String(!!st[key]), onclick: async e => { const btn = e.currentTarget; st[key] = !st[key]; await whg.setSettings({ [key]: st[key] }); btn.classList.toggle('on', st[key]); if (key === 'gpuBlocklistOverride') renderSettings(); if (key === 'autoUpdateGames') { checkWaiting(); for (const id of areas.keys()) redraw(id); } } }));
  $('#v-settings').replaceChildren(
    el('div', { class: 'vhead' }, el('div', {}, el('h1', { text: 'Settings' }))),
    el('div', { class: 'panel' },
      sw('fullscreen', 'Start games in fullscreen', 'Press F11 in a game to switch between fullscreen and a window.'),
      sw('minimizeOnPlay', 'Minimise the launcher while playing', 'It comes back when you close the game.'),
      sw('autoUpdateGames', 'Update games automatically', 'On: new builds download in the background, and a game that is open switches at its next break, between matches. Off: nothing downloads until you press Update on the game or on the Updates screen, and you can keep playing the build you have.'),
      sw('discordPresence', 'Show what you\'re playing on Discord', 'While a game is open, your Discord profile shows "Playing" with the game\'s name and what you\'re doing in it. Needs the Discord app open on this PC.'),
      st.windows ? sw('gameShortcuts', 'Desktop and Start menu shortcuts for games', 'Each installed game gets its own shortcut that starts it straight away.') : null,
      el('div', { class: 'toggle' }, el('div', {}, el('b', { text: 'Game library folder' }), el('small', { text: st.libraryDir }), el('small', { text: 'New installs go here. Games already installed stay where they are.' })),
        el('button', { class: 'btn', text: 'Change', onclick: async () => { await whg.chooseLibrary(); renderSettings(); } }))),
    el('h2', { class: 'sec', style: { marginTop: '24px' }, text: 'Graphics' }),
    el('div', { class: 'panel' },
      sw('gpuBlocklistOverride', 'Always use the graphics card', 'Games use your graphics card even if its driver is on Chrome\'s list of drivers to avoid. Turn this off if games crash or show a black screen, then restart the launcher.'),
      st.gpuNeedsRestart ? el('div', { class: 'toggle' }, el('div', {}, el('b', { text: 'Restart the launcher to apply this' })), el('button', { class: 'btn', text: 'Restart now', onclick: () => whg.restart() })) : null,
      el('div', { class: 'toggle' }, el('div', {}, el('b', { text: 'This PC' }),
        el('small', { text: [st.pc?.gpu, st.pc?.cpuModel && `${st.pc.cpuCores} processor threads`, st.pc?.ramGB && `${st.pc.ramGB} GB memory`].filter(Boolean).join(' · ') })))),
    el('h2', { class: 'sec', style: { marginTop: '24px' }, text: 'Saved game data' }),
    await cachePanel(),
    el('h2', { class: 'sec', style: { marginTop: '24px' }, text: 'Account' }),
    el('div', { class: 'panel' },
      el('div', { class: 'toggle' }, el('div', {}, el('b', { text: ACCOUNT ? (ACCOUNT.user?.name || ACCOUNT.user?.username) : 'Not signed in' }),
        el('small', { text: ACCOUNT ? (ACCOUNT.guest ? 'Playing as a guest on this PC' : `WildHavenGames™ account${ACCOUNT.user?.email ? ' · ' + ACCOUNT.user.email : ''}${ACCOUNT.user?.google ? ' · Google' : ''}`) : 'Sign in or play as a guest' })),
      ACCOUNT ? el('button', { class: 'btn', text: ACCOUNT.guest ? 'Stop being a guest' : 'Sign out', onclick: async () => { ACCOUNT = await whg.logout(); drawAccount(); renderSettings(); } })
        : el('button', { class: 'btn primary', text: 'Sign in', onclick: openLogin }))),
    el('p', { class: 'note', style: { marginTop: '20px' }, text: `WildHavenGames™ Launcher ${INFO.version} · ${INFO.studio}` }));
}

// ready-made data games keep so they load faster (built maps and the like), with a button to clear it
async function cachePanel() {
  const list = await whg.cacheList().catch(() => []);
  const panel = el('div', { class: 'panel' });
  if (!list.length) panel.append(el('p', { class: 'note', style: { margin: 0 }, text: 'Installed games keep ready-made data here, such as built maps, so they load faster.' }));
  for (const g of list) {
    panel.append(el('div', { class: 'toggle' },
      el('div', {}, el('b', { text: g.name }), el('small', { text: g.bytes ? `${fmtSize(g.bytes)} of ready-made maps and data` : 'Nothing saved yet' })),
      el('div', { class: 'playrow' },
        g.bytes ? el('button', { class: 'btn', text: 'Clear', onclick: async () => { try { await whg.cacheClear(g.id); toast(`Cleared ${g.name}'s saved data. It is made again next time.`); } catch (e) { toast(cleanErr(e)); } renderSettings(); } })
          : el('button', { class: 'btn', text: 'Make it now', onclick: async () => { await whg.cacheRebuild(g.id); toast(`Preparing ${g.name}'s maps in the background`); } }))));
  }
  return panel;
}

// ---------------- account
function drawAccount() {
  const name = ACCOUNT ? (ACCOUNT.user?.name || ACCOUNT.user?.username || 'Player') : null;
  $('#acctAv').textContent = name ? name[0].toUpperCase() : '?';
  $('#acctName').textContent = name || 'Sign in';
  $('#acctSub').textContent = !ACCOUNT ? 'Play with your WildHavenGames™ account' : ACCOUNT.guest ? 'Guest' : 'Signed in';
}
function openLogin() {
  $('#loginErr').textContent = '';
  const off = !INFO.accounts;
  $('#acctOff').hidden = !off;
  document.querySelectorAll('#loginTabs button').forEach(b => { b.disabled = off && b.dataset.tab !== 'guest'; });
  $('#googleWait').hidden = true; $('#googleBtn').disabled = false;
  tab(off ? 'guest' : 'in');
  $('#login').hidden = false;
  setTimeout(() => document.querySelector('#login .pane.on input')?.focus(), 30);
}
function tab(t) {
  $('#googleBox').hidden = !(INFO.google && t !== 'guest');
  document.querySelectorAll('#loginTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('#login .pane').forEach(p => p.classList.toggle('on', p.dataset.pane === t));
}
document.querySelectorAll('#loginTabs button').forEach(b => b.addEventListener('click', () => !b.disabled && tab(b.dataset.tab)));
$('#acct').addEventListener('click', () => (ACCOUNT ? show('settings') : openLogin()));
$('#login').addEventListener('click', e => { if (e.target.id === 'login' || e.target.hasAttribute('data-close')) $('#login').hidden = true; });
addEventListener('keydown', e => { if (e.key === 'Escape') $('#login').hidden = true; });
async function submit(form, fn) {
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true; $('#loginErr').textContent = '';
  try { ACCOUNT = await fn(Object.fromEntries(new FormData(form))); drawAccount(); $('#login').hidden = true; form.reset(); toast(`Welcome, ${ACCOUNT.user?.name || ACCOUNT.user?.username}`); }
  catch (e) { $('#loginErr').textContent = cleanErr(e); }
  finally { btn.disabled = false; }
}
$('#fIn').addEventListener('submit', e => { e.preventDefault(); submit(e.target, d => whg.login(d.login, d.password)); });
$('#fUp').addEventListener('submit', e => { e.preventDefault(); submit(e.target, d => whg.register(d.email, d.password, d.username)); });
$('#googleBtn').addEventListener('click', async () => {
  $('#googleBtn').disabled = true; $('#googleWait').hidden = false; $('#loginErr').textContent = '';
  try { ACCOUNT = await whg.google(); drawAccount(); $('#login').hidden = true; toast(`Welcome, ${ACCOUNT.user?.name || ACCOUNT.user?.username}`); }
  catch (e) { $('#loginErr').textContent = cleanErr(e); }
  finally { $('#googleBtn').disabled = false; $('#googleWait').hidden = true; }
});
$('#googleCancel').addEventListener('click', e => { e.preventDefault(); whg.googleCancel(); });
$('#fGuest').addEventListener('submit', e => { e.preventDefault(); submit(e.target, d => whg.guest(d.name)); });

// ---------------- start
(async () => {
  [INFO, GAMES, NEWS, ACCOUNT, LUPD] = await Promise.all([whg.info(), whg.library(), whg.news(), whg.account(), whg.updateState()]);
  drawAccount();
  updDot(); checkWaiting();
  renderLibrary();
  newsDot();
  // look for new builds and news (hourly patch notes) now and then while the launcher is open
  setInterval(async () => {
    await whg.refreshLibrary().catch(() => {});
    const before = JSON.stringify(NEWS.map(n => n.id));
    [GAMES, NEWS] = await Promise.all([whg.library(), whg.news()]);
    for (const id of areas.keys()) redraw(id);
    checkWaiting();
    if (JSON.stringify(NEWS.map(n => n.id)) !== before) {
      const on = document.querySelector('.view.on');
      const top = $('#main').scrollTop;
      if (on && on.id === 'v-news') { renderNews(); markNewsSeen(); }
      else if (on && on.id === 'v-updates') renderUpdates();
      $('#main').scrollTop = top;
      newsDot();
    }
  }, 5 * 60000);
})();
