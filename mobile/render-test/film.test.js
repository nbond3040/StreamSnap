'use strict';
const { MOBILE } = require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const TR = require('react-test-renderer');
const RN = require('react-native');
const video = require('expo-video');
const orientation = require('expo-screen-orientation');
const FilmPlayer = require(MOBILE + '/FilmPlayer.js').default;
const { settings } = require(MOBILE + '/catalog.js');

const act = TR.act;
const byLabel = (r, label) => r.root.findAll(n => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const press = (r, label) => { const [n] = byLabel(r, label); assert.ok(n, 'no button ' + label); act(() => { n.props.onPress(); }); };
const text = r => JSON.stringify(r.toJSON());
const words = r => r.root.findAll(n => n.type === 'Text').map(n => [].concat(n.props.children).join('')).join(' | ');
const has = (r, re, yes = true) => { const w = words(r); assert.equal(re.test(w), yes, (yes ? 'missing ' : 'unexpected ') + re + ' in: ' + w.slice(0, 600)); };
const live = [];
const last = () => video._players[video._players.length - 1];
const surface = r => r.root.findAll(n => n.type === 'View' && n.props._pan && !n.props.accessibilityLabel).at(-1).props._pan;
function tapAt(pan, x) {
  pan.onPanResponderGrant({ nativeEvent: { locationX: x, touches: [{}] } });
  pan.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 0, dy: 0 });
}

const rows = [1, 2, 3].map(i => ({ id: 'r' + i, name: 'Source ' + i, subtitle: '1080p', source: { uri: 'https://media.example/' + i } }));
function onDemand(t, extra = {}) {
  const calls = { watch: [], record: [], closed: 0 };
  let session = { title: { id: 'tt1', name: 'Film', type: 'movie' }, rows, row: rows[0], start: 0, ...extra };
  const cfg = settings({});
  let r;
  const props = () => ({ cfg, session, close: () => calls.closed++, record: (...a) => calls.record.push(a),
    watch: v => { calls.watch.push(v); session = v; act(() => r.update(React.createElement(FilmPlayer, props()))); },
    next: null });
  act(() => { r = TR.create(React.createElement(FilmPlayer, props())); });
  live.push(r);
  return { r, calls, get session() { return session; } };
}
function ready(p, duration = 3600) {
  act(() => { p.status = 'readyToPlay'; p.duration = duration; p.emit('statusChange', { status: 'readyToPlay' }); });
}

test.beforeEach(t => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 }));
test.afterEach(t => { for (const r of live.splice(0)) try { act(() => r.unmount()); } catch {} t.mock.timers.reset(); });
const tick = (t, ms) => { for (let left = ms; left > 0; left -= 500) act(() => t.mock.timers.tick(Math.min(500, left))); };

test('movie opens full screen in landscape and restores the bars on close', t => {
  orientation._calls.length = 0; RN._log.length = 0;
  const { r } = onDemand(t);
  assert.ok(orientation._calls.some(c => c[0] === 'lockAsync' && c[1] === 'LANDSCAPE'));
  assert.ok(RN._log.some(c => c[0] === 'statusbar' && c[1] === true));
  act(() => r.unmount());
  assert.ok(orientation._calls.some(c => c[0] === 'unlockAsync'));
  assert.deepEqual(RN._log.at(-1).slice(0, 2), ['statusbar', false]);
});

test('a source that will not start falls through to the next one, keeping the position', t => {
  const s = onDemand(t, { start: 600 });
  const first = last();
  act(() => { first.status = 'error'; first.emit('statusChange', { status: 'error' }); });
  assert.equal(s.calls.watch.length, 1);
  assert.equal(s.calls.watch[0].row.id, 'r2');
  assert.equal(s.calls.watch[0].start, 600);
  const second = last();
  assert.notEqual(second, first);
  assert.equal(second.source.uri, 'https://media.example/2');
  has(s.r, /That source failed/);
  // A source that hangs at loading also moves on.
  tick(t, 46000);
  assert.equal(s.calls.watch.at(-1).row.id, 'r3');
  // Out of sources: the error screen lists the alternatives.
  act(() => { last().status = 'error'; last().emit('statusChange', { status: 'error' }); });
  has(s.r, /Playback stopped/);
  has(s.r, /Other sources/);
});

test('a source that played is resumed once before moving on', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  for (let i = 1; i <= 5; i++) { p.currentTime = i * 2; tick(t, 1000); }
  act(() => { p.status = 'error'; p.emit('statusChange', { status: 'error' }); });
  assert.equal(s.calls.watch.length, 0, 'same source');
  assert.notEqual(last(), p);
  has(s.r, /Resuming/);
});

