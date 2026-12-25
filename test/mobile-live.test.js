'use strict';
// The phone's live engine (mobile/liveengine.js) with a pretend clock, providers and player: which copy plays, and what happens
// when it dies. The same scenes as the desktop's failover tests.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), path = require('node:path');
process.env.STREAMSNAP_HOME = path.join(os.tmpdir(), `streamsnap-mobile-live-${process.pid}`);
const engine = require('../mobile/liveengine');
const history = require('../src/lib/livehistory');
const marks = require('../src/lib/chanmarks');

// chosen copies: two on provider 1, one on provider 2
const A = { id: '0:1', slot: 0, name: 'US: ESPN FHD', label: 'ESPN' }, A2 = { id: '0:2', slot: 0, name: 'US: ESPN HD', label: 'ESPN' }, B = { id: '1:7', slot: 1, name: 'US: ESPN HD', label: 'ESPN' };
let t, timers;
const clock = { now: () => t, set: (fn, ms = 0) => { const x = { at: t + ms, fn }; timers.push(x); return x; }, clear: (x) => { timers = timers.filter((y) => y !== x); } };
const settled = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
/** Let `ms` of the pretend time go by. */
async function pass(ms) {
  const end = t + ms;
  for (;;) { await settled(); const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break; clock.clear(next); t = Math.max(t, next.at); next.fn(); }
  t = end; await settled();
}
function setup(world = {}) {
  const log = [], w = { answer: {}, conn: { 0: { active: 0, max: 1 }, 1: { active: 0, max: 1 } }, ...world };
  const e = engine.createEngine({ clock, log: (type, f) => log.push({ type, ...f }), change: () => {}, provider: (c) => ['Alpha', 'Beta'][c.slot], failover: () => w.failover !== false,
    ask: async (c) => w.answer[c.id] || w.answer[c.slot] || { kind: 'live', status: 200, active: 1, max: 1 }, connections: async (c) => w.conn[c.slot], online: async () => (w.online === undefined ? true : w.online), inside: (c) => !!c.near, way: () => ({ net: w.net || 'wifi', light: !!w.light }), more: () => (w.more ? w.more() : false) });
  return { e, w, log, on: () => `${e.state.view} ${e.state.channel && e.state.channel.id}` };
}
/** Watch for `s` seconds, then the player gives up. */
async function dies(x, s = 60, f = {}) { if (s) { x.e.playing(1500); await pass(s * 1000); } x.e.failed({ reason: 'Player error', playedS: s, ...f }); await settled(); }
beforeEach(() => { t = 1.8e12; timers = []; engine._reset(); for (const s of [history._store, marks._store]) s.reset(); history._reset(); });

test('the best copy plays, whichever provider it is on', async () => {
  const x = setup();
  x.e.start(A, [A, A2, B]);
  assert.equal(x.on(), 'play 0:1');
  marks.record(A.id, { height: 720, fps: 30, kbps: 3000 }); marks.record(B.id, { height: 1080, fps: 60, kbps: 8000 });
  await pass(2000);
  x.e.start(A, [A, A2, B]);
  assert.equal(x.on(), 'play 1:7');
  await pass(2000);
  x.e.start(A, [A, A2, B], { first: A2 });   // chosen from the list of feeds
  assert.equal(x.on(), 'play 0:2');
});

test('a provider that keeps letting the viewer down goes behind the other one', () => {
  for (const p of [0, 1]) history.watched(p, 2 * 3600000);
  for (let i = 0; i < 12; i++) history.incident(0, 'fail');
  history._reset();
  const x = setup();
  x.e.start(A2, [A2, B]);
  assert.equal(x.on(), 'play 1:7');
});

