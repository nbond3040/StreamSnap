'use strict';
const { MOBILE } = require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const TR = require('react-test-renderer');
const RN = require('react-native');
const video = require('expo-video');
const LivePlayer = require(MOBILE + '/LivePlayer.js').default;
const { settings } = require(MOBILE + '/catalog.js');

const act = TR.act;
const byLabel = (r, label) => r.root.findAll(n => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const press = (r, label) => { const [n] = byLabel(r, label); assert.ok(n, 'no button ' + label); act(() => { n.props.onPress(); }); };
const words = r => r.root.findAll(n => n.type === 'Text').map(n => [].concat(n.props.children).filter(x => typeof x === 'string' || typeof x === 'number').join('')).join(' | ');
const has = (r, re, yes = true) => { const w = words(r); assert.equal(re.test(w), yes, (yes ? 'missing ' : 'unexpected ') + re + ' in: ' + w.slice(0, 700)); };
const last = () => video._players.at(-1);
const surface = r => r.root.findAll(n => n.type === 'View' && n.props._pan && !n.props.accessibilityLabel).at(-1).props._pan;
const open = [];

test.beforeEach(t => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-20T20:00:00Z') }));
test.afterEach(t => { for (const r of open.splice(0)) try { act(() => r.unmount()); } catch {} t.mock.timers.reset(); Object.assign(RN._dims, { width: 400, height: 860 }); });
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setImmediate(r)); }); };
const tick = async (t, ms) => { for (let left = ms; left > 0; left -= 500) { act(() => t.mock.timers.tick(Math.min(500, left))); await settle(); } };

const LIST = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\ns1.ts\n#EXTINF:6,\ns2.ts\n';
/** Two providers: what each answers for a playlist and for its account. */
function providers(t, state) {
  const seen = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    const u = new URL(String(url)), who = state[u.hostname.split('.')[0]] || {};
    seen.push({ host: u.hostname, path: u.pathname, ua: opts?.headers?.['User-Agent'] });
    if (who.down) throw new TypeError('Network request failed');
    if (u.pathname.includes('player_api')) return Response.json({ user_info: { auth: 1, active_cons: String(who.active ?? 0), max_connections: String(who.max ?? 1) } });
    return new Response(who.status ? 'no' : who.list || LIST, { status: who.status || 200 });
  });
  return seen;
}
const chan = (slot, stream, name, num) => ({ id: `${slot}:${stream}`, slot, p: slot, stream, name, label: name, num, cat: slot + ':1', category: 'US| NEWS' });
let serial = 0;
function live(t, { two = true, item, select = () => {}, ordered = true, close = () => {} } = {}) {
  // (a channel of its own in every test: the app remembers how each one did)
  const n = ++serial * 100, a = chan(0, n, 'One', 1), b = chan(1, n, 'One', 1), other = chan(0, n + 1, 'Two', 2);
  const base = { base: 'https://alpha.example', user: 'u', pass: 'p', name: 'Alpha' };
  const cfg = settings({ ...base, buffer: 'quick', ...(two && { backup: { ...base, base: 'https://beta.example', name: 'Beta' } }) });
  let r;
  act(() => { r = TR.create(React.createElement(LivePlayer, { cfg, session: { item: item || a, list: [a, other], feeds: two ? [a, b] : [a], ordered }, close, select, favorite() {}, saved: false })); });
  open.push(r);
  return { r, a, b, other };
}
async function picture(t, p = last(), seconds = 3) {
  act(() => { p.status = 'readyToPlay'; p.emit('statusChange', { status: 'readyToPlay' }); });
  for (let i = 0; i < seconds; i++) { p.currentTime += 1; await tick(t, 1000); }
}
const fail = (p, message) => act(() => { p.status = 'error'; p.emit('statusChange', { status: 'error', error: { message } }); });

