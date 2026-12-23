'use strict';
// Live TV learning from what happened: providers falling behind real time, copies passed over for a while by what went wrong, the
// backup checked against what's playing (and swapped when it carries another broadcast), provider reliability, deeper cushions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sslh-'));
const livehistory = require('../src/lib/livehistory');
const livesession = require('../src/lib/livesession');
const providers = require('../src/lib/providers');
const diag = require('../src/lib/diag');
const align = require('../src/lib/align');

const cfg = { xtreamUrl: 'http://p1.invalid', xtreamUser: 'u', xtreamPass: 'p', xtream2Url: 'http://p2.invalid', xtream2User: 'u', xtream2Pass: 'p', xtreamName: 'One', xtream2Name: 'Two' };
providers._limits.set(0, { max: 1, at: Date.now() }); providers._limits.set(1, { max: 1, at: Date.now() });
const P2 = providers.OFFSET;

function withClock(t) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  return { advance: (ms) => { now += ms; }, get now() { return now; } };
}

test('a provider falling behind real time is noticed (not a late segment, not the burst of backlog at the start)', (t) => {
  const clock = withClock(t);
  const s = new livesession.Source(cfg, 5); s.state = 'live';
  // the backlog: 30 s of segments within 2 s, then one 10 s segment every 10 s
  for (let i = 0; i < 3; i++) { s.noteMedia(10); clock.advance(700); }
  for (let i = 0; i < 6; i++) { clock.advance(10000); s.noteMedia(10); }
  assert.ok(s.lag < 1, `on time: lag ${s.lag}`);
  // one late segment (3 s), then on time again: a hiccup, not slow
  clock.advance(13000); s.noteMedia(10); clock.advance(7000); s.noteMedia(10);
  assert.equal(s.slow(), false);
  // now 10 s of broadcast every 12 s for a while: the player's cushion drains 2 s a segment
  for (let i = 0; i < 3; i++) { clock.advance(12000); s.noteMedia(10); }
  assert.ok(s.lag >= 6, `lag ${s.lag}`);
  assert.equal(s.slow(), false, 'not for long enough yet');
  for (let i = 0; i < 2; i++) { clock.advance(12000); s.noteMedia(10); }
  assert.equal(s.slow(), true, `lag ${s.lag}`);
  s.close();
});

function session(t, alts, { keep = false } = {}) {
  if (!keep) livesession._pairs.clear();   // (what earlier tests lined up stays out of this one)
  const ss = new livesession.Session('t' + Math.random(), cfg, 1, { alts });
  t.after(() => ss.close());
  clearInterval(ss.timer);   // ticks by hand
  return ss;
}
const fakeSource = (id, state = 'live') => { const s = new livesession.Source(cfg, id); s.state = state; s.lastData = s.firstData = Date.now(); s.release = () => {}; return s; };

test('a copy that let the viewer down is passed over for a while, how long depending on what happened', (t) => {
  const clock = withClock(t);
  const ss = session(t, [P2 + 1, P2 + 2]);
  ss.shun(P2 + 1, 'silent'); ss.shun(P2 + 2, 'failed'); ss.shun(3, 'placeholder'); ss.shun(4, 'recording');
  assert.equal(ss.shunned(4), false, 'moved off for a recording: nothing wrong with it');
  clock.advance(21000);
  assert.equal(ss.shunned(P2 + 1), false, 'a moment of silence: back after 20 s');
  assert.equal(ss.shunned(P2 + 2), true);
  clock.advance(160000);
  assert.equal(ss.shunned(P2 + 2), false, 'a failed connection: 3 min');
  assert.equal(ss.shunned(3), true, 'a placeholder: an hour');
});

