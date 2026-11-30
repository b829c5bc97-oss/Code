'use strict';
// LinkDesk for Mac — main process.
// Shares this Mac's screen with an authorised controller (logic in host.js), forwards the
// controller's mouse/keyboard to the native input helper, saves received files, and opens
// controller windows to use a phone or another computer.

const {
  app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, desktopCapturer, session, screen,
  powerSaveBlocker, clipboard, shell, systemPreferences, Notification
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let hostWin = null;
let tray = null;
let helper = null;
let settings = null;
let quitting = false;
let appSuspendId = null;
let displaySleepId = null;
let sessionActive = false;
let sessionName = '';
const ctrlWins = new Set();
const files = new Map();

const fmtId = id => String(id).replace(/(\d{3})(?=\d)/g, '$1 ');
const clamp01 = v => Math.min(1, Math.max(0, Number(v) || 0));

// ------------------------------------------------------------------ settings

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function computerName() {
  try { return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim(); }
  catch (e) { return os.hostname().replace(/\.local$/, ''); }
}

function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) {}
  if (!/^\d{9}$/.test(s.deviceId || '')) s.deviceId = String(crypto.randomInt(100000000, 1000000000));
  if (!s.pin || String(s.pin).length < 6) s.pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  if (!s.token) s.token = crypto.randomBytes(8).toString('hex');
  if (typeof s.keepAwake !== 'boolean') s.keepAwake = true;
  if (typeof s.openAtLogin !== 'boolean') s.openAtLogin = false;
  if (!s.turn || typeof s.turn !== 'object') s.turn = { urls: '', username: '', credential: '' };
  if (!s.name) s.name = computerName();
  settings = s;
  saveSettings();
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
  } catch (e) { console.error('save settings', e); }
}

function applyKeepAwake() {
  if (settings.keepAwake && appSuspendId == null) appSuspendId = powerSaveBlocker.start('prevent-app-suspension');
  if (!settings.keepAwake && appSuspendId != null) { powerSaveBlocker.stop(appSuspendId); appSuspendId = null; }
}

function applyLoginItem() {
  try { app.setLoginItemSettings({ openAtLogin: !!settings.openAtLogin, openAsHidden: true }); } catch (e) {}
}

// ------------------------------------------------------------------ input helper

function helperPath() {
  return app.isPackaged ? path.join(process.resourcesPath, 'linkdesk-input') : path.join(__dirname, 'helper', 'linkdesk-input');
}

function startHelper() {
  const p = helperPath();
  if (!fs.existsSync(p)) { console.error('LinkDesk input helper missing at', p); return; }
  helper = spawn(p, [], { stdio: ['pipe', 'ignore', 'inherit'] });
  helper.stdin.on('error', () => {});
  helper.on('exit', () => { helper = null; if (!quitting) setTimeout(startHelper, 1500); });
}

function toHelper(obj) {
  if (helper && helper.stdin.writable) helper.stdin.write(JSON.stringify(obj) + '\n');
}

function toAbs(m) {
  const b = screen.getPrimaryDisplay().bounds;
  return { x: b.x + clamp01(m.x) * (b.width - 1), y: b.y + clamp01(m.y) * (b.height - 1) };
}

// ------------------------------------------------------------------ windows