test('a cut line is started once more, then the other provider takes over and says so', async () => {
  const x = setup();
  x.e.start(A, [A, A2, B]);
  await dies(x);
  assert.equal(x.on(), 'play 0:1');
  assert.equal(x.e.state.moved, null);
  await dies(x, 20);
  assert.equal(x.on(), 'play 1:7');
  assert.deepEqual([x.e.state.moved.title, x.e.state.moved.text, x.e.state.moved.back], ['Alpha stopped sending.', 'Now on Beta.', 'Go back to Alpha']);
  x.e.playing(1200);
  assert.equal(history.reliability(0).incidents, 1);
  await pass(11000);
  assert.equal(x.e.state.moved, null);
  x.e.pick(A);
  assert.equal(x.on(), 'play 0:1');
});

test('a dead channel and a "coming up" card: the next copy at once, and nothing said when there was no picture', async () => {
  for (const kind of ['missing', 'placeholder']) {
    engine._reset();
    const x = setup({ answer: { '0:1': { kind, status: kind === 'missing' ? 404 : 200 } } });
    x.e.start(A, [A, A2, B]);
    await dies(x, 0);
    assert.equal(x.on(), 'play 1:7', kind);
    assert.equal(x.e.state.moved, null);
    x.e.start(A, [A, A2, B]);   // and it isn't first the next time
    assert.notEqual(x.e.state.channel.id, '0:1');
  }
  engine._reset();
  const x = setup({ answer: { '0:1': { kind: 'placeholder', status: 200 } } });
  x.e.start(A, [A]);
  await dies(x, 0);
  assert.equal(x.e.state.view, 'error');
  assert.match(x.e.state.text, /coming up/);
});

test('every connection in use: it waits, and starts the moment one is free', async () => {
  const x = setup({ answer: { 0: { kind: 'refused', status: 460, active: 1, max: 1 } }, conn: { 0: { active: 1, max: 1 } } });
  x.e.start(A, [A, A2]);
  await dies(x, 0);
  assert.equal(x.on(), 'wait 0:1');
  assert.deepEqual([x.e.state.active, x.e.state.max], [1, 1]);
  await pass(20000);
  assert.equal(x.on(), 'wait 0:1');
  x.w.conn[0] = { active: 0, max: 1 };
  await pass(3100);
  assert.equal(x.on(), 'play 0:1');
  // refused again and again: it says so in the end
  x.w.conn[0] = { active: 1, max: 1 };
  await dies(x, 0);
  await pass(95000);
  assert.equal(x.e.state.view, 'error');
  assert.match(x.e.state.text, /Alpha is refusing the stream \(1 of 1 connection in use\)/);
});

test('every connection in use, and the other provider has it: that one after 8 seconds, or at once if it was playing', async () => {
  const full = { answer: { 0: { kind: 'refused', status: 460, active: 1, max: 1 } }, conn: { 0: { active: 1, max: 1 }, 1: { active: 0, max: 1 } } };
  let x = setup(full);
  x.e.start(A, [A, A2, B]);
  await dies(x, 0);
  assert.equal(x.on(), 'wait 0:1');
  await pass(6500);
  assert.equal(x.on(), 'wait 0:1');
  await pass(3000);
  assert.equal(x.on(), 'play 1:7');
  engine._reset();
  x = setup(full);
  x.e.start(A, [A, A2, B]);
  await dies(x, 300);
  assert.equal(x.on(), 'play 1:7');
  assert.equal(x.e.state.moved.title, 'Alpha refused the stream.');
});

test('nobody answers: it keeps asking, and starts again on whichever comes back first', async () => {
  const x = setup({ answer: { 0: { kind: 'network' }, 1: { kind: 'network' } }, conn: {} });
  x.e.start(A, [A, A2, B]);
  await dies(x, 100);
  assert.equal(x.on(), 'play 1:7');
  await dies(x, 0);
  assert.equal(x.on(), 'outage 0:1');
  assert.equal(x.e.state.both, true);
  await pass(60000);
  assert.equal(x.on(), 'outage 0:1');
  x.w.answer = {}; x.w.conn[1] = { active: 0, max: 1 };
  await pass(3100);
  assert.equal(x.on(), 'play 1:7');
  x.e.playing(900);
  assert.ok(x.log.some((l) => l.type === 'live.outage.end' && l.back));
  assert.equal(history.reliability(0).incidents + history.reliability(1).incidents, 1);   // (only the move to Beta before it, which hadn't played: the last blame)
});

