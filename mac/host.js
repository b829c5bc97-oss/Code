'use strict';
/* LinkDesk for Mac — host logic (runs in the LinkDesk window).
   Mirrors the Android HostService: waits on the signalling server, checks the PIN with a
   challenge, then streams the screen over WebRTC and passes control messages to main.js. */

const CFG = { host: '0.peerjs.com', port: 443, path: '/', key: 'peerjs', prefix: 'linkdesk-' };
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' }]; // free PeerJS relay
const $ = id => document.getElementById(id);

let S = null;          // settings from main
let sig = null;
let sess = null;       // current session
let stream = null;     // screen capture stream (only while a session is live)
let perms = { screen: 'unknown', ax: false };
let pinShown = false;
const challenges = new Map();
const fails = [];

/* ------------------------------------------------------------------ utils */
const fmtId = id => String(id).replace(/(\d{3})(?=\d)/g, '$1 ');
const hex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
let toastT;
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2200); }

function sha256(str) {
  const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const bytes = new TextEncoder().encode(str), l = bytes.length, bl = ((l + 9 + 63) >> 6) << 6;
  const m = new Uint8Array(bl); m.set(bytes); m[l] = 0x80;
  const dv = new DataView(m.buffer), bits = l * 8;
  dv.setUint32(bl - 4, bits >>> 0); dv.setUint32(bl - 8, Math.floor(bits / 0x100000000));
  let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Uint32Array(64);
  for (let i = 0; i < bl; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4);
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15], b = w[t - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [A, B, C, D, E, F, G, H] = h;
    for (let t = 0; t < 64; t++) {
      const S1 = ((E >>> 6) | (E << 26)) ^ ((E >>> 11) | (E << 21)) ^ ((E >>> 25) | (E << 7));
      const t1 = (H + S1 + ((E & F) ^ (~E & G)) + K[t] + w[t]) | 0;
      const S0 = ((A >>> 2) | (A << 30)) ^ ((A >>> 13) | (A << 19)) ^ ((A >>> 22) | (A << 10));
      const t2 = (S0 + ((A & B) ^ (A & C) ^ (B & C))) | 0;
      H = G; G = F; F = E; E = (D + t1) | 0; D = C; C = B; B = A; A = (t1 + t2) | 0;
    }
    h = [(h[0]+A)|0,(h[1]+B)|0,(h[2]+C)|0,(h[3]+D)|0,(h[4]+E)|0,(h[5]+F)|0,(h[6]+G)|0,(h[7]+H)|0];
  }
  return h.map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

function turnList() {
  const t = S && S.turn;
  if (!t || !t.urls) return [];
  return [{ urls: t.urls.split(',').map(s => s.trim()).filter(Boolean), username: t.username, credential: t.credential }];
}

/* ------------------------------------------------------------------ signalling (auto-reconnect)
   The public server only relays PeerJS-shaped messages, so ours ride inside a CANDIDATE message. */
const SIG_CAND = { candidate: 'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
function wrapSig(type, dst, payload) { return { type: 'CANDIDATE', dst, payload: { type: 'data', connectionId: 'dc_linkdesk', candidate: SIG_CAND, ld: { t: type, p: payload } } }; }
function unwrapSig(m) { const ld = m && m.payload && m.payload.ld; return ld ? { type: ld.t, src: m.src, dst: m.dst, payload: ld.p } : m; }

class HostSig {
  constructor(id, token, h) { this.id = id; this.token = token; this.h = h; this.attempt = 0; this.closed = false; this.open = false; }
  connect() {
    if (this.closed) return;
    clearTimeout(this.retryT);
    const url = `wss://${CFG.host}:${CFG.port}${CFG.path}peerjs?key=${CFG.key}&id=${encodeURIComponent(this.id)}&token=${this.token}&version=1.5.4`;
    const ws = this.ws = new WebSocket(url);
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch (_) { return; }
      if (m.type === 'OPEN') { this.attempt = 0; this.open = true; this.h.onOpen(); }
      else if (m.type === 'ID-TAKEN') { try { ws.close(); } catch (_) {} }
      else if (['OFFER', 'ANSWER', 'CANDIDATE', 'LEAVE', 'EXPIRE'].includes(m.type)) this.h.onMsg(unwrapSig(m));
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.open = false; clearInterval(this.hb); this.h.onDown();
      if (!this.closed) { const d = Math.min(30, 2 ** Math.min(this.attempt++, 5)) * 1000; this.retryT = setTimeout(() => this.connect(), d); }
    };
    clearInterval(this.hb);
    this.hb = setInterval(() => { if (ws.readyState === 1) ws.send('{"type":"HEARTBEAT"}'); }, 5000);
  }
  kick() { if (!this.open) { this.attempt = 0; this.connect(); } }
  send(type, dst, payload) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(wrapSig(type, dst, payload))); }
}

