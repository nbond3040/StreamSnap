'use strict';
// Rewinding live TV: the tape on disk (lib/livetape.js), and playing from it (lib/livesession.js). The channel's brightness tells the
// time: 3 steps a second, so a picture says which moment of the broadcast it is.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-tape-'));
process.env.STREAMSNAP_HOME = path.join(dir, 'home'); fs.mkdirSync(process.env.STREAMSNAP_HOME);
const livetape = require('../src/lib/livetape');
const livesession = require('../src/lib/livesession');
const { places } = require('../src/lib/tsguard');
const PORT = 7441, APP = 7442, T0 = Date.now() - 4000, SECS = 76;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mock, app;

before(async () => {
  fs.mkdirSync(path.join(dir, 'hls'));
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=160x90:r=25:d=${SECS},geq=lum='16+3*T':cb=128:cr=128`, '-f', 'lavfi', '-i', `anoisesrc=d=${SECS}:r=48000:seed=5:a=0.3`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-x264-params', 'keyint=50:min-keyint=50:scenecut=0', '-c:a', 'aac', '-b:a', '96k', '-f', 'segment', '-segment_time', '2', '-segment_format', 'mpegts', path.join(dir, 'hls', '%04d.ts')]);
  assert.equal(r.status, 0, String(r.stderr));
  fs.writeFileSync(path.join(dir, 'live.ts'), Buffer.concat(fs.readdirSync(path.join(dir, 'hls')).sort().map((f) => fs.readFileSync(path.join(dir, 'hls', f)))));
  mock = spawn(process.execPath, [path.join(__dirname, 'devmock.js'), String(PORT)], { env: { ...process.env, MOCK_VIDEO_DIR: dir, MOCK_LINEUP: '1', MOCK_HLS_T0: String(T0), MOCK_HLS_BACK: '12' }, stdio: 'ignore' });
  fs.writeFileSync(path.join(process.env.STREAMSNAP_HOME, 'config.json'), JSON.stringify({ xtreamUrl: `http://127.0.0.1:${PORT}`, xtreamUser: 'u', xtreamPass: 'p' }));
  app = require('../src/server').createServer(APP); await new Promise((ok) => app.listen(APP, '127.0.0.1', ok));
});
after(() => { livesession.closeAll(); mock.kill(); app.closeAllConnections(); app.close(); livetape.wipe(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(), 200).unref(); });

/** One request of the player's: read for `ms`, or until it ends. */
async function ask(sid, extra, ms) {
  const res = await fetch(`http://127.0.0.1:${APP}/api/live/stream/101?sid=${sid}&backlog=8${extra}`), parts = [], rd = res.body.getReader(), end = Date.now() + ms;
  assert.equal(res.status, 200);
  let ended = false;
  while (Date.now() < end) { const x = await Promise.race([rd.read(), sleep(end - Date.now()).then(() => null)]); if (!x) break; if (x.done) { ended = true; break; } parts.push(Buffer.from(x.value)); }
  return { at: Number(res.headers.get('x-at')), tape: res.headers.get('x-tape'), join: res.headers.get('x-join'), overlap: Number(res.headers.get('x-join-overlap')) || 0, buf: Buffer.concat(parts), ended, stop: () => rd.cancel().catch(() => {}) };
}
/** What the pictures say: the second of the broadcast of the first and last one, and how many there are. */
function pictures(buf) {
  const f = path.join(dir, `o${Math.random()}.mp4`); fs.writeFileSync(f, buf);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-an', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1e9 }), n = 160 * 90, y = [];
  for (let i = 0; i + n <= r.stdout.length; i += n) { let s = 0; for (let k = i; k < i + n; k += 7) s += r.stdout[k]; y.push((s / Math.ceil(n / 7) - 0) / 1); }
  const secs = (v) => (v <= 0 ? 0 : (v * 219 / 255) / 3);   // (gray is full range: the video's 16-235 stretched)
  return { first: secs(y[0]), last: secs(y[y.length - 1]), n: y.length };
}
// (the stand-in's newest segment is some 13 s into the broadcast when it starts; to within a segment, 2 s)
const inShow = (at) => (at - T0) / 1000 + 13;

