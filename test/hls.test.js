'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const hls = require('../src/lib/hls');

test('playlists are parsed: master (variants, best first by bandwidth), media (sequence, durations), unsupported kinds flagged', () => {
  const master = hls.parse('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\nhigh/index.m3u8\n', 'http://p/live/1.m3u8');
  assert.deepEqual(master.variants.map((v) => v.url), ['http://p/live/low/index.m3u8', 'http://p/live/high/index.m3u8']);
  const media = hls.parse('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:4.0,\na.ts\n#EXTINF:3.5,\nhttp://cdn/b.ts?tok=1\n', 'http://p/x/index.m3u8');
  assert.deepEqual(media.segments, [{ seq: 100, url: 'http://p/x/a.ts', dur: 4 }, { seq: 101, url: 'http://cdn/b.ts?tok=1', dur: 3.5 }]);
  assert.equal(media.target, 4);
  assert.equal(hls.parse('<html>not found</html>', 'http://p/'), null);
  assert.equal(hls.parse('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\na.m4s\n', 'http://p/').map, true);
  assert.equal(hls.parse('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n', 'http://p/').encrypted, true);
});

/** A small live provider: segment n's bytes are "S<n>|" repeated; the window moves on one segment per `tick` ms. */
function provider({ flaky = () => false, window = 6, tick = 150, total = 40, master = false, extinf = '2.0', target = 2 } = {}) {
  const seen = { seg: [], playlists: 0 };
  const t0 = Date.now();
  const body = (n) => Buffer.from(`S${n}|`.repeat(200));
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/live/u/p/1.m3u8') { res.writeHead(302, { location: master ? '/master.m3u8' : '/tok/index.m3u8' }); return res.end(); }
    if (u.pathname === '/master.m3u8') { res.writeHead(200); return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\n/low/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\n/tok/index.m3u8\n'); }
    if (u.pathname === '/tok/index.m3u8') {
      seen.playlists++;
      const now = Math.min(total - 1, Math.floor((Date.now() - t0) / tick) + window - 1), first = Math.max(0, now - window + 1); seen.edge ??= now;   // (the newest one when it was first asked: on a busy computer that takes a while)
      const segs = []; for (let n = first; n <= now; n++) segs.push(`#EXTINF:${extinf},\nseg/${n}.ts`);
      res.writeHead(200); return res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:${target}\n#EXT-X-MEDIA-SEQUENCE:${first}\n${segs.join('\n')}\n${now === total - 1 ? '#EXT-X-ENDLIST\n' : ''}`);
    }
    const m = /^\/tok\/seg\/(\d+)\.ts$/.exec(u.pathname);
    if (m) {
      const n = +m[1]; seen.seg.push(n);
      if (flaky(n, seen.seg.filter((x) => x === n).length)) { res.writeHead(503); return res.end(); }
      res.writeHead(200); return res.end(body(n));
    }
    res.writeHead(404); res.end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, body, url: `http://127.0.0.1:${srv.address().port}/live/u/p/1.m3u8` })));
}
async function drain(reader, max = 1e9) {
  const parts = []; let size = 0;
  for (;;) { const r = await reader.read(); if (r.done) break; parts.push(Buffer.from(r.value)); size += r.value.length; if (size >= max) break; }
  return Buffer.concat(parts).toString();
}
const order = (text) => [...new Set(text.split('|').filter(Boolean))].map((s) => +s.slice(1));

test('HLS: every segment once, in order, through a token redirect, following the live window to the end', async () => {
  // (the mock moves a 2 s segment on every 150 ms, so its window holds 20 to stay realistic against the 1 s playlist reload)
  const p = await provider({ window: 20, total: 60 });
  try {
    const r = await hls.open(p.url, { signal: new AbortController().signal });
    const got = order(await drain(r));
    assert.deepEqual(got, Array.from({ length: got.length }, (_, i) => got[0] + i), 'no segment skipped or repeated');
    assert.equal(got[got.length - 1], 59, 'followed the window to the end');
    assert.ok(got[0] >= p.seen.edge - 2 && got[0] <= p.seen.edge - 1, `started near the live edge (segment ${got[0]}, the newest was ${p.seen.edge})`);
  } finally { p.srv.close(); }
});

test('HLS: a failed segment is fetched again and nothing is lost; one that keeps failing is skipped, not the channel', async () => {
  const p = await provider({ flaky: (n, tries) => (n === 8 && tries === 1) || (n === 12 && tries <= 2) || n === 15, total: 20, window: 20 });
  try {
    const got = order(await drain(await hls.open(p.url, { signal: new AbortController().signal, backlog: 60 })));   // from the window's start
    assert.ok(got.includes(8) && got.includes(12), 'segments that failed once or twice still arrive');
    assert.ok(!got.includes(15) && got.includes(16) && got.includes(19), 'a segment that always fails is skipped, the rest carries on');
    assert.equal(p.seen.seg.filter((n) => n === 15).length, 3, 'tried three times');
  } finally { p.srv.close(); }
});

