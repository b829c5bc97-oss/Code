'use strict';
// LinkDesk for Mac — main process.
// Shares this Mac's screen with an authorised controller (logic in host.js), forwards the
// controller's mouse/keyboard to the native input helper, saves received files, and opens
// controller windows to use a phone or another computer.

const {
  app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, desktopCapturer, session, screen,
  powerSaveBlocker, clipboard, shell, systemPreferences, Notification, globalShortcut, powerMonitor, safeStorage
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let hostWin = null;
let phoneWin = null;
let phoneStatus = { state: 'unpaired', text: '', name: '', bat: null };
let phoneAspect = null;
let lastClip = '';
let callNote = null;
const liveNotes = new Map();
let tray = null;
let locked = true;          // Touch ID lock (see "lock" below)
let authWaiters = [];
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
  if (s.phone && !(s.phone.id && s.phone.key)) s.phone = null;
  if (typeof s.clipSync !== 'boolean') s.clipSync = true;
  if (typeof s.notifs !== 'boolean') s.notifs = true;
  if (typeof s.lock !== 'boolean') s.lock = true;
  if (typeof s.lockOnClose !== 'boolean') s.lockOnClose = true;
  if (typeof s.phonePin !== 'string') s.phonePin = '';
  if (![1, 5, 10, 30, 60].includes(s.lockMin)) s.lockMin = 10;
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
  helper = spawn(p, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  helper.stdin.on('error', () => {});
  let buf = '';
  helper.stdout.setEncoding('utf8');
  helper.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if ('auth' in m) { const w = authWaiters; authWaiters = []; w.forEach(f => f(!!m.auth)); } } catch (e) {}
    }
  });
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

// ------------------------------------------------------------------ phone window (mirroring)

const PRELOAD = () => path.join(__dirname, 'preload.js');
const CHROME = { w: 32, h: 84 }; // window margin + bezel + top bar + nav bar around the phone screen

