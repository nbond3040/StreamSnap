'use strict';
/* This computer's own internet gone: told from a provider that stopped, waited out, and blamed on nobody. */
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-homenet-'));
const homenet = require('../src/lib/homenet'), netwatch = require('../src/lib/netwatch'), hls = require('../src/lib/hls');
const livehistory = require('../src/lib/livehistory'), livecopies = require('../src/lib/livecopies');
const { Session, Source } = require('../src/lib/livesession');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The outside world: something that answers, and can be gone. */
async function world(t) {
  let srv = null, port = 0;
  const back = () => new Promise((ok) => { srv = net.createServer((s) => s.on('error', () => {})); srv.listen(port, '127.0.0.1', () => { port = srv.address().port; ok(); }); });
  const down = () => { if (srv) srv.close(); srv = null; };
  await back(); process.env.STREAMSNAP_NET_PROBES = `127.0.0.1:${port}`; homenet._reset();
  t.after(() => { down(); delete process.env.STREAMSNAP_NET_PROBES; homenet._reset(); });
  return { down, back };
}

test('home internet: away only once the public servers have been in reach; what a provider sends settles it; coming back is noticed', async (t) => {
  const w = await world(t);
  w.down(); assert.equal((await homenet.check(true)).down, false, 'never in reach: nothing can be said');
  await w.back(); assert.equal((await homenet.check(true)).down, false);
  w.down(); const r = await homenet.check(true); assert.equal(r.down, true); assert.match(r.where, /internet|router/); assert.ok(homenet.recent());
  const t0 = Date.now(), waited = homenet.wait(); await sleep(300); w.back();
  assert.ok(await waited > 250); assert.ok(Date.now() - t0 < 3500, 'heard within about a second'); assert.equal(homenet.down, false); assert.ok(homenet.recent(), 'what stopped a moment ago is still its doing');
  w.down(); await homenet.check(true); assert.equal(homenet.down, true); homenet.alive(); assert.equal(homenet.down, false, 'something arrived from a provider');
  assert.equal(await homenet.wait(AbortSignal.abort()) >= 0, true);
});

test('home internet: off the network altogether is known at once', async (t) => {
  await world(t); await homenet.check(true);
  const was = os.networkInterfaces; t.after(() => { os.networkInterfaces = was; });
  os.networkInterfaces = () => ({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] });
  const t0 = Date.now(), r = await homenet.check(true);
  assert.deepEqual([r.down, r.where], [true, 'link']); assert.ok(Date.now() - t0 < 500); assert.equal(homenet.say('link'), 'This computer is offline.');
});

test('Wi-Fi signal: the same percent as Windows shows', () => { assert.deepEqual([-50, -75, -100, -30].map(homenet.percent), [100, 50, 0, 100]); });