test('it gives up on an outage after 15 minutes, and the button asks at once', async () => {
  const x = setup({ answer: { 0: { kind: 'network' } }, conn: {} });
  x.e.start(A, [A]);
  await dies(x, 0);
  assert.equal(x.on(), 'outage 0:1');
  x.w.conn[0] = { active: 0, max: 1 };
  x.e.tryNow(); await settled();
  assert.equal(x.on(), 'play 0:1');
  x.w.conn = {};
  await dies(x, 0);
  await pass(16 * 60000);
  assert.equal(x.e.state.view, 'error');
});

test('a frozen picture: 6 seconds when the provider stopped answering, 20 when it still does, and not twice in 3 minutes', async () => {
  let x = setup({ conn: { 1: { active: 0, max: 1 } } });
  const frozen = async (secs) => { for (let i = 1; i <= secs && x.e.state.view === 'play' && x.e.state.channel.id === was; i++) { await pass(1000); x.e.waiting(i * 1000, true); await settled(); if (x.e.state.channel.id !== was) return i; } return null; };
  let was = '0:1';
  x.e.start(A, [A, A2, B]); x.e.playing(1000); await pass(60000);
  assert.ok((await frozen(30)) <= 10);
  assert.equal(x.on(), 'play 1:7');
  engine._reset();
  x = setup();
  x.e.start(A, [A, A2, B]); x.e.playing(1000); await pass(60000);
  assert.equal(await frozen(30), 20);
  assert.equal(x.e.state.moved.title, 'Alpha froze.');
  was = x.e.state.channel.id; x.e.playing(1000); await pass(30000);
  assert.equal(await frozen(35), null);
});

test('slow to start: the other provider after 12 seconds, once', async () => {
  const x = setup();
  x.e.start(A, [A, A2, B]);
  await pass(11000); x.e.waiting(11000, false); assert.equal(x.on(), 'play 0:1');
  await pass(1000); x.e.waiting(12000, false); await settled(); assert.equal(x.on(), 'play 1:7');
  await pass(13000); x.e.waiting(13000, false); await settled(); assert.equal(x.on(), 'play 1:7');
});

test('it never leaves the channel that was picked, and stops after 4 moves', async () => {
  const many = [A, A2, B, { id: '1:8', slot: 1, name: 'ESPN', label: 'ESPN' }, { id: '0:3', slot: 0, name: 'ESPN SD', label: 'ESPN' }, { id: '1:9', slot: 1, name: 'ESPN 2 backup', label: 'ESPN' }];
  const x = setup({ answer: { 0: { kind: 'error', status: 500 }, 1: { kind: 'error', status: 500 } } });
  x.e.start(A, many);
  const seen = new Set();
  for (let i = 0; i < 12 && x.e.state.view !== 'error'; i++) { if (x.e.state.view === 'play') { seen.add(x.e.state.channel.id); await dies(x, 0); } else await pass(1000); }
  assert.equal(x.e.state.view, 'error');
  assert.equal(seen.size, 5);
  assert.ok([...seen].every((id) => many.some((c) => c.id === id)));
  // with switching turned off it stays where it is
  engine._reset();
  const y = setup({ failover: false, answer: { 0: { kind: 'missing', status: 404 } } });
  y.e.start(A, many, { first: A });
  await dies(y, 0);
  assert.equal(y.e.state.channel.id, '0:1');
  assert.equal(y.e.state.ts, true);   // (the continuous stream of the same channel)
});

test('going through the channels quickly opens only the last one', async () => {
  const x = setup(), C = { id: '0:50', slot: 0, name: 'CNN' }, D = { id: '0:51', slot: 0, name: 'HGTV' };
  x.e.start(A, [A]);
  await pass(300); x.e.start(C); assert.equal(x.on(), 'tune 0:50');
  await pass(300); x.e.start(D); assert.equal(x.on(), 'tune 0:51');
  const runs = x.e.state.run;
  await pass(400);
  assert.equal(x.on(), 'play 0:51');
  assert.equal(x.e.state.run, runs + 1);
});