test('the backup: copies of the same broadcast first, one carrying another broadcast is swapped for one that lines up', async (t) => {
  const ss = session(t, [P2 + 7, P2 + 8]);
  ss.active = fakeSource(1);
  assert.equal(await ss.pickStandby(), P2 + 7, 'unknown: the player\'s order');
  ss.lineUp(P2 + 7, 1, false);
  assert.equal(await ss.pickStandby(), P2 + 8, 'a copy known to carry another broadcast goes last');
  ss.lineUp(P2 + 8, 1, false);
  assert.equal(await ss.pickStandby(), P2 + 7, '...but is still better than no backup');

  // the background check: the standby (P2+7) doesn't line up, twice: it's swapped for P2+8 (not known to differ)
  livesession._pairs.clear();
  const sb = ss.standby = fakeSource(P2 + 7); sb.role = 'standby'; sb.firstData = Date.now() - 30000; sb.push(Buffer.alloc(10));
  ss.pipe = { src: ss.active, lastSentAt: Date.now(), tailBytes: () => Buffer.alloc(2_000_000), finish() {}, kill() {} };
  const results = [{ same: false }, { same: false }];
  t.mock.method(align, 'lineup', async () => results.shift() || { same: true, score: 0.9, aheadBy: 5 });
  const started = [];
  t.mock.method(ss, 'startStandby', async function () { started.push(await this.pickStandby()); });
  await ss.checkLineup();
  assert.equal(ss.sameAsActive(P2 + 7), null, 'once isn\'t enough to tell');
  ss.lines.get(P2 + 7).at -= 30000;
  await ss.checkLineup();
  assert.equal(ss.sameAsActive(P2 + 7), false);
  assert.equal(sb.closed, true, 'the different broadcast was let go');
  assert.deepEqual(started, [P2 + 8]);
  assert.equal(ss.status().standby, null);
});

test('a switch to a copy known to carry another broadcast joins by the clock at once (no seconds spent searching)', async (t) => {
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = fakeSource(P2 + 7);
  for (let i = 0; i < 5; i++) b.push(Buffer.alloc(200_000));
  ss.lineUp(P2 + 7, 1, false);
  ss.lastPipe = { src: a, epoch: a.epoch, cursor: { n: 0, off: 0 }, lastSentAt: Date.now(), tailBytes: () => Buffer.alloc(1_000_000) };
  let searched = 0;
  t.mock.method(align, 'joinPoint', async () => { searched++; return null; });
  const t0 = Date.now(), at = await ss.joinAt(b);
  assert.equal(at.how, 'clock'); assert.equal(searched, 0); assert.ok(Date.now() - t0 < 500);
});

test('provider reliability: the one with more trouble per hour watched ranks its copies a little lower', (t) => {
  livehistory._reset();
  assert.equal(livehistory.penalty(0), 0, 'nothing known yet');
  for (let i = 0; i < 3600; i++) { livehistory.watched(0, 1000); livehistory.watched(1, 1000); }
  livehistory.flush();
  for (let i = 0; i < 6; i++) livehistory.incident(1, 'silent');
  livehistory.incident(0, 'slow');
  assert.equal(livehistory.penalty(0), 0);
  assert.ok(livehistory.penalty(1) >= 8, String(livehistory.penalty(1)));
  assert.equal(livehistory.penaltyFor(P2 + 3), livehistory.penalty(1));
  const r = livehistory.reliability(1);
  assert.ok(r.hours > 0.9 && r.incidents > 5.9, JSON.stringify(r));
});

test('a channel that stalls again and again starts with a deeper cushion; it fades after a quiet week', (t) => {
  const clock = withClock(t);
  assert.equal(livehistory.cushion(42), 0);
  livehistory.stall(42); livehistory.stall(42);   // the same hiccup reported twice counts once
  clock.advance(60000); livehistory.stall(42);
  assert.equal(livehistory.cushion(42), 0);
  clock.advance(60000); livehistory.stall(42);
  assert.equal(livehistory.cushion(42), 10);
  for (let i = 0; i < 3; i++) { clock.advance(60000); livehistory.stall(42); }
  assert.equal(livehistory.cushion(42), 20);
  clock.advance(8 * 86400000);
  assert.equal(livehistory.cushion(42), 0);
  const ss = session(t, []);
  assert.equal(ss.extra, 0);
});

test('a provider falling behind: playing moves to a backup that keeps up, and the slow one stays ready behind it', async (t) => {
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  b.role = 'standby'; a.via = 'hls'; a.target = 10; ss.lineUp(P2 + 7, 1, true);
  let finished = 0;
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() { finished++; }, kill() {} };
  t.mock.method(a, 'slow', () => true); a.lag = 8;
  await ss.tick();
  assert.equal(ss.active, b); assert.equal(ss.standby, a, 'kept as the backup'); assert.equal(finished, 1);
  assert.equal(ss.switchNote.reason, 'slow');
});