test('double-tap jumps 10 s per tap, drag scrubs, pinch fills', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  p.currentTime = 100; tick(t, 1000);
  const pan = surface(s.r);
  act(() => { tapAt(pan, 380); });
  act(() => { t.mock.timers.tick(100); tapAt(pan, 380); });
  assert.equal(p.currentTime, 110);
  act(() => { t.mock.timers.tick(200); tapAt(pan, 380); });
  assert.equal(p.currentTime, 120);
  has(s.r, /20 s/);
  tick(t, 1000);
  // Left side goes back.
  act(() => { tapAt(pan, 20); t.mock.timers.tick(100); tapAt(pan, 20); });
  assert.equal(p.currentTime, 110);
  tick(t, 1000);
  // Sideways drag: a quarter of the duration (capped at 5 min) per screen width.
  const sp = surface(s.r);
  act(() => sp.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => sp.onPanResponderMove({ nativeEvent: { touches: [{}] } }, { dx: 200, dy: 3 }));
  has(s.r, /"\+","2:30"|\+2:30|2:30/);
  act(() => surface(s.r).onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 200, dy: 3 }));
  assert.equal(p.currentTime, 260);
  // Pinch out.
  const pp = surface(s.r);
  act(() => pp.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => pp.onPanResponderMove({ nativeEvent: { touches: [{ pageX: 100, pageY: 100 }, { pageX: 200, pageY: 100 }] } }, { dx: 0, dy: 0 }));
  act(() => pp.onPanResponderMove({ nativeEvent: { touches: [{ pageX: 50, pageY: 100 }, { pageX: 250, pageY: 100 }] } }, { dx: 0, dy: 0 }));
  act(() => pp.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 0, dy: 0 }));
  const view = s.r.root.findAll(n => n.type === 'VideoView')[0];
  assert.equal(view.props.contentFit, 'cover');
});

test('seek bar drag shows the target time and seeks on release', t => {
  const s = onDemand(t);
  const p = last();
  ready(p, 1000);
  tick(t, 1000);
  const [bar] = byLabel(s.r, 'Playback position');
  act(() => bar.props.onLayout({ nativeEvent: { layout: { width: 200 } } }));
  const pan = byLabel(s.r, 'Playback position')[0].props._pan;
  act(() => pan.onPanResponderGrant({ nativeEvent: { locationX: 50 } }));
  act(() => pan.onPanResponderMove({}, { dx: 50 }));
  has(s.r, /8:20/);
  act(() => pan.onPanResponderRelease());
  assert.equal(p.currentTime, 500);
});

test('speed and picture-in-picture controls', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  press(s.r, 'Playback speed');
  press(s.r, '1.5×');
  assert.equal(p.playbackRate, 1.5);
  has(s.r, /1.5×/);
  press(s.r, 'Picture in picture');
  assert.equal(byLabel(s.r, 'Playback speed').length, 0, 'controls hidden in PiP');
  // Backgrounding while in PiP keeps the player.
  act(() => RN.AppState._emit('background'));
  tick(t, 2000);
  assert.equal(last(), p);
  assert.equal(p.released, false);
});

test('backgrounding without PiP releases the player', t => {
  const s = onDemand(t);
  const p = last();
  act(() => RN.AppState._emit('background'));
  tick(t, 1000);
  assert.equal(p.released, false, 'waits for a possible picture-in-picture start');
  tick(t, 600);
  assert.equal(p.released, true);
  act(() => RN.AppState._emit('active'));
  assert.notEqual(last(), p);
  act(() => s.r.unmount());
});

test('downloaded captions: search, pick, overlay follows the clock, timing nudges', async t => {
  const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setImmediate(r)); }); };
  const srt = '1\n00:00:10,000 --> 00:00:12,000\nFirst line\n\n2\n00:00:13,000 --> 00:00:15,000\nSecond line\n';
  t.mock.method(global, 'fetch', async url => {
    url = String(url);
    if (url.startsWith('https://media.example')) return new Response('x', { status: 200 });
    if (url.includes('opensubtitles')) return Response.json({ subtitles: [{ id: 'z', url: 'https://subs.example/z.srt', lang: 'eng' }] });
    return new Response(srt);
  });
  const s = onDemand(t);
  const p = last();
  ready(p, 3600);
  press(s.r, 'Audio and captions');
  for (let i = 0; i < 20 && !byLabel(s.r, 'English 1').length; i++) await flush();
  press(s.r, 'English 1');
  for (let i = 0; i < 20 && !byLabel(s.r, 'Captions later').length; i++) await flush();
  act(() => p.emit('timeUpdate', { currentTime: 10.5 }));
  has(s.r, /First line/);
  press(s.r, 'Captions later'); press(s.r, 'Captions later'); press(s.r, 'Captions later');
  has(s.r, /\+1.5 s/);
  act(() => p.emit('timeUpdate', { currentTime: 11 }));
  has(s.r, /First line/, false);
  act(() => p.emit('timeUpdate', { currentTime: 12 }));
  has(s.r, /First line/);
  assert.equal(p.timeUpdateEventInterval, 0.25);
  press(s.r, 'Off');
  has(s.r, /First line/, false);
});

test('paused by the phone: the button says so, and it goes on when the sound is back', async t => {
  const { _box } = require('expo'); let sound = null;
  _box.video = { report: () => ({ sound }), lines() {} }; t.after(() => { _box.video = null; });
  const s = onDemand(t), p = last(), go = ms => { for (; ms > 0; ms -= 400) act(() => t.mock.timers.tick(400)); };
  act(() => { p.duration = 3000; p.status = 'readyToPlay'; p.emit('statusChange', { status: 'readyToPlay' }); });
  go(2000); p.currentTime = 100;
  sound = 'away'; p.playing = false; go(2000);
  assert.ok(byLabel(s.r, 'Play').length);
  sound = 'back'; go(800); assert.equal(p.playing, true); go(2000);
  assert.ok(byLabel(s.r, 'Pause').length);
});
