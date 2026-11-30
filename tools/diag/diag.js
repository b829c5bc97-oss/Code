// Raw check of the public PeerJS server: connect a fake host + controller and print everything.
const WebSocket = require('ws');
const rid = () => Math.random().toString(36).slice(2, 14);
function client(name, id, origin) {
  return new Promise(res => {
    const url = `wss://0.peerjs.com/peerjs?key=peerjs&id=${id}&token=${rid()}&version=1.5.4`;
    const ws = new WebSocket(url, origin ? { headers: { Origin: origin } } : {});
    const log = m => console.log(`${new Date().toISOString().slice(11, 23)} [${name}] ${m}`);
    ws.on('open', () => log('socket open'));
    ws.on('message', d => log('msg ' + d.toString().slice(0, 300)));
    ws.on('close', (c, r) => log(`CLOSE code=${c} reason=${r}`));
    ws.on('error', e => log('error ' + e.message));
    ws.on('unexpected-response', (q, r) => log('unexpected HTTP ' + r.statusCode));
    ws.hb = setInterval(() => ws.readyState === 1 && ws.send('{"type":"HEARTBEAT"}'), 5000);
    ws.once('message', () => res(ws));
    setTimeout(() => res(ws), 8000);
  });
}
(async () => {
  const H = 'linkdesk-' + (100000000 + Math.floor(Math.random() * 899999999));
  const host = await client('host', H);
  host.on('message', d => { const m = JSON.parse(d); if (m.type === 'OFFER') host.send(JSON.stringify({ type: 'ANSWER', dst: m.src, payload: { k: 'challenge', nonce: 'abc', os: 'android', name: 'Test' } })); });
  for (const origin of [undefined, 'file://', 'null', 'https://example.com']) {
    const c = await client('ctrl origin=' + origin, 'linkdesk-c-' + rid(), origin);
    c.send(JSON.stringify({ type: 'OFFER', dst: H, payload: { k: 'hello', v: 1, name: 'MacIntel' } }));
    await new Promise(r => setTimeout(r, 4000));
  }
  const off = await client('ctrl-offline', 'linkdesk-c-' + rid());
  off.send(JSON.stringify({ type: 'OFFER', dst: 'linkdesk-999999998', payload: { k: 'hello' } }));
  await new Promise(r => setTimeout(r, 12000));
  console.log('diag done');
  process.exit(0);
})();
