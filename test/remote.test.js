'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-remote-'));
const remote = require('../src/lib/remote');

test('phone remote: only the local network, and only commands from the fixed list (cleaned)', () => {
  for (const ip of ['127.0.0.1', '::ffff:192.168.1.40', '10.0.0.5', '172.20.1.2', 'fe80::1']) assert.ok(remote.isLocal(ip), ip);
  for (const ip of ['8.8.8.8', '::ffff:203.0.113.9', '172.32.0.1', '100.64.1.1']) assert.ok(!remote.isLocal(ip), ip);
  assert.deepEqual(remote.cleanCommand({ type: 'play', item: { id: 'tt0111161', type: 'movie', name: 'X', extra: 'dropped' } }), { type: 'play', item: { id: 'tt0111161', type: 'movie', name: 'X' } });
  assert.deepEqual(remote.cleanCommand({ type: 'play', item: { id: 'tt1', type: 'series', videoId: 'tt1:2:3' } }).item.videoId, 'tt1:2:3');
  assert.equal(remote.cleanCommand({ type: 'play', item: { id: 'javascript:alert(1)', type: 'movie' } }), null);
  assert.equal(remote.cleanCommand({ type: 'ctl', action: 'rm -rf' }), null);
  assert.equal(remote.cleanCommand({ type: 'ctl', action: 'seek', value: 'NaN!' }), null);
  assert.deepEqual(remote.cleanCommand({ type: 'ctl', action: 'seek', value: '95' }), { type: 'ctl', action: 'seek', value: 95 });
  assert.deepEqual(remote.cleanCommand({ type: 'channel', ch: { id: '1955374', name: 'NBA 05' } }), { type: 'channel', ch: { id: 1955374, name: 'NBA 05' } });
  assert.deepEqual(remote.cleanCommand({ type: 'event', title: 'Lakers vs Celtics', feeds: [315, 316], extra: 1 }), { type: 'event', title: 'Lakers vs Celtics', feeds: [315, 316] });
  assert.equal(remote.cleanCommand({ type: 'event', title: 'x', feeds: ['315; rm'] }), null);
  assert.equal(remote.cleanCommand({ type: 'event', title: 'x', feeds: [] }), null);
  assert.deepEqual(remote.cleanCommand({ type: 'ctl', action: 'subdelay', value: -0.5 }), { type: 'ctl', action: 'subdelay', value: -0.5 });
  assert.equal(remote.cleanCommand({ type: 'eval', code: 'x' }), null);
});