test('pausing, going back and going live again: each response is the moment it says it is', { timeout: 60000 }, async () => {
  const live = await ask('tape01', '', 9000); live.stop();
  assert.equal(live.tape, '1');
  const l = pictures(live.buf);
  assert.ok(Math.abs(l.first - inShow(live.at)) < 2.6, `live: shows ${l.first}, says ${inShow(live.at)}`);
  const ss = livesession.get('tape01'), t = ss.status().tape;
  assert.ok(t && t.end - t.start > 12000, JSON.stringify(t));
  // back to a moment: the picture at or just before it (a keyframe every 2 s), straight from the disk, much faster than it plays
  const want = t.start + 7000, back = await ask('tape01', `&from=${want}`, 1500), b = pictures(back.buf);
  assert.equal(back.tape, 'past');
  assert.ok(back.at <= want + 50 && want - back.at < 2200, `asked for ${want - t.start}, got ${back.at - t.start}`);
  assert.ok(Math.abs(b.first - inShow(back.at)) < 2, `shows ${b.first}, says ${inShow(back.at)}`);
  assert.ok(b.n > 100, `${b.n} pictures in 1.5 s`);
  back.stop();
  const other = await ask('tape01', `&from=${t.start + 1500}`, 800), c = pictures(other.buf); other.stop();
  assert.ok(Math.abs((b.first - c.first) - (back.at - other.at) / 1000) < 0.4, `${b.first - c.first} s apart, says ${(back.at - other.at) / 1000}`);
  assert.equal(ss.past, true);
  // the provider closes the connection while the viewer is in the past: it's opened again without the player asking
  const runs = ss.tape.runs.length; ss.active.drop();
  for (let i = 0; i < 60 && ss.tape.runs.length === runs; i++) await sleep(100);
  assert.equal(ss.tape.runs.length, runs + 1, 'on tape again');
  assert.equal(ss.closed, false);
  // played to the end of the first connection: the response ends there, and the next one joins the new connection where it left off
  const near = await ask('tape01', `&from=${ss.tape.runs[runs - 1].t1 - 4000}`, 9000), n = pictures(near.buf);
  assert.equal(near.ended, true, 'ends with the connection');
  const on = await ask('tape01', '&carry=1&ahead=10', 2500), o = pictures(on.buf);
  assert.equal(on.tape, 'past');
  assert.ok(o.first - on.overlap < n.last + 2.3 && o.first >= n.last - on.overlap - 2.3, `ended at ${n.last}, on from ${o.first} (${on.join}, overlap ${on.overlap})`);
  on.stop();
  // and live again
  const now = await ask('tape01', '&live=1', 2500), w = pictures(now.buf); now.stop();
  assert.equal(now.tape, '1'); assert.equal(ss.past, false);
  assert.ok(Date.now() - now.at < 22000, `${Date.now() - now.at} ms behind`);
  assert.ok(Math.abs(w.first - inShow(now.at)) < 2.6, `live: shows ${w.first}, says ${inShow(now.at)}`);
  // tuned away and back: the tape is still there
  const start = ss.tape.start; ss.close();
  const again = await ask('tape02', '', 3000); again.stop();
  assert.equal(livesession.get('tape02').tape.start, start);
  livesession.get('tape02').close();
});

