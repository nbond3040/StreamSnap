'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const align = require('../src/lib/align');

test('align: loudness patterns line up at the right lag, and unrelated ones don\'t', () => {
  let seed = 9; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const b = Float64Array.from({ length: 4000 }, () => Math.floor(rnd() * 4));   // 40 s of "speech" loudness
  const a = b.slice(1500, 2500);
  assert.equal(align.match(a, b).lag, 1500);
  assert.equal(align.match(a, b.slice(0, 2100)).lag, 1500, 'B behind: A runs past its end');
  const other = Float64Array.from({ length: 4000 }, () => Math.floor(rnd() * 4));
  assert.equal(align.match(a, other), null);
  assert.equal(align.match(new Float64Array(1000).fill(1), b), null, 'silence matches nothing');
});

test('align: the join carries on exactly where the other stream left off', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssalign-'));
  const ts = path.join(dir, 'a.ts');
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=60', '-f', 'lavfi',
      // speech-like: a new random loudness every 0.1 s
      '-i', "aevalsrc='if(eq(mod(n\\,800)\\,0)\\,st(1\\,random(2))\\,0)+(random(0)*2-1)*(0.02+0.7*ld(1))':s=8000:d=60",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', ts]);
  } catch { return t.skip('ffmpeg with libx264 not available'); }
  const full = fs.readFileSync(ts);
  const pk = await align.packets(full);
  const at = (s) => Math.floor(pk.find((p) => p.pts >= pk[0].pts + s).pos / 188) * 188;
  const A = full.subarray(at(10), at(30)), B = full.subarray(at(5), at(50));   // B has the same broadcast, starting earlier
  const aStart = (await align.packets(A)).find((p) => !p.v).pts, aEnd = aStart + (await align.envelope(A)).length / align.RATE;
  const j = await align.joinPoint(A, B);
  assert.ok(j, 'found');
  const bp = await align.packets(B.subarray(j.pos));
  assert.ok(bp[0].v && bp[0].key, 'starts on a keyframe');
  const t0 = Math.min(...bp.slice(0, 30).map((p) => p.pts));
  assert.ok(Math.abs(t0 + j.overlap - aEnd) < 0.05, `joins ${((t0 + j.overlap - aEnd) * 1000).toFixed(0)} ms off`);
  assert.ok(j.aheadBy > 15, 'B is ahead of where A left off');
  // the background check: same broadcast, and how far ahead; a different one (other audio) doesn't line up; too little: can't tell
  const l = await align.lineup(A, B);
  assert.ok(l.same && Math.abs(l.aheadBy - j.aheadBy) < 0.5, JSON.stringify(l));
  const other = path.join(dir, 'b.ts');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=40', '-f', 'lavfi',
    '-i', "aevalsrc='if(eq(n\\,0)\\,st(4\\,777)+st(5\\,4242)\\,0)*0+if(eq(mod(n\\,800)\\,0)\\,st(1\\,random(4))\\,0)+(random(5)*2-1)*(0.02+0.7*ld(1))':s=8000:d=40",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', other]);
  assert.deepEqual(await align.lineup(A, fs.readFileSync(other)), { same: false });
  assert.equal(await align.lineup(A, B.subarray(0, 200000)), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
