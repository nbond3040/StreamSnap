'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ssdirect-'));
const xtream = require('../src/lib/xtream');
const providers = require('../src/lib/providers');
const livedirect = require('../src/lib/livedirect');
const health = require('../src/lib/health');

// A provider like the real ones: the channel's address redirects to a token address with the login in it; 1 is a master playlist,
// 2 a live media playlist, 3 a "coming up" card, 4 refused (every connection in use), 5 not HLS
function provider() {
  let active = 0;
  const srv = http.createServer((req, res) => {
    const u = req.url;
    const m3u = (t) => { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end(t); };
    if (/\/live\/alice\/s3cret\/(\d)\.m3u8$/.test(u)) { const id = u.match(/(\d)\.m3u8$/)[1]; res.writeHead(302, { location: `/hls/alice/s3cret/tok9/${id}/index.m3u8` }); return res.end(); }
    if (u.endsWith('/1/index.m3u8')) return m3u('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhd/chunks.m3u8\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/en.m3u8"\n');
    if (u.endsWith('/1/hd/chunks.m3u8') || u.endsWith('/2/index.m3u8')) return m3u('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k?user=alice"\n#EXTINF:6.0,\nseg7.ts\n#EXTINF:6.0,\n/abs/seg8.ts?token=xyz\n');
    if (u.endsWith('/3/index.m3u8')) return m3u('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ncard.ts\n#EXT-X-ENDLIST\n');
    if (u.endsWith('/4/index.m3u8')) { res.writeHead(460); return res.end('in use'); }
    if (u.endsWith('/5/index.m3u8')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>'); }
    if (u.endsWith('seg7.ts') || u.includes('/abs/seg8.ts')) { res.writeHead(200, { 'content-type': 'video/mp2t' }); return res.end(Buffer.alloc(188 * 100, 0x47)); }
    if (u.startsWith('/player_api.php')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ user_info: { auth: 1, status: 'Active', active_cons: String(active), max_connections: '1' } })); }
    res.writeHead(404); res.end();
  });
  return { srv, setActive: (n) => { active = n; } };
}

// the app's routes for these, as src/server.js has them
function app(cfg) {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let m;
    if ((m = /^\/api\/live\/direct\/ch\/(\d+)\.m3u8$/.exec(u.pathname))) return livedirect.channel(res, cfg, Number(m[1]), u.searchParams.get('sid'));
    if ((m = /^\/api\/live\/direct\/s\/([\w-]{6,40})\/(\d+)\.(m3u8|ts)$/.exec(u.pathname))) return livedirect.piece(res, m[1], Number(m[2]));
    res.writeHead(404); res.end();
  });
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

test('simple mode: playlists pass through with every address pointing at the app, and never a login', async (t) => {
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  const master = await (await fetch(`${local}/api/live/direct/ch/1.m3u8?sid=tune0001`)).text();
  assert.match(master, /^#EXTM3U/);
  assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n\/api\/live\/direct\/s\/tune0001\/\d+\.m3u8/);
  assert.match(master, /URI="\/api\/live\/direct\/s\/tune0001\/\d+\.m3u8"/, 'an audio rendition is a playlist too');
  assert.doesNotMatch(master, /alice|s3cret|tok9|127\.0\.0\.1/);
  const variant = master.split('\n')[2];
  const media = await (await fetch(local + variant)).text();
  assert.match(media, /#EXT-X-MEDIA-SEQUENCE:7/);
  assert.match(media, /#EXT-X-KEY:METHOD=AES-128,URI="\/api\/live\/direct\/s\/tune0001\/\d+\.ts"/);
  assert.doesNotMatch(media, /alice|s3cret|tok9|token=xyz|keys\.example/);
  const segs = media.split('\n').filter((l) => l.startsWith('/api/'));
  assert.equal(segs.length, 2);
  for (const s of segs) {
    const r = await fetch(local + s);
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'video/mp2t');
    assert.equal((await r.arrayBuffer()).byteLength, 188 * 100);
  }
  // the same address keeps the same id across refreshes (a live playlist is read every few seconds)
  assert.equal((await (await fetch(local + variant)).text()), media);
  // it holds the provider's connection and counts as a live stream while it plays
  assert.equal(providers.holding(0), 1);
  assert.ok(health.active() > 0);
  const s = livedirect._sessions.get('tune0001');
  assert.equal(s.segs, 2);
  livedirect.stop('tune0001');
  assert.equal(providers.holding(0), 0, 'stopped: the connection is let go');
  assert.equal((await fetch(local + segs[0])).status, 410);
});

test('simple mode: a media playlist is refreshed from where the provider redirected it', async (t) => {
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  const one = await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tune0002`)).text();
  assert.match(one, /#EXTINF:6.0,\n\/api\/live\/direct\/s\/tune0002\/\d+\.ts/);
  assert.match(livedirect._sessions.get('tune0002').media, /\/hls\/alice\/s3cret\/tok9\/2\/index\.m3u8$/);
  assert.equal(await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tune0002`)).text(), one);
});

