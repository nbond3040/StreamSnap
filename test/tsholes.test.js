'use strict';
// Stretches a provider's copy lacks: found, counted, and closed up without putting the sound out of step
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { TsHoles, since } = require('../src/lib/tsholes');

const VIDEO = 256, AUDIO = 257;
const pidOf = (p) => ((p[1] & 31) << 8) | p[2];
function timeOf(p) {
  const s = (p[3] >> 4) & 2 ? 5 + p[4] : 4;
  if (!(p[1] & 0x40) || p[s] || p[s + 1] || p[s + 2] !== 1 || !(p[s + 7] & 0x80)) return null;
  const i = p[s + 7] & 0x40 ? s + 14 : s + 9;
  return (((p[i] >> 1) & 7) * 2 ** 30 + (((p[i + 1] << 8) | p[i + 2]) >> 1) * 2 ** 15 + (((p[i + 3] << 8) | p[i + 4]) >> 1)) / 90000;
}
/** Packets with the stream's clock at each (s from the start). */
function packets(buf) {
  const at = {}, out = []; let first = null;
  for (let i = 0; i < buf.length; i += 188) { const p = buf.subarray(i, i + 188), t = timeOf(p), id = pidOf(p); if (t != null) { at[id] = t; first ??= t; } out.push({ p, id, t: at[id] != null ? at[id] - first : 0 }); }
  return out;
}
const join = (l) => Buffer.concat(l.map((x) => x.p));
function through(h, buf) { const out = []; for (let i = 0; i < buf.length; i += 50000) out.push(Buffer.from(h.push(buf.subarray(i, i + 50000)) || [])); out.push(Buffer.from(h.end() || [])); return Buffer.concat(out); }
/** The longest step between pictures, and between sounds (s), and how far apart the two end. */
function steps(buf) {
  const of = (id) => packets(buf).filter((x) => x.id === id && timeOf(x.p) != null).map((x) => timeOf(x.p)).sort((a, b) => a - b);
  const most = (a) => Math.max(...a.slice(1).map((x, i) => x - a[i])), v = of(VIDEO), a = of(AUDIO);
  return { v: most(v), a: most(a), apart: Math.abs(v[v.length - 1] - a[a.length - 1]) };
}
let made; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssholes-')); test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
function clip(t) {
  if (made) return made;
  const f = path.join(dir, 'a.ts');
  try { execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=24', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=24', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-f', 'mpegts', f]); } catch { t.skip('ffmpeg with libx264 not available'); return null; }
  return made = packets(fs.readFileSync(f));
}
const within = (t, a, z) => t >= a && t < z;

test('a whole stream passes unchanged, byte for byte, and has no holes', (t) => {
  const l = clip(t); if (!l) return;
  const b = join(l), h = new TsHoles({ skip: () => true, onHole: () => assert.fail('no hole there') });
  assert.ok(through(h, b).equals(b)); assert.equal(h.rate(), 0); assert.ok(h.span > 20);
});

test('two holes of 4 s are found, and closed up with picture and sound still together', (t) => {
  const l = clip(t); if (!l) return;
  const seen = [], h = new TsHoles({ skip: () => true, onHole: (x) => seen.push(x) }), b = join(l.filter((x) => !within(x.t, 6, 10) && !within(x.t, 16, 20)));
  const out = through(h, b), s = steps(out);
  assert.equal(out.length, b.length, 'nothing lost');
  assert.deepEqual(seen.map((x) => [Math.round(x.gap), x.skipped, Math.round(x.out)]), [[4, true, 6], [4, true, 12]]);
  assert.ok(s.v < 0.2 && s.a < 0.6 && s.apart < 0.6, JSON.stringify(s));
  assert.ok(h.rate() > 0.25 && h.rate() < 0.4, String(h.rate()));
});

test('one that is to stay is counted and passed on as it is', (t) => {
  const l = clip(t); if (!l) return;
  const seen = [], b = join(l.filter((x) => !within(x.t, 6, 10)));
  assert.ok(through(new TsHoles({ skip: () => false, onHole: (x) => seen.push(x.skipped) }), b).equals(b));
  assert.deepEqual(seen, [false]);
  const watching = new TsHoles({ onHole: (x) => seen.push(x.skipped) }); watching.push(b); watching.end();
  assert.deepEqual(seen, [false, false]);
});

test('only the picture missing, or only the sound: not closed up (it would put them out of step for good)', (t) => {
  const l = clip(t); if (!l) return;
  for (const id of [VIDEO, AUDIO]) {
    const b = join(l.filter((x) => !(x.id === id && within(x.t, 6, 9))));
    assert.ok(through(new TsHoles({ skip: () => true, onHole: () => assert.fail(`not a hole: ${id}`) }), b).equals(b));
  }
});

test('the clock starting over after 26 hours is not a hole', () => {
  assert.equal(since(10, 2 ** 33 - 10), 20); assert.equal(since(2 ** 33 - 10, 10), -20); assert.equal(since(500, 200), 300);
});
