'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLog, scrub, findings, buildReport } = require('../mobile/diaglog');
const { diagnoseLive, liveProblem, settings } = require('../mobile/catalog');

test('phone diagnostics never keep a login or an address', () => {
  const log = createLog({ now: () => 1000 });
  const e = log.log('live.fail', { reason: 'Player error: Unable to connect to http://tv.example:8080/live/alice/s3cret/12.m3u8 (refused)',
    url: 'http://x', pass: 'p', user: 'u', nested: { password: 'p', ok: 1 } });
  assert.equal(e.url, undefined); assert.equal(e.pass, undefined); assert.equal(e.user, undefined); assert.equal(e.nested.password, undefined);
  assert.doesNotMatch(JSON.stringify(e), /alice|s3cret|tv\.example/);
  assert.equal(e.nested.ok, 1);
  assert.equal(scrub('see /live/bob/pw/1.ts'), 'see /live/<login>/1.ts');
});

test('phone diagnostics keep the last events across restarts', () => {
  let t = 0;
  const log = createLog({ now: () => ++t, max: 5 });
  for (let i = 0; i < 4; i++) log.log('a', { i });
  log.restore([{ t: -2, type: 'old', i: 'x' }, { t: -1, type: 'old', i: 'y' }]);
  assert.deepEqual(log.events().map((e) => e.i), ['y', 0, 1, 2, 3]);
  log.log('b', { i: 4 });
  assert.equal(log.events().length, 5);
  assert.equal(log.events()[0].i, 0);
});

test('phone diagnostics findings: open rate, formats, failures, provider checks', () => {
  const ev = [
    { type: 'app.start' },
    { type: 'live.tune', tune: 'a', fmt: 'HLS' }, { type: 'live.fail', tune: 'a', reason: 'Player error: Source error', error: 'Source error 403', playedS: 0 },
    { type: 'live.probe', kind: 'refused', status: 460, active: 1, max: 1, segment: undefined },
    { type: 'live.tune', tune: 'b', fmt: 'TS' }, { type: 'live.playing', tune: 'b', ms: 2400 },
    { type: 'live.rebuffer', tune: 'b', ms: 6000 }, { type: 'live.fail', tune: 'b', reason: 'Buffering for 18 seconds', playedS: 95 },
    { type: 'live.probe', kind: 'live', segment: { ok: true, kbps: 5200 } },
    { type: 'live.cooldown' }, { type: 'live.freed', waitedMs: 21000 }, { type: 'live.cooldown' }, { type: 'live.problem', waitedMs: 90000 },
  ];
  const f = findings(ev).join('\n');
  assert.match(f, /2 attempt\(s\) to open a channel, 1 showed a picture \(50%\)/);
  assert.match(f, /HLS 0\/1, TS 1\/1/);
  assert.match(f, /came after the picture had started/);
  assert.match(f, /refused 460/);
  assert.match(f, /connections were all in use at 1 check/);
  assert.match(f, /ok ~5\.2 Mbit\/s/);
  assert.match(f, /Buffering while playing: 1 time/);
  assert.match(f, /Waited for a free connection 2 time\(s\): freed 1 time\(s\) after 21 s \(median\), still in use after 90 s 1 time/);
  const r = buildReport({ events: ev, app: { version: '0.5.4' }, device: {}, settings: { buffer: 'stable', pass: 'x' }, now: 0 });
  assert.equal(r.kind, 'streamsnap-phone-diagnostics');
  assert.equal(r.settings.pass, undefined);
  assert.ok(r.summary.findings.length >= 5);
});

test('phone provider check: a live playlist, a "coming up" card, a refusal, and the account', async (t) => {
  const cfg = settings({ base: 'tv.example', user: 'u', pass: 'p' });
  const answers = {
    '1.m3u8': () => new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhd/index.m3u8\n'),
    'hd/index.m3u8': () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\na.ts\n#EXTINF:6.0,\nb.ts\n'),
    '2.m3u8': () => new Response('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\ncard.ts\n#EXT-X-ENDLIST\n'),
    '3.m3u8': () => new Response('no', { status: 460 }),
    'player_api.php': () => Response.json({ user_info: { auth: 1, active_cons: '1', max_connections: '1', status: 'Active' } }),
  };
  t.mock.method(global, 'fetch', async (url) => {
    const key = Object.keys(answers).find((k) => String(url).split('?')[0].endsWith(k));
    return key ? answers[key]() : new Response('', { status: 404 });
  });
  const live = await diagnoseLive(cfg, 1);
  assert.equal(live.kind, 'live');
  assert.equal(live.target, 6); assert.equal(live.segments, 2); assert.equal(live.window, 12);
  assert.deepEqual(live.variants, [{ bw: 5000000, res: '1920x1080' }]);
  assert.equal(live.hops.length, 2);
  assert.equal(live.max, 1); assert.equal(live.active, 1);
  assert.doesNotMatch(JSON.stringify(live), /tv\.example|\/live\/u\/p/);
  assert.equal((await diagnoseLive(cfg, 2)).kind, 'placeholder');
  const refused = await diagnoseLive(cfg, 3);
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.status, 460);
  assert.match(liveProblem(refused).text, /1 of 1 connection in use/);
  assert.match(liveProblem({ kind: 'live', segment: { ok: false, status: 403 } }).text, /isn’t coming through \(it answered 403\)/);
});