test('simple mode: a "coming up" card, a refusal and a page that isn\'t HLS each say so, and why() explains', async (t) => {
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  const card = await fetch(`${local}/api/live/direct/ch/3.m3u8?sid=tune0003`);
  assert.equal(card.status, 409);
  assert.equal((await card.json()).placeholder, true);
  assert.match((await livedirect.why(cfg, 3)).reason, /isn’t on yet/);
  p.setActive(1); providers._inUse.clear();
  const refused = await fetch(`${local}/api/live/direct/ch/4.m3u8?sid=tune0004`);
  assert.equal(refused.status, 460);
  livedirect.stop('tune0004');
  const w = await livedirect.why(cfg, 4);
  assert.equal(w.kind, 'refused'); assert.equal(w.active, 1); assert.equal(w.max, 1);
  assert.match(w.reason, /1 of 1 connection in use/);
  // the connection frees up: why() reads it fresh (the window polls it while it waits)
  p.setActive(0);
  assert.equal((await livedirect.why(cfg, 4)).active, 0);
  const html = await fetch(`${local}/api/live/direct/ch/5.m3u8?sid=tune0005`);
  assert.equal(html.status, 415);
  assert.equal((await html.json()).notHls, true);
});

test('simple mode: one tune at a time, and a tune nobody reads any more ends by itself', async (t) => {
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tuneA001`)).text();
  await (await fetch(`${local}/api/live/direct/ch/1.m3u8?sid=tuneB001`)).text();
  assert.deepEqual([...livedirect._sessions.keys()], ['tuneB001']);
  assert.equal(providers.holding(0), 1);
});

test('simple mode: the rewrite leaves tags alone and resolves relative and absolute addresses', () => {
  const s = { sid: 'abcdef12', urls: new Map(), byUrl: new Map(), n: 0 };
  const out = livedirect.rewrite('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5,\na/b.ts\nhttp://cdn.example/x.ts\n', 'http://prov.example/live/u/p/9/index.m3u8', s);
  assert.equal(out, '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5,\n/api/live/direct/s/abcdef12/1.ts\n/api/live/direct/s/abcdef12/2.ts\n');
  assert.equal(s.urls.get(1).url, 'http://prov.example/live/u/p/9/a/b.ts');
  assert.equal(s.urls.get(2).url, 'http://cdn.example/x.ts');
});

test('cold failover: the other provider first, never a copy known to differ, a placeholder or one just refused', () => {
  const livesession = require('../src/lib/livesession');
  const cfg = { xtreamUrl: 'http://a.example', xtreamUser: 'u', xtreamPass: 'p', xtream2Url: 'http://b.example', xtream2User: 'u', xtream2Pass: 'p' };
  const B = providers.OFFSET;
  // ESPN on provider 1 (10) died: its other copies are 11 (provider 1) and B+20, B+21 (provider 2)
  assert.deepEqual(livedirect.backup(cfg, { id: 10, alts: [11, B + 20, B + 21] }), { id: B + 20 }, 'the other provider first');
  livesession._pairs.set(`10|${B + 20}`, { same: false, at: Date.now() });   // full mode found B+20 to be another broadcast
  assert.deepEqual(livedirect.backup(cfg, { id: 10, alts: [11, B + 20, B + 21] }), { id: B + 21 });
  livedirect._lastAnswer.set(B + 21, { status: 460, at: Date.now() });     // provider 2 just refused it
  assert.deepEqual(livedirect.backup(cfg, { id: 10, alts: [11, B + 20, B + 21] }), { id: 11 }, 'then the same provider');
  assert.equal(livedirect.backup(cfg, { id: 10, alts: [] }).id, null);
  // a backup that died goes back to the copy the viewer chose
  assert.deepEqual(livedirect.backup(cfg, { id: B + 30, origin: 10, alts: [10] }), { id: 10 });
  livesession._pairs.clear(); livedirect._lastAnswer.clear();
});

test('simple mode: a segment cut off half-way fails (never passed on as whole), and counts towards failover', async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) { res.writeHead(200); return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n/len.ts\n#EXTINF:6,\n/chunk.ts\n'); }
    res.writeHead(200, { 'content-type': 'video/mp2t', ...(req.url.includes('len') ? { 'content-length': 100000 } : {}) });
    res.write(Buffer.alloc(30000)); setTimeout(() => res.destroy(), 30);
  });
  const base = await listen(srv); t.after(() => srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  const segs = (await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tunecut1`)).text()).split('\n').filter((l) => l.startsWith('/api/'));
  for (const s of segs) await assert.rejects(fetch(local + s).then((r) => r.arrayBuffer()), 'the player must see it fail');
  assert.equal(livedirect.state('tunecut1').failStreak, 2);
});