/* ------------------------------------------------------------------ status UI */
function setStatus(kind, text) {
  const el = $('status');
  el.className = 'status' + (kind === 'ready' ? ' ok' : kind === 'live' ? ' live' : '');
  $('statusText').textContent = text;
  $('kick').classList.toggle('hidden', kind !== 'live' && kind !== 'connecting');
}
function readyStatus() {
  if (sig && sig.open) setStatus('ready', 'Ready — waiting for your phone');
  else setStatus('wait', 'Connecting to LinkDesk server…');
}

async function refreshPerms() {
  try { perms = await ld.invoke('perms'); } catch (e) { return; }
  const scrOk = perms.screen === 'granted';
  $('pScreen').textContent = scrOk ? 'On ✓' : 'Off'; $('pScreen').className = 'chip ' + (scrOk ? 'on' : 'off');
  $('fixScreen').classList.toggle('hidden', scrOk);
  $('pAx').textContent = perms.ax ? 'On ✓' : 'Off'; $('pAx').className = 'chip ' + (perms.ax ? 'on' : 'off');
  $('fixAx').classList.toggle('hidden', perms.ax);
  $('permCard').style.borderColor = scrOk && perms.ax ? '' : 'rgba(255,181,71,.45)';
}

function renderPin() { $('pinText').textContent = pinShown ? S.pin : '•'.repeat(Math.min(8, S.pin.length)); $('pinShow').textContent = pinShown ? 'Hide' : 'Show'; }

/* ------------------------------------------------------------------ host logic */
function locked() { const now = Date.now(); while (fails.length && now - fails[0] > 600000) fails.shift(); return fails.length >= 10; }

function onMsg(m) {
  const p = m.payload || {}, src = m.src, mine = sess && sess.peer === src;
  if (m.type === 'OFFER') {
    switch (p.k) {
      case 'hello': {
        if (locked()) return sig.send('ANSWER', src, { k: 'denied', why: 'locked' });
        if (challenges.size > 50) challenges.clear();
        const nonce = hex(16);
        challenges.set(src, { nonce, t: Date.now() });
        sig.send('ANSWER', src, { k: 'challenge', nonce, os: 'mac', name: S.name });
        break;
      }
      case 'auth': {
        const c = challenges.get(src); challenges.delete(src);
        if (!c || Date.now() - c.t > 60000) return sig.send('ANSWER', src, { k: 'denied', why: 'expired' });
        if (locked()) return sig.send('ANSWER', src, { k: 'denied', why: 'locked' });
        if (sha256(c.nonce + ':' + S.pin) !== String(p.proof || '')) { fails.push(Date.now()); return sig.send('ANSWER', src, { k: 'denied', why: 'pin' }); }
        startSession(src, String(p.name || 'your phone').slice(0, 60));
        break;
      }
      case 'sdp':
        if (mine && p.sdp) sess.pc.setRemoteDescription(p.sdp).then(() => { if (!sess || sess.peer !== src) return; sess.remoteSet = true; sess.pendingIce.splice(0).forEach(c => sess.pc.addIceCandidate(c).catch(() => {})); }).catch(e => console.warn('answer', e));
        break;
      case 'ice':
        if (mine && p.c && p.c.candidate) { if (sess.remoteSet) sess.pc.addIceCandidate(p.c).catch(() => {}); else sess.pendingIce.push(p.c); }
        break;
      case 'bye':
        if (mine) endSession(false);
        break;
    }
  } else if ((m.type === 'LEAVE' || m.type === 'EXPIRE') && mine) endSession(false);
}