test('in the background everything stops, and it starts again on the way back', async () => {
  const x = setup({ answer: { 0: { kind: 'network' } }, conn: {} });
  x.e.start(A, [A]);
  x.e.sleep(); await pass(3600000); x.e.wake();
  assert.equal(x.on(), 'play 0:1');
  await dies(x, 0);
  assert.equal(x.on(), 'outage 0:1');
  x.e.sleep(); await pass(3600000);
  assert.equal(x.on(), 'outage 0:1');
  x.w.conn[0] = { active: 0, max: 1 }; x.e.wake(); await settled();
  assert.equal(x.on(), 'play 0:1');
  x.e.stop();
  assert.equal(timers.length, 0);
});

test('a broadcast that ended says so', async () => {
  const x = setup({ answer: { 0: { kind: 'placeholder' } } });
  x.e.start(A, [A]);
  await dies(x, 3000, { ended: true });
  assert.equal(x.on(), 'play 0:1');   // (some finish the playlist by mistake)
  x.e.failed({ ended: true, playedS: 0 }); await settled();
  assert.equal(x.e.state.text, engine.ENDED);
});

test('the phone itself is offline: nobody blamed, no move, the card says so, and it goes on by itself where it was', async () => {
  const x = setup({ answer: { 0: { kind: 'network' }, 1: { kind: 'network' } }, conn: {}, online: false });
  x.e.start(A, [A, A2, B]); x.e.playing(1000); await pass(60000);
  for (let i = 1; i <= 8 && x.e.state.view === 'play'; i++) { await pass(1000); x.e.waiting(i * 1000, true); await settled(); }
  assert.equal(x.on(), 'outage 0:1'); assert.equal(x.e.state.home, true); assert.equal(x.e.state.moved, null);
  await pass(60000); assert.equal(x.on(), 'outage 0:1');
  x.w.online = true; x.w.conn = { 0: { active: 0, max: 1 }, 1: { active: 0, max: 1 } }; x.w.answer = {};
  await pass(3100); assert.equal(x.on(), 'play 0:1', 'the same copy as before'); x.e.playing(900);
  assert.equal(history.reliability(0).incidents + history.reliability(1).incidents, 0);
  // the same when the player gives up first, or a channel is slow to start
  x.w.online = false; x.w.conn = {}; x.w.answer = { 0: { kind: 'network' } };
  await dies(x, 60); assert.equal(x.on(), 'outage 0:1'); assert.equal(x.e.state.home, true);
  engine._reset(); const y = setup({ online: false, conn: {} }); y.e.start(A, [A, A2, B]); y.e.waiting(12000, false); await settled(); assert.equal(y.on(), 'outage 0:1');
});

test('offline, and then it’s the provider: the card changes, and another provider that answers takes over', async () => {
  const x = setup({ answer: { 0: { kind: 'network' } }, conn: {}, online: false });
  x.e.start(A, [A, B]); await dies(x, 60); assert.equal(x.e.state.home, true);
  x.w.online = true; await pass(3100); assert.equal(x.e.state.view, 'outage'); assert.equal(x.e.state.home, false);
  x.w.conn = { 1: { active: 0, max: 1 } }; await pass(3100); assert.equal(x.on(), 'play 1:7');
  // it can't be told: as before
  engine._reset(); const y = setup({ answer: { 0: { kind: 'network' } }, online: null }); y.e.start(A, [A, B]); await dies(y, 60); assert.equal(y.on(), 'play 1:7');
});

test('what comes from the home network plays without the internet', async () => {
  const near = { id: '0:9', slot: 0, name: 'WABC', label: 'ABC', near: true }, far = { id: '1:9', slot: 1, name: 'US: ABC', label: 'ABC' };
  const x = setup({ answer: { 1: { kind: 'network' } }, conn: {}, online: false });
  x.e.start(far, [far, near], { first: far }); await dies(x, 60); assert.equal(x.on(), 'play 0:9');
  engine._reset(); const y = setup({ answer: { 0: { kind: 'network' } }, conn: {}, online: false });
  y.e.start(near, [near]); await dies(y, 60); assert.equal(y.e.state.view, 'outage'); assert.equal(y.e.state.home, false, 'the tuner, not the internet');
});

