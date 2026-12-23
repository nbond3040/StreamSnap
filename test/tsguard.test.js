'use strict';
// Pictures the window's decoder would give up on don't reach it (lib/tsguard.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { TsGuard, _look } = require('../src/lib/tsguard');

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
