// Tests mac/phone.html (the iPhone-Mirroring-style window) against a fake phone that
// speaks the same protocol as the Android HostService, through a local PeerJS server.
const { PeerServer } = require('peer');
const { JSDOM } = require('jsdom');
const WebSocket = require('ws');
const fs = require('fs');
const crypto = require('crypto');
const { TextEncoder } = require('util');

const ROOT = process.env.ROOT || require('path').resolve(__dirname, '../..');
PeerServer({ port: 9002, host: '127.0.0.1', path: '/', expire_timeout: 3000 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, extra = '') { results.push([name, !!ok]); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  — ' + extra : '')); }
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (fn()) return true; } catch (e) {} await sleep(40); } return false; }
const sha = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// ---------------- fake WebRTC shared by both sides
const registry = { pcs: [] };
class FakeDC {
  constructor(label) { this.label = label; this.readyState = 'connecting'; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.binaryType = 'blob'; this.peer = null; this.l = {}; }
  send(d) {
    if (this.readyState !== 'open') throw new Error('dc not open');
    let data = d;
    if (typeof d !== 'string') data = d.byteLength !== undefined && d.buffer ? d.buffer.slice(d.byteOffset || 0, (d.byteOffset || 0) + d.byteLength) : d;
    const p = this.peer; setTimeout(() => { try { p.onmessage && p.onmessage({ data }); } catch (e) { /* closed test window */ } }, 0);
  }
  close() { this.readyState = 'closed'; }
  addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
  removeEventListener(t, f) { this.l[t] = (this.l[t] || []).filter(x => x !== f); }
  _open() { this.readyState = 'open'; this.onopen && this.onopen(); }
}
function makePC(side) {
  return class FakePC {
    constructor(cfg) { this.cfg = cfg; this.side = side; this.connectionState = 'new'; this.channels = []; registry.pcs.push(this); }
    addTrack() { return { getParameters() { return { encodings: [{}] }; }, async setParameters() {} }; }
    createDataChannel(label) { const dc = new FakeDC(label); this.channels.push(dc); return dc; }
    async createOffer() { return { type: 'offer', sdp: 'v=0 fake offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0 fake answer' }; }
    async setLocalDescription(d) {
      this.localDescription = d;
      setTimeout(() => this.onicecandidate && this.onicecandidate({ candidate: { toJSON() { return { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 }; } } }), 5);
      if (side === 'controller') setTimeout(() => {
        const hostPc = registry.pcs.filter(p => p.side === 'host' && p.connectionState !== 'closed').pop();
        for (const hdc of hostPc.channels) { const cdc = new FakeDC(hdc.label); cdc.peer = hdc; hdc.peer = cdc; this.ondatachannel({ channel: cdc }); hdc._open(); cdc._open(); }
        for (const p of [hostPc, this]) { p.connectionState = 'connected'; p.onconnectionstatechange && p.onconnectionstatechange(); }
      }, 60);
    }
    async setRemoteDescription(d) { this.remoteDescription = d; if (side === 'controller') setTimeout(() => this.ontrack && this.ontrack({ streams: [{}], track: {} }), 5); }
    async addIceCandidate() { this.iceAdded = (this.iceAdded || 0) + 1; }
    async getStats() { return new Map(); }
    close() { this.connectionState = 'closed'; }
  };
}