// ---- slower than it plays (mobile/pace.js) ----
const ways = require('../mobile/pace');
const HD = { id: '0:3', slot: 0, name: 'US: ESPN 720p', label: 'ESPN' }, SD = { id: '1:8', slot: 1, name: 'US: ESPN SD', label: 'ESPN' };
const slow = (f = {}) => ({ ratio: 0.3, kbps: 2800, need: 9500, hand: 1, arriving: true, sure: true, ...f });

test('comes in slower than it plays: more lines first and unseen, then the other provider, then a lighter copy, and nobody is blamed', async () => {
  let more = 1;
  const x = setup({ net: 'mobile', more: () => more-- > 0 });
  marks.record(A.id, { height: 1080, fps: 60, kbps: 9500 }); marks.record(B.id, { height: 1080, fps: 60, kbps: 9600 }); marks.record(HD.id, { height: 720, fps: 30, kbps: 2200 });
  x.e.start(A, [A, B, HD], { first: A, stay: false });
  x.e.playing(1500); await pass(20000);
  assert.equal(x.e.pace(slow()), true, 'more lines: measured afresh');
  assert.equal(x.on(), 'play 0:1');
  assert.equal(x.e.pace(slow({ hand: 20 })), false);
  assert.equal(x.e.pace(slow({ sure: false })), false);
  assert.equal(x.on(), 'play 0:1', 'nothing is left while there is picture in hand');
  x.e.pace(slow());
  assert.equal(x.on(), 'play 1:7', 'the other provider: its way may be better');
  assert.match(x.e.state.moved.title + x.e.state.moved.text, /Only 2\.8 of the 9\.5 Mbit\/s this needs came in\.Now on Beta/);
  x.e.playing(1500); await pass(20000);
  x.e.pace(slow({ kbps: 3000, need: 9600 }));
  assert.equal(x.on(), 'play 0:3', 'as slow there: the copy that fits');
  assert.match(x.e.state.moved.text, /a lighter copy/);
  x.e.playing(1500); await pass(5000);
  assert.equal(history.reliability(0).incidents, 0); assert.equal(history.reliability(1).incidents, 0);
  // the next channel on this network starts with what fits
  x.e.start(A, [A, B, HD]);
  assert.equal(x.on(), 'play 0:3');
  x.w.net = 'wifi'; await pass(2000);
  x.e.start(A, [A, B, HD]);
  assert.notEqual(x.on(), 'play 0:3', 'at home the sharpest again');
});

test('a slow connection isn’t a frozen provider: it stays and says how much comes in; a copy the viewer chose is never left for it', async () => {
  const x = setup({ net: 'mobile' });
  x.e.start(A, [A, SD], { first: A });   // (tapped in the list of feeds)
  x.e.playing(1500); await pass(10000);
  for (let s = 2; s < 60; s++) { x.e.pace(slow()); x.e.waiting(s * 1000, true); await pass(1000); }
  assert.equal(x.on(), 'play 0:1');
  assert.deepEqual(x.e.state.lag, { kbps: 2800, need: 9500 });
  assert.equal(x.log.filter((e) => e.type === 'live.down').length, 0);
  x.e.pace(slow({ ratio: 1.4, kbps: 13000 }));
  assert.equal(x.e.state.lag, null);
  // nothing arrives any more: then it is the provider's trouble again
  for (let s = 2; s < 24; s++) { x.e.pace(slow({ arriving: false })); x.e.waiting(s * 1000, true); await pass(1000); }
  assert.equal(x.log.filter((e) => e.type === 'live.down').length, 1);
});