test('live: held upright it shows the channel starting, then playing, over the channel list; full screen has the info bar', async t => {
  const seen = providers(t, {}), s = live(t);
  await settle();
  has(s.r, /Starting, Alpha/);
  assert.equal(last().source.headers['User-Agent'], 'VLC/3.0.21 LibVLC/3.0.21', 'asks as VLC, like the desktop app');
  await picture(t);
  has(s.r, /Playing, Alpha/);
  has(s.r, /Two/);
  press(s.r, 'Full screen');
  assert.equal(byLabel(s.r, 'Channels').length, 1);
  assert.equal(byLabel(s.r, 'Next channel').length, 1);
  press(s.r, 'Leave full screen');
  assert.equal(byLabel(s.r, 'Next channel').length, 0);
  assert.ok(seen.every(x => !x.path.endsWith('.ts')), 'nothing but playlists and the account is asked for beside the player');
});

test('live: a provider that dies hands over to the other one, says so, and lets you go back', async t => {
  const state = { alpha: {}, beta: {} };
  providers(t, state);
  const s = live(t);
  await settle();
  await picture(t, last(), 5);
  const first = last();
  assert.match(first.source.uri, /alpha/);
  state.alpha.status = 502;
  fail(first, 'Response code: 502 for https://alpha.example/live/u/p/1.m3u8');
  await tick(t, 3000);
  assert.match(last().source.uri, /beta/, 'moved');
  assert.equal(first.released, true, 'the dead one is let go');
  await picture(t);
  has(s.r, /Now on Beta/);
  has(s.r, /Playing, Beta/);
  press(s.r, 'Go back to Alpha');
  await tick(t, 2000);
  assert.match(last().source.uri, /alpha/);
});

test('live: a provider whose connections are in use is waited for, and starts by itself once one is free', async t => {
  const state = { alpha: { status: 403, active: 1, max: 1 } };
  providers(t, state);
  const s = live(t, { two: false });
  await settle();
  fail(last(), 'Response code: 403 for https://alpha.example/live/u/p/1.m3u8');
  await tick(t, 4000);
  has(s.r, /Waiting for a free connection/);
  has(s.r, /counts 1 of its 1 connection as in use/);
  const before = video._players.length;
  state.alpha = { active: 0, max: 1 };
  await tick(t, 20000);
  assert.ok(video._players.length > before, 'tried again');
  await picture(t);
  has(s.r, /Playing, Alpha/);
});

test('live: when nobody answers it says so and comes back by itself', async t => {
  const state = { alpha: {}, beta: {} };
  providers(t, state);
  const s = live(t);
  await settle();
  await picture(t, last(), 8);
  assert.equal(byLabel(s.r, 'Back').length, 0, 'the buttons fade while it plays');
  state.alpha.down = state.beta.down = true;
  fail(last(), 'Unable to connect');
  for (let i = 0; i < 60 && !/isn’t answering|Neither provider/.test(words(s.r)); i++) {
    if (last().status !== 'error') fail(last(), 'Unable to connect');
    await tick(t, 1000);
  }
  has(s.r, /Neither provider is answering/);
  assert.equal(byLabel(s.r, 'Try now').length, 1);
  assert.equal(byLabel(s.r, 'Back').length, 1, 'and are there when it does not');
  state.alpha.down = state.beta.down = false;
  const before = video._players.length;
  await tick(t, 15000);
  assert.ok(video._players.length > before, 'started again');
  await picture(t);
  has(s.r, /Playing/);
});

test('live: this phone is offline: it says that, blames no provider, and goes on by itself', async t => {
  const state = {};
  providers(t, state);
  const s = live(t);
  await settle();
  await picture(t, last(), 8);
  for (const host of ['alpha', 'beta', '1', '8', '9']) state[host] = { down: true };
  fail(last(), 'Unable to connect');
  await tick(t, 5000);
  has(s.r, /Your internet is down/);
  has(s.r, /goes on by itself/);
  has(s.r, /answering/, false);
  for (const host of Object.keys(state)) delete state[host];
  const before = video._players.length;
  await tick(t, 6000);
  assert.ok(video._players.length > before, 'started again');
  await picture(t);
  has(s.r, /Playing, Alpha/);
  has(s.r, /stopped sending/, false);
});

test('live: behind live after a pause, one tap returns to it', async t => {
  providers(t, {});
  const s = live(t);
  await settle();
  const p = last();
  p.currentOffsetFromLive = 20;
  await picture(t, p, 4);
  has(s.r, /Go live/, false);
  p.currentOffsetFromLive = 80; p.currentTime += 1;
  await tick(t, 1000);
  has(s.r, /1:00 behind/);
  const at = p.currentTime;
  press(s.r, 'Go to live');
  assert.equal(p.currentTime, at + 60, 'forward by the minute it is behind');
});

