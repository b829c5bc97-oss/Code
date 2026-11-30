// End-to-end test of the LinkDesk signalling + session logic:
// local PeerJS server + real host.js (Mac) + real controller.html, with a fake WebRTC layer.
const { PeerServer } = require('peer');
const { JSDOM } = require('jsdom');
const fs = require('fs');
const { TextEncoder } = require('util');

const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const REAL = !!process.env.REAL;
if (!REAL) PeerServer({ port: 9000, host: '127.0.0.1', path: '/', expire_timeout: 3000 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const patch = s => REAL ? s : s.replace("host: '0.peerjs.com', port: 443", "host: '127.0.0.1', port: 9000").replace(/wss:\/\//g, 'ws://');
const results = [];
function check(name, ok, extra = '') { results.push([name, !!ok]); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  — ' + extra : '')); }
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (fn()) return true; } catch (e) {} await sleep(50); } return false; }

const registry = { pcs: [] };
const BIG_SDP = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\n' +
  Array.from({ length: 70 }, (_, i) => `a=rtpmap:${96 + (i % 30)} H264/90000\r\na=fmtp:${96 + (i % 30)} level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n`).join('');
function fakeWebRTC(win, side, log) {
  class FakeDC {
    constructor(label) { this.label = label; this.readyState = 'connecting'; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.binaryType = 'blob'; this.peer = null; this.l = {}; }
    send(d) {
      if (this.readyState !== 'open') throw new Error('dc not open');
      let data = d;
      if (typeof d !== 'string') data = d.byteLength !== undefined && d.buffer ? d.buffer.slice(d.byteOffset || 0, (d.byteOffset || 0) + d.byteLength) : d;
      const p = this.peer; setTimeout(() => p.onmessage && p.onmessage({ data }), 0);
    }
    close() { this.readyState = 'closed'; }
    addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
    removeEventListener(t, f) { this.l[t] = (this.l[t] || []).filter(x => x !== f); }
    _open() { this.readyState = 'open'; this.onopen && this.onopen(); }
  }
  class FakePC {
    constructor(cfg) { this.cfg = cfg; this.side = side; this.connectionState = 'new'; this.channels = []; registry.pcs.push(this); log('pc ice=' + JSON.stringify(cfg.iceServers.map(s => s.urls))); }
    addTrack() { return { getParameters() { return { encodings: [{}] }; }, async setParameters() {} }; }
    createDataChannel(label) { const dc = new FakeDC(label); this.channels.push(dc); return dc; }
    async createOffer() { return { type: 'offer', sdp: BIG_SDP }; }
    async createAnswer() { return { type: 'answer', sdp: 'fake-answer' }; }
    async setLocalDescription(d) {
      this.localDescription = d;
      setTimeout(() => this.onicecandidate && this.onicecandidate({ candidate: { toJSON() { return { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 }; } } }), 5);
      if (side === 'controller') setTimeout(() => {
        const hostPc = registry.pcs.filter(p => p.side === 'host' && p.connectionState !== 'closed').pop();
        for (const hdc of hostPc.channels) { const cdc = new FakeDC(hdc.label); cdc.peer = hdc; hdc.peer = cdc; this.ondatachannel({ channel: cdc }); hdc._open(); cdc._open(); }
        for (const p of [hostPc, this]) { p.connectionState = 'connected'; p.onconnectionstatechange && p.onconnectionstatechange(); }
      }, 60);
    }
    async setRemoteDescription(d) { this.remoteDescription = d; this.gotRemote = d.type; if (side === 'controller') setTimeout(() => this.ontrack && this.ontrack({ streams: [{}], track: {} }), 5); }
    async addIceCandidate(c) { this.iceAdded = (this.iceAdded || 0) + 1; }
    async getStats() { return new Map(); }
    close() { this.connectionState = 'closed'; }
  }
  win.RTCPeerConnection = FakePC;
  win.TextEncoder = TextEncoder;
}

function makeHost(settings) {
  const logs = [], ldCalls = [], listeners = {};
  const log = m => logs.push(m);
  let html = fs.readFileSync(ROOT + '/mac/host.html', 'utf8');
  const js = patch(fs.readFileSync(ROOT + '/mac/host.js', 'utf8'));
  html = html.replace('<script src="host.js"></script>', () => '<script>' + js + '</script>');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://localhost/host.html', pretendToBeVisual: true,
    beforeParse(win) {
      fakeWebRTC(win, 'host', log);
      win.ld = {
        send: (ch, d) => { ldCalls.push([ch, d]); if (ch === 'file:end' && d.ok) setTimeout(() => listeners['file:done'] && listeners['file:done']({ id: d.id, ok: true, where: 'Downloads/LinkDesk' }), 5); },
        invoke: async (ch, d) => {
          if (ch === 'settings:get') return { ...settings };
          if (ch === 'screen:size') return { w: 1512, h: 982 };
          if (ch === 'perms') return { screen: 'granted', ax: true };
          if (ch === 'settings:set') { Object.assign(settings, d); return { ...settings }; }
        },
        on: (ch, cb) => { listeners[ch] = cb; }
      };
      Object.defineProperty(win.navigator, 'mediaDevices', { value: { getDisplayMedia: async () => ({ getVideoTracks: () => [{ readyState: 'live', stop() {} }], getTracks: () => [{ stop() {} }] }) } });
    }
  });
  return { dom, win: dom.window, doc: dom.window.document, logs, ldCalls };
}

function makeController() {
  const logs = [];
  const html = patch(fs.readFileSync(ROOT + '/web/controller.html', 'utf8'));
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://localhost/controller.html', pretendToBeVisual: true,
    beforeParse(win) { fakeWebRTC(win, 'controller', m => logs.push(m)); }
  });
  return { dom, win: dom.window, doc: dom.window.document, logs };
}