test('mobile data with 720p wanted: starts on the 720p copy, says so once, and moves there when Wi-Fi is left', async () => {
  const x = setup({ net: 'mobile', light: true });
  marks.record(A.id, { height: 1080, fps: 60, kbps: 9500 }); marks.record(B.id, { height: 1080, fps: 60, kbps: 9000 });
  x.e.start(A, [A, B, HD]);
  assert.equal(x.on(), 'play 0:3');
  assert.match(x.e.state.moved.text, /720p/);
  await pass(20000);
  x.e.start(A, [A, B, HD], { ordered: true });
  assert.equal(x.on(), 'play 0:3'); assert.equal(x.e.state.moved, null);
  await pass(2000);
  x.e.start(A, [A, B, HD], { ordered: true, first: A });
  assert.equal(x.on(), 'play 0:1', 'a feed that was tapped plays');
  x.e.playing(1500); await pass(5000); x.e.roamed();
  assert.equal(x.on(), 'play 0:1');
  x.w.net = 'wifi'; x.w.light = false; await pass(2000);
  x.e.start(A, [A, B, HD]);
  assert.equal(x.on(), 'play 0:1');
  x.e.playing(1500); await pass(5000);
  x.w.net = 'mobile'; x.w.light = true; x.e.roamed();
  assert.equal(x.on(), 'play 0:3');
  assert.match(x.e.state.moved.title, /mobile data/);
});

test('a line that dies as the phone leaves Wi-Fi goes on with the 720p copy', async () => {
  const HD = { id: '0:3', slot: 0, name: 'US: ESPN 720p', label: 'ESPN' }, start = async () => {
    const x = setup({ net: 'wifi', light: false });
    x.e.start(A, [A, B, HD]); assert.equal(x.on(), 'play 0:1');
    x.e.playing(1500); await pass(30000);
    return x;
  };
  let x = await start();                       // it is known to be on mobile data by then
  x.w.net = 'mobile'; x.w.light = true;
  x.e.failed({ reason: 'Player error', playedS: 30 }); await settled();
  assert.equal(x.on(), 'play 0:3'); assert.match(x.e.state.moved.title, /mobile data/);
  await pass(400000); engine._reset();
  x = await start();                           // it turns out while the provider is asked
  let answer; x.w.answer[A.id] = new Promise((r) => { answer = r; });
  x.e.failed({ reason: 'Player error', playedS: 30 }); await settled();
  assert.equal(x.e.state.view, 'tune');
  x.w.net = 'mobile'; x.w.light = true; x.e.roamed();
  answer({ kind: 'live', status: 200, active: 0, max: 1 }); await settled();
  assert.equal(x.on(), 'play 0:1');
  x.e.playing(1500); await settled();
  assert.equal(x.on(), 'play 0:3');
  await pass(400000); engine._reset();
  x = await start();                           // on Wi-Fi all along: the same copy again
  x.e.failed({ reason: 'Player error', playedS: 30 }); await pass(1000);
  assert.equal(x.on(), 'play 0:1');
});

test('a player that fell off the end of the provider’s list goes on at once: nobody is asked, blamed or left', async () => {
  let asked = 0; const x = setup(), error = 'A playback exception has occurred (ERROR_CODE_BEHIND_LIVE_WINDOW): Source error';
  Object.defineProperty(x.w.answer, A.id, { get() { asked++; return { kind: 'live', status: 200, active: 0, max: 1 }; } });
  x.e.start(A, [A, A2, B]);
  for (let i = 0; i < 4; i++) { x.e.playing(1500); await pass(40000); x.e.failed({ reason: 'Player error', error, playedS: 40 }); await settled(); assert.equal(x.on(), 'play 0:1'); }
  assert.equal(asked, 0); assert.equal(x.e.state.moved, null);
  x.e.playing(1500);
  await dies(x, 40);
  assert.equal(asked, 1, 'any other error: the provider is asked');
});