test('HLS: Live delay starts further back in the provider\'s window; the master playlist\'s best variant is used', async () => {
  const p = await provider({ master: true, window: 10, tick: 400 });
  try {
    const r = await hls.open(p.url, { signal: new AbortController().signal, backlog: 14 });
    const got = order(await drain(r, 3000));
    assert.ok(got[0] <= 3, `started 7 segments (14 s) back: segment ${got[0]} of window 0-9`);
  } finally { p.srv.close(); }
});

test('HLS: a channel without it is reported as such (the caller uses .ts), and stopping is immediate', async () => {
  const srv = http.createServer((req, res) => { if (/2\.m3u8/.test(req.url)) { res.writeHead(200); return res.end('<html>no hls</html>'); } res.writeHead(404); res.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(hls.open(`${base}/live/u/p/1.m3u8`, { signal: new AbortController().signal }), (e) => e.status === 404);
    await assert.rejects(hls.open(`${base}/live/u/p/2.m3u8`, { signal: new AbortController().signal }), (e) => e.notHls);
  } finally { srv.close(); }
  const p = await provider({ tick: 100000 });
  try {
    const ac = new AbortController();
    const r = await hls.open(p.url, { signal: ac.signal });
    await r.read();
    const t = Date.now(); ac.abort();
    let done = false; for (let i = 0; i < 50 && !done; i++) done = (await r.read()).done;
    assert.ok(done && Date.now() - t < 2000, 'ends right away once stopped');
  } finally { p.srv.close(); }
});

test('HLS: real provider numbers: ~10.01 s segments (fractional lengths once made every download fail) and the segment length reported', async () => {
  const p = await provider({ extinf: '10.0101', target: 11, window: 20, total: 24 });
  try {
    const r = await hls.open(p.url, { signal: new AbortController().signal });
    assert.equal(r.target, 11, 'the player is told the segment length (it keeps two ready)');
    const got = order(await drain(r));
    assert.ok(got.length >= 3, `segments arrived: ${got.join(',')}`);
    assert.deepEqual(got, Array.from({ length: got.length }, (_, i) => got[0] + i));
  } finally { p.srv.close(); }
});

test('HLS: a feed the provider stopped is given up on in good time (a 2-minute freeze once), whether its playlist fails or just stops growing', async () => {
  // playlist starts failing after a few segments
  let dead = false;
  const p = await provider({ window: 20, total: 400, tick: 300 });
  const origEmit = p.srv.emit.bind(p.srv);
  p.srv.emit = (ev, req, res) => { if (ev === 'request' && dead && /index\.m3u8/.test(req.url)) { res.writeHead(500); res.end(); return true; } return origEmit(ev, req, res); };
  try {
    const r = await hls.open(p.url, { signal: new AbortController().signal, giveUpMs: 2500 });
    await r.read(); dead = true;
    const t = Date.now(); while (!(await r.read()).done) { /* drain what was already listed */ }
    assert.ok(Date.now() - t < 9000, `ended ${Date.now() - t} ms after the playlist died`);
  } finally { p.srv.close(); }
  // playlist keeps answering but never lists anything new (tick far longer than the test)
  const q = await provider({ window: 4, total: 400, tick: 1e9 });
  try {
    const r = await hls.open(q.url, { signal: new AbortController().signal, giveUpMs: 2500 });
    const t = Date.now(); while (!(await r.read()).done) { /* the backlog, then nothing */ }
    assert.ok(Date.now() - t < 12000, `ended ${Date.now() - t} ms after the playlist stopped growing`);
  } finally { q.srv.close(); }
});

test('hls: a segment is handed on as it downloads; one that always breaks at the same place is left there, with no repeated bytes', async (t) => {
  const http = require('http');
  const hls = require('../src/lib/hls');
  let s0Requests = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:11\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:11.0,\ns0.ts\n#EXTINF:11.0,\ns1.ts\n#EXT-X-ENDLIST\n'); }
    if (req.url.endsWith('s0.ts')) {   // the first 300 KB at once, the rest 1.5 s later... except it breaks off instead
      s0Requests++;
      res.writeHead(200, { 'content-length': String(600 * 1024) });
      res.write(Buffer.alloc(300 * 1024, 0x47));
      return setTimeout(() => res.destroy(), s0Requests === 1 ? 1500 : 50);
    }
    res.writeHead(200); res.end(Buffer.alloc(200 * 1024, 0x48));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const t0 = Date.now();
  const r = await hls.open(`http://127.0.0.1:${srv.address().port}/live.m3u8`, { signal: new AbortController().signal, backlog: 30 });
  const first = await r.read();
  assert.ok(Date.now() - t0 < 1200, 'first bytes before the segment finished downloading');
  assert.equal(first.value[0], 0x47);
  let a = first.value.length, b = 0;
  for (;;) { const x = await r.read(); if (x.done) break; if (x.value[0] === 0x47) a += x.value.length; else b += x.value.length; }
  assert.equal(a, 300 * 1024, 'what arrived of the broken segment, once');
  assert.equal(b, 200 * 1024, 'then the next segment');
  assert.equal(s0Requests, 4, 'the rest of it asked for three times');
});

test('hls: each piece says when it was broadcast, from the playlist (a backlog that arrives at once is still dated right)', async (t) => {
  const http = require('http');
  const hls = require('../src/lib/hls');
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) { res.writeHead(200); return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n' + [0, 1, 2, 3].map((i) => `#EXTINF:10.0,\ns${i}.ts\n`).join('')); }
    res.writeHead(200, { 'content-length': String(400 * 1024) }); res.end(Buffer.alloc(400 * 1024, 0x47));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const r = await hls.open(`http://127.0.0.1:${srv.address().port}/x.m3u8`, { signal: new AbortController().signal, backlog: 30 });
  const now = Date.now(), mts = [];
  for (let i = 0; i < 6; i++) { const x = await r.read(); mts.push(x.mt); }
  r.cancel();
  assert.ok(Math.abs(mts[0] - (now - 30000)) < 1500, `first piece dated about 30 s ago (${now - mts[0]} ms)`);
  assert.ok(mts[1] > mts[0] && mts[2] >= mts[1], 'later pieces later');
  assert.ok(mts[3] - mts[0] >= 9000, 'the next segment starts 10 s on');
});

test('HLS: the next segment is asked for as it falls due: found within two seconds, a late one doesn’t delay those after it, few questions', async (t) => {
  // eleven-second segments at 1/20 of the time: the module's clock and sleeps are told a faster one
  const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
  let now = 1_000_000; const sleeps = [];
  const appear = (n) => 1_000_000 + (n - 5) * 11000 + (n === 9 ? 8000 : 0) + 4000;   // (segment 9 comes 8 s late)
  let looks = 0; const found = [];
  const get = async (u) => {
    if (/m3u8/.test(u)) {
      looks++; let last = 4; while (appear(last + 1) <= now) last++;
      return { ok: true, url: u, status: 200, text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:11\n#EXT-X-MEDIA-SEQUENCE:${last - 5}\n${Array.from({ length: 6 }, (_, i) => `#EXTINF:11.0,\n${last - 5 + i}.ts`).join('\n')}\n` };
    }
    const n = Number(/(\d+)\.ts/.exec(u)[1]); found.push([n, now]); let sent = false;
    return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { value: Buffer.alloc(300000), done: false })), cancel: async () => {} }) } };
  };
  const src = fs.readFileSync(path.join(__dirname, '../src/lib/hls.js'), 'utf8'), mod = { exports: {} };
  class FakeDate extends Date { static now() { return now; } }
  vm.runInNewContext(src, { module: mod, Date: FakeDate, URL, Buffer, AbortController, AbortSignal, setTimeout, clearTimeout, Error, Map, Set, Math, Number, String, Object,
    require: (m) => (m === './diag' ? { log() {} } : m === 'node:timers/promises' ? { setTimeout: async (ms) => { sleeps.push(ms); now += ms; } } : require(m)) });
  const r = await mod.exports.open('http://p/1.m3u8', { get });
  while (now < 1_000_000 + 20 * 11000) { const x = await r.read(); if (x.done) break; }
  await r.cancel();
  const late = found.filter(([n]) => n >= 5).map(([n, at]) => [n, Math.round((at - appear(n)) / 100) / 10]);
  assert.ok(late.length > 12, `${late.length} segments`);
  assert.ok(late.every(([, s]) => s >= 0 && s <= 2.1), JSON.stringify(late));
  assert.ok(looks < late.length * 4.5, `${looks} looks for ${late.length} segments`);
});

