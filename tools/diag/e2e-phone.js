// Tests mac/phone.html (the iPhone-Mirroring-style window) against a fake phone that
// speaks the same protocol as the Android HostService, through a local PeerJS server.
const { PeerServer } = require('peer');
const { JSDOM } = require('jsdom');
const WebSocket = require('ws');
const fs = require('fs');
const crypto = require('crypto');
const { TextEncoder } = require('util');

const ROOT = process.env.ROOT || require('path').resolve(__dirname, '../..');
PeerServer({ port: 9001, host: '127.0.0.1', path: '/', expire_timeout: 3000 });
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
    async createAnswer() { return { type: 'answer', sdp: ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=video 9 UDP/TLS/RTP/SAVPF 96 102', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:102 H264/90000', 'a=fmtp:102 packetization-mode=1;profile-level-id=42e01f', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n') }; }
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
const phone = { keys: new Map(), got: [], ws: null, pc: null, ctl: null, file: null, peer: null, lastAuthMode: '', qrCodes: new Set(), lastQr: false, lastAnswer: '',
  lockPin: '2468', lk: { locked: false, secure: true, screenOn: true, boot: false }, dark: false };
const phoneLock = () => phoneCtl({ t: 'lock', ...phone.lk });
const SIG_CAND = { candidate: 'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
const wrap = (type, dst, payload) => ({ type: 'CANDIDATE', dst, payload: { type: 'data', connectionId: 'dc_linkdesk', candidate: SIG_CAND, ld: { t: type, p: payload } } });
function phoneSend(dst, payload) { phone.ws.send(JSON.stringify(wrap('ANSWER', dst, payload))); }
function phoneCtl(obj) { if (phone.ctl && phone.ctl.readyState === 'open') phone.ctl.send(JSON.stringify(obj)); }
const HostPC = makePC('host');
const challenges = new Map();
function startPhone() {
  return new Promise(res => {
    const ws = phone.ws = new WebSocket(`ws://127.0.0.1:9001/peerjs?key=peerjs&id=linkdesk-${PHONE_ID}&token=t1&version=1.5.4`);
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
      } else if (p.k === 'sdp') { await phone.pc.setRemoteDescription(p.sdp); phone.gotAnswer = true; phone.lastAnswer = p.sdp.sdp; }
      else if (p.k === 'ice') { await phone.pc.addIceCandidate(p.c); }
      else if (p.k === 'bye') { phone.pc && phone.pc.close(); }
    });
  });
}
function onCtl(m) {
  if (m.t === 'sub') {
    phoneCtl({ t: 'info', os: 'android', name: 'Galaxy Test', w: 1080, h: 2340, bat: 81, notifAccess: true, input2: true, scroll: true, pro: true, unlock: true, dark: phone.dark, ...phone.lk });
    phoneCtl({ t: 'notif-snapshot', items: [
      { t: 'notif', key: 'k1', pkg: 'com.whatsapp', app: 'WhatsApp', icon: '', title: 'Mom', text: 'Dinner at 8?', time: Date.now() - 60000, call: false, reply: true, actions: [{ i: 0, title: 'Reply', reply: true }, { i: 1, title: 'Mark as read', reply: false }] },
      { t: 'notif', key: 'k2', pkg: 'com.google.android.gm', app: 'Gmail', icon: '', title: 'Invoice', text: 'Your invoice is ready', time: Date.now() - 120000, call: false, reply: false, actions: [] }] });
  } else if (m.t === 'mirror') phoneCtl({ t: 'mirror', state: m.on ? 'on' : 'off' });
  else if (m.t === 'pair-req') { const key = crypto.randomBytes(32).toString('hex'); phone.keys.set(m.did, key); phoneCtl({ t: 'paired', key, id: PHONE_ID, name: 'Galaxy Test' }); }
  else if (m.t === 'contacts') phoneCtl({ t: 'contacts', q: m.q, items: [{ name: 'Rahul Sharma', number: '+91 98100 11111' }, { name: 'Riya', number: '98111 22222' }] });
  else if (m.t === 'unpair') phone.keys.delete(phone.did);
  else if (m.t === 'unlock') {
    if (!phone.lk.secure || m.pin === phone.lockPin) { phone.lk.locked = false; phone.lk.boot = false; phoneLock(); phoneCtl({ t: 'unlock-result', ok: true }); }
    else phoneCtl({ t: 'unlock-result', ok: false, why: 'wrong' });
  }
  else if (m.t === 'dark') { phone.dark = !!m.on; phoneCtl({ t: 'dark', on: phone.dark }); }
  else if (m.t === 'key' && m.k === 'lock') { phone.lk.locked = true; phoneLock(); }
}

