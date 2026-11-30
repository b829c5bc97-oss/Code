// Which message shapes does the public PeerJS server accept? Each variant uses its own controller socket.
const WebSocket = require('ws');
const rid = () => Math.random().toString(36).slice(2, 14);
const SDP = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:abcd\r\na=ice-pwd:abcdefghijklmnopqrstuvwx\r\na=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n';
function client(name, id) {
  return new Promise(res => {
    const ws = new WebSocket(`wss://0.peerjs.com/peerjs?key=peerjs&id=${id}&token=${rid()}&version=1.5.4`);
    const log = m => console.log(`${new Date().toISOString().slice(11, 23)} [${name}] ${m}`);
    ws.on('message', d => log('got ' + d.toString().slice(0, 160)));
    ws.on('close', (c, r) => log(`CLOSED ${c} ${r}`));
    ws.on('error', e => log('error ' + e.message));
    ws.hb = setInterval(() => ws.readyState === 1 && ws.send('{"type":"HEARTBEAT"}'), 5000);
    ws.once('message', () => res(ws));
    setTimeout(() => res(ws), 8000);
  });
}
(async () => {
  const H = 'linkdesk-' + (100000000 + Math.floor(Math.random() * 899999999));
  const host = await client('HOST', H);
  const cid = 'dc_' + rid();
  const variants = {
    A_ours: { type: 'OFFER', payload: { k: 'hello', v: 1 } },
    B_data_offer_meta: { type: 'OFFER', payload: { type: 'data', connectionId: cid, sdp: { type: 'offer', sdp: SDP }, label: cid, serialization: 'json', reliable: true, metadata: { k: 'hello' }, browser: 'chrome' } },
    C_data_offer_min: { type: 'OFFER', payload: { type: 'data', connectionId: cid, sdp: { type: 'offer', sdp: SDP } } },
    D_media_offer_meta: { type: 'OFFER', payload: { type: 'media', connectionId: 'mc_' + rid(), sdp: { type: 'offer', sdp: SDP }, metadata: { k: 'hello' } } },
    E_offer_dummy_sdp: { type: 'OFFER', payload: { type: 'data', connectionId: cid, sdp: { type: 'offer', sdp: 'x' }, metadata: { k: 'hello' } } },
    F_candidate: { type: 'CANDIDATE', payload: { type: 'data', connectionId: cid, candidate: { candidate: 'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } } },
    G_candidate_meta: { type: 'CANDIDATE', payload: { type: 'data', connectionId: cid, candidate: { candidate: 'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 }, k: 'hello' } },
    H_answer: { type: 'ANSWER', payload: { type: 'data', connectionId: cid, sdp: { type: 'answer', sdp: SDP }, browser: 'chrome' } },
    I_leave: { type: 'LEAVE', payload: {} },
    J_ours_with_ctype: { type: 'OFFER', payload: { type: 'data', connectionId: cid, k: 'hello' } },
  };
  for (const [name, msg] of Object.entries(variants)) {
    const c = await client(name, 'linkdesk-c-' + rid());
    c.send(JSON.stringify({ ...msg, dst: H }));
    await new Promise(r => setTimeout(r, 3500));
    console.log(`--> ${name}: controller socket ${c.readyState === 1 ? 'STILL OPEN' : 'closed'}`);
  }
  await new Promise(r => setTimeout(r, 2000));
  console.log('diag done');
  process.exit(0);
})();
