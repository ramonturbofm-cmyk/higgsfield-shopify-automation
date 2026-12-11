// Audio OnAir Turbo Solo: studio and database in one program, no Docker.
// The first start asks for the music folder; the music is played from there and never
// copied. Database and settings live in the data folder (default: in the user's
// AppData). Updates come from the same updates page as the server version.
const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net, powerSaveBlocker, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startSolo } = require('./core');

const ICON = path.join(__dirname, 'build', 'icon.png');
const PRODUCT = 'Audio OnAir Turbo Solo';
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.setAppUserModelId('fm.turbo.audio-onair-solo');
app.setPath('userData', path.join(app.getPath('appData'), PRODUCT));

// One Solo at a time: two would open the same database.
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const configFile = () => path.join(app.getPath('userData'), 'config.json');
function readConfig() { try { return JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { return {}; } }
function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(next, null, 2));
  return next;
}
const defaultDataDir = () => path.join(app.getPath('userData'), 'data');

// Installed: resources\app\server. During development: solo/server (after prepare-server) or the repo itself.
const serverDir = () => {
  const bundled = path.join(__dirname, 'server');
  return fs.existsSync(path.join(bundled, 'src', 'server.js')) ? bundled : path.join(__dirname, '..');
};
// ffmpeg (volume measuring, zuinige modus, FLAC) ships with the app.
function addFfmpegToPath() {
  try {
    let bin = require('ffmpeg-static');
    if (bin && fs.existsSync(bin)) process.env.PATH = `${path.dirname(bin)}${path.delimiter}${process.env.PATH}`;
  } catch { /* not installed (development): the system ffmpeg is used if there is one */ }
}

let win = null;
let solo = null;
let quitting = false;
const logLines = [];
function log(line) {
  const text = `${new Date().toLocaleTimeString('nl-NL')}  ${line}`;
  logLines.push(text); if (logLines.length > 500) logLines.shift();
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'solo.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* not important */ }
  if (win && !win.isDestroyed()) win.webContents.send('solo-log', text);
}
// Keep the log file small.
function trimLog() {
  const f = path.join(app.getPath('userData'), 'solo.log');
  try { if (fs.statSync(f).size > 2e6) fs.renameSync(f, `${f}.1`); } catch { /* no log yet */ }
}

function createWindow() {
  const cfg = readConfig();
  win = new BrowserWindow({
    ...(cfg.bounds || { width: 1600, height: 950 }),
    minWidth: 1100, minHeight: 700, show: false, title: PRODUCT, icon: ICON,
    backgroundColor: '#000000', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  if (cfg.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  // Only our own pages in the window; other links open in the normal browser.
  const ours = (url) => url.startsWith('file:') || (solo && url.startsWith(solo.url));
  win.webContents.on('will-navigate', (e, url) => { if (!ours(url)) { e.preventDefault(); shell.openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (ours(url)) win.loadURL(url); else shell.openExternal(url); return { action: 'deny' }; });
  // Sound card names need the microphone permission; only our own server may ask.
  win.webContents.session.setPermissionRequestHandler((wc, permission, cb, details) => cb(['media', 'speaker-selection'].includes(permission) && Boolean(solo) && String(details.requestingUrl || '').startsWith(solo.url)));
  win.webContents.session.setPermissionCheckHandler((wc, permission, origin) => ['media', 'speaker-selection'].includes(permission) && Boolean(solo) && String(origin || '').startsWith(solo.url));

  let confirmed = false;
  win.on('close', async (e) => {
    writeConfig({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
    if (confirmed) return;
    e.preventDefault();
    const onAir = await win.webContents.executeJavaScript('typeof S !== "undefined" && !!S.live && S.live.state === "playing"', true).catch(() => false);
    if (onAir) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', icon: ICON, buttons: ['Blijven', 'Toch afsluiten'], defaultId: 0, cancelId: 0,
        title: 'Er speelt nog iets', message: 'Er is nog iets on air.', detail: 'Als je nu afsluit, stopt de uitzending.',
      });
      if (response !== 1) return;
    }
    confirmed = true;
    win.close();
  });
  buildMenu();
}

function showPage(file) { if (win && !win.isDestroyed()) win.loadFile(path.join(__dirname, file)); }

async function start() {
  const cfg = readConfig();
  if (!cfg.musicDir) { showPage('setup.html'); return; }
  showPage('starting.html');
  try {
    addFfmpegToPath();
    solo = await startSolo({ dataDir: cfg.dataDir || defaultDataDir(), musicDir: cfg.musicDir, serverDir: serverDir(), lan: Boolean(cfg.lan), log });
    log(`Klaar: ${solo.url}`);
    const setup = await net.fetch(`${solo.url}/api/setup`).then((r) => r.json()).catch(() => ({}));
    // First start: the welcome page asks for the owner account; then the studio.
    win.loadURL(`${solo.url}${setup.needs_setup ? '/' : '/studio.html'}`);
    // Read the music folder right away (later rounds every 10 minutes).
    setTimeout(() => solo && solo.importNow().catch((err) => log(`Muziek inlezen: ${err.message}`)), 3000);
  } catch (err) {
    log(`Starten mislukt: ${err.stack || err.message}`);
    showPage('starting.html');
    win.webContents.once('did-finish-load', () => win.webContents.send('solo-error', err.message));
  }
}

async function stopSolo() {
  if (!solo) return;
  const s = solo; solo = null;
  await s.stop().catch(() => {});
}

// The addresses other computers (TurboMPX on the Orban pc) use to read what is playing:
// IPv4 first, then IPv6 (local fd../fc.. addresses before internet ones). No link-local.
function networkAddresses() {
  const v4 = [], ula = [], v6 = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.internal) continue;
      if (a.family === 'IPv4' || a.family === 4) { if (!a.address.startsWith('169.254.')) v4.push(a.address); continue; }
      const lower = a.address.toLowerCase();
      if (lower.startsWith('fe80')) continue;
      (/^f[cd]/.test(lower) ? ula : v6).push(`[${a.address}]`);
    }
  }
  return [...v4, ...ula, ...v6];
}

