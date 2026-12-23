'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http'), os = require('os'), fs = require('fs'), path = require('path');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'sscopies-'));
process.env.STREAMSNAP_LIVE_DEADLINE = '1500';
const providers = require('../src/lib/providers');
const livecopies = require('../src/lib/livecopies');
const livesession = require('../src/lib/livesession');
const livehistory = require('../src/lib/livehistory');
const chanquality = require('../src/lib/chanquality');
const hlsState = require('../src/lib/live')._hlsState;
const B = providers.OFFSET;
const blamed = (p) => livehistory.reliability(p).incidents;

/** A provider whose channels do what `ways` says: channel id -> 'live' | 'busy' (460) | 'card' | 'gone' (404) | 'mute'. */
async function provider(t, ways, account = {}) {
  const asked = [], timers = new Set();
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/player_api.php')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ user_info: { auth: 1, status: 'Active', active_cons: String(account.active || 0), max_connections: String(account.max || 1) } })); }
    const m = /\/live\/u\/p\/(\d+)\.(m3u8|ts)$/.exec(req.url);
    if (!m) { res.writeHead(200); return res.end(Buffer.alloc(188 * 50, 0x47)); }   // (a segment)
    const way = ways[m[1]] || 'gone'; asked.push(`${m[1]}.${m[2]}`);
    if (way === 'busy') { res.writeHead(460); return res.end(); }
    if (way === 'gone') { res.writeHead(404); return res.end(); }
    if (way === 'mute') { if (m[2] === 'm3u8') { res.writeHead(404); return res.end(); } res.writeHead(200); return res.write(''); }
    if (m[2] === 'ts') { res.writeHead(200); const i = setInterval(() => res.write(Buffer.alloc(1880, 0x47)), 50); timers.add(i); return res.on('close', () => clearInterval(i)); }
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${way === 'card' ? 0 : 5}\n#EXTINF:2,\n/s1.ts\n#EXTINF:2,\n/s2.ts\n${way === 'card' ? '#EXT-X-ENDLIST\n' : ''}`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { for (const i of timers) clearInterval(i); srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}`, asked, account };
}
const DEAD = 'http://127.0.0.1:9';
const two = (a, b) => ({ xtreamUrl: a, xtreamUser: 'u', xtreamPass: 'p', xtreamName: 'Alpha', xtream2Url: b, xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Beta', liveBackup: 'off' });
/** A tune of channel `id`, as far as its connection goes (no converter). */
function tune(t, cfg, id, alts) {
  const s = new livesession.Session(`test${Math.random().toString(36).slice(2)}`, cfg, id, { alts });
  t.after(() => s.close());
  s.active = new livesession.Source(cfg, id);
  return s;
}
test.beforeEach(() => { livecopies._answers.clear(); livesession._pairs.clear(); livesession._livedAt.clear(); providers._limits.clear(); providers._inUse.clear(); livehistory._reset(); hlsState.bad.clear(); hlsState.failedChannels = 0; });

test('starting a channel: the better copy first, whichever provider it is on, and a copy that just failed last', () => {
  const cfg = two('http://a.example', 'http://b.example'), a = 9101, b = B + 9101;
  chanquality.record(a, { height: 720, fps: 60, video: 'h264' }, 'watched');
  chanquality.record(b, { height: 1080, fps: 60, video: 'h264' }, 'watched');
  const r = livecopies.rank(cfg, [a, b]);
  assert.deepEqual(r.map((c) => c.id), [b, a], 'provider 2 has the better picture of this one');
  assert.deepEqual([r[0].provider, r[0].height, r[0].fps], [1, 1080, 60]);
  chanquality.record(a, { height: 1080, fps: 60, video: 'h264' }, 'watched');
  chanquality.record(b, { height: 720, fps: 30, video: 'h264' }, 'watched');
  assert.deepEqual(livecopies.rank(cfg, [b, a]).map((c) => c.id), [a, b], 'and provider 1 of that one');
  livecopies.note(a, { kind: 'refused', status: 460 });
  assert.deepEqual(livecopies.rank(cfg, [a, b]).map((c) => c.id), [b, a], 'refused a moment ago: last');
  livecopies._answers.get(a).at -= 200000;
  assert.deepEqual(livecopies.rank(cfg, [a, b]).map((c) => c.id), [a, b], 'and forgiven after three minutes');
  assert.deepEqual(livecopies.rank({ ...cfg, xtream2Url: '' }, [a, b]).map((c) => c.id), [a], 'a provider that is gone is left out');
});

test('a channel that can’t be had gives way to the next copy at once: refused, gone, a card, no answer', async (t) => {
  const pa = await provider(t, { 1: 'busy', 2: 'gone', 3: 'card' }), pb = await provider(t, { 1: 'live', 2: 'live', 3: 'live' });
  const cfg = two(pa.url, pb.url);
  for (const id of [1, 2, 3]) {
    const s = tune(t, cfg, id, [B + id]), t0 = Date.now();
    assert.equal(await s.connect(), true);
    assert.equal(s.active.id, B + id); assert.ok(Date.now() - t0 < 4000);
    assert.equal(s.switchNote, null, 'nothing was lost: nothing is said');
    s.close();
  }
  const s = tune(t, two(DEAD, pb.url), 1, [B + 1]);
  const was = blamed(0);
  assert.equal(await s.connect(), true); assert.equal(s.active.id, B + 1);
  assert.equal(blamed(0), was + 1, 'the other provider plays, so it was this one and not the internet');
});

test('no copy can be had: each is asked, and the reason that can clear up by itself is the one told', async (t) => {
  const pa = await provider(t, { 1: 'gone' }, { active: 1, max: 1 }), pb = await provider(t, { 1: 'busy' }, { active: 1, max: 1 });
  let s = tune(t, two(pa.url, pb.url), 1, [B + 1]);
  assert.equal(await s.connect(), false);
  assert.deepEqual([s.error.kind, s.error.id], ['refused', B + 1]);
  const cfg = two(pa.url, pb.url);
  assert.deepEqual(await livecopies.connections(cfg, B + 1), { active: 1, max: 1, free: false });
  pb.account.active = 0;
  assert.equal((await livecopies.connections(cfg, B + 1)).free, true);
  assert.equal(livecopies.failing(B + 1), null, 'free again: not passed over any more');
  const was = blamed(0);
  s = tune(t, two(DEAD, DEAD), 1, [B + 1, 2]);
  assert.equal(await s.connect(), false);
  assert.equal(s.error.kind, 'network');
  assert.deepEqual(s.error.down.sort(), [1, B + 1].sort(), 'one copy on each provider that doesn’t answer');
  assert.equal(blamed(0), was, 'the internet could be what failed');
  assert.equal(await livecopies.reachable(two(DEAD, pb.url), 1), false);
  assert.equal(await livecopies.reachable(two(DEAD, pb.url), B + 1), true);
  // an outage says nothing about a channel's HLS
  assert.ok(!hlsState.bad.has('1'));
});

test('which copy is next: one that carries the same broadcast, then the other provider’s; a different broadcast last', async (t) => {
  const cfg = two('http://a.example', 'http://b.example');
  for (const p of [0, 1]) providers._limits.set(p, { max: 1, at: Date.now() });
  const s = tune(t, cfg, 10, [11, B + 20, B + 21]);
  const next = () => s.nextCopies(s.active, new Map([[10, {}]]));
  assert.deepEqual(await next(), [B + 20, B + 21, 11]);
  s.lineUp(B + 21, 10, true); s.lineUp(B + 20, 10, false);
  assert.deepEqual(await next(), [B + 21, 11, B + 20]);
  livecopies.note(B + 21, { kind: 'stopped' });
  assert.deepEqual(await next(), [B + 21, 11, B + 20], 'the right broadcast is asked again before one that may be another');
  s.lineUp(11, 10, true);
  assert.deepEqual(await next(), [11, B + 21, B + 20], 'of two that carry it, one that just failed after one that didn’t');
  const release = providers.hold(1); t.after(release);
  assert.deepEqual(await next(), [11], 'a provider whose connection is taken isn’t asked');
});

test('a stream the provider closes is asked for again while there is picture in hand, then left for another copy', async (t) => {
  const pa = await provider(t, { 1: 'card' }), pb = await provider(t, { 1: 'live' });
  const s = tune(t, two(pa.url, pb.url), 1, [B + 1]);
  livesession._livedAt.set(1, Date.now());
  assert.equal(await s.connect(20), false); assert.equal(s.error.kind, 'closed'); assert.equal(s.active.id, 1);
  s.lastPipe = { firstAt: Date.now(), src: s.active };
  assert.equal(await s.connect(6), true); assert.equal(s.active.id, B + 1);
  assert.deepEqual([s.switchNote.reason, s.switchNote.from, s.switchNote.to], ['closed', 'Alpha', 'Beta'], 'a picture was lost: it says so');
});
