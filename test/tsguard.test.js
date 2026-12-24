'use strict';
// Pictures the window's decoder would give up on don't reach it (lib/tsguard.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { TsGuard, says, places, _look } = require('../src/lib/tsguard');

/** A few seconds with a keyframe every second, as a provider sends them (open: pictures shown before a keyframe build on the ones before it). */
function stream({ open = false, secs = 4 } = {}) {
  return execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=320x240:r=30:d=${secs}`, '-f', 'lavfi', '-i', `sine=d=${secs}`, '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '2', '-g', '30',
    '-x264-params', `scenecut=0:b-adapt=0:keyint=30:min-keyint=30:b-pyramid=0:open-gop=${open ? 1 : 0}`, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { maxBuffer: 1e8 });
}
const run = (b, step = 7001) => { const notes = [], g = new TsGuard({ onDrop: (x) => notes.push(x) }), out = []; for (let i = 0; i < b.length; i += step) out.push(g.push(b.subarray(i, i + step))); out.push(g.end()); return { out: Buffer.concat(out), notes, g }; };
const packets = (b) => { const r = []; for (let i = 0; i + 188 <= b.length; i += 188) r.push(b.subarray(i, i + 188)); return r; };
const pid = (p) => ((p[1] & 0x1f) << 8) | p[2];
/** The pictures of a stream: [{ key, pts, n: packets }] */
function pictures(b) {
  const v = packets(b).filter((p) => pid(p) === 0x100), r = [];
  for (const p of v) { if (p[1] & 0x40) r.push([p]); else if (r.length) r[r.length - 1].push(p); }
  return r.map((held) => ({ ..._look(held), n: held.length }));
}
/** What a strict decoder says about it: nothing, when every picture can be decoded. */
const strict = (b) => { try { execFileSync('ffmpeg', ['-v', 'error', '-err_detect', 'explode', '-xerror', '-threads', '1', '-f', 'mpegts', '-i', 'pipe:0', '-map', '0:v', '-f', 'null', '-'], { input: b, stdio: ['pipe', 'ignore', 'pipe'] }); return ''; } catch (e) { return String(e.stderr).slice(0, 200) || 'failed'; } };
let clean, open; try { clean = stream(); open = stream({ open: true }); } catch { /* no ffmpeg with x264 */ }
const opt = { skip: !clean && 'ffmpeg with libx264 not available' };

test('a stream with nothing wrong passes whole', opt, () => {
  for (const b of [clean, open]) {
    const r = run(b);
    assert.equal(r.out.length, b.length); assert.deepEqual(r.notes, []); assert.equal(r.g.dropped, 0);
    assert.deepEqual(pictures(r.out).map((x) => x.pts), pictures(b).map((x) => x.pts));
  }
});

test('a lost packet: that picture goes, and those after it up to the next keyframe; the sound and the running numbers go on', opt, () => {
  const all = packets(clean), first = all.findIndex((p) => pid(p) === 0x100 && p[1] & 0x40), at = all.findIndex((p, i) => i > first + 60 && pid(p) === 0x100 && !(p[1] & 0x40) && !(all[i + 1][1] & 0x40));
  const lossy = Buffer.concat(all.filter((_, i) => i !== at)), r = run(lossy);
  assert.equal(r.notes.length, 1); assert.ok(r.notes[0].pictures >= 1 && r.notes[0].pictures <= 30, JSON.stringify(r.notes));
  assert.equal(strict(r.out), '');
  assert.equal(packets(r.out).filter((p) => pid(p) === 0x101).length, all.filter((p) => pid(p) === 0x101).length, 'all of the sound');
  let cc = null; for (const p of packets(r.out).filter((x) => pid(x) === 0x100 && x[3] & 0x10)) { if (cc != null) assert.equal(p[3] & 15, (cc + 1) & 15); cc = p[3] & 15; }
});

test('starting between keyframes, where pictures shown before the first one build on what wasn’t received', opt, () => {
  const all = packets(open), keys = all.map((p, i) => (pid(p) === 0x100 && p[1] & 0x40 ? i : -1)).filter((i) => i >= 0);
  const r = run(Buffer.concat(all.slice(keys[40] + 1))), got = pictures(r.out);
  assert.ok(got[0].key, 'begins with a keyframe');
  assert.ok(got.slice(1).every((x) => x.pts > got[0].pts), 'and nothing shown before it');
  assert.equal(strict(r.out), '');
  assert.deepEqual(r.notes, [], 'a start is no damage');
});

test('a segment that broke off partway, then the next one', opt, () => {
  const keys = []; { const all = packets(clean); all.forEach((p, i) => { if (pid(p) === 0x100 && p[1] & 0x40 && _look([p, ...all.slice(i + 1, i + 8).filter((x) => pid(x) === 0x100 && !(x[1] & 0x40))]).key) keys.push(i * 188); }); }
  const cut = Buffer.concat([clean.subarray(0, keys[1] + 188 * 20), clean.subarray(keys[2])]), r = run(cut);
  assert.equal(strict(r.out), '');
});

test('a sender that numbers each segment anew: known after a few, and nothing more is left out', opt, () => {
  const all = packets(clean).map((p) => Buffer.from(p)); let n = 0, k = 0, last = -1;
  const starts = all.map((p, i) => (pid(p) === 0x100 && p[1] & 0x40 ? i : -1)).filter((i) => i >= 0);
  for (const [i, p] of all.entries()) { if (pid(p) !== 0x100) continue; const s = starts.indexOf(i); if (s > 0 && s % 10 === 5) { n = (last + 9) & 15; k++; } p[3] = (p[3] & 0xf0) | (n & 15); last = n & 15; n++; }
  const r = run(Buffer.concat(all));
  assert.ok(k > 8); assert.ok(r.notes.length <= 3, `${r.notes.length} of ${k} seams`);
});

test('without it, those streams do hold what a strict decoder gives up on (so the tests above say something)', opt, () => {
  const all = packets(clean), first = all.findIndex((p) => pid(p) === 0x100 && p[1] & 0x40), at = all.findIndex((p, i) => i > first + 60 && pid(p) === 0x100 && !(p[1] & 0x40) && !(all[i + 1][1] & 0x40));
  assert.notEqual(strict(Buffer.concat(all.filter((_, i) => i !== at))), '');
  const o = packets(open), starts = o.map((p, i) => (pid(p) === 0x100 && p[1] & 0x40 ? i : -1)).filter((i) => i >= 0);
  const got = pictures(Buffer.concat(o.slice(starts[40] + 1))), k = got.findIndex((x) => x.key);
  assert.ok(k > 0 && got[k + 1].pts < got[k].pts, 'a keyframe followed by pictures shown before it');
});

/** As a relay sends it: a picture whole in itself every 2 s, and one every half second that can only be started from by a forgiving decoder. */
let relay; try {
  relay = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=30:d=6', '-f', 'lavfi', '-i', 'sine=d=6', '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '3', '-g', '15', '-force_key_frames', 'expr:gte(t,n_forced*2)', '-forced-idr', '1',
    '-x264-params', 'scenecut=0:b-adapt=0:open-gop=1:b-pyramid=2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { maxBuffer: 1e8 });
} catch { /* no ffmpeg with x264 */ }
const flagged = (b) => execFileSync('ffprobe', ['-v', 'error', '-f', 'mpegts', '-i', 'pipe:0', '-select_streams', 'v', '-show_entries', 'packet=flags', '-of', 'csv=p=0'], { input: b, maxBuffer: 1e8 }).toString().split(/\r?\n/).filter((x) => x.startsWith('K')).length;

test('only pictures that are whole in themselves are passed on as places to start from', opt, () => {
  const l = places(relay), whole = l.filter((x) => x.whole);
  assert.equal(whole.length, 3); assert.ok(l.length >= 10, `${l.length} in all`);
  const near = (list, secs) => list.every((x, i) => !i || Math.abs((x.pts - list[i - 1].pts) / 90000 - secs) < 0.1);
  assert.ok(near(whole, 2), 'every 2 s');
  assert.ok(places(relay, true).length >= 170, 'every picture, when asked');
  const r = run(relay);
  assert.equal(r.g.began, 'whole'); assert.deepEqual(r.notes, []); assert.equal(r.out.length, relay.length, 'nothing is left out');
  assert.ok(flagged(relay) >= 10); assert.equal(flagged(r.out), 3, 'as ffmpeg sees it, which writes what the window gets');
  assert.equal(strict(r.out), '');
  // begun in between, for want of anything better: that one has to do, and it says so
  const late = run(relay.subarray(l.find((x) => !x.whole).pos));
  assert.equal(late.g.began, 'between'); assert.ok(places(late.out)[0].key && !places(late.out)[0].whole); assert.equal(flagged(late.out), flagged(relay) >= 10 ? 3 : 0, 'that one, and the two whole ones after it');
});

test('the note "start here" is found among others in one message, and nothing else is touched; without a whole picture for 20 s it stays', () => {
  const H = Buffer.from([0, 0, 1, 9, 0xf0]);
  // captions first (with a run of zeros, which carries a 3 so that it doesn't look like a beginning), then the note, then one more
  const note = Buffer.from([0, 0, 1, 6, 4, 6, 0xb5, 0, 0, 3, 0, 0, 3, 1, 6, 1, 0xc4, 5, 2, 7, 7, 0x80]);
  const pic = (n, secs, whole) => {
    const pts = Math.round(secs * 90000), es = Buffer.concat([H, whole ? Buffer.alloc(0) : note, Buffer.from([0, 0, 1, whole ? 0x65 : 0x41, 0x88, 0x84, 0x21])]);
    const pes = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1), (pts >> 22) & 255, 1 | ((pts >> 14) & 254), (pts >> 7) & 255, 1 | ((pts << 1) & 254)]), es]);
    const fill = 184 - pes.length, af = Buffer.alloc(fill, 0xff); af[0] = fill - 1; af[1] = 0x40;
    return Buffer.concat([Buffer.from([0x47, 0x41, 0, 0x30 | (n & 15)]), af, pes]);
  };
  const b = Buffer.concat([pic(0, 1, true), pic(1, 2), pic(2, 3), pic(3, 20.5), pic(4, 21.5), pic(5, 22.5), pic(6, 23.5, true)]), r = run(b, 188), was = packets(b), got = packets(r.out);
  assert.equal(got.length, 7);
  const diff = (i) => [...got[i]].map((x, k) => (x === was[i][k] ? null : [was[i][k], x])).filter(Boolean);
  for (const i of [1, 2, 3, 5]) assert.deepEqual(diff(i), [[0x70 & 0x40, 0], [6, 200]], `picture ${i}: the flag, and the note`);
  for (const i of [0, 4, 6]) assert.deepEqual(diff(i), [], `picture ${i}: as it came`);
  assert.deepEqual(places(r.out).map((x) => x.whole), [true, false, true]);
  assert.deepEqual(was, packets(b), 'what was handed in stays as it was');
});

test('what a slice says of its picture', () => {
  const s = (...x) => Buffer.from([0, 0, 1, ...x, 0, 0, 0]);
  assert.equal(says(s(0x65, 0x88)), true); assert.equal(says(s(0x41, 0x9a)), false); assert.equal(says(s(0x67, 0x64)), null);
  assert.equal(says(Buffer.concat([s(0x67, 0x64), s(6, 1), s(0x65, 0x88)])), true);
  assert.equal(says(s(0x26, 1)), true, 'HEVC, IDR'); assert.equal(says(s(0x02, 1)), false, 'HEVC, another'); assert.equal(says(s(0x40, 1)), null, 'HEVC, headers');
});