function showRdsAddress() {
  if (!solo) return;
  const lan = Boolean(readConfig().lan);
  const urls = lan ? networkAddresses().map((h) => `http://${h}:${solo.port}/api/now-playing`) : [];
  const here = `http://127.0.0.1:${solo.port}/api/now-playing`;
  const list = urls.length ? urls : [here];
  const detail = lan
    ? 'Vul in TurboMPX (tabblad RDS, Now playing) een van deze adressen in. Begin met het eerste. '
      + 'Zit de andere pc achter een andere router (ander 192.168.x-netwerk), gebruik dan een adres met [ ] (IPv6).\n\n'
      + list.map((u, i) => `${i + 1}.  ${u}`).join('\n')
    : `Solo is nu alleen op deze pc bereikbaar. Draait TurboMPX op deze pc, gebruik dan:\n\n${here}\n\n`
      + 'Draait TurboMPX op een andere pc? Zet dan bij Instellingen het vinkje "Ook bereikbaar voor andere computers in mijn netwerk" aan.';
  const shown = list.slice(0, 4);
  const buttons = [...shown.map((_, i) => (shown.length === 1 ? 'Kopiëren' : `Kopieer ${i + 1}`)), 'Sluiten'];
  dialog.showMessageBox(win, { icon: ICON, title: 'Adres voor TurboMPX (RDS)', message: 'Wat er speelt, voor de RDS in TurboMPX', detail, buttons, cancelId: buttons.length - 1, noLink: true })
    .then(({ response }) => { if (response < shown.length) clipboard.writeText(shown[response]); });
}

function buildMenu() {
  const go = (p) => () => { if (solo) win.loadURL(`${solo.url}${p}`); };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Audio OnAir', submenu: [
      { label: 'Studio', accelerator: 'CmdOrCtrl+1', click: go('/studio.html') },
      { label: 'Uurklokken', accelerator: 'CmdOrCtrl+2', click: go('/klok.html') },
      { label: 'Bibliotheek en beheer', accelerator: 'CmdOrCtrl+3', click: go('/') },
      { label: 'Nu op de radio', accelerator: 'CmdOrCtrl+4', click: go('/nu.html') },
      { label: 'Adres voor TurboMPX (RDS)…', click: showRdsAddress },
      { type: 'separator' },
      { label: 'Muziek nu inlezen', click: () => solo && solo.importNow().then(() => log('Muziekmap ingelezen')).catch((e) => log(e.message)) },
      { label: 'Muziekmap openen', click: () => { const d = readConfig().musicDir; if (d) shell.openPath(d); } },
      { label: 'Instellingen (muziekmap, gegevens)…', click: () => showPage('setup.html') },
      { type: 'separator' },
      { label: 'Afsluiten', role: 'quit' },
    ] },
    { label: 'Beeld', submenu: [{ role: 'reload', label: 'Vernieuwen' }, { role: 'togglefullscreen', label: 'Volledig scherm' }, { role: 'zoomIn', label: 'Groter' }, { role: 'zoomOut', label: 'Kleiner' }, { role: 'resetZoom', label: 'Normale grootte' }, { role: 'toggleDevTools', label: 'Foutopsporing' }] },
    { label: 'Help', submenu: [
      { label: 'Bijwerken / controleren op updates', click: () => checkForUpdates({ manual: true }) },
      { label: 'Logboek openen', click: () => shell.openPath(path.join(app.getPath('userData'), 'solo.log')) },
      { label: `Over ${PRODUCT}`, click: () => dialog.showMessageBox(win, { icon: ICON, title: PRODUCT, message: `${PRODUCT} ${app.getVersion()}`, detail: `Muziek: ${readConfig().musicDir || '-'}\nGegevens: ${readConfig().dataDir || defaultDataDir()}\nAdres: ${solo ? solo.url : '-'}` }) },
    ] },
  ]));
}

