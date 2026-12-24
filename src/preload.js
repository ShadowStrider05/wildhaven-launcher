// The launcher page's only door to the main process: a fixed list of calls, nothing else.
const { contextBridge, ipcRenderer } = require('electron');

const call = ch => (...args) => ipcRenderer.invoke(ch, ...args);
const on = ch => fn => { const h = (_e, d) => fn(d); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

contextBridge.exposeInMainWorld('whg', {
  info: call('app:info'),
  library: call('library:get'),
  refreshLibrary: call('library:refresh'),
  news: call('news:get'),
  status: call('game:status'),
  play: call('game:play'),
  install: call('game:install'),
  cancel: call('game:cancel'),
  uninstall: call('game:uninstall'),
  clearData: call('game:clear-data'),
  showFolder: call('game:show-folder'),
  chooseLibrary: call('library:choose-folder'),
  getSettings: call('settings:get'),
  cacheList: call('cache:list'),
  cacheClear: call('cache:clear'),
  cacheRebuild: call('cache:rebuild'),
  restart: call('app:restart'),
  setSettings: call('settings:set'),
  account: call('account:get'),
  login: call('account:login'),
  google: call('account:google'),
  googleCancel: call('account:google-cancel'),
  register: call('account:register'),
  guest: call('account:guest'),
  logout: call('account:logout'),
  updateState: call('launcher:update-state'),
  checkUpdate: call('launcher:check-update'),
  installUpdate: call('launcher:install-update'),
  openExternal: call('open:external'),
  onProgress: on('game:progress'),
  onInstalled: on('game:installed'),
  onGameStarted: on('game:started'),
  onGameClosed: on('game:closed'),
  onLauncherUpdate: on('launcher:update'),
});