// ---------------- fake phone (mirrors HostService protocol)
const PHONE_ID = '555666777', PIN = '135790';
const phone = { keys: new Map(), got: [], ws: null, pc: null, ctl: null, file: null, peer: null, lastAuthMode: '', qrCodes: new Set(), lastQr: false, lk: { locked: false, secure: true, screenOn: true, boot: false } };
const SIG_CAND = { candidate: 'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
const wrap = (type, dst, payload) => ({ type: 'CANDIDATE', dst, payload: { type: 'data', connectionId: 'dc_linkdesk', candidate: SIG_CAND, ld: { t: type, p: payload } } });
function phoneSend(dst, payload) { phone.ws.send(JSON.stringify(wrap('ANSWER', dst, payload))); }
function phoneCtl(obj) { if (phone.ctl && phone.ctl.readyState === 'open') phone.ctl.send(JSON.stringify(obj)); }
const HostPC = makePC('host');
const challenges = new Map();
function startPhone() {
  return new Promise(res => {
    const ws = phone.ws = new WebSocket(`ws://127.0.0.1:9002/peerjs?key=peerjs&id=linkdesk-${PHONE_ID}&token=t1&version=1.5.4`);
    ws.on('message', async raw => {
      const m0 = JSON.parse(raw);
      if (m0.type === 'OPEN') return res();
      const ld = m0.payload && m0.payload.ld; if (!ld) return;
      const src = m0.src, p = ld.p;
      if (p.k === 'hello') { const nonce = crypto.randomBytes(16).toString('hex'); challenges.set(src, nonce); phoneSend(src, { k: 'challenge', nonce, os: 'android', name: 'Galaxy Test' }); }
      else if (p.k === 'auth') {
        const nonce = challenges.get(src); challenges.delete(src);
        phone.lastAuthMode = p.mode || 'pin';
        let ok = false, name = p.name || 'Mac';
        if (p.mode === 'key') { const k = phone.keys.get(p.did); ok = !!k && sha(nonce + ':' + k) === p.proof; if (!ok) return phoneSend(src, { k: 'denied', why: 'unpaired' }); }
        else {
          ok = sha(nonce + ':' + PIN) === p.proof; phone.lastQr = false;
          for (const c of phone.qrCodes) if (sha(nonce + ':' + c) === p.proof) { ok = true; phone.lastQr = true; phone.qrCodes.delete(c); }
          if (!ok) return phoneSend(src, { k: 'denied', why: 'pin' });
        }
        phone.peer = src; phone.did = p.did;
        if (phone.pc) phone.pc.close();
        const pc = phone.pc = new HostPC({ iceServers: [] });
        phone.ctl = pc.createDataChannel('ctl'); phone.file = pc.createDataChannel('file');
        phone.ctl.onmessage = e => { const m = JSON.parse(e.data); phone.got.push(m); onCtl(m); };
        phone.file.onmessage = e => { phone.got.push({ file: typeof e.data === 'string' ? JSON.parse(e.data) : e.data.byteLength }); };
        pc.onicecandidate = e => e.candidate && phoneSend(src, { k: 'ice', c: e.candidate.toJSON() });
        const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
        phoneSend(src, { k: 'sdp', sdp: offer, ice: [], os: 'android', name: 'Galaxy Test', w: 1080, h: 2340 });
      } else if (p.k === 'sdp') { await phone.pc.setRemoteDescription(p.sdp); phone.gotAnswer = true; }
      else if (p.k === 'ice') { await phone.pc.addIceCandidate(p.c); }
      else if (p.k === 'bye') { phone.pc && phone.pc.close(); }
    });
  });
}
function onCtl(m) {
  if (m.t === 'sub') {
    phoneCtl({ t: 'info', os: 'android', name: 'Galaxy Test', w: 1080, h: 2340, bat: 81, notifAccess: true, unlock: true });
    phoneCtl({ t: 'notif-snapshot', items: [
      { t: 'notif', key: 'k1', pkg: 'com.whatsapp', app: 'WhatsApp', icon: '', title: 'Mom', text: 'Dinner at 8?', time: Date.now() - 60000, call: false, reply: true, actions: [{ i: 0, title: 'Reply', reply: true }, { i: 1, title: 'Mark as read', reply: false }] },
      { t: 'notif', key: 'k2', pkg: 'com.google.android.gm', app: 'Gmail', icon: '', title: 'Invoice', text: 'Your invoice is ready', time: Date.now() - 120000, call: false, reply: false, actions: [] }] });
  } else if (m.t === 'mirror') phoneCtl({ t: 'mirror', state: m.on ? 'on' : 'off' });
  else if (m.t === 'pair-req') { const key = crypto.randomBytes(32).toString('hex'); phone.keys.set(m.did, key); phoneCtl({ t: 'paired', key, id: PHONE_ID, name: 'Galaxy Test' }); }
  else if (m.t === 'contacts') phoneCtl({ t: 'contacts', q: m.q, items: [{ name: 'Rahul Sharma', number: '+91 98100 11111' }, { name: 'Riya', number: '98111 22222' }] });
  else if (m.t === 'unpair') phone.keys.delete(phone.did);
  else if (m.t === 'unlock') {
    if (m.pin === '2468') { phone.lk.locked = false; phoneCtl({ t: 'lock', ...phone.lk }); phoneCtl({ t: 'unlock-result', ok: true }); }
    else phoneCtl({ t: 'unlock-result', ok: false, why: 'wrong' });
  }
}

const fp = { creates: 0, gets: 0, ok: true };
function makeWebWindow(seed) {
  const created = [], notes = [];
  let html = fs.readFileSync(ROOT + '/mac/phone.html', 'utf8')
    .replace("host: '0.peerjs.com', port: 443", "host: '127.0.0.1', port: 9002").replace(/wss:\/\//g, 'ws://');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://linkdesk.example/', pretendToBeVisual: true,
    beforeParse(win) {
      win.RTCPeerConnection = makePC('controller');
      win.TextEncoder = TextEncoder;
      win.URL.createObjectURL = b => { created.push(b); return 'blob:x'; };
      win.URL.revokeObjectURL = () => {};
      win.HTMLAnchorElement.prototype.click = function () { created.push('download:' + this.download); };
      win.Notification = function (t, o) { notes.push(t); }; win.Notification.permission = 'granted'; win.Notification.requestPermission = () => Promise.resolve('granted');
      // fake fingerprint reader (WebAuthn platform authenticator)
      win.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: async () => true };
      Object.defineProperty(win.navigator, 'credentials', { value: {
        create: async () => { fp.creates++; return { rawId: new Uint8Array([7, 7, 7, 7]).buffer }; },
        get: async () => { fp.gets++; if (!fp.ok) throw new Error('NotAllowedError'); return { id: 'x' }; } } });
      if (seed) for (const [k, v] of Object.entries(seed)) win.localStorage.setItem('linkdesk.web.' + k, JSON.stringify(v));
    }
  });
  const W = { dom, win: dom.window, doc: dom.window.document, created, notes, qrText: null };
  const orig = dom.window.qrcode;
  dom.window.qrcode = function (t, e) { const q = orig(t, e), add = q.addData; q.addData = (d, m) => { W.qrText = d; return add.call(q, d, m); }; return q; };
  return W;
}
(async () => {
  await sleep(300);
  await startPhone();
  const W = makeWebWindow();
  const $ = id => W.doc.getElementById(id);
  const sent = t => phone.got.filter(m => m.t === t);
  check('web: shows "Open your phone" screen', await waitFor(() => !$('pairLayer').classList.contains('hidden') && W.doc.querySelector('#pairLayer .big').textContent === 'Open your phone'));
  check('web: "Remember this browser" offered, unticked', !$('rememberRow').classList.contains('hidden') && !$('pairRemember').checked);
  check('web: Mac-only buttons hidden', $('bPin').classList.contains('hidden'));

  // visit without remembering
  $('pairId').value = '555 666 777'; $('pairPin').value = PIN; $('pairGo').click();
  check('web: connects with ID + PIN', await waitFor(() => sent('sub').length === 1));
  check('web: screen requested (tab visible)', await waitFor(() => sent('mirror').some(m => m.on === true)));
  check('web: NOT added to phone’s trusted list', sent('pair-req').length === 0 && phone.keys.size === 0);
  check('web: nothing saved in this browser', W.win.localStorage.getItem('linkdesk.web.phone') === null);
  check('web: data saver state sent', sent('quality').length === 1 && sent('quality')[0].save === false);
  $('bQ').click();
  check('web: Data saver toggle reaches phone', await waitFor(() => sent('quality').some(m => m.save === true)) && $('bQ').textContent === 'SAVER');

  // reconnect within the visit uses the PIN again (no prompt)
  const subs = sent('sub').length;
  phoneSend(phone.peer, { k: 'bye' });
  check('web: reconnects by itself during the visit', await waitFor(() => sent('sub').length > subs && phone.lastAuthMode === 'pin', 12000));
  check('web: no PIN prompt on reconnect', $('pairLayer').classList.contains('hidden'));

  // phone notification while tab hidden → browser notification
  Object.defineProperty(W.doc, 'hidden', { configurable: true, get: () => true });
  phoneCtl({ t: 'notif', key: 'w1', pkg: 'com.whatsapp', app: 'WhatsApp', icon: '', title: 'Riya', text: 'Hi!', time: Date.now(), call: false, reply: true, actions: [] });
  check('web: phone notification → browser notification', await waitFor(() => W.notes.includes('Riya')));
  Object.defineProperty(W.doc, 'hidden', { configurable: true, get: () => false });

  // file from phone downloads
  phone.file.send(JSON.stringify({ t: 'fs', id: 'wf', name: 'scan.pdf', size: 5000, mime: 'application/pdf' }));
  phone.file.send(new Uint8Array(5000).fill(1));
  phone.file.send(JSON.stringify({ t: 'fe', id: 'wf' }));
  check('web: file from phone downloads in browser', await waitFor(() => W.created.includes('download:scan.pdf')));

  // ---- phone lock screen in a browser: unlock box, but never offers to save the PIN
  phone.lk = { locked: true, secure: true, screenOn: true, boot: false };
  phoneCtl({ t: 'lock', ...phone.lk });
  check('web: locked phone shows the unlock box', await waitFor(() => !$('plockLayer').classList.contains('hidden')));
  check('web: browser never offers to save the phone PIN', $('plRememberRow').classList.contains('hidden'));
  $('plPin').value = '2468'; $('plForm').dispatchEvent(new W.win.Event('submit', { cancelable: true }));
  check('web: PIN typed in the browser unlocks the phone', await waitFor(() => $('plockLayer').classList.contains('hidden') && !phone.lk.locked));

  // sign out
  const mOut = phone.got.length;
  $('bHide').click();
  check('web: signing out locks the phone again', await waitFor(() => phone.got.slice(mOut).some(m => m.t === 'mirror' && m.lock === true)));
  check('web: ✕ signs out back to the start screen', await waitFor(() => !$('pairLayer').classList.contains('hidden')));

  // remembered browser
  $('pairRemember').checked = true; $('pairPin').value = PIN; $('pairGo').click();
  check('web: remembered browser pairs with phone', await waitFor(() => sent('pair-req').some(m => /^web-/.test(m.did) && /on|Browser/.test(m.name))), JSON.stringify(sent('pair-req').slice(-1)));
  check('web: pairing saved in this browser', await waitFor(() => JSON.parse(W.win.localStorage.getItem('linkdesk.web.phone') || 'null')?.key));
  const subs2 = sent('sub').length;
  phoneSend(phone.peer, { k: 'bye' });
  check('web: remembered browser reconnects with key', await waitFor(() => sent('sub').length > subs2 && phone.lastAuthMode === 'key', 12000));

  // ---- fingerprint lock offered after pairing a remembered browser
  check('web: offers fingerprint lock after remembering', await waitFor(() => !$('fpOffer').classList.contains('hidden')));
  $('fpYes').click();
  check('web: fingerprint registered', await waitFor(() => fp.creates === 1 && JSON.parse(W.win.localStorage.getItem('linkdesk.web.cred') || 'null') === 'BwcHBw=='));
  const savedPhone = JSON.parse(W.win.localStorage.getItem('linkdesk.web.phone'));
  fp.ok = false; const g0 = fp.gets;
  const L = makeWebWindow({ phone: savedPhone, cred: 'BwcHBw==', did: JSON.parse(W.win.localStorage.getItem('linkdesk.web.did') || 'null') });
  const $L = id => L.doc.getElementById(id);
  check('web: reopening the page is locked', await waitFor(() => !$L('lockLayer').classList.contains('hidden')) && $L('unlockBtn').textContent === 'Unlock with fingerprint');
  check('web: asks for the fingerprint straight away', await waitFor(() => fp.gets > g0));
  await sleep(200);
  check('web: wrong finger keeps it locked', !$L('lockLayer').classList.contains('hidden'));
  fp.ok = true; $L('unlockBtn').click();
  check('web: right finger unlocks', await waitFor(() => $L('lockLayer').classList.contains('hidden')));
  L.win.close();
  $('bHide').click();
  check('web: sign out removes the trusted key from phone', await waitFor(() => phone.keys.size === 0 && W.win.localStorage.getItem('linkdesk.web.phone') === 'null'));


  // ---- QR in a browser that is NOT remembered: works for this visit, nothing kept
  check('web: start screen shows a QR code', await waitFor(() => /^LINKDESK1:/.test(W.qrText || '')), W.qrText);
  $('pairRemember').checked = false;
  const [, qp, qc] = W.qrText.split(':');
  phone.qrCodes.add(qc);
  const keysBefore = phone.keys.size, subsQ = sent('sub').length;
  phoneSend(qp, { k: 'scan', id: PHONE_ID, name: 'Galaxy Test' });
  check('web: QR scan connects', await waitFor(() => sent('sub').length > subsQ && phone.lastQr, 12000));
  check('web: QR visit shows the phone, not the QR again', await waitFor(() => $('pairLayer').classList.contains('hidden')));
  check('web: QR visit not remembered anywhere', phone.keys.size === keysBefore && W.win.localStorage.getItem('linkdesk.web.phone') === 'null');
  W.qrText = null;
  phoneSend(phone.peer, { k: 'bye' });
  check('web: after QR visit drops, a fresh QR is shown', await waitFor(() => !$('pairLayer').classList.contains('hidden') && /^LINKDESK1:/.test(W.qrText || ''), 12000));

  const failed = results.filter(r => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
