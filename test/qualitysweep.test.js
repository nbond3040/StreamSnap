'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'sssweep-'));
const hls = require('../src/lib/hls');
const cq = require('../src/lib/chanquality');
const sweep = require('../src/lib/qualitysweep');
const xtream = require('../src/lib/xtream');

// a provider: channel 1 lists its versions, 2 is a "coming up" placeholder, 3 has a plain playlist (sampled instead)
function provider() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    const m3u = (t) => { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end(t); };
    if (req.url.endsWith('/1.m3u8')) return m3u('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nlow.m3u8\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=7000000,BANDWIDTH=8000000,RESOLUTION=1920x1080,FRAME-RATE=59.940,CODECS="avc1.640028,mp4a.40.2"\nhigh.m3u8\n');
    if (req.url.endsWith('/high.m3u8')) return m3u('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:6.0,\na.ts\n');
    if (req.url.endsWith('/2.m3u8')) return m3u('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ncard.ts\n#EXT-X-ENDLIST\n');
    if (req.url.endsWith('/3.m3u8')) return m3u('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:9\n#EXTINF:6.0,\nb.ts\n');
    if (req.url.endsWith('/7.ts')) { res.writeHead(460); return res.end(); }   // the account's connections are all in use (one provider's answer)
    res.writeHead(404); res.end();
  });
  return { srv, seen };
}