// ---------- first start / settings page ----------
ipcMain.handle('solo', async (e, action, arg) => {
  if (action === 'config') return { ...readConfig(), defaultDataDir: defaultDataDir(), version: app.getVersion(), running: Boolean(solo) };
  if (action === 'chooseFolder') {
    const r = await dialog.showOpenDialog(win, { title: arg === 'data' ? 'Map voor de gegevens van Audio OnAir' : 'Waar staat je muziek?', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  }
  if (action === 'freeSpace') { try { const s = fs.statfsSync(arg); return s.bavail * s.bsize; } catch { return null; } }
  if (action === 'save') {
    const musicDir = String(arg && arg.musicDir || '').trim();
    if (!musicDir || !fs.existsSync(musicDir)) throw new Error('Kies een muziekmap die bestaat');
    const dataDir = String(arg.dataDir || '').trim() || defaultDataDir();
    writeConfig({ musicDir, dataDir, lan: Boolean(arg.lan) });
    await stopSolo();
    start();
    return true;
  }
  if (action === 'log') return logLines.join('\n');
  throw new Error('Onbekend verzoek');
});

// ---------- updates (same updates page as the server version) ----------
const UPDATES_API = 'https://api.github.com/repos/ramonturbofm-cmyk/higgsfield-shopify-automation/releases/latest';
const UPDATES_PAGE = 'https://github.com/ramonturbofm-cmyk/higgsfield-shopify-automation/releases';
const newer = (a, b) => { const x = String(a).replace(/^v/, '').split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
let updateInfo = null;
async function fetchLatest() {
  const res = await net.fetch(UPDATES_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Audio-OnAir-Solo' } });
  if (!res.ok) throw new Error(`updatepagina gaf ${res.status}`);
  const rel = await res.json();
  const v = String(rel.tag_name || '').replace(/^v/, '');
  const setup = (rel.assets || []).find((a) => /Solo-Setup.*\.exe$/i.test(a.name));
  updateInfo = v && setup && newer(v, app.getVersion()) ? { version: v, url: setup.browser_download_url, name: setup.name, size: setup.size } : null;
  if (win && !win.isDestroyed()) win.webContents.send('update-status', { current: app.getVersion(), available: Boolean(updateInfo), version: updateInfo && updateInfo.version });
  return updateInfo;
}
async function installUpdate() {
  const info = updateInfo || (await fetchLatest());
  if (!info) return { ok: true, latest: true };
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', icon: ICON, title: 'Update beschikbaar', message: `Bijwerken naar versie ${info.version}? (je hebt ${app.getVersion()})`,
    detail: 'Audio OnAir downloadt de update, installeert hem en start opnieuw. De uitzending stopt daarbij even. Je muziek, database en instellingen blijven staan.',
    buttons: ['Nu bijwerken', 'Later'], defaultId: 0, cancelId: 1,
  });
  if (response !== 0) return { ok: false, cancelled: true };
  const file = path.join(os.tmpdir(), info.name.replace(/\.exe$/i, `-${Date.now()}.exe`));
  const res = await net.fetch(info.url);
  if (!res.ok) throw new Error(`downloaden mislukt (${res.status})`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  await stopSolo(); // the database closes cleanly before the installer replaces the files
  require('child_process').spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
  setTimeout(() => app.exit(0), 500);
  return { ok: true };
}
async function checkForUpdates({ manual = false } = {}) {
  try {
    const info = await fetchLatest();
    if (!info) { if (manual) dialog.showMessageBox(win, { icon: ICON, title: 'Updates', message: 'Je hebt de nieuwste versie', detail: `${PRODUCT} ${app.getVersion()}` }); return; }
    if (manual) await installUpdate();
  } catch (err) {
    if (manual) dialog.showMessageBox(win, { type: 'warning', icon: ICON, title: 'Updates', message: 'Kon niet controleren op updates', detail: `${err.message}\n\nAlle versies: ${UPDATES_PAGE}` });
  }
}
ipcMain.handle('update', async (e, action) => {
  try {
    if (action === 'check') { await fetchLatest(); return { ok: true, current: app.getVersion(), available: Boolean(updateInfo), version: updateInfo && updateInfo.version }; }
    if (action === 'install') return await installUpdate();
    throw new Error('Onbekend verzoek');
  } catch (err) { return { ok: false, error: err.message, current: app.getVersion() }; }
});

// ---------- life cycle ----------
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => {
  trimLog();
  powerSaveBlocker.start('prevent-app-suspension');
  createWindow();
  start();
  setTimeout(() => fetchLatest().catch(() => {}), 15000);
  setInterval(() => fetchLatest().catch(() => {}), 6 * 3600 * 1000);
});
// Close the database cleanly before quitting (no recovery needed at the next start).
app.on('before-quit', async (e) => {
  if (quitting || !solo) return;
  e.preventDefault();
  quitting = true;
  await stopSolo();
  app.quit();
});
app.on('window-all-closed', () => app.quit());