test('simple mode: the next channel ends the last one\'s downloads at once, and a late request can\'t bring it back', async (t) => {
  let open = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) { res.writeHead(200); return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n/slow.ts\n'); }
    open++; res.writeHead(200); const i = setInterval(() => res.write(Buffer.alloc(1000)), 20); res.on('close', () => { open--; clearInterval(i); });
  });
  const base = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  const seg = (await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tunezap1`)).text()).split('\n').find((l) => l.startsWith('/api/'));
  const old = fetch(local + seg).then(async (r) => (r.status === 410 ? 'ended' : r.arrayBuffer())).catch(() => 'ended');   // (refused, or broken off)
  while (!open) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([...livedirect.activeProviders()], [0], 'a recording that starts sees this provider in use');
  await (await fetch(`${local}/api/live/direct/ch/3.m3u8?sid=tunezap2`)).text();
  assert.equal(await old, 'ended');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(open, 0, 'the provider\'s connection was let go');
  assert.equal((await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tunezap1`)).status, 410);
  assert.deepEqual([...livedirect._sessions.keys()], ['tunezap2']);
});

test('simple mode: a channel with an error of its own isn\'t taken for a full account; a refusal can ask for the other provider only', async (t) => {
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret', xtream2Url: base, xtream2User: 'bob', xtream2Pass: 'x' };
  p.setActive(1);   // (this tune's own last connection, still counted)
  livedirect._lastAnswer.set(6, { status: 502, at: Date.now() });
  assert.equal((await livedirect.why(cfg, 6)).kind, 'stopped', 'straight to the next copy, not 90 s of waiting');
  livedirect._lastAnswer.set(6, { status: 460, at: Date.now() });
  assert.equal((await livedirect.why(cfg, 6)).kind, 'refused');
  assert.equal(livedirect.backup(cfg, { id: 6, alts: [7], other: true }).id, null);
  assert.equal(livedirect.backup(cfg, { id: 6, alts: [7, providers.OFFSET + 6], other: true }).id, providers.OFFSET + 6);
  assert.equal((await livedirect.reachable(cfg, 6)).reachable, true);
  livedirect._lastAnswer.clear();
});