test('live: swipe up on the picture for the next channel, down for the previous', async t => {
  providers(t, {});
  const picked = [], s = live(t, { select: c => picked.push(c.name) });
  await settle();
  for (const dy of [-90, 90]) {
    const pan = surface(s.r);
    act(() => pan.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
    act(() => pan.onPanResponderMove({ nativeEvent: { touches: [{}] } }, { dx: 5, dy }));
    act(() => pan.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 5, dy }));
  }
  assert.deepEqual(picked, ['Two', 'Two']);
});

test('live: put away it stops the stream (one connection is all some accounts have), and starts again when it is back', async t => {
  providers(t, {});
  live(t);
  await settle();
  await picture(t);
  const p = last();
  act(() => RN.AppState._emit('background'));
  await tick(t, 2000);
  assert.equal(p.released, true);
  act(() => RN.AppState._emit('active'));
  await tick(t, 1000);
  assert.notEqual(last(), p);
});

test('live: a channel that comes in too slowly gets more lines, then says how much arrives', async t => {
  const { _box } = require('expo'), asked = [];
  // (a phone whose way brings 2 Mbit/s for a channel of 8)
  const line = { n: 1, bytes: 0, ms: 0, report: () => ({ bytes: line.bytes, ms: line.ms, need: 8000, net: 'mobile', secure: false, vpn: false, lines: line.n, split: 0, single: 0 }), lines: n => { asked.push(n); line.n = n; } };
  _box.video = line; t.after(() => { _box.video = null; });
  providers(t, {});
  const s = live(t, { two: false });
  await settle();
  assert.equal(asked.at(-1), 1, 'starts as it always did');
  await picture(t);
  const p = last();
  // stands still three seconds in four
  for (let i = 0; i < 40; i++) { line.bytes += 250000; line.ms += 1000; if (i % 4 === 0) p.currentTime += 1; p.bufferedPosition = p.currentTime + 1; await tick(t, 1000); }
  assert.equal(asked.at(-1), 4);
  has(s.r, /Buffering \| \d\.\d of the \d+(\.\d)? Mbit\/s this needs is coming in/);
  assert.equal(last(), p, 'the same player all along: nothing was started again');
  assert.equal(p.bufferOptions.minBufferForPlayback, 12);
});

test('live: paused by the phone (a call, another app) it says so instead of buffering, and goes on by itself when the sound is back', async t => {
  const { _box } = require('expo'); let sound = null;
  _box.video = { report: () => ({ bytes: 0, ms: 0, need: 0, net: 'mobile', lines: 1, sound }), lines() {} }; t.after(() => { _box.video = null; });
  providers(t, {});
  const s = live(t, { two: false });
  await settle();
  const p = last();
  await picture(t, p);
  p.bufferedPosition = p.currentTime + 38;
  sound = 'away'; p.playing = false;
  await tick(t, 3000);
  assert.ok(byLabel(s.r, 'Play').length, 'the button offers to go on'); has(s.r, /Buffering/, false);
  await tick(t, 60000);
  assert.equal(last(), p, 'nothing is started again behind a call');
  sound = 'back';
  await tick(t, 1500);
  assert.equal(p.playing, true);
  await picture(t, p);
  assert.ok(byLabel(s.r, 'Pause').length);
  // for good (another app plays now): it waits for a tap
  sound = 'gone'; p.playing = false; await tick(t, 20000);
  assert.equal(p.playing, false); press(s.r, 'Play'); assert.equal(p.playing, true);
  // paused by hand it stays paused, whatever the sound does
  await picture(t, p); press(s.r, 'Pause'); sound = 'back'; await tick(t, 5000);
  assert.equal(p.playing, false);
});

test('live: a player that stands still with picture in hand is started again within seconds', async t => {
  providers(t, {});
  live(t, { two: false });
  await settle();
  const p = last();
  await picture(t, p, 6);
  p.bufferedPosition = p.currentTime + 38;
  await tick(t, 9000); await settle();
  assert.notEqual(last(), p);
});