test('a player that says it plays, with picture in hand, and stands still is started again, however slow the line', async () => {
  let asked = 0; const x = setup({ net: 'mobile' });
  Object.defineProperty(x.w.answer, A.id, { get() { asked++; return { kind: 'live', status: 200, active: 0, max: 1 }; } });
  x.e.start(A, [A, A2]); x.e.playing(1500); await pass(40000);
  x.e.pace(slow({ hand: 38 }));
  const run = x.e.state.run;
  x.e.waiting(4000, true, true); assert.equal(x.e.state.run, run);
  x.e.waiting(6000, true, false); assert.equal(x.e.state.run, run, 'nothing in hand: that is the line');
  x.e.pace(slow({ hand: 38 }));
  x.e.waiting(6000, true, true); await settled();
  assert.notEqual(x.e.state.run, run); assert.equal(x.on(), 'play 0:1'); assert.equal(x.e.state.moved, null); assert.equal(asked, 0);
});

test('no copy is left while the player is still trying whether more lines help', async () => {
  let more = 1; const x = setup({ net: 'mobile', more: () => more-- > 0 });
  x.e.start(A, [A, B], { first: A, stay: false }); x.e.playing(1500); await pass(20000);
  x.e.pace(slow()); x.e.pace(slow({ trying: true })); assert.equal(x.on(), 'play 0:1');
  x.e.pace(slow()); assert.equal(x.on(), 'play 1:7');
});

test('what a player still says after the app went on to another copy says nothing about that one', async () => {
  const x = setup();
  x.e.start(A, [A, A2, B]);
  const old = x.e.of(x.e.state.run);
  old.playing(1500); await pass(60000);
  x.e.pick(B); await settled();
  assert.equal(x.on(), 'play 1:7');
  const run = x.e.state.run;
  old.failed({ reason: 'Player error', playedS: 60 }); old.waiting(60000, true); assert.ok(!old.pace({ ratio: 0.2, kbps: 1000, need: 5000, hand: 1, arriving: true, sure: true }));
  await pass(1000);
  assert.deepEqual([x.on(), x.e.state.run], ['play 1:7', run]);
  x.e.of(run).failed({ reason: 'Player error', playedS: 1 }); await settled();
  assert.notEqual(x.e.state.run, run, 'its own player still counts');
});

test('how a way stands for a copy: where a channel starts, and which of several too heavy ones comes first', () => {
  const heavy = { id: '0:91', slot: 0, name: 'US: X FHD' }, less = { id: '0:92', slot: 0, name: 'US: X 720p' }, light = { id: '0:93', slot: 0, name: 'US: X SD' };
  assert.equal(ways.fits(less, 'car'), '');
  ways.note('car', 0, 2400);
  assert.deepEqual([heavy, less, light].map((c) => ways.fits(c, 'car')), ['tight', 'tight', '']);
  assert.ok(ways.points(light, { net: 'car' }) > ways.points(less, { net: 'car' }) && ways.points(less, { net: 'car' }) > ways.points(heavy, { net: 'car' }));
  ways.note('car', 0, 9000);
  assert.deepEqual([heavy, less, light].map((c) => ways.fits(c, 'car')), ['', 'wide', 'wide']);
});

test('the measurement: what comes in against what the channel needs', () => {
  // a channel of 8000 kbit/s over a way that brings 2000; the player's figure for what is loaded jumps by a piece now and then
  const m = ways.meter(); let out = null, first = 0;
  for (let s = 0; s <= 40; s++) { out = m.sample({ at: 1000 * s, bytes: 250000 * s, ms: 1000 * s, need: 8000, hand: s % 7 ? 1 : 20 }); if (out && !first) first = s; assert.ok(!out || out.hand === 1); }
  assert.equal(first, 3, 'known after three seconds'); assert.equal(out.sure, true);
  assert.deepEqual([out.ratio, out.kbps, out.need, out.arriving], [0.25, 2000, 8000, true]);
  // a fast way: a piece in two seconds, then nothing to ask for: only the asking counts
  const f = ways.meter(); let b = 0, ms = 0;
  for (let s = 0; s <= 40; s++) { if (s % 10 < 2) { b += 5e6; ms += 1000; } out = f.sample({ at: 1000 * s, bytes: b, ms, need: 8000, hand: 30 }); }
  assert.equal(out.ratio, 5);
  assert.equal(ways.meter().sample({ at: 0, bytes: 0, ms: 0, need: 0, hand: NaN }), null);
});
