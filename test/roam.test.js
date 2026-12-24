'use strict';
/* Changing rooms: the line a channel comes over goes dead without a word, in the middle of a segment. */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const hls = require('../src/lib/hls'), lines = require('../src/lib/lines'), netwatch = require('../src/lib/netwatch');

const DUR = 2, SIZE = 1000000;
const bytes = (n) => { const b = Buffer.alloc(SIZE); for (let i = 0; i < SIZE; i += 4) b.writeUInt32LE((n * 2654435 + i) >>> 0, i); return b; };
/** A provider whose open lines can be made to go silent. o: { ranges, full: ms its old connections still count after that } */
async function provider(t, o = {}) {
  const t0 = Date.now(), sockets = new Set(), frozen = new Set(), asked = []; let frozeAt = 0, cutNext = 0;
  const seq = () => 100 + Math.floor((Date.now() - t0) / 1000 / DUR);
  const srv = http.createServer((q, r) => {
    if (frozen.has(q.socket)) return;
    if (o.full && frozeAt && Date.now() - frozeAt < o.full) { r.statusCode = 460; return r.end(); }
    if (/m3u8/.test(q.url)) { const n = seq(); let s = `#EXTM3U\n#EXT-X-TARGETDURATION:${DUR}\n#EXT-X-MEDIA-SEQUENCE:${n - 12}\n`; for (let i = n - 12; i < n; i++) s += `#EXTINF:${DUR},\n${i}.ts\n`; return r.end(s); }
    const n = +/(\d+)\.ts/.exec(q.url)[1], from = o.ranges !== false && q.headers.range ? +/bytes=(\d+)/.exec(q.headers.range)[1] : 0, b = bytes(n).subarray(from);
    asked.push({ n, range: q.headers.range || null });
    if (from) { r.statusCode = 206; r.setHeader('content-range', `bytes ${from}-${SIZE - 1}/${SIZE}`); }
    r.setHeader('content-length', b.length); let at = 0;
    const step = () => { if (frozen.has(q.socket) || r.destroyed) return; if (cutNext && at > 300000) { cutNext--; return q.socket.destroy(); } r.write(b.subarray(at, at + 100000)); at += 100000; if (at < b.length) setTimeout(step, 40); else r.end(); }; step();
  });
  srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => { for (const s of sockets) s.destroy(); srv.close(); lines.renew(); });
  return { url: `http://127.0.0.1:${srv.address().port}/x.m3u8`, asked, freeze() { frozeAt = Date.now(); for (const s of sockets) frozen.add(s); }, cut(n = 1) { cutNext = n; } };
}
/** Plays for `secs`; what came, whether it is the channel byte for byte, and the longest silence. */
async function play(t, p, secs, { at = 0, then = () => {}, p: idx = 90, giveUpMs } = {}) {
  const ac = new AbortController(); t.after(() => ac.abort());
  const s = await hls.open(p.url, { signal: ac.signal, get: (u, signal, headers) => lines.get(idx, u, { signal, headers }), onDead: () => lines.renew(idx), busy: new Set([460]), ...(giveUpMs ? { giveUpMs } : {}) });
  const got = [], end = Date.now() + secs * 1000; let last = Date.now(), worst = 0, ended = false;
  if (at) setTimeout(() => then(s), at);
  setTimeout(() => s.cancel(), secs * 1000);
  while (Date.now() < end) { const { value, done } = await s.read(); if (done) { ended = Date.now() < end - 200; break; } worst = Math.max(worst, Date.now() - last); last = Date.now(); got.push(value); }
  const all = Buffer.concat(got), first = p.asked[0].n; let ok = true;
  for (let i = 0; i * SIZE < all.length; i++) { const x = all.subarray(i * SIZE, (i + 1) * SIZE); if (!x.equals(bytes(first + i).subarray(0, x.length))) { ok = false; break; } }
  return { bytes: all.length, exact: ok, worst: worst / 1000, ended };
}

test('roaming: a line that goes silent is noticed in seconds, and the channel goes on at the byte it had reached', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('a provider that resumes downloads', async (t) => {
      const p = await provider(t), r = await play(t, p, 9, { at: 600, then: () => p.freeze(), p: 91 });
      assert.ok(r.exact, 'nothing missing, nothing twice'); assert.ok(r.worst < 5.5, `silent for ${r.worst} s`); assert.ok(r.bytes > 4 * SIZE);
      assert.ok(p.asked.some((x) => x.range), 'asked for the rest only');
    }),
    t.test('one that always sends the whole piece', async (t) => {
      const p = await provider(t, { ranges: false }), r = await play(t, p, 9, { at: 1300, then: () => p.freeze(), p: 92 });
      assert.ok(r.exact); /* (up to a piece's length of nothing is normal) */ assert.ok(r.worst < 6.8, `silent for ${r.worst} s`); assert.ok(r.bytes > 4 * SIZE);
    }),
    t.test('told that the network changed, it doesn’t wait at all', async (t) => {
      const p = await provider(t), r = await play(t, p, 7, { at: 1300, then: (s) => { p.freeze(); setTimeout(() => { lines.renew(93); s.kick(); }, 300); }, p: 93 });
      assert.ok(r.exact); assert.ok(r.worst < 2.6, `silent for ${r.worst} s`);
    }),
    t.test('the old connection still counts for a while: it keeps asking, and catches up', async (t) => {
      const p = await provider(t, { full: 8000 }), r = await play(t, p, 17, { at: 1300, then: () => p.freeze(), p: 94, giveUpMs: 20000 });   // (back after some 12 s: time to catch up, on a slow computer too)
      assert.ok(r.exact); assert.ok(!r.ended); assert.ok(r.worst < 14, `silent for ${r.worst} s`); assert.ok(r.bytes > 6 * SIZE);
    }),
    t.test('lines cut again and again in the middle of a piece', async (t) => {
      const p = await provider(t), r = await play(t, p, 8, { at: 200, then: () => p.cut(4), p: 95 });
      assert.ok(r.exact); assert.ok(r.worst < 3, `silent for ${r.worst} s`); assert.ok(r.bytes > 4 * SIZE);
    }),
  ]);
});

test('the network watch: another address, none, and waking up; not containers or an IPv6 address that renews itself', async (t) => {
  const a = (address, more = {}) => ({ address, family: /:/.test(address) ? 'IPv6' : 'IPv4', internal: false, ...more });
  const home = netwatch.addresses({ lo: [a('127.0.0.1', { internal: true })], wlan0: [a('192.168.1.5'), a('fe80::1'), a('2001:db8:1:2:aaaa::1')], docker0: [a('172.17.0.1')] });
  assert.equal(home, '192.168.1.5 2001:db8:1:2');
  assert.equal(netwatch.addresses({ wlan0: [a('192.168.1.5'), a('2001:db8:1:2:bbbb::9')] }), home);
  assert.notEqual(netwatch.addresses({ wlan0: [a('10.0.0.7')] }), home);
  const os = require('os'), was = os.networkInterfaces, now = Date.now, said = []; let is = { wlan0: [a('192.168.1.5')] };
  os.networkInterfaces = () => is; const stop = netwatch.onChange((e) => said.push(e.why)); t.after(() => { os.networkInterfaces = was; Date.now = now; stop(); });
  netwatch._look(); is = {}; netwatch._look(); is = { wlan0: [a('10.0.0.7')] }; netwatch._look(); netwatch._look();
  Date.now = () => now() + 60000; netwatch._look();
  assert.deepEqual(said, ['gone', 'changed', 'woke']);
});