(async () => {
  await sleep(300);
  const DEV = REAL ? String(100000000 + Math.floor(Math.random() * 899999999)) : '123456789';
  const settings = { deviceId: DEV, pin: '482913', token: 'tok' + Math.random().toString(36).slice(2, 10), name: 'Test Mac', keepAwake: true, openAtLogin: false, turn: { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' } };
  const host = makeHost(settings);
  check('host connects to signalling server', await waitFor(() => host.doc.getElementById('statusText').textContent.startsWith('Ready')), host.doc.getElementById('statusText').textContent);

  // wrong PIN
  const bad = makeController();
  bad.doc.getElementById('idIn').value = DEV; bad.doc.getElementById('pinIn').value = '000000';
  bad.doc.getElementById('goBtn').click();
  check('wrong PIN is rejected', await waitFor(() => bad.doc.getElementById('err').textContent === 'Wrong PIN.'), bad.doc.getElementById('err').textContent);
  bad.win.close();

  // correct PIN
  const c = makeController();
  c.doc.getElementById('idIn').value = DEV; c.doc.getElementById('pinIn').value = '482913';
  c.doc.getElementById('goBtn').click();
  check('controller enters session', await waitFor(() => !c.doc.getElementById('session').classList.contains('hidden')));
  check('controller shows host name', c.doc.getElementById('whoName').textContent === 'Test Mac', c.doc.getElementById('whoName').textContent);
  check('mac toolbar shown', !c.doc.getElementById('macBtns').classList.contains('hidden'));
  check('controller got TURN from host', c.logs.some(l => l.includes('turn.example.com')), c.logs.join(' | '));
  check('host status shows controlled', await waitFor(() => host.doc.getElementById('statusText').textContent.startsWith('Controlled by')), host.doc.getElementById('statusText').textContent);
  const hostPc = registry.pcs.filter(p => p.side === 'host').pop();
  const ctrlPc = registry.pcs.filter(p => p.side === 'controller').pop();
  check('host received answer', await waitFor(() => hostPc.gotRemote === 'answer'));
  check('ICE exchanged both ways', await waitFor(() => hostPc.iceAdded >= 1 && ctrlPc.iceAdded >= 1), `host=${hostPc.iceAdded} ctrl=${ctrlPc.iceAdded}`);
  check('host session reported to main', host.ldCalls.some(([ch, d]) => ch === 'session' && d.active));
  check('overlay hidden when connected', await waitFor(() => c.doc.getElementById('overlay').classList.contains('hidden')));

  // control messages
  c.win.send({ t: 'mm', x: 0.25, y: 0.75 });
  c.win.send({ t: 'kd', c: 'KeyA' });
  c.win.send({ t: 'paste', s: 'hello' });
  check('mouse move forwarded to Mac input', await waitFor(() => host.ldCalls.some(([ch, d]) => ch === 'input' && d.t === 'mm' && d.x === 0.25)));
  check('key forwarded', host.ldCalls.some(([ch, d]) => ch === 'input' && d.t === 'kd' && d.c === 'KeyA'));
  check('paste forwarded', host.ldCalls.some(([ch, d]) => ch === 'paste' && d === 'hello'));

  // info message → layout aspect
  check('controller received screen info', await waitFor(() => c.win.eval('info.w') === 1512));

  // file transfer (40 KB → 3 chunks)
  const data = new c.win.Uint8Array(40000).fill(7);
  const file = new c.win.File([data], 'report.pdf', { type: 'application/pdf' });
  c.win.queueFiles([file]);
  check('file start forwarded', await waitFor(() => host.ldCalls.some(([ch, d]) => ch === 'file:start' && d.name === 'report.pdf')));
  check('file chunks forwarded (40000 bytes)', await waitFor(() => host.ldCalls.filter(([ch]) => ch === 'file:chunk').reduce((n, [, d]) => n + d.data.byteLength, 0) === 40000),
    String(host.ldCalls.filter(([ch]) => ch === 'file:chunk').reduce((n, [, d]) => n + d.data.byteLength, 0)));
  check('file end forwarded', await waitFor(() => host.ldCalls.some(([ch, d]) => ch === 'file:end' && d.ok)));
  check('controller told file was saved', await waitFor(() => c.doc.getElementById('toast').textContent.includes('Saved on Test Mac')), c.doc.getElementById('toast').textContent);

  // disconnect
  c.doc.getElementById('bExit').click();
  check('host back to ready after disconnect', await waitFor(() => host.doc.getElementById('statusText').textContent.startsWith('Ready')), host.doc.getElementById('statusText').textContent);
  check('host told main session ended', host.ldCalls.some(([ch, d]) => ch === 'session' && d.active === false));
  check('recent device saved', JSON.parse(c.win.localStorage.getItem('linkdesk.recent') || '[]')[0]?.id === DEV);
  c.win.close();

  // offline device
  const off = makeController();
  off.doc.getElementById('idIn').value = '999 999 999'; off.doc.getElementById('pinIn').value = '123456';
  off.doc.getElementById('goBtn').click();
  check('offline device gives a clear message', await waitFor(() => off.doc.getElementById('err').textContent.includes('offline') || off.doc.getElementById('err').textContent.includes('did not answer'), 17000), off.doc.getElementById('err').textContent);
  off.win.close();

  // host restart with same token reclaims its ID
  host.win.close();
  await sleep(200);
  const host2 = makeHost({ ...settings });
  check('restarted host reclaims its ID', await waitFor(() => host2.doc.getElementById('statusText').textContent.startsWith('Ready')), host2.doc.getElementById('statusText').textContent);
  host2.win.close();

  const failed = results.filter(r => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