function makePhoneWindow(settings) {
  const ldCalls = [], listeners = {};
  let html = fs.readFileSync(ROOT + '/mac/phone.html', 'utf8')
    .replace("host: '0.peerjs.com', port: 443", "host: '127.0.0.1', port: 9001").replace(/wss:\/\//g, 'ws://');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://localhost/phone.html', pretendToBeVisual: true,
    beforeParse(win) {
      win.RTCPeerConnection = makePC('controller');
      win.TextEncoder = TextEncoder;
      win.ld = {
        send: (ch, d) => { ldCalls.push([ch, d]); if (ch === 'file:end' && d.ok) setTimeout(() => listeners['file:done'] && listeners['file:done']({ id: d.id, ok: true, where: 'Downloads/LinkDesk' }), 5); },
        invoke: async (ch, d) => {
          ldCalls.push(['invoke:' + ch, d]);
          if (ch === 'pair:get') return { ...settings };
          if (ch === 'pair:save') { settings.phone = d; return true; }
          if (ch === 'pair:forget') { settings.phone = null; return true; }
          if (ch === 'lock:get') return { locked: false };
          if (ch === 'ppin:get') return settings.ppin || null;
          if (ch === 'ppin:set') { settings.ppin = d || null; return true; }
          if (ch === 'lock:unlock') { setTimeout(() => listeners['lock:state'] && listeners['lock:state']({ locked: false }), 5); return true; }
        },
        on: (ch, cb) => { listeners[ch] = cb; }
      };
    }
  });
  const W = { dom, win: dom.window, doc: dom.window.document, ldCalls, listeners, settings, qrText: null };
  // capture the text put into each QR code (what the phone camera would read)
  const orig = dom.window.qrcode;
  dom.window.qrcode = function (t, e) { const q = orig(t, e), add = q.addData; q.addData = (d, m) => { W.qrText = d; return add.call(q, d, m); }; return q; };
  // jsdom has no layout: pretend the phone screen is 300×650 at the top-left
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 650, width: 300, height: 650, x: 0, y: 0 });
  return W;
}