test('HLS: a connection opened again goes on with the next segment, when the playlist still has it', async () => {
  const p = await provider({ window: 20, total: 60 });
  try {
    const a = await hls.open(p.url, { after: 9 });
    assert.equal(a.resumed, true);
    assert.equal(order(await drain(a, 2000))[0], 10);
    await a.cancel();
    const b = await hls.open(p.url, { after: 900 });   // (numbered anew since)
    assert.equal(b.resumed, false);
    assert.ok(order(await drain(b, 400))[0] > 15, 'from near the live edge, as ever');
    await b.cancel();
  } finally { p.srv.close(); }
});

test('HLS: “Distance from live” counts with a provider’s 11 s pieces too: further back for each step, and never at the oldest one listed', async (t) => {
  const srv = http.createServer((q, r) => (/\.ts/.test(q.url) ? r.end(Buffer.alloc(188, +/(\d+)\.ts/.exec(q.url)[1])) : r.end(`#EXTM3U\n#EXT-X-TARGETDURATION:11\n#EXT-X-MEDIA-SEQUENCE:50\n${[0, 1, 2, 3, 4, 5].map((i) => `#EXTINF:11.0,\n/${50 + i}.ts\n`).join('')}`)));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const first = async (backlog) => { const s = await hls.open(`http://127.0.0.1:${srv.address().port}/live/u/p/1.m3u8`, { backlog }), { value } = await s.read(); s.cancel(); return (56 - value[0]) * 11; };
  assert.deepEqual([await first(12), await first(40), await first(55)], [22, 44, 55]);
});