/** A provider with a rolling list of 1 s pieces; cut(): out of reach. */
async function provider(t) {
  const t0 = Date.now(), socks = new Set(); let cut = false; const asked = [];
  const srv = http.createServer((q, r) => {
    if (cut) return q.socket.destroy();
    const n = 100 + Math.floor((Date.now() - t0) / 1000), m = /\/(\d+)\.ts/.exec(q.url);
    if (m) { asked.push(+m[1]); return r.end(Buffer.alloc(200000, +m[1])); }
    r.end(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${n - 12}\n${Array.from({ length: 12 }, (_, i) => `#EXTINF:1.0,\n/${n - 12 + i}.ts`).join('\n')}\n`);
  });
  srv.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => { for (const s of socks) s.destroy(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/live/u/p/5.m3u8`, base: `http://127.0.0.1:${srv.address().port}`, asked, cut(v) { cut = v; if (v) for (const s of socks) s.destroy(); } };
}

test('home internet: a channel waits for it and goes on with the next piece, whatever its patience with the provider', async (t) => {
  const w = await world(t), p = await provider(t); await homenet.check(true);
  const s = await hls.open(p.url, { home: homenet.wait, giveUpMs: 1500, backlog: 3 }), got = [];
  setTimeout(() => { p.cut(true); w.down(); }, 1500); setTimeout(() => { p.cut(false); w.back(); }, 5500); setTimeout(() => s.cancel(), 9500);
  for (;;) { const x = await s.read(); if (x.done) break; if (got[got.length - 1] !== x.value[0]) got.push(x.value[0]); }
  assert.ok(got.length >= 9, got.join(' ')); assert.deepEqual(got, got.map((_, i) => got[0] + i), 'nothing missing, nothing twice');
});

test('home internet: the session holds. No move, nobody blamed, no copy passed over, and the player is told', async (t) => {
  const w = await world(t), p = await provider(t); await homenet.check(true);
  const cfg = { xtreamUrl: p.base, xtreamUser: 'u', xtreamPass: 'p', liveRewind: 'off', liveBackup: 'on' };
  const blamed = []; t.mock.method(livehistory, 'incident', (...a) => blamed.push(a));
  const s = new Session('home', cfg, 5); clearInterval(s.timer); t.after(() => s.close());
  s.active = s.source(5); assert.ok(await s.active.open()); await sleep(1300);
  s.pipe = { src: s.active, finish() { s.ended = true; }, kill() {}, tailBytes: () => null };
  const n = s.active.n; p.cut(true); w.down(); const epoch = s.active.epoch;
  for (let i = 0; i < 26; i++) { await sleep(250); await s.tick(); }
  assert.ok(s.status().home, 'said'); assert.ok(!s.ended, 'its response goes on'); assert.equal(s.active.id, 5);
  p.cut(false); w.back();
  for (let i = 0; i < 12; i++) { await sleep(250); await s.tick(); }
  assert.equal(s.status().home, null); assert.ok(s.active.n > n + 3, 'it goes on'); assert.equal(s.active.epoch, epoch, 'on the same connection'); assert.ok(!s.ended);
  assert.deepEqual(blamed, []); assert.equal(livecopies.failing(5), null);
});

test('home internet gone as a channel is opened: said as that, not as the provider’s failure', async (t) => {
  const w = await world(t), p = await provider(t); await homenet.check(true); await sleep(600); p.cut(true); w.down();
  const cfg = { xtreamUrl: p.base, xtreamUser: 'u', xtreamPass: 'p', liveRewind: 'off' };
  const s = new Session('home2', cfg, 5); clearInterval(s.timer); t.after(() => s.close());
  s.active = s.source(5); assert.equal(await s.connect(), false);
  assert.equal(s.error.kind, 'network'); assert.ok(s.error.home); assert.match(s.error.reason, /internet|router|offline/); assert.deepEqual(s.error.down, [5]); assert.equal(livecopies.failing(5), null);
  // with a picture still in hand it's waited for
  s.lastPipe = { firstAt: 1, src: { label: 'P' } }; setTimeout(() => { p.cut(false); w.back(); }, 700);
  assert.equal(await s.connect(20), true);
});

test('a standby starts once the channel’s own backlog is in, with a shorter one', () => {
  const a = new Source({}, 5, { backlog: 55, extra: 10 }), b = new Source({}, 5, { backlog: 55, extra: 10, role: 'standby' });
  assert.deepEqual([a.backlog, a.extra, b.backlog, b.extra], [55, 10, 30, 0]);
  a.via = 'hls'; a.firstData = Date.now(); a.reader = { edge: false }; assert.equal(a.settled, false); a.reader = { edge: true }; assert.equal(a.settled, true);
});

test('diagnostics: the home internet’s outages are said to be that', () => {
  const t = Date.now(), f = require('../src/lib/diag').summarize([{ t, type: 'net.home', where: 'internet' }, { t, type: 'net.home.back', secs: 31.2, where: 'internet' }, { t, type: 'net.home', where: 'link' }, { t, type: 'live.wifi.weak', signal: 38 }], 0).findings.join('\n');
  assert.match(f, /own internet was gone 2 time\(s\).*31 s at the longest: not the providers’ doing/); assert.match(f, /Wi-Fi was weak.*38%/);
});

test('Windows: the router and the Wi-Fi signal of the connection in use, in any language; not of a Wi-Fi that is only on beside a cable', async () => {
  const w = homenet._windows, route = 'IPv4-Routentabelle\r\n===\r\nAktive Routen:\r\n     Netzwerkziel    Netzwerkmaske          Gateway    Schnittstelle Metrik\r\n          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.50     50\r\n          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     25\r\n===\r\n';
  const ifaces = { 'Wi-Fi': [{ address: 'fe80::1' }, { address: '192.168.1.50' }], Ethernet: [{ address: '192.168.1.20' }] };
  assert.deepEqual(w.route(route, ifaces), { host: '192.168.1.1', dev: 'Ethernet' }); assert.deepEqual(w.route(route, { 'Wi-Fi': ifaces['Wi-Fi'] }).dev, null); assert.equal(w.route('', ifaces), null);
  const wlan = 'Es ist 1 Schnittstelle auf dem System vorhanden:\r\n\r\n    Name                   : Wi-Fi\r\n    Beschreibung           : Adapter #2\r\n    Physische Adresse      : 00:00:00:00:00:00\r\n    Status                 : Verbunden\r\n    Signal                 : 38% \r\n    Profil                 : x\r\n';
  assert.equal(w.signal(wlan, 'Wi-Fi'), 38); assert.equal(w.signal(wlan, 'Ethernet'), null); assert.equal(w.signal(wlan, null), null); assert.equal(w.signal('', 'Wi-Fi'), null);
  if (process.platform === 'win32') { const r = await homenet._router(); assert.ok(r && net.isIPv4(r.host) && r.dev, 'on a real Windows'); }
});