let plockShown = () => false;
(async () => {
  await sleep(300);
  await startPhone();
  const P = makePhoneWindow({ phone: null, did: '424242424', macName: 'Test MacBook', clipSync: true, notifs: true });
  const $ = id => P.doc.getElementById(id);
  const sent = t => phone.got.filter(m => m.t === t);
  plockShown = () => !$('plockLayer').classList.contains('hidden');
  check('unpaired window shows pairing screen', await waitFor(() => !$('pairLayer').classList.contains('hidden')));
  P.listeners['phone:visible'](true);

  // wrong PIN
  $('pairId').value = '555 666 777'; $('pairPin').value = '000000'; $('pairGo').click();
  check('wrong PIN shows error', await waitFor(() => $('pairErr').textContent === 'Wrong PIN.'), $('pairErr').textContent);

  // pair
  $('pairPin').value = PIN; $('pairGo').click();
  check('pair request sent after PIN', await waitFor(() => sent('pair-req').length === 1));
  check('pair saved on Mac with key', await waitFor(() => P.settings.phone && P.settings.phone.key && P.settings.phone.id === PHONE_ID), JSON.stringify(P.settings.phone));
  check('asked phone to show screen (window visible)', await waitFor(() => sent('mirror').some(m => m.on === true)));
  check('subscribed to notifications', sent('sub').length >= 1);
  check('status reported connected', await waitFor(() => P.ldCalls.some(([ch, d]) => ch === 'phone:status' && d.state === 'connected')));
  check('aspect sent to main', P.ldCalls.some(([ch, d]) => ch === 'phone:aspect' && d.h === 2340));
  check('pair screen hidden after pairing', $('pairLayer').classList.contains('hidden'));

  // notifications
  check('snapshot rendered in sheet', await waitFor(() => $('nList').textContent.includes('Dinner at 8?') && $('nList').textContent.includes('Invoice')));
  check('snapshot did not spam Mac notifications', !P.ldCalls.some(([ch]) => ch === 'phone:notify'));
  phoneCtl({ t: 'notif', key: 'k3', pkg: 'com.whatsapp', app: 'WhatsApp', icon: '', title: 'Rahul', text: 'On my way', time: Date.now(), call: false, reply: true, actions: [{ i: 0, title: 'Reply', reply: true }] });
  check('new notification → Mac banner with reply', await waitFor(() => P.ldCalls.some(([ch, d]) => ch === 'phone:notify' && d.key === 'k3' && d.reply === true)));
  check('badge shows unseen count', $('nBadge').textContent === '1' && !$('nBadge').classList.contains('hidden'), $('nBadge').textContent);
  P.listeners['phone:notif-reply']({ key: 'k3', text: 'Ok see you' });
  check('reply from Mac banner reaches phone', await waitFor(() => sent('notif-reply').some(m => m.key === 'k3' && m.text === 'Ok see you')));
  // reply inside the sheet
  $('bNotif').click();
  const card = [...P.doc.querySelectorAll('.n')].find(n => n.dataset.key === 'k1');
  card.querySelector('[data-reply]').value = 'Yes!'; card.querySelector('[data-act="reply"]').click();
  check('reply inside sheet reaches phone', await waitFor(() => sent('notif-reply').some(m => m.key === 'k1' && m.text === 'Yes!')));
  card.querySelector('[data-act="action"]').click();
  check('notification button (Mark as read) reaches phone', await waitFor(() => sent('notif-action').some(m => m.key === 'k1' && m.i === 1)));
  [...P.doc.querySelectorAll('.n')].find(n => n.dataset.key === 'k2').querySelector('[data-act="open"]').click();
  check('clicking notification opens it on phone', await waitFor(() => sent('notif-open').some(m => m.key === 'k2')));
  phoneCtl({ t: 'notif-removed', key: 'k2' });
  check('removed notification disappears', await waitFor(() => !$('nList').textContent.includes('Invoice')));

  // calls
  phoneCtl({ t: 'call', state: 'ringing', name: 'Mom' });
  check('incoming call banner shows', await waitFor(() => !$('call').classList.contains('hidden') && $('callName').textContent === 'Mom'));
  check('incoming call → Mac notification', P.ldCalls.some(([ch, d]) => ch === 'phone:call' && d.state === 'ringing' && d.name === 'Mom'));
  P.listeners['phone:call-action']('answer');
  check('Answer from Mac notification reaches phone', await waitFor(() => sent('call-answer').length === 1));
  phoneCtl({ t: 'call', state: 'active', name: 'Mom' });
  check('active call hides Answer', await waitFor(() => $('callAnswer').classList.contains('hidden')));
  $('callEnd').click();
  check('Hang up reaches phone', await waitFor(() => sent('call-end').length === 1));
  phoneCtl({ t: 'call', state: 'idle' });
  check('call banner hides when call ends', await waitFor(() => $('call').classList.contains('hidden')));

  // dialer + contacts
  $('bCall').click();
  check('contacts requested when opening Call', await waitFor(() => sent('contacts').length >= 1));
  check('contacts listed', await waitFor(() => $('cList').textContent.includes('Rahul Sharma')));
  $('cList').querySelector('[data-c="call"]').click();
  check('calling a contact dials on phone', await waitFor(() => sent('dial').some(m => m.number === '+91 98100 11111')));

  // WhatsApp compose
  $('bMsg').click();
  $('waTo').value = '9811122222'; $('waText').value = 'Hello from Mac'; $('waGo').click();
  check('WhatsApp message sent to phone (auto-send)', await waitFor(() => sent('wa').some(m => m.number === '9811122222' && m.text === 'Hello from Mac' && m.send === true)));

  // keyboard typing into the phone
  P.win.dispatchEvent(new P.win.KeyboardEvent('keydown', { key: 'h' }));
  P.win.dispatchEvent(new P.win.KeyboardEvent('keydown', { key: 'Enter' }));
  check('typing goes to the phone', await waitFor(() => sent('text').some(m => m.s === 'h') && sent('enter').length >= 1));

  // nav buttons
  P.doc.querySelector('#nav [data-key="home"]').click();
  check('Home button works', await waitFor(() => sent('key').some(m => m.k === 'home')));

  // clipboard both ways
  P.listeners['phone:clip']('copied on mac');
  check('Mac clipboard reaches phone', await waitFor(() => sent('clip').some(m => m.s === 'copied on mac')));
  phoneCtl({ t: 'clip-to-mac', s: 'from phone' });
  check('phone share-text lands in Mac clipboard', await waitFor(() => P.ldCalls.some(([ch, d]) => ch === 'clip:set' && d === 'from phone')));

  // phone → Mac file
  phone.file.send(JSON.stringify({ t: 'fs', id: 'f1', name: 'photo.jpg', size: 20000, mime: 'image/jpeg' }));
  phone.file.send(new Uint8Array(20000).fill(3));
  phone.file.send(JSON.stringify({ t: 'fe', id: 'f1' }));
  check('file from phone saved on Mac', await waitFor(() => P.ldCalls.some(([ch, d]) => ch === 'file:end' && d.ok) && P.ldCalls.filter(([ch]) => ch === 'file:chunk').reduce((n, [, d]) => n + d.data.byteLength, 0) === 20000));
  check('phone told file was saved', await waitFor(() => phone.got.some(m => m.file && m.file.t === 'fd' && m.file.ok)));


  // ---- picture: answer asks for a high bitrate
  check('answer to phone asks for high bitrate', /x-google-max-bitrate=12000/.test(phone.lastAnswer) && /a=fmtp:96 x-google/.test(phone.lastAnswer), phone.lastAnswer.split('\r\n').filter(l => /fmtp/.test(l)).join(' | '));

  // ---- live touch
  const stage = $('stage') || P.doc.getElementById('frame').parentElement;
  const ptr = (type, x, y, extra = {}) => { const ev = new P.win.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, ...extra }); Object.defineProperty(ev, 'pointerId', { value: 1 }); $('v').dispatchEvent(ev); };
  const mark = () => phone.got.length;
  const since = (i, t) => phone.got.slice(i).filter(m => m.t === t);
  let i0 = mark();
  ptr('pointerdown', 150, 325); ptr('pointerup', 150, 325);
  check('quick click = tap at the right spot', await waitFor(() => since(i0, 'tap').some(m => m.x === 0.5 && m.y === 0.5)));
  i0 = mark();
  ptr('pointerdown', 150, 500); await sleep(20); ptr('pointermove', 150, 450); await sleep(20); ptr('pointermove', 150, 300); await sleep(20); ptr('pointermove', 150, 150); ptr('pointerup', 150, 150);
  check('drag streams live finger moves (down → moves → up)', await waitFor(() => since(i0, 'tu').length === 1) && since(i0, 'td').length === 1 && since(i0, 'tm').length >= 2 && since(i0, 'swipe').length === 0, `td=${since(i0, 'td').length} tm=${since(i0, 'tm').length}`);
  const td = since(i0, 'td')[0] || {};
  check('finger goes down where the drag started', Math.abs(td.y - 500 / 650) < 0.001, JSON.stringify(td));
  i0 = mark();
  ptr('pointerdown', 100, 200); await sleep(450);
  check('press-and-hold puts the finger down', since(i0, 'td').length === 1 && since(i0, 'tu').length === 0);
  ptr('pointerup', 100, 200);
  check('…and lifts it after a long-press time', await waitFor(() => since(i0, 'tu').length === 1, 2000) && since(i0, 'tap').length === 0);

  // ---- scrolling (Pro mode: real scroll wheel)
  i0 = mark();
  $('v').dispatchEvent(new P.win.WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 150, clientY: 300, deltaY: 60 }));
  $('v').dispatchEvent(new P.win.WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 150, clientY: 300, deltaY: 60 }));
  check('mouse wheel → smooth scroll on phone', await waitFor(() => since(i0, 'scroll').length >= 1) && since(i0, 'scroll').reduce((a, m) => a + m.dy, 0) === 1.2 && since(i0, 'swipe').length === 0, JSON.stringify(since(i0, 'scroll')));


  // ---- the phone's own lock screen: unlock it with its PIN typed on the Mac
  const ul = () => sent('unlock');
  phone.lk.locked = true; phoneLock();
  check('locked phone shows the unlock box', await waitFor(() => !$('plockLayer').classList.contains('hidden') && $('plTitle').textContent === 'Your phone is locked'));
  check('“Remember on this Mac” offered in the Mac app', !$('plRememberRow').classList.contains('hidden'));
  check('no saved PIN → nothing typed by itself', ul().length === 0);
  $('plPin').value = '1111'; $('plForm').dispatchEvent(new P.win.Event('submit', { cancelable: true }));
  check('wrong PIN → clear message, still locked', await waitFor(() => /didn’t unlock/.test($('plErr').textContent)) && !$('plockLayer').classList.contains('hidden'));
  check('wrong PIN not saved', !P.settings.ppin);
  $('plPin').value = '2468'; $('plRemember').checked = true; $('plForm').dispatchEvent(new P.win.Event('submit', { cancelable: true }));
  check('right PIN unlocks the phone', await waitFor(() => $('plockLayer').classList.contains('hidden') && !phone.lk.locked));
  check('PIN typed on the Mac reached the phone', ul().some(m => m.pin === '2468'));
  check('PIN remembered (only after it worked)', P.settings.ppin === '2468');
  check('PIN box cleared', $('plPin').value === '');
  let n0 = ul().length;
  phone.lk.locked = true; phoneLock();
  check('next time it unlocks by itself with the saved PIN', await waitFor(() => !phone.lk.locked && ul().length === n0 + 1) && $('plockLayer').classList.contains('hidden'));
  phone.lockPin = '9999'; phone.lk.locked = true; phoneLock();
  check('saved PIN stops working → forgotten and asks again', await waitFor(() => !P.settings.ppin && /saved PIN didn’t work/.test($('plErr').textContent)) && !$('plockLayer').classList.contains('hidden'));
  n0 = ul().length; await sleep(400);
  check('never retries a wrong PIN by itself', ul().length === n0);
  $('plPin').value = '9999'; $('plRemember').checked = false; $('plForm').dispatchEvent(new P.win.Event('submit', { cancelable: true }));
  check('unlocks with the new PIN', await waitFor(() => !phone.lk.locked && $('plockLayer').classList.contains('hidden')));
  check('unticked → PIN not saved', !P.settings.ppin);
  phone.lk = { locked: true, secure: true, screenOn: true, boot: true }; phoneLock();
  check('after a restart it says so and asks for the PIN', await waitFor(() => !$('plockLayer').classList.contains('hidden') && $('plTitle').textContent === 'Your phone restarted'));
  $('plSkip').click();
  check('“Just show the lock screen” hides the box', $('plockLayer').classList.contains('hidden'));
  $('plPin').value = '9999'; phone.lk.boot = false; phone.lk.locked = false; phoneLock();
  await waitFor(() => !plockShown());
  phone.lk = { locked: true, secure: false, screenOn: true, boot: false }; n0 = ul().length; phoneLock();
  check('swipe-only lock opens by itself (no PIN)', await waitFor(() => ul().length === n0 + 1 && ul()[n0].pin === '' && !phone.lk.locked));
  phone.lk.secure = true;
  // lock button + dark screen
  P.doc.getElementById('bPLock').click();
  check('lock button locks the phone', await waitFor(() => sent('key').some(m => m.k === 'lock')) && await waitFor(() => !$('plockLayer').classList.contains('hidden')));
  $('plPin').value = '9999'; $('plForm').dispatchEvent(new P.win.Event('submit', { cancelable: true }));
  await waitFor(() => !phone.lk.locked);
  check('dark-screen button shown in Pro mode', !$('bDark').classList.contains('hidden'));
  $('bDark').click();
  check('dark-screen button reaches phone', await waitFor(() => sent('dark').some(m => m.on === true) && $('bDark').classList.contains('on')));
  $('bDark').click();
  await waitFor(() => !$('bDark').classList.contains('on'));

  // ---- Touch ID lock
  i0 = mark();
  P.listeners['lock:state']({ locked: true });
  check('lock covers the phone', !$('lockLayer').classList.contains('hidden'));
  check('lock turns the phone screen off', await waitFor(() => since(i0, 'mirror').some(m => m.on === false)));
  check('locking LinkDesk also locks the phone', since(i0, 'mirror').some(m => m.on === false && m.lock === true));
  i0 = mark();
  P.win.dispatchEvent(new P.win.KeyboardEvent('keydown', { key: 'z' }));
  ptr('pointerdown', 150, 325); ptr('pointerup', 150, 325);
  await sleep(200);
  check('nothing can be typed or tapped while locked', since(i0, 'text').length === 0 && since(i0, 'tap').length === 0);
  P.listeners['phone:visible'](true);
  check('opening the window asks for Touch ID', await waitFor(() => P.ldCalls.some(([ch]) => ch === 'invoke:lock:unlock')));
  check('after unlock the screen comes back', await waitFor(() => $('lockLayer').classList.contains('hidden') && since(i0, 'mirror').some(m => m.on === true)));

  // closing the window stops the screen
  const mClose = phone.got.length;
  P.listeners['phone:visible'](false);
  check('hiding the window turns the screen off', await waitFor(() => phone.got.slice(mClose).some(m => m.t === 'mirror' && m.on === false)));
  check('closing the window locks the phone again', phone.got.slice(mClose).some(m => m.t === 'mirror' && m.on === false && m.lock === true));

  // auto-reconnect with the saved key
  const before = sent('sub').length;
  phoneSend(phone.peer, { k: 'bye' });
  check('reconnects by itself using the pairing key', await waitFor(() => sent('sub').length > before && phone.lastAuthMode === 'key', 12000), 'auth=' + phone.lastAuthMode);
  check('no PIN prompt on reconnect', $('pairLayer').classList.contains('hidden'));

  // phone removes this Mac → window asks to pair again
  phone.keys.clear(); P.qrText = null;
  phoneSend(phone.peer, { k: 'bye' });
  check('removed Mac goes back to pairing screen', await waitFor(() => !$('pairLayer').classList.contains('hidden'), 12000));
  check('Mac forgot the old key', P.settings.phone === null);

  // ---- QR pairing: Mac shows a code, phone scans it, done
  check('pair screen shows a QR code', await waitFor(() => /^LINKDESK1:linkdesk-p-[a-z0-9]{12}:[a-z0-9]{20}:/.test(P.qrText || '') && /<svg/.test($('qr').innerHTML)), P.qrText);
  const [, qrPeer, qrCode, qrName] = (P.qrText || '').split(':');
  check('QR carries the Mac name', decodeURIComponent(qrName || '') === 'Test MacBook');
  P.listeners['phone:visible'](true);
  phone.qrCodes.add(qrCode);
  phoneSend(qrPeer, { k: 'scan', id: PHONE_ID, name: 'Galaxy Test' });
  check('scan → paired without typing anything', await waitFor(() => P.settings.phone && P.settings.phone.key && phone.lastQr, 12000), 'qr=' + phone.lastQr);
  check('QR pairing shows the phone', await waitFor(() => $('pairLayer').classList.contains('hidden')));
  check('one-time QR code was used up', phone.qrCodes.size === 0);

  const failed = results.filter(r => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
