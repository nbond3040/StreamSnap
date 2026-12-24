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
  // with seconds in hand, from a picture that is whole in itself, if there is one near enough (here all of them are, so the same one)
  assert.deepEqual(await align.joinPoint(A, B, { room: 10 }), j);
  // and where only every sixth keyframe is, that one, as far as the seconds in hand go
  const rl = path.join(dir, 'r.ts');
  execFileSync('ffmpeg', ['-v', 'error', '-i', ts, '-t', '50', '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '3', '-g', '25', '-force_key_frames', 'expr:gte(t,n_forced*6)', '-forced-idr', '1',
    '-x264-params', 'scenecut=0:b-adapt=0:open-gop=1:b-pyramid=2', '-c:a', 'copy', '-f', 'mpegts', rl]);
  const R = fs.readFileSync(rl), { places } = require('../src/lib/tsguard'), whole = places(R).filter((x) => x.whole).map((x) => x.pos), any = await align.joinPoint(A, R), own = await align.joinPoint(A, R, { room: 12 });
  assert.ok(whole.includes(own.pos) && own.overlap > any.overlap && own.overlap <= 12, JSON.stringify([any, own]));
  assert.deepEqual(await align.joinPoint(A, R, { room: 0.5 }), any);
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

test('align: how much later one copy carries its sound against its picture than another (lip-sync between copies)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssav-'));
  const S = path.join(dir, 's.ts'), B = path.join(dir, 'b.ts');
  try {
    // an ever-changing picture and speech-like sound; B: the same, its sound 0.4 s later, on another clock
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'life=s=320x180:mold=10:r=30:ratio=0.08:death_color=#000000:life_color=#00ff88:seed=7,format=yuv420p',
      '-f', 'lavfi', '-i', "aevalsrc='if(eq(mod(n\\,800)\\,0)\\,st(1\\,random(2))\\,0)+(random(0)*2-1)*(0.02+0.7*ld(1))':s=8000",
      '-t', '50', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', '-f', 'mpegts', S]);
    execFileSync('ffmpeg', ['-v', 'error', '-i', S, '-itsoffset', '0.4', '-i', S, '-map', '0:v', '-map', '1:a', '-c', 'copy', '-output_ts_offset', '100', '-f', 'mpegts', B]);
  } catch { return t.skip('ffmpeg with libx264 not available'); }
  const starts = (f) => Object.fromEntries(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'csv=p=0', f]).toString().trim().split('\n').map((l) => l.split(',')).map(([k, v]) => [k, Number(v)]));
  const s = starts(S), b = starts(B), want = (b.audio - s.audio) - (b.video - s.video);   // (ffmpeg re-zeroes the copy: about 0.53, not 0.4)
  const cut = (f, x, y) => { const buf = fs.readFileSync(f), a = Math.floor((buf.length * x) / 188) * 188, e = Math.floor((buf.length * y) / 188) * 188; return buf.subarray(a, e); };
  const A = cut(S, 0.15, 0.65);   // byte stretches, like a source's ring
  const r = await align.avOffset(A, cut(B, 0.08, 0.9));
  assert.ok(r && Math.abs(r.rel - want) < 0.03, `${JSON.stringify(r)} want ${want.toFixed(3)}`);
  const same = await align.avOffset(A, cut(S, 0.05, 0.9));
  assert.ok(same && Math.abs(same.rel) < 0.03, JSON.stringify(same));
  // the other copy lacks two stretches: still in step (it came out at two seconds, and the sound was moved by that at the switch)
  const whole = cut(S, 0.05, 0.9), n = (x) => Math.floor(whole.length * x / 188) * 188;
  const holes = await align.avOffset(A, Buffer.concat([whole.subarray(0, n(0.25)), whole.subarray(n(0.3), n(0.5)), whole.subarray(n(0.55))]));
  assert.ok(!holes || Math.abs(holes.rel) < 0.05, JSON.stringify(holes));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('align: ffprobe\'s packet list read the same with Windows line endings (every join there fell back to the clock)', () => {
  const text = '0,0.100000,564,K__\n1,0.120000,1128,K__\n0,0.140000,1692,___\n0,video\n1,audio\n';
  const unix = align.parsePackets(text), win = align.parsePackets(text.replace(/\n/g, '\r\n'));
  assert.equal(unix.length, 3);
  assert.deepEqual(win, unix);
  assert.deepEqual(win.map((p) => [p.v, p.key]), [[true, true], [false, true], [true, false]]);
});

test('sound that fits everywhere (a tone, a loop) says nothing against a backup; a tone against a program does', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-steady-')), make = (name, sound) => { const f = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', sound, '-t', '24', '-c:a', 'aac', '-f', 'mpegts', f]); return fs.readFileSync(f); };
  let tone, tone2, loop, loop2, talk;
  try {
    tone = make('a.ts', 'sine=f=440'); tone2 = make('b.ts', 'sine=f=440:r=48000'); loop = make('c.ts', 'aevalsrc=0.4*sin(880*PI*t)*lt(mod(t\\,1)\\,0.5)'); loop2 = make('d.ts', 'aevalsrc=0.4*sin(880*PI*t)*lt(mod(t+0.3\\,1)\\,0.5)');
    talk = make('e.ts', 'aevalsrc=(random(0)*2-1)*abs(sin(t*3.1)*sin(t*7.7)*sin(t*1.3))');
  } catch { return t.skip('no ffmpeg'); }
  return (async () => {
    assert.equal(await align.lineup(tone, tone2), null); assert.equal(await align.lineup(loop, loop2), null); assert.deepEqual(await align.lineup(tone, talk), { same: false });
  })();
});