function createPhoneWindow() {
  if (phoneWin) return phoneWin;
  const wa = screen.getPrimaryDisplay().workArea;
  const h = Math.min(760, wa.height - 80);
  const w = Math.round((h - CHROME.h) * 0.45 + CHROME.w);
  phoneWin = new BrowserWindow({
    width: w, height: h, x: wa.x + wa.width - w - 40, y: wa.y + 40,
    minWidth: 220, minHeight: 380, frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, resizable: true, fullscreenable: false, maximizable: false, show: false, title: 'Phone',
    webPreferences: { preload: PRELOAD(), backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  phoneWin.loadFile('phone.html');
  const vis = v => { if (phoneWin && !phoneWin.isDestroyed()) phoneWin.webContents.send('phone:visible', v); };
  phoneWin.on('show', () => vis(true));
  phoneWin.on('restore', () => vis(true));
  phoneWin.on('hide', () => vis(false));
  phoneWin.on('minimize', () => vis(false));
  phoneWin.webContents.on('did-finish-load', () => vis(phoneWin.isVisible() && !phoneWin.isMinimized()));
  phoneWin.on('close', e => { if (!quitting) { e.preventDefault(); phoneWin.hide(); } });
  if (phoneAspect) applyAspect(phoneAspect);
  return phoneWin;
}

function showPhone() {
  createPhoneWindow();
  if (phoneWin.isMinimized()) phoneWin.restore();
  phoneWin.show();
  phoneWin.focus();
}

function togglePhone() {
  if (phoneWin && phoneWin.isVisible() && phoneWin.isFocused()) phoneWin.hide(); else showPhone();
}

function applyAspect(a) {
  if (!phoneWin || !a || !a.w || !a.h) return;
  const ratio = a.w / a.h;
  phoneWin.setAspectRatio(ratio, { width: CHROME.w, height: CHROME.h });
  const [, h] = phoneWin.getSize();
  const w = Math.round((h - CHROME.h) * ratio + CHROME.w);
  phoneWin.setSize(Math.max(220, w), h);
}

function updateTray() {
  if (!tray) return;
  const phoneOn = phoneStatus.state === 'connected';
  tray.setTitle(sessionActive ? ' ⇄ ● ' : phoneOn ? ' ⇄ 📱 ' : ' ⇄ ');
  tray.setToolTip(sessionActive ? `LinkDesk — controlled by ${sessionName}` : `LinkDesk — ID ${fmtId(settings.deviceId)}`);
  const items = [];
  if (settings.phone) {
    items.push({ label: `Open ${settings.phone.name || 'phone'}`, accelerator: 'Alt+Command+P', click: showPhone });
    items.push({ label: phoneOn ? `  Connected${phoneStatus.bat != null ? ' · ' + phoneStatus.bat + '%' : ''}` : '  ' + (phoneStatus.text || 'Not connected'), enabled: false });
  } else {
    items.push({ label: 'Pair your phone…', click: showPhone });
  }
  items.push({ type: 'separator' });
  items.push({ label: sessionActive ? `This Mac is controlled by ${sessionName}` : `This Mac: ${fmtId(settings.deviceId)}`, enabled: false });
  items.push({ label: 'Show LinkDesk', click: showHost });
  if (settings.lock && !locked) items.push({ label: 'Lock LinkDesk now', accelerator: 'Control+Command+L', click: () => { lockNow(); } });
  items.push({ label: 'Control another phone or computer…', click: openController });
  items.push({ type: 'separator' });
  if (sessionActive) items.push({ label: 'Disconnect', click: () => hostWin && hostWin.webContents.send('cmd', 'disconnect') });
  items.push({ label: 'Quit LinkDesk', click: () => { quitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function notify(title, body) {
  try { if (Notification.isSupported()) new Notification({ title, body, silent: true }).show(); } catch (e) {}
}

// ------------------------------------------------------------------ lock (Touch ID)

function broadcastLock() {
  for (const w of [hostWin, phoneWin]) if (w && !w.isDestroyed()) w.webContents.send('lock:state', { locked });
  updateTray();
}
function lockNow() {
  if (!settings || !settings.lock || locked) return;
  locked = true;
  broadcastLock();
}
function helperAuth(reason) {
  return new Promise(resolve => {
    if (!helper) return resolve(false);
    authWaiters.push(resolve);
    toHelper({ t: 'auth', reason });
    setTimeout(() => { const i = authWaiters.indexOf(resolve); if (i >= 0) { authWaiters.splice(i, 1); resolve(false); } }, 120000);
  });
}
async function unlockApp() {
  if (!locked) return true;
  let ok = false;
  try {
    if (systemPreferences.canPromptTouchID()) { await systemPreferences.promptTouchID('unlock your phone in LinkDesk'); ok = true; }
    else ok = await helperAuth('unlock your phone in LinkDesk');
  } catch (e) {
    ok = await helperAuth('unlock your phone in LinkDesk'); // Touch ID cancelled → offer the Mac password
  }
  if (ok) { locked = false; broadcastLock(); }
  return ok;
}

// ------------------------------------------------------------------ IPC

// What the windows may see of the settings (never the encrypted phone PIN itself).
const publicSettings = () => { const { phonePin, ...rest } = settings; return { ...rest, hasPhonePin: !!phonePin, version: app.getVersion() }; };
ipcMain.handle('settings:get', () => publicSettings());
ipcMain.handle('lock:get', () => ({ locked: !!(settings.lock && locked), enabled: settings.lock, minutes: settings.lockMin, touchId: (() => { try { return systemPreferences.canPromptTouchID(); } catch (e) { return false; } })() }));
ipcMain.handle('lock:unlock', () => unlockApp());
ipcMain.on('lock:now', () => { if (settings.lock) { locked = false; lockNow(); } });

ipcMain.handle('settings:set', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return publicSettings();
  if (typeof patch.pin === 'string' && patch.pin.trim().length >= 6) settings.pin = patch.pin.trim().slice(0, 64);
  if (typeof patch.name === 'string' && patch.name.trim()) settings.name = patch.name.trim().slice(0, 60);
  if (typeof patch.keepAwake === 'boolean') settings.keepAwake = patch.keepAwake;
  if (typeof patch.openAtLogin === 'boolean') settings.openAtLogin = patch.openAtLogin;
  if (typeof patch.clipSync === 'boolean') settings.clipSync = patch.clipSync;
  if (typeof patch.notifs === 'boolean') settings.notifs = patch.notifs;
  if (typeof patch.lockOnClose === 'boolean') {
    settings.lockOnClose = patch.lockOnClose;
    if (phoneWin && !phoneWin.isDestroyed()) phoneWin.webContents.send('settings:changed', { lockOnClose: settings.lockOnClose });
  }
  if (typeof patch.lockMin === 'number' && [1, 5, 10, 30, 60].includes(patch.lockMin)) settings.lockMin = patch.lockMin;
  if (typeof patch.lock === 'boolean') {
    settings.lock = patch.lock;
    if (!patch.lock) { locked = false; broadcastLock(); }
  }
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
  if (phoneWin && !phoneWin.isDestroyed()) phoneWin.webContents.send('phone:cmd', 'settings');
  return publicSettings();
});

// --- phone window
const phoneInfo = () => ({ phone: settings.phone, did: settings.deviceId, macName: settings.name, clipSync: settings.clipSync, notifs: settings.notifs, lockOnClose: settings.lockOnClose });

// The phone's PIN, if the user chose "Remember on this Mac": encrypted with the macOS Keychain and
// only handed to the phone window after Touch ID has unlocked LinkDesk.
ipcMain.handle('ppin:has', () => !!settings.phonePin);
ipcMain.handle('ppin:get', () => {
  if (!settings.phonePin || (settings.lock && locked)) return null;
  try { return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(settings.phonePin, 'base64')) : null; } catch (e) { return null; }
});
ipcMain.handle('ppin:set', (_e, pin) => {
  if (typeof pin === 'string' && pin.length > 0 && pin.length <= 64) {
    if (settings.lock && locked) return false;
    try { if (!safeStorage.isEncryptionAvailable()) return false; settings.phonePin = safeStorage.encryptString(pin).toString('base64'); } catch (e) { return false; }
  } else settings.phonePin = '';
  saveSettings();
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('ppin:changed', !!settings.phonePin);
  return true;
});
ipcMain.handle('pair:get', () => phoneInfo());
ipcMain.handle('pair:save', (_e, p) => {
  if (!p || !/^\d{9}$/.test(String(p.id)) || typeof p.key !== 'string' || p.key.length < 16) return false;
  settings.phone = { id: String(p.id), name: String(p.name || 'Phone').slice(0, 60), key: p.key };
  saveSettings();
  updateTray();
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('phone-status', { ...phoneStatus, paired: true, name: settings.phone.name });
  return true;
});
ipcMain.handle('pair:forget', () => {
  settings.phone = null;
  settings.phonePin = '';
  saveSettings();
  updateTray();
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('phone-status', { state: 'unpaired', paired: false });
  return true;
});
ipcMain.handle('phone:status:get', () => ({ ...phoneStatus, paired: !!settings.phone, name: settings.phone ? settings.phone.name : '' }));
ipcMain.on('phone:forget', () => {
  if (phoneWin && !phoneWin.isDestroyed()) phoneWin.webContents.send('phone:cmd', 'forget');
  settings.phone = null;
  saveSettings();
  phoneStatus = { state: 'unpaired', text: '', name: '', bat: null };
  updateTray();
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('phone-status', { state: 'unpaired', paired: false });
});
ipcMain.on('open-phone', () => showPhone());
ipcMain.on('phone:hide', () => { if (phoneWin) phoneWin.hide(); });
ipcMain.on('phone:ontop', (_e, on) => { if (phoneWin) phoneWin.setAlwaysOnTop(!!on, 'floating'); });
ipcMain.on('phone:aspect', (_e, a) => {
  if (!a || !(a.w > 0) || !(a.h > 0)) return;
  if (phoneAspect && phoneAspect.w === a.w && phoneAspect.h === a.h) return;
  phoneAspect = { w: a.w, h: a.h };
  applyAspect(phoneAspect);
});
ipcMain.on('phone:status', (_e, d) => {
  if (!d) return;
  phoneStatus = { state: String(d.state || ''), text: String(d.text || ''), name: String(d.name || ''), bat: typeof d.bat === 'number' ? d.bat : null };
  updateTray();
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('phone-status', { ...phoneStatus, paired: !!settings.phone, name: settings.phone ? settings.phone.name : '' });
});
ipcMain.on('phone:notify', (_e, n) => {
  if (!n || !Notification.isSupported()) return;
  let icon;
  try { if (n.icon) icon = nativeImage.createFromDataURL('data:image/png;base64,' + n.icon); } catch (err) {}
  const hide = settings.lock && locked; // locked: don't show message text to whoever is at the Mac
  const note = new Notification(hide ? {
    title: String(n.app || 'Phone'), body: 'New notification — unlock LinkDesk to read it', icon, silent: false
  } : {
    title: String(n.title || n.app || 'Phone'), subtitle: n.title ? String(n.app || '') : '', body: String(n.text || ''),
    hasReply: !!n.reply, replyPlaceholder: 'Reply…', icon, silent: false
  });
  const key = String(n.key);
  note.on('reply', (_ev, reply) => { if (phoneWin && reply) phoneWin.webContents.send('phone:notif-reply', { key, text: reply }); });
  note.on('click', () => { showPhone(); if (phoneWin) phoneWin.webContents.send('phone:notif-open', { key }); });
  note.on('close', () => liveNotes.delete(key));
  liveNotes.set(key, note);
  if (liveNotes.size > 40) liveNotes.delete(liveNotes.keys().next().value);
  note.show();
});
ipcMain.on('phone:call', (_e, c) => {
  if (callNote) { try { callNote.close(); } catch (err) {} callNote = null; }
  if (c && c.state === 'ringing' && Notification.isSupported()) {
    callNote = new Notification({
      title: settings.lock && locked ? 'Incoming call' : String(c.name || 'Incoming call'), subtitle: 'Your phone is ringing', body: 'Answer here, then talk on your phone or earbuds.',
      actions: [{ type: 'button', text: 'Answer' }, { type: 'button', text: 'Decline' }], closeButtonText: 'Ignore', silent: false
    });
    callNote.on('action', async (_ev, i) => {
      if (settings.lock && locked && !(await unlockApp())) return;
      if (phoneWin) phoneWin.webContents.send('phone:call-action', i === 0 ? 'answer' : 'decline');
    });
    callNote.on('click', showPhone);
    callNote.show();
  }
});
ipcMain.on('clip:set', (_e, s) => {
  if (typeof s !== 'string') return;
  lastClip = s;
  clipboard.writeText(s);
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
    if (ok && sender !== (hostWin && hostWin.webContents)) shell.showItemInFolder(f.target);
    if (!sender.isDestroyed()) sender.send('file:done', { id: d.id, ok, where: ok ? 'Downloads/LinkDesk' : '' });
  });
});

// ------------------------------------------------------------------ app lifecycle

app.whenReady().then(() => {
  loadSettings();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { label: 'Phone', submenu: [
      { label: 'Open phone', accelerator: 'Alt+Command+P', click: showPhone },
      { label: 'Control another phone or computer…', accelerator: 'CmdOrCtrl+N', click: openController }
    ] },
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

  locked = !!settings.lock;
  try {
    powerMonitor.on('lock-screen', lockNow);
    powerMonitor.on('suspend', lockNow);
  } catch (e) {}
  setInterval(() => {
    try { if (settings.lock && !locked && powerMonitor.getSystemIdleTime() >= settings.lockMin * 60) lockNow(); } catch (e) {}
  }, 20000);
  createHostWindow();
  if (settings.phone) createPhoneWindow(); // stays hidden; keeps the phone linked for notifications & calls
  tray = new Tray(nativeImage.createEmpty());
  updateTray();
  try { globalShortcut.register('Alt+Command+P', togglePhone); } catch (e) {}

  // Clipboard: copying on the Mac makes it ready to paste on the phone.
  lastClip = clipboard.readText() || '';
  setInterval(() => {
    let t = '';
    try { t = clipboard.readText() || ''; } catch (e) { return; }
    if (!t || t === lastClip || t.length > 100000) return;
    lastClip = t;
    if (settings.clipSync && settings.phone && phoneWin && !phoneWin.isDestroyed()) phoneWin.webContents.send('phone:clip', t);
  }, 1500);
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
app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch (e) {}
  if (helper) { try { helper.stdin.end(); } catch (e) {} }
});