test('the oldest minutes go as new ones come, and a stream whose clock starts again carries on', async () => {
  const files = fs.readdirSync(path.join(dir, 'hls')).sort().map((f) => fs.readFileSync(path.join(dir, 'hls', f))), real = Date.now; let now = real();
  Date.now = () => now;
  try {
    const t = new livetape.Tape([5], 5 * 60000), src = { id: 5, key: '5', p: 0, label: 'P', via: 'ts', epoch: 1, ring: [], pushed: 0, info: async () => ({ video: 'h264' }) };
    let n = 0;
    const second = async (s) => { now += 2000; const buf = files[s % files.length]; src.pushed += buf.length; const e = { n: n++, t: now, mt: now, buf, epoch: src.epoch, end: src.pushed }; src.ring.push(e); if (src.ring.length > 40) src.ring.shift(); t.add(src, e); if (n % 25 === 0) await t.queue; };
    const t0 = now; for (let i = 0; i < 9 * 30; i++) await second(i);   // (the same 76 s again and again: its clock jumps back each time)
    await t.queue; await sleep(0);
    assert.ok(Math.abs(t.end - now) < 3000, `the end is now (${now - t.end})`);
    assert.ok(now - t.start > 4.9 * 60000 && now - t.start < 6.3 * 60000, `${(now - t.start) / 60000} minutes kept`);
    assert.ok(t.start > t0 + 60000);
    const r = t.runs[0], at = t.find(now - 100000);
    assert.equal(at.run, r); assert.ok(Math.abs(r.timeAt(at.pos) - (now - 100000)) < 2600);
    assert.ok(r.tables(at.pos).length >= 376);
    assert.equal((await r.read(at.pos, 188))[0], 0x47, 'at a packet');
    assert.equal(await r.read(r.start - 1000, 188), null, 'gone');
    await sleep(50); assert.equal(fs.readdirSync(t.dir).length, r.chunks.length, 'the files too');
    // another connection: the end of the one before is in it as well
    src.epoch = 2; src.ring = []; src.pushed = 0; await second(3); assert.equal(t.runs.length, 2); assert.equal(t.runs[0].over, true);
    const d = t.dir; await t.remove(); assert.equal(fs.existsSync(d), false);
  } finally { Date.now = real; }
});

test('a broadcast with two kinds of keyframes: started from one that is whole in itself, and how much comes before the moment asked for', async (c) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=18', '-f', 'lavfi', '-i', 'sine=d=18', '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '3', '-g', '30', '-force_key_frames', 'expr:gte(t,n_forced*6)', '-forced-idr', '1',
    '-x264-params', 'scenecut=0:b-adapt=0:open-gop=1:b-pyramid=2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { maxBuffer: 1e8 });
  if (r.status) return c.skip('ffmpeg with libx264 not available');
  const real = Date.now; let now = real(); Date.now = () => now;
  const t = new livetape.Tape([6], 5 * 60000);
  try {
    const src = { id: 6, key: '6', p: 0, label: 'P', via: 'ts', epoch: 1, ring: [], pushed: 0, info: async () => ({ video: 'h264' }) }, b = r.stdout, step = 5003;   // (cut anywhere, also within a packet)
    const first = now; let n = 0;
    for (let i = 0; i < b.length; i += step) { now = first + Math.round(i / b.length * 18000); const buf = b.subarray(i, i + step); src.pushed += buf.length; const e = { n: n++, t: now, mt: now, buf, epoch: 1, end: src.pushed }; src.ring.push(e); if (src.ring.length > 40) src.ring.shift(); t.add(src, e); if (n % 25 === 0) await t.queue; }
    await t.queue; await sleep(0);
    const run = t.runs[0], keys = run.marks.filter((m) => m.key), whole = run.marks.filter((m) => m.whole), truth = places(b);
    assert.deepEqual(keys.map((m) => m.pos), truth.map((x) => x.pos), 'every one of them, wherever the pieces were cut');
    assert.deepEqual(whole.map((m) => m.pos), truth.filter((x) => x.whole).map((x) => x.pos)); assert.equal(whole.length, 3);
    const when = (m) => m.c + run.shift, want = when(whole[1]) + 3500;
    const near = t.find(want), own = t.find(want, false, true);
    assert.ok(want - run.timeAt(near.pos) < 1100, 'any keyframe: at most a second before');
    assert.equal(own.pos, whole[1].pos); assert.ok(Math.abs(own.lead - 3.5) < 0.05, `${own.lead}`);
    assert.equal(t.find(want, true, true).pos, whole[2].pos, 'after it: the next such one'); assert.ok(run.timeAt(t.find(want, true).pos) - want < 1100);
    for (const m of keys) m.whole = false;
    assert.equal(t.find(want, false, true).pos, near.pos, 'none of that kind: any will do');
  } finally { Date.now = real; await t.remove(); }
});

test('off means off, and what a crash left behind is removed', () => {
  assert.equal(livetape.open({ liveRewind: 'off' }, [1]), null);
  const root = path.join(dir, 'root'); fs.mkdirSync(path.join(root, '999999-0a0b0c0d'), { recursive: true }); fs.mkdirSync(path.join(root, 'something else'));
  livetape.sweep(root);
  assert.deepEqual(fs.readdirSync(root), ['something else']);
});