test('hls.inspect: versions from a master playlist, a finished one is a placeholder', async (t) => {
  const { srv } = provider(); await new Promise((r) => srv.listen(0, r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}/live/u/p`;
  const a = await hls.inspect(`${base}/1.m3u8`);
  assert.deepEqual([a.height, a.fps, a.kbps, a.video, a.complete], [1080, 60, 8000, 'h264', false]);
  assert.equal((await hls.inspect(`${base}/2.m3u8`)).complete, true);
  assert.equal((await hls.inspect(`${base}/3.m3u8`)).height, 0);
});

test('chanquality: a placeholder card is not kept as the channel\'s quality', () => {
  cq.record(9001, { height: 1080, fps: 30, kbps: 194, video: 'h264' }, 'check');
  assert.equal(cq.get(9001), null);
  cq.record(9002, { height: 1080, fps: 60, kbps: 9000, video: 'h264' }, 'check');
  assert.equal(cq.get(9002).height, 1080); assert.ok(cq.get(9002).at);
});

test('sweep: idle only, playlist first, placeholders noted, the stream sampled when the playlist says nothing', async (t) => {
  const { srv, seen } = provider(); await new Promise((r) => srv.listen(0, r)); t.after(() => srv.close());
  const real = xtream.clientFor;
  const base = `http://127.0.0.1:${srv.address().port}`;
  xtream.clientFor = () => ({ liveUrl: (id, ext) => `${base}/live/u/p/${id}.${ext === 'm3u8' ? 'm3u8' : 'ts'}` });
  t.after(() => { xtream.clientFor = real; sweep._reset(); });
  const cfg = { xtreamUrl: base, xtreamUser: 'u', xtreamPass: 'p', liveFormat: 'auto' };
  let busy = true;
  const o = { cfg: () => cfg, busy: () => busy, wanted: async () => [1, 2, 3] };
  sweep._reset();   // (as if started long ago: no wait)
  await sweep._step(o);
  assert.equal(seen.length, 0, 'not while the app uses the provider');
  busy = false;
  for (let i = 0; i < 3; i++) await sweep._step(o);
  assert.equal(cq.get(1).height, 1080); assert.equal(cq.get(1).how, 'playlist');
  assert.ok(sweep.placeholder(2), 'channel 2 is a placeholder');
  assert.ok(seen.some((u) => u.endsWith('/3.ts')), 'channel 3: sampled (its playlist says nothing)');
  assert.ok(!seen.some((u) => u.endsWith('/1.ts')), 'channel 1: no video fetched');
});

test('check: a placeholder is told from its playlist alone, no video fetched; the sweep steps aside for a game card', async (t) => {
  const { srv, seen } = provider(); await new Promise((r) => srv.listen(0, r)); t.after(() => srv.close());
  const real = xtream.clientFor;
  const base = `http://127.0.0.1:${srv.address().port}`;
  xtream.clientFor = () => ({ liveUrl: (id, ext) => `${base}/live/u/p/${id}.${ext === 'm3u8' ? 'm3u8' : 'ts'}` });
  t.after(() => { xtream.clientFor = real; sweep._reset(); });
  const cfg = { xtreamUrl: base, xtreamUser: 'u', xtreamPass: 'p', liveFormat: 'auto' };
  sweep._reset();
  const t0 = Date.now();
  const r = await sweep.check(cfg, 2);
  assert.equal(r.how, 'placeholder');
  assert.ok(Date.now() - t0 < 1500, 'quick');
  assert.ok(!seen.some((u) => u.endsWith('/2.ts')), 'no stream fetched for it');
  assert.ok(sweep.placeholderAt(2) > 0);
  // nothing running: yieldNow returns at once
  await sweep.yieldNow();
  // a stopped check says so, and is not counted as "nothing there"
  const ac = new AbortController(); ac.abort();
  assert.equal((await sweep.check(cfg, 3, { signal: ac.signal })).how, 'stopped');
});

test('sweep: leaves a provider alone while someone else watches on it (the phone app), and backs off when it refuses (460)', async (t) => {
  const { srv, seen } = provider(); await new Promise((r) => srv.listen(0, r)); t.after(() => srv.close());
  const real = xtream.clientFor;
  const base = `http://127.0.0.1:${srv.address().port}`;
  xtream.clientFor = () => ({ liveUrl: (id, ext) => `${base}/live/u/p/${id}.${ext === 'm3u8' ? 'm3u8' : 'ts'}` });
  t.after(() => { xtream.clientFor = real; sweep._reset(); });
  const cfg = { xtreamUrl: base, xtreamUser: 'u', xtreamPass: 'p', liveFormat: 'ts' };
  let others = 1;
  const o = { cfg: () => cfg, busy: () => false, wanted: async () => [3, 7], othersOn: async () => others };
  sweep._reset();
  await sweep._step(o);
  assert.equal(seen.length, 0, 'someone is watching on this account: nothing opened');
  assert.ok(sweep._yieldUntil.get(0) > Date.now());
  // nobody else on it: checked; a refusal (460) puts the provider aside too
  others = 0; sweep._yieldUntil.clear();
  await sweep._step(o);   // channel 3
  await sweep._step(o);   // channel 7: 460
  assert.ok(seen.some((u) => u.endsWith('/7.ts')));
  assert.ok(sweep._yieldUntil.get(0) > Date.now(), 'refused: left alone for a while');
  const before = seen.length;
  await sweep._step(o);
  assert.equal(seen.length, before, 'and not asked again straight away');
});

test('sweep: never checks an account that allows one connection (it would lock the phone out)', async (t) => {
  const { srv, seen } = provider(); await new Promise((r) => srv.listen(0, r)); t.after(() => srv.close());
  const real = xtream.clientFor;
  const base = `http://127.0.0.1:${srv.address().port}`;
  xtream.clientFor = () => ({ liveUrl: (id, ext) => `${base}/live/u/p/${id}.${ext === 'm3u8' ? 'm3u8' : 'ts'}` });
  t.after(() => { xtream.clientFor = real; sweep._reset(); });
  const cfg = { xtreamUrl: base, xtreamUser: 'u', xtreamPass: 'p', liveFormat: 'auto' };
  let max = 1;
  const o = { cfg: () => cfg, busy: () => false, wanted: async () => [1, 3], othersOn: async () => 0, maxOn: async () => max };
  sweep._reset();
  for (let i = 0; i < 3; i++) await sweep._step(o);
  assert.equal(seen.length, 0, 'one connection: nothing opened');
  max = 2; sweep._reset();
  await sweep._step(o);
  assert.ok(seen.length > 0, 'two connections: checked');
});

test('sweep: works out its list at most every 10 minutes, and not at all with only one-connection accounts', async (t) => {
  const real = xtream.clientFor; xtream.clientFor = () => ({ liveUrl: () => 'http://127.0.0.1:1/x' });
  t.after(() => { xtream.clientFor = real; sweep._reset(); });
  let lists = 0, max = 1;
  const o = { cfg: () => ({ xtreamUrl: 'http://a', xtreamUser: 'u', xtreamPass: 'p' }), busy: () => false, wanted: async () => { lists++; return []; }, maxOn: async () => max, othersOn: async () => 0 };
  sweep._reset();
  for (let i = 0; i < 10; i++) await sweep._step(o);
  assert.equal(lists, 0);
  max = 2; sweep._reset();
  for (let i = 0; i < 10; i++) await sweep._step(o);
  assert.equal(lists, 1, 'an empty list isn\'t a reason to work it out again');
});