async function startSession(peer, name) {
  if (sess) endSession(true);
  const s = sess = { peer, name, pc: null, ctl: null, file: null, remoteSet: false, pendingIce: [], connected: false, curFile: null };
  setStatus('connecting', `Connecting to ${name}…`);
  try {
    const live = stream && stream.getVideoTracks().some(t => t.readyState === 'live');
    if (!live) stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1200 } }, audio: false });
  } catch (e) {
    console.warn('screen capture failed', e);
    sig.send('ANSWER', peer, { k: 'denied', why: 'screen' });
    if (sess === s) sess = null;
    readyStatus(); refreshPerms();
    return;
  }
  if (sess !== s) return;
  const track = stream.getVideoTracks()[0];
  try { track.contentHint = 'detail'; } catch (e) {}
  const pc = s.pc = new RTCPeerConnection({ iceServers: [...DEFAULT_ICE, ...turnList()] });
  const sender = pc.addTrack(track, stream);
  s.ctl = pc.createDataChannel('ctl', { ordered: true });
  s.file = pc.createDataChannel('file', { ordered: true });
  s.file.binaryType = 'arraybuffer';

  s.ctl.onopen = async () => {
    const z = await ld.invoke('screen:size');
    sendCtl(s, { t: 'info', os: 'mac', name: S.name, w: z.w, h: z.h });
    await refreshPerms();
    if (!perms.ax) sendCtl(s, { t: 'warn', s: 'The Mac has not allowed control yet. On the Mac open LinkDesk and press Fix next to Accessibility.' });
  };
  s.ctl.onmessage = e => { if (sess !== s) return; let m; try { m = JSON.parse(e.data); } catch (_) { return; } onCtl(m); };
  s.file.onmessage = e => { if (sess === s) onFile(s, e); };
  pc.onicecandidate = e => { if (e.candidate && sess === s) sig.send('ANSWER', peer, { k: 'ice', c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (sess !== s) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      if (!s.connected) { s.connected = true; ld.send('session', { active: true, name }); }
      setStatus('live', `Controlled by ${name}`);
    } else if (st === 'disconnected') {
      setStatus('connecting', 'Connection unstable…');
      setTimeout(() => { if (sess === s && pc.connectionState === 'disconnected') endSession(true); }, 20000);
    } else if (st === 'failed' || st === 'closed') endSession(false);
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  try {
    const prm = sender.getParameters();
    if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
    prm.encodings[0].maxBitrate = 4000000; prm.encodings[0].maxFramerate = 30;
    await sender.setParameters(prm);
  } catch (e) {}
  const z = await ld.invoke('screen:size');
  if (sess !== s) return;
  sig.send('ANSWER', peer, { k: 'sdp', sdp: { type: 'offer', sdp: pc.localDescription.sdp }, ice: turnList(), os: 'mac', name: S.name, w: z.w, h: z.h });
  setTimeout(() => { if (sess === s && !s.connected) endSession(true); }, 45000);
}

function sendCtl(s, obj) { if (s.ctl && s.ctl.readyState === 'open') s.ctl.send(JSON.stringify(obj)); }

function onCtl(m) {
  switch (m.t) {
    case 'mm': case 'md': case 'mu': case 'wh': case 'kd': case 'ku': case 'text': case 'combo': case 'reset':
      ld.send('input', m); break;
    case 'paste': ld.send('paste', String(m.s || '')); break;
    case 'clip': ld.send('clip', String(m.s || '')); break;
  }
}

function onFile(s, e) {
  if (typeof e.data === 'string') {
    let m; try { m = JSON.parse(e.data); } catch (_) { return; }
    if (m.t === 'fs' && typeof m.id === 'string') {
      if (s.curFile) ld.send('file:end', { id: s.curFile, ok: false });
      s.curFile = m.id;
      ld.send('file:start', { id: m.id, name: m.name, size: m.size });
    } else if (m.t === 'fe' && s.curFile === m.id) {
      ld.send('file:end', { id: m.id, ok: true });
      s.curFile = null;
    }
  } else if (s.curFile) {
    ld.send('file:chunk', { id: s.curFile, data: new Uint8Array(e.data) });
  }
}

ld.on('file:done', d => { if (sess && sess.file && sess.file.readyState === 'open') sess.file.send(JSON.stringify({ t: 'fd', id: d.id, ok: d.ok, where: d.where })); });

function endSession(notify) {
  const s = sess; if (!s) return;
  sess = null;
  if (notify && sig) sig.send('ANSWER', s.peer, { k: 'bye' });
  if (s.curFile) ld.send('file:end', { id: s.curFile, ok: false });
  try { s.ctl && s.ctl.close(); } catch (e) {}
  try { s.file && s.file.close(); } catch (e) {}
  try { s.pc && s.pc.close(); } catch (e) {}
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  ld.send('session', { active: false });
  readyStatus();
}

ld.on('cmd', c => { if (c === 'disconnect') endSession(true); });

/* ------------------------------------------------------------------ your phone */
let forgetArmed = 0;
function confirmForget() {
  // Two clicks within 4 s, so a phone is never removed by accident (no dialogs in this window).
  if (Date.now() - forgetArmed < 4000) return true;
  forgetArmed = Date.now(); $('phForget').textContent = 'Click again to remove';
  setTimeout(() => { $('phForget').textContent = 'Remove'; }, 4000);
  return false;
}
function renderPhone(st) {
  st = st || {};
  const paired = !!st.paired;
  $('phName').textContent = paired ? (st.name || 'Your phone') : 'No phone yet';
  const label = !paired ? 'Pair once — then it connects by itself'
    : st.state === 'connected' ? 'Connected' + (st.bat != null ? ' · battery ' + st.bat + '%' : '')
    : st.state === 'connecting' ? 'Connecting…'
    : (st.text || 'Not connected — is LinkDesk on on the phone?');
  $('phState').textContent = label;
  $('phState').style.color = paired && st.state === 'connected' ? 'var(--ok)' : '';
  $('phOpen').textContent = paired ? 'Open phone' : 'Pair phone';
  $('phForget').classList.toggle('hidden', !paired);
}

/* ------------------------------------------------------------------ UI wiring */
async function init() {
  S = await ld.invoke('settings:get');
  $('idText').textContent = fmtId(S.deviceId);
  renderPin();
  $('nameIn').value = S.name || '';
  $('turnUrl').value = (S.turn && S.turn.urls) || '';
  $('turnUser').value = (S.turn && S.turn.username) || '';
  $('turnPass').value = (S.turn && S.turn.credential) || '';
  $('optAwake').checked = !!S.keepAwake;
  $('optLogin').checked = !!S.openAtLogin;

  $('idText').onclick = () => { ld.send('copy', S.deviceId); toast('ID copied'); };
  $('pinShow').onclick = () => { pinShown = !pinShown; renderPin(); };
  $('pinEdit').onclick = () => { $('pinView').classList.add('hidden'); $('pinEditRow').classList.remove('hidden'); $('pinInput').value = S.pin; $('pinInput').focus(); };
  $('pinCancel').onclick = () => { $('pinEditRow').classList.add('hidden'); $('pinView').classList.remove('hidden'); };
  $('pinSave').onclick = async () => {
    const v = $('pinInput').value.trim();
    if (v.length < 6) return toast('PIN must be at least 6 characters');
    S = await ld.invoke('settings:set', { pin: v }); pinShown = true; renderPin(); $('pinCancel').onclick(); toast('PIN changed');
  };
  $('pinInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('pinSave').onclick(); });
  $('kick').onclick = () => endSession(true);
  $('fixScreen').onclick = () => { ld.send('perms:fix', 'screen'); $('permHelp').classList.remove('hidden'); };
  $('fixAx').onclick = () => { ld.send('perms:fix', 'ax'); $('permHelp').classList.remove('hidden'); };
  $('restart').onclick = () => ld.send('relaunch');
  $('openCtrl').onclick = () => ld.send('open-controller');
  $('optNotifs').checked = S.notifs !== false;
  $('optClip').checked = S.clipSync !== false;
  $('optNotifs').onchange = async e => { S = await ld.invoke('settings:set', { notifs: e.target.checked }); };
  $('optClip').onchange = async e => { S = await ld.invoke('settings:set', { clipSync: e.target.checked }); };
  $('phOpen').onclick = () => ld.send('open-phone');
  $('phForget').onclick = () => { if (confirmForget()) ld.send('phone:forget'); };
  ld.on('phone-status', renderPhone);
  $('optLockClose').checked = S.lockOnClose !== false;
  $('optLockClose').onchange = async e => { S = await ld.invoke('settings:set', { lockOnClose: e.target.checked }); };
  const showPpin = has => $('ppinRow').classList.toggle('hidden', !has);
  showPpin(!!S.hasPhonePin);
  ld.on('ppin:changed', showPpin);
  $('ppinForget').onclick = async () => { await ld.invoke('ppin:set', null); showPpin(false); toast('Phone PIN forgotten'); };
  $('optLock').checked = S.lock !== false;
  $('lockMin').value = String(S.lockMin || 10);
  $('optLock').onchange = async e => { S = await ld.invoke('settings:set', { lock: e.target.checked }); };
  $('lockMin').onchange = async e => { S = await ld.invoke('settings:set', { lockMin: Number(e.target.value) }); };
  $('unlockBtn').onclick = async () => { $('unlockBtn').disabled = true; try { await ld.invoke('lock:unlock'); } catch (err) {} $('unlockBtn').disabled = false; };
  const applyLock = st => { $('lock').classList.toggle('hidden', !(st && st.locked)); if (st && st.locked) { pinShown = false; renderPin(); } };
  ld.on('lock:state', applyLock);
  try { const l = await ld.invoke('lock:get'); applyLock(l); if (l && !l.touchId) $('unlockBtn').textContent = 'Unlock with your Mac password'; } catch (err) {}
  renderPhone(await ld.invoke('phone:status:get'));
  $('optAwake').onchange = async e => { S = await ld.invoke('settings:set', { keepAwake: e.target.checked }); };
  $('optLogin').onchange = async e => { S = await ld.invoke('settings:set', { openAtLogin: e.target.checked }); };
  $('saveAdv').onclick = async () => {
    S = await ld.invoke('settings:set', { name: $('nameIn').value, turn: { urls: $('turnUrl').value, username: $('turnUser').value, credential: $('turnPass').value } });
    toast('Saved');
  };

  refreshPerms();
  setInterval(refreshPerms, 4000);
  sig = new HostSig(CFG.prefix + S.deviceId, S.token, { onOpen: () => { if (!sess) readyStatus(); }, onDown: () => { if (!sess) readyStatus(); }, onMsg });
  sig.connect();
  window.addEventListener('online', () => sig.kick());
  readyStatus();
}

init();