test('never moved back onto a feed just left for stalling, even if its picture is better (the picture flipped between the two)', async (t) => {
  const chanquality = require('../src/lib/chanquality');
  const ss = session(t, [P2 + 7]);
  ss.lineUp(P2 + 7, 1, true);
  const hd = fakeSource(1), sd = ss.standby = fakeSource(P2 + 7);
  ss.active = hd; sd.role = 'standby'; hd.firstData = sd.firstData = Date.now() - 60000;
  ss.pipe = { src: hd, finishing: false, lastSentAt: Date.now(), tailBytes: () => Buffer.alloc(300_000), finish() {}, kill() {} };
  t.mock.method(chanquality, 'get', (id) => (id === 1 ? { height: 1080, fps: 60, kbps: 9800 } : { height: 720, fps: 30, kbps: 3500 }));
  t.mock.method(align, 'joinPoint', async () => ({ pos: 0, overlap: 2, score: 1, aheadBy: 5 }));
  assert.equal(ss.switchTo('stalls', true), true);   // the player: the 1080p one keeps stalling
  assert.equal(ss.active, sd); assert.equal(ss.standby, hd);
  ss.switchedAt -= 120000;   // even a while later
  await ss.tick();
  assert.equal(ss.active, sd, 'stays on the one that plays');
});

test('a standby that stopped receiving too is not switched to; another feed of the game rescues instead', async (t) => {
  const clock = withClock(t);
  const ss = session(t, [P2 + 7, 6, 5]);   // P2+7: the same broadcast on provider 2; 5: another slot carrying it; 6: another broadcast
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  for (const s of [a, b]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  b.role = 'standby'; ss.lineUp(P2 + 7, 1, true); ss.lineUp(5, 1, true); ss.lineUp(6, 1, false);
  let finished = 0;
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() { finished++; }, kill() {} };
  // the feed stalls at its source: the active's last segment 17 s ago, the standby's 12 s ago (and it was falling behind)
  a.lastData = Date.now() - 18000; b.lastData = Date.now() - 12000; b.lag = 6;
  assert.equal(b.healthy(), true, '"healthy" by the old measure');
  assert.equal(b.fresh(), false, 'but not receiving');
  const opened = [];
  t.mock.method(livesession.Source.prototype, 'open', async function () { opened.push(this.id); this.state = 'live'; this.lastData = Date.now(); return true; });
  await ss.tick();
  assert.equal(ss.active.id, 5, 'the other feed of the same broadcast plays (not 6, another broadcast, though it comes first)');
  assert.equal(ss.standby, b, 'the standby stays (it may come back)');
  assert.deepEqual(opened, [5]); assert.equal(finished, 1);
  assert.equal(ss.switchNote.reason, 'rescue');
  // a standby that is receiving: an ordinary switch
  const ss2 = session(t, [P2 + 7]);
  const a2 = ss2.active = fakeSource(1), b2 = ss2.standby = fakeSource(P2 + 7);
  for (const s of [a2, b2]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  ss2.pipe = { src: a2, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  ss2.lineUp(P2 + 7, 1, true);
  a2.lastData = Date.now() - 18000; b2.lastData = Date.now() - 4000;
  await ss2.tick();
  assert.equal(ss2.active, b2); assert.equal(ss2.switchNote.reason, 'silent');
});

test('a join never searches longer than the player has left buffered', async (t) => {
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = fakeSource(P2 + 7);
  for (let i = 0; i < 5; i++) b.push(Buffer.alloc(200_000));
  b.via = 'hls'; b.target = 11; b.lastSegDur = 11;
  ss.lastPipe = { src: a, epoch: a.epoch, cursor: { n: 0, off: 0 }, lastSentAt: Date.now(), tailBytes: () => Buffer.alloc(1_000_000) };
  // the new copy hasn't reached where the old one left off (it would be waited for)
  t.mock.method(align, 'joinPoint', async () => ({ pos: 0, overlap: 0, score: 0.9, aheadBy: -3 }));
  const t0 = Date.now(), at = await ss.joinAt(b, 6.5);
  assert.equal(at.how, 'clock');
  assert.ok(Date.now() - t0 < 2500, `${Date.now() - t0} ms`);
});

test('a source reconnecting drops its earlier connection first (two at once: the provider answered 509, too many)', async (t) => {
  const s = new livesession.Source(cfg, 77);
  t.after(() => s.close());
  s.open().catch(() => {});
  const first = s.ac;
  s.open().catch(() => {});
  assert.notEqual(s.ac, first);
  assert.equal(first.signal.aborted, true, 'the first connection was cut');
  assert.equal(s.state, 'connecting');
});

test('a rescue opens its new feed at once (the player reconnecting in the meantime found it unopened and opened it again)', async (t) => {
  const ss = session(t, [5]);
  const a = ss.active = fakeSource(1);
  a.via = 'hls'; a.target = 11; a.lastData = Date.now() - 18000; ss.lineUp(5, 1, true);
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  const opened = [];
  t.mock.method(livesession.Source.prototype, 'open', function () { opened.push(this.id); this.state = 'connecting'; return new Promise(() => {}); });
  await ss.tick();
  assert.equal(ss.active.id, 5);
  assert.equal(ss.active.state, 'connecting', 'already connecting when the player asks again');
  assert.deepEqual(opened, [5]);
});

test('RTX Video Super Resolution in trouble: off for the rest of the tune, the same response carries on without it', () => {
  const started = [];
  const session = { closed: false, startPipe: (...a) => started.push(a) };
  let killed = 0;
  const pipe = Object.assign(Object.create(livesession.Pipe.prototype), { session, res: { destroyed: false }, src: { key: '5' }, kill() { killed++; }, finish() {} });
  pipe.vsrGiveUp('no picture after 5 s', false, { n: 3, off: 0 }, { reason: 'silent' });
  assert.equal(session.vsrOff, 'no picture after 5 s');
  assert.equal(pipe.replaced, true); assert.equal(killed, 1);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].slice(2), [{ n: 3, off: 0 }, { reason: 'silent' }], 'from the same point, with the same note');
});