function createHostWindow() {
  hostWin = new BrowserWindow({
    width: 440, height: 760, minWidth: 380, minHeight: 560,
    title: 'LinkDesk', backgroundColor: '#0b0d12', titleBarStyle: 'hiddenInset', show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  hostWin.loadFile('host.html');
  hostWin.once('ready-to-show', () => {
    let atLogin = false;
    try { atLogin = !!app.getLoginItemSettings().wasOpenedAtLogin; } catch (e) {}
    if (!atLogin) hostWin.show();
  });
  hostWin.on('close', e => { if (!quitting) { e.preventDefault(); hostWin.hide(); } });
}

function showHost() {
  if (!hostWin) return;
  hostWin.show();
  hostWin.focus();
}

function openController() {
  const w = new BrowserWindow({
    width: 1280, height: 820, minWidth: 480, minHeight: 360,
    title: 'LinkDesk — Remote', backgroundColor: '#000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  w.loadFile('controller.html');
  ctrlWins.add(w);
  w.on('closed', () => ctrlWins.delete(w));
}

function updateTray() {
  if (!tray) return;
  tray.setTitle(sessionActive ? ' ⇄ ● ' : ' ⇄ ');
  tray.setToolTip(sessionActive ? `LinkDesk — controlled by ${sessionName}` : `LinkDesk — ID ${fmtId(settings.deviceId)}`);
  const items = [
    { label: sessionActive ? `Controlled by ${sessionName}` : `This Mac: ${fmtId(settings.deviceId)}`, enabled: false },
    { label: 'Show LinkDesk', click: showHost },
    { label: 'Control a phone or computer…', click: openController },
    { type: 'separator' }
  ];
  if (sessionActive) items.push({ label: 'Disconnect', click: () => hostWin && hostWin.webContents.send('cmd', 'disconnect') });
  items.push({ label: 'Quit LinkDesk', click: () => { quitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function notify(title, body) {
  try { if (Notification.isSupported()) new Notification({ title, body, silent: true }).show(); } catch (e) {}
}

// ------------------------------------------------------------------ IPC

ipcMain.handle('settings:get', () => ({ ...settings, version: app.getVersion() }));

ipcMain.handle('settings:set', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return settings;
  if (typeof patch.pin === 'string' && patch.pin.trim().length >= 6) settings.pin = patch.pin.trim().slice(0, 64);
  if (typeof patch.name === 'string' && patch.name.trim()) settings.name = patch.name.trim().slice(0, 60);
  if (typeof patch.keepAwake === 'boolean') settings.keepAwake = patch.keepAwake;
  if (typeof patch.openAtLogin === 'boolean') settings.openAtLogin = patch.openAtLogin;
  if (patch.turn && typeof patch.turn === 'object') {
    settings.turn = {
      urls: String(patch.turn.urls || '').trim(),
      username: String(patch.turn.username || '').trim(),
      credential: String(patch.turn.credential || '')
    };
  }
  saveSettings();
  applyKeepAwake();
  applyLoginItem();
  updateTray();
  return { ...settings, version: app.getVersion() };
});

ipcMain.handle('screen:size', () => {
  const b = screen.getPrimaryDisplay().bounds;
  return { w: b.width, h: b.height };
});

ipcMain.handle('perms', () => ({
  screen: systemPreferences.getMediaAccessStatus('screen'),
  ax: systemPreferences.isTrustedAccessibilityClient(false)
}));

ipcMain.on('perms:fix', (_e, which) => {
  if (which === 'ax') {
    systemPreferences.isTrustedAccessibilityClient(true);
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else if (which === 'screen') {
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
});

ipcMain.on('relaunch', () => { quitting = true; app.relaunch(); app.exit(0); });
ipcMain.on('open-controller', () => openController());
ipcMain.on('copy', (_e, s) => clipboard.writeText(String(s || '')));

ipcMain.on('input', (_e, m) => {
  if (!m || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'mm': case 'md': case 'mu': {
      const p = toAbs(m);
      toHelper({ t: m.t, x: p.x, y: p.y, b: [0, 1, 2].includes(m.b) ? m.b : 0, n: Math.max(1, Math.min(3, m.n | 0)) });
      break;
    }
    case 'wh': toHelper({ t: 'wh', dx: Math.max(-5000, Math.min(5000, +m.dx || 0)), dy: Math.max(-5000, Math.min(5000, +m.dy || 0)) }); break;
    case 'kd': case 'ku': if (typeof m.c === 'string' && m.c.length < 40) toHelper({ t: m.t, c: m.c }); break;
    case 'text': if (typeof m.s === 'string') toHelper({ t: 'text', s: m.s.slice(0, 20000) }); break;
    case 'combo': if (Array.isArray(m.c)) toHelper({ t: 'combo', c: m.c.filter(x => typeof x === 'string').slice(0, 5) }); break;
    case 'reset': toHelper({ t: 'reset' }); break;
  }
});

ipcMain.on('paste', (_e, s) => {
  if (typeof s !== 'string' || !s) return;
  clipboard.writeText(s);
  setTimeout(() => toHelper({ t: 'combo', c: ['MetaLeft', 'KeyV'] }), 80);
});

ipcMain.on('clip', (_e, s) => { if (typeof s === 'string') clipboard.writeText(s); });

ipcMain.on('session', (_e, d) => {
  const active = !!(d && d.active);
  sessionActive = active;
  sessionName = active ? String(d.name || 'Someone') : '';
  if (active && displaySleepId == null) displaySleepId = powerSaveBlocker.start('prevent-display-sleep');
  if (!active && displaySleepId != null) { powerSaveBlocker.stop(displaySleepId); displaySleepId = null; }
  if (!active) toHelper({ t: 'reset' });
  updateTray();
  if (active) notify('LinkDesk', `${sessionName} is now controlling this Mac`);
});

// --- files sent from the controller are saved to ~/Downloads/LinkDesk
ipcMain.on('file:start', (e, d) => {
  if (!d || typeof d.id !== 'string') return;
  const dir = path.join(app.getPath('downloads'), 'LinkDesk');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) {}
  const safe = (String(d.name || 'file').replace(/[\/\\:\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 150)) || 'file';
  const ext = path.extname(safe);
  const base = path.basename(safe, ext);
  let target = path.join(dir, safe);
  let i = 1;
  while (fs.existsSync(target)) target = path.join(dir, `${base} (${i++})${ext}`);
  const ws = fs.createWriteStream(target);
  const f = { ws, target, failed: false };
  ws.on('error', () => { f.failed = true; });
  files.set(d.id, f);
});

ipcMain.on('file:chunk', (_e, d) => {
  const f = d && files.get(d.id);
  if (f && !f.failed && d.data) f.ws.write(Buffer.from(d.data));
});

ipcMain.on('file:end', (e, d) => {
  const f = d && files.get(d.id);
  if (!f) return;
  files.delete(d.id);
  const sender = e.sender;
  f.ws.end(() => {
    const ok = d.ok !== false && !f.failed;
    if (!ok) { fs.unlink(f.target, () => {}); }
    else notify('File received', `${path.basename(f.target)} — saved in Downloads/LinkDesk`);
    if (!sender.isDestroyed()) sender.send('file:done', { id: d.id, ok, where: ok ? 'Downloads/LinkDesk' : '' });
  });
});

// ------------------------------------------------------------------ app lifecycle

app.whenReady().then(() => {
  loadSettings();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { label: 'Remote', submenu: [{ label: 'Control a phone or computer…', accelerator: 'CmdOrCtrl+N', click: openController }] },
    { role: 'windowMenu' }
  ]));

  // Screen sharing requests from host.js get the main display without a picker.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
      const primary = String(screen.getPrimaryDisplay().id);
      const src = sources.find(s => s.display_id === primary) || sources[0];
      if (src) callback({ video: src }); else callback({});
    }).catch(() => callback({}));
  });

  createHostWindow();
  tray = new Tray(nativeImage.createEmpty());
  updateTray();
  startHelper();
  applyKeepAwake();
  applyLoginItem();

  // Ask for Screen Recording on first run so LinkDesk shows up in System Settings.
  if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
  }
});

app.on('second-instance', showHost);
app.on('activate', showHost);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* keep running in the menu bar */ });
app.on('will-quit', () => { if (helper) { try { helper.stdin.end(); } catch (e) {} } });