test('phone remote end to end: pairing by code (and only by code), commands reach the app window, browsing is read-only and limited', async (t) => {
  const http = require('http');
  // a stand-in for the app's own server: the remote proxies a few read-only requests to it
  const main = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: req.url })); });
  await new Promise((r) => main.listen(0, '127.0.0.1', r));
  // (with a code required: Settings > Phone remote > Require a pairing code)
  process.env.STREAMSNAP_HOME && fs.writeFileSync(path.join(process.env.STREAMSNAP_HOME, 'config.json'), JSON.stringify({ remoteEnabled: true, remotePort: 7960, remotePairing: 'code' }));
  const port = await remote.start(() => main.address().port);
  t.after(() => { remote.stop(); main.close(); });
  const base = `http://127.0.0.1:${port}`;
  const info = remote.info();
  assert.equal(info.enabled, true); assert.match(info.pin, /^\d{6}$/);

  // not paired: the pairing page, and nothing else
  assert.match(await (await fetch(base + '/')).text(), /Pair this phone/);
  assert.equal((await fetch(base + '/r/state')).status, 401);
  assert.equal((await fetch(base + '/r/api/library')).status, 401);
  assert.equal((await fetch(base + '/r/cmd', { method: 'POST', body: '{"type":"ctl","action":"toggle"}' })).status, 401);
  const wrong = await fetch(base + '/pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: info.pin === '000000' ? '111111' : '000000' }) });
  assert.equal(wrong.status, 403);
  assert.equal((await fetch(base + '/pair?k=nope', { redirect: 'manual' })).headers.get('location'), '/?expired=1');

  // the right code pairs this phone: a long-lived cookie, and the code is used up
  const ok = await fetch(base + '/pin', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' }, body: JSON.stringify({ pin: info.pin }) });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^ssr=[\w-]{40,}$/);
  assert.notEqual(remote.info().pin, info.pin, 'a code pairs one phone');
  assert.equal(remote.info().devices[0].name, 'iPhone · Safari');
  assert.ok(!fs.readFileSync(path.join(process.env.STREAMSNAP_HOME, 'remote-devices.json'), 'utf8').includes(cookie.slice(4)), 'only a hash of the token is kept');
  const H = { cookie };

  // paired: the remote page, and the app's state
  assert.match(await (await fetch(base + '/', { headers: H })).text(), /StreamSnap Remote/);
  assert.equal((await (await fetch(base + '/r/state', { headers: H })).json()).app, false);

  // commands go to the app window's event stream, cleaned; nothing open on the PC -> a clear error
  assert.equal((await fetch(base + '/r/cmd', { method: 'POST', headers: H, body: JSON.stringify({ type: 'ctl', action: 'toggle' }) })).status, 503);
  const got = [];
  const fake = { write: (m) => { if (m.startsWith('data:')) got.push(JSON.parse(m.slice(5))); } };
  remote._st.app.add(fake);
  const sent = await fetch(base + '/r/cmd', { method: 'POST', headers: H, body: JSON.stringify({ type: 'play', item: { id: 'tt0111161', type: 'movie', name: 'Shawshank', evil: 1 } }) });
  assert.equal(sent.status, 200);
  assert.deepEqual(got, [{ type: 'play', item: { id: 'tt0111161', type: 'movie', name: 'Shawshank' } }]);
  assert.equal((await fetch(base + '/r/cmd', { method: 'POST', headers: H, body: JSON.stringify({ type: 'nope' }) })).status, 400);
  remote.setState({ kind: 'vod', title: 'Shawshank', pos: 61, dur: 8520, paused: false });
  assert.equal((await (await fetch(base + '/r/state', { headers: H })).json()).title, 'Shawshank');
  remote._st.app.delete(fake);

  // browsing: a fixed list of the app's read-only requests; settings, keys and anything else stay out of reach
  assert.equal((await (await fetch(base + '/r/api/library', { headers: H })).json()).path, '/api/library');
  assert.equal((await (await fetch(base + '/r/api/catalog?type=movie&q=x', { headers: H })).json()).path, '/api/catalog?type=movie&q=x');
  for (const p of ['/r/api/config', '/r/api/diagnostics/report', '/r/api/live/stream/1', '/r/api/../config', '/r/api/%2e%2e/config', '/r/api/stream-check?ref=a']) {
    const r = await fetch(base + p, { headers: H });
    assert.ok(r.status === 403 || r.status === 404, `${p}: ${r.status}`);
    assert.ok(!/"path"/.test(await r.text()), `${p} never reached the app`);
  }

  // forgetting the phone ends its access
  remote.forget(remote.info().devices[0].id);
  assert.equal((await fetch(base + '/r/state', { headers: H })).status, 401);
});

test('phone remote with no code required (the default): opening it on the home network lets the phone in, and it stays in', async (t) => {
  const http = require('http');
  const main = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: req.url })); });
  await new Promise((r) => main.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(process.env.STREAMSNAP_HOME, 'config.json'), JSON.stringify({ remoteEnabled: true, remotePort: 7961 }));
  const port = await remote.start(() => main.address().port);
  t.after(() => { remote.stop(); main.close(); });
  const base = `http://127.0.0.1:${port}`;
  assert.equal(remote.info().open, true);
  assert.equal(remote.info().pairUrl, remote.info().urls[0] || '', 'the QR code is just the address');
  const first = await fetch(base + '/', { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/131 Mobile' } });
  assert.doesNotMatch(await first.text(), /Pair this phone/, 'straight to the remote');
  const cookie = first.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^ssr=[\w-]{40,}$/);
  assert.equal((await fetch(base + '/r/state', { headers: { cookie } })).status, 200);
  assert.equal((await fetch(base + '/r/state')).status, 401, 'requests still need the phone\'s token (it gets one by opening the page)');
});

test('the window\'s status report gets an empty 204: nothing for the window to read or leave open', async (t) => {
  fs.writeFileSync(path.join(process.env.STREAMSNAP_HOME, 'config.json'), '{}');   // (the remote itself stays off here)
  const { createServer } = require('../src/server');
  const port = await new Promise((r) => { const s = require('net').createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const srv = createServer(port);
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  t.after(() => srv.close());
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/remote/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"kind":"idle"}' });
  assert.equal(r.status, 204);
  assert.equal(await r.text(), '');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../public/remotectl.js'), 'utf8');
  assert.match(src, /inFlight/);
  assert.match(src, /r\.body && r\.body\.cancel\(\)/);
});