test('a quiet copy gets one more segment while the player has more than 20 s buffered; then the switch', async (t) => {
  const clock = withClock(t);
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  for (const s of [a, b]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  ss.noteBuffer(30); b.lastData = Date.now() - 3000; ss.lineUp(P2 + 7, 1, true);
  a.lastData = Date.now() - 18000;
  await ss.tick();
  assert.equal(ss.active, a, '30 s buffered at 18 s of quiet: one more segment\'s time');
  assert.ok(a.heldSince);
  clock.advance(5000); b.lastData = Date.now() - 2000;
  await ss.tick();
  assert.equal(ss.active, a, '23 s quiet, ~25 s left: still waiting');
  clock.advance(6000); b.lastData = Date.now() - 2000;   // 29 s quiet: past one more segment (17 + 11)
  await ss.tick();
  assert.equal(ss.active, b); assert.equal(ss.switchNote.reason, 'silent');
  // with 19 s left there's no waiting at all
  const ss2 = session(t, [P2 + 7]);
  const a2 = ss2.active = fakeSource(1), b2 = ss2.standby = fakeSource(P2 + 7);
  for (const s of [a2, b2]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  ss2.pipe = { src: a2, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  ss2.noteBuffer(19); b2.lastData = Date.now() - 2000; a2.lastData = Date.now() - 18000; ss2.lineUp(P2 + 7, 1, true);
  await ss2.tick();
  assert.equal(ss2.active, b2);
});

test('a held copy that comes back is logged as such, and playing carries on there', async (t) => {
  const clock = withClock(t);
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  for (const s of [a, b]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  ss.noteBuffer(30); b.lastData = Date.now(); a.lastData = Date.now() - 18000;
  await ss.tick();
  assert.ok(a.heldSince);
  clock.advance(4000); a.push(Buffer.alloc(188));   // the late segment arrives
  assert.equal(a.heldSince, 0);
  await ss.tick();
  assert.equal(ss.active, a);
});

test('back to the better copy once it has been receiving steadily for a while (never straight back)', async (t) => {
  const clock = withClock(t);
  const chanquality = require('../src/lib/chanquality');
  const ss = session(t, [P2 + 7]);
  ss.lineUp(P2 + 7, 1, true);
  const lo = ss.active = fakeSource(P2 + 7), hi = ss.standby = fakeSource(1);
  for (const s of [lo, hi]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  hi.role = 'standby';
  ss.pipe = { src: lo, finishing: false, lastSentAt: Date.now(), tailBytes: () => Buffer.alloc(300_000), finish() {}, kill() {} };
  t.mock.method(chanquality, 'get', (id) => (id === 1 ? { height: 1080, fps: 60, kbps: 9800 } : { height: 720, fps: 30, kbps: 3100 }));
  t.mock.method(align, 'joinPoint', async () => ({ pos: 0, overlap: 2, score: 1, aheadBy: 5 }));
  t.mock.method(align, 'lineup', async () => null);
  ss.leftFor.set(1, Date.now()); ss.switchedAt = Date.now();   // just left the 1080p60 copy in trouble
  const step = async (ms) => { clock.advance(ms); lo.lastData = hi.lastData = Date.now(); await ss.tick(); };
  for (let i = 0; i < 10; i++) await step(15000);              // 2.5 min: steady, but too soon after leaving it
  assert.equal(ss.active, lo);
  for (let i = 0; i < 4; i++) await step(15000);               // past 3 min, steady for 2+
  assert.equal(ss.active, hi, 'back on the better copy');
  assert.equal(ss.switchNote.reason, 'better');
});

test('the audio delay is kept per channel', () => {
  livehistory.setAudioDelay(4242, 250); livehistory.setAudioDelay(P2 + 4242, -100);
  assert.equal(livehistory.audioDelay(4242), 250); assert.equal(livehistory.audioDelay(P2 + 4242), -100); assert.equal(livehistory.audioDelay(1), 0);
  livehistory.setAudioDelay(4242, 99999); assert.equal(livehistory.audioDelay(4242), 3000, 'capped');
});

test('a switch keeps the sound in its place against the picture (and a delay the viewer set for a channel wins)', async (t) => {
  const ss = session(t, [P2 + 7, P2 + 8]);
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  b.role = 'standby';
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() {}, kill() {} };
  livehistory.setAudioDelay(1, 100);                              // the viewer's +100 ms on the copy playing
  ss.av.set(P2 + 7, { vs: 1, rel: 0.3, at: Date.now() });         // the standby carries its sound 0.3 s later against the picture
  assert.equal(ss.switchTo('silent'), true);
  assert.equal(ss.effectiveDelay(P2 + 7), -200, '100 ms - 300 ms: the sound lands where it was');
  assert.equal(ss.status().audioDelay, -200); assert.equal(ss.status().audioDelayAuto, true);
  // back again: measured the other way round, and the viewer's own delay for channel 1 is kept as it is
  assert.equal(ss.relOf(1, P2 + 7), -0.3);
  ss.switchTo('manual', true);
  assert.equal(ss.effectiveDelay(1), 100);
  // a channel the viewer set: not overridden
  livehistory.setAudioDelay(P2 + 8, 50);
  ss.av.set(P2 + 8, { vs: 1, rel: 0.5, at: Date.now() });
  ss.standby = fakeSource(P2 + 8);
  ss.switchTo('silent');
  assert.equal(ss.effectiveDelay(P2 + 8), 50);
  livehistory.setAudioDelay(1, null); assert.equal(livehistory.hasAudioDelay(1), false, 'cleared: back to automatic');
});

test('a backup not known to carry the broadcast is not moved to on its own: the copy playing is reconnected; after a minute with nothing, anything', async (t) => {
  const clock = withClock(t);
  const ss = session(t, [P2 + 7]);
  const a = ss.active = fakeSource(1), b = ss.standby = fakeSource(P2 + 7);
  for (const s of [a, b]) { s.via = 'hls'; s.target = 11; s.lastSegDur = 11; }
  b.role = 'standby';
  let finished = 0;
  ss.pipe = { src: a, finishing: false, lastSentAt: Date.now(), tailBytes: () => null, finish() { finished++; }, kill() {} };
  const logged = []; const L = diag.log; t.mock.method(diag, 'log', (type, f) => { logged.push([type, f]); return L(type, f); });
  a.lastData = Date.now() - 18000; b.lastData = Date.now() - 2000;
  await ss.tick();
  assert.equal(ss.active, a, 'not compared yet: stays (the player reconnects this one)');
  assert.equal(finished, 1);
  assert.ok(logged.some(([type]) => type === 'live.hold'));
  // the same with one known to carry another broadcast, and for the slow rule
  ss.lineUp(P2 + 7, 1, false);
  assert.equal(ss.canTake(P2 + 7), false);
  // a minute later and still nothing from the copy playing: the backup, whatever it carries
  clock.advance(livesession.DRY_MS + 1000);
  assert.equal(ss.canTake(P2 + 7), true);
  // receiving again: the rule is back
  a.state = 'live'; a.lastData = Date.now(); ss.active = a; ss.pipe.finishing = false;
  await ss.tick();
  assert.equal(ss.dryFrom, 0); assert.equal(ss.canTake(P2 + 7), false);
});

test('the same channel on the other provider (by its long name) counts as the same broadcast; a team or network name does not', (t) => {
  const providers = require('../src/lib/providers');
  const names = { 1: 'Toronto Raptors vs Golden State Warriors @ Dec 18 7:00 PM :NBA  03', [P2 + 7]: 'Toronto Raptors vs Golden State Warriors @ Dec 18 7:00 PM :NBA  03',
    [P2 + 8]: 'TOR - RAPTORS VS GSW - WARRIORS | Fri 18 Dec 18:00 EST (US) | 8K EXCLUSIVE', 2: 'NBA: TORONTO RAPTORS ᴴᴰ', [P2 + 9]: 'US| TORONTO RAPTORS' };
  t.mock.method(providers, 'nameOf', (id) => names[id] || '');
  const ss = session(t, [P2 + 7, P2 + 8, P2 + 9]);
  ss.active = fakeSource(1);
  assert.equal(ss.canTake(P2 + 7), true);
  assert.equal(ss.canTake(P2 + 8), false, 'another channel for the game: compared by sound first');
  ss.active = fakeSource(2);
  assert.equal(ss.canTake(P2 + 9), false, 'a team name can carry either feed');
});

test('what a tune found by sound is kept for the next tune of the game (a re-tune used to forget a copy was another broadcast)', (t) => {
  const ss = session(t, [P2 + 7, 5]);
  ss.lineUp(5, 1, false); ss.lineUp(P2 + 7, 1, true);
  const again = session(t, [P2 + 7, 5], { keep: true });
  again.active = fakeSource(1);
  assert.equal(again.sameAsActive(5), false);
  assert.equal(again.sameAsActive(P2 + 7), true);
  assert.equal(again.canTake(5), false); assert.equal(again.canTake(P2 + 7), true);
});

test('a channel that stalled while watched this week ranks a little lower in the game card (3 points a stall, at most 15)', (t) => {
  const clock = withClock(t);
  const nba = require('../src/lib/nba');
  const cand = (id, name) => ({ id, num: id, name, quality: '', match: 140, score: 140, why: 'Channel for this game' });
  const cq = { get: () => null, points: () => 0, label: () => '', failedRecently: () => null };
  for (let i = 0; i < 3; i++) { livehistory.stall(91); clock.advance(30000); }
  assert.equal(livehistory.stallPenalty(91), 9);
  assert.equal(livehistory.stallPenalty(92), 0);
  const r = nba.rankByQuality([cand(91, 'Raptors vs Warriors :NBA 03'), cand(92, 'Raptors vs Warriors :NBA 05')], cq);
  assert.deepEqual(r.map((c) => c.id), [92, 91]);
});

test('a provider that is slower to answer loses a few points, once it is known', () => {
  livehistory._reset();
  for (let i = 0; i < 7; i++) { livehistory.answered(0, 900); livehistory.answered(1, 2200); }
  assert.equal(livehistory.answerMs(0), null, 'not from a few answers');
  livehistory.answered(0, 900); livehistory.answered(1, 2200);
  assert.deepEqual([livehistory.answerMs(0), livehistory.answerMs(1)], [900, 2200]);
  const p0 = livehistory.penalty(0), p1 = livehistory.penalty(1);
  assert.ok(p1 >= 3, `${p0} ${p1}`);
});