test('starting a channel: the better copy first, whichever provider it is on, and a copy that just failed last', () => {
  const chanquality = require('../src/lib/chanquality'), livehistory = require('../src/lib/livehistory');
  const cfg = { xtreamUrl: 'http://a.example', xtreamUser: 'u', xtreamPass: 'p', xtream2Url: 'http://b.example', xtream2User: 'u', xtream2Pass: 'p' };
  const A = 9101, B = 1000009101;
  livehistory._reset();
  chanquality.record(A, { height: 720, fps: 60, video: 'h264' }, 'watched');
  chanquality.record(B, { height: 1080, fps: 60, video: 'h264' }, 'watched');
  let r = livedirect.rank(cfg, [A, B]);
  assert.deepEqual(r.map((c) => c.id), [B, A], 'provider 2 has the better picture of this one');
  assert.deepEqual([r[0].provider, r[0].height, r[0].fps], [1, 1080, 60]);
  chanquality.record(A, { height: 1080, fps: 60, video: 'h264' }, 'watched');
  chanquality.record(B, { height: 720, fps: 30, video: 'h264' }, 'watched');
  assert.deepEqual(livedirect.rank(cfg, [B, A]).map((c) => c.id), [A, B], 'and provider 1 of that one');
  livedirect._lastAnswer.set(A, { status: 460, at: Date.now() });
  assert.deepEqual(livedirect.rank(cfg, [A, B]).map((c) => c.id), [B, A], 'refused a moment ago: last');
  livedirect._lastAnswer.set(A, { status: 460, at: Date.now() - 200000 });
  assert.deepEqual(livedirect.rank(cfg, [A, B]).map((c) => c.id), [A, B], 'and forgiven after three minutes');
  assert.deepEqual(livedirect.rank({ ...cfg, xtream2Url: '' }, [A, B]).map((c) => c.id), [A], 'a provider that is gone is left out');
});

test('a channel being watched is measured by watching it', async (t) => {
  const chanquality = require('../src/lib/chanquality');
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: base, xtreamUser: 'alice', xtreamPass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  await (await fetch(`${local}/api/live/direct/ch/2.m3u8?sid=tuneseen`)).text();
  livedirect.seen(2, { height: 1080, fps: 59.6 });
  assert.deepEqual([chanquality.get(2).height, chanquality.get(2).fps, chanquality.get(2).how], [1080, 60, 'watched']);
  livedirect.seen(77, { height: 1080, fps: 60 });
  assert.equal(chanquality.get(77), null, 'not one that isn’t playing');
  livedirect.seen(2, { height: 5, fps: 60 });
  assert.equal(chanquality.get(2).height, 1080, 'nor a size that can’t be');
});

test('the provider moved away from is only blamed once the other one plays', async (t) => {
  const livehistory = require('../src/lib/livehistory');
  const p = provider(); const base = await listen(p.srv); t.after(() => p.srv.close());
  const cfg = { xtreamUrl: 'http://127.0.0.1:1', xtreamUser: 'x', xtreamPass: 'y', xtream2Url: base, xtream2User: 'alice', xtream2Pass: 's3cret' };
  const a = app(cfg); const local = await listen(a); t.after(() => { livedirect.closeAll('test'); a.close(); });
  livehistory._reset();
  const before = livehistory.reliability(0).incidents;
  assert.deepEqual(livedirect.backup(cfg, { id: 2, alts: [1000000002], why: 'frozen' }), { id: 1000000002 });
  assert.equal(livehistory.reliability(0).incidents, before, 'the internet could be what failed');
  const media = await (await fetch(`${local}/api/live/direct/ch/1000000002.m3u8?sid=tuneblame`)).text();
  await (await fetch(local + media.split('\n').find((l) => l.startsWith('/api/')))).arrayBuffer();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(livehistory.reliability(0).incidents > before, 'the other provider plays, so it was this one');
});
