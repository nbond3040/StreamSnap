'use strict';
// Skipping or resuming in a converted (remuxed) stream must keep picture and sound together. The source has a keyframe only every
// 10 s and a different tone in every second, so any offset between what is heard and what is shown shows up as a number of seconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { compatArgs } = require('../src/server');

const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

test('after a seek the sound and the picture start at the same place', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-seek-'));
  const src = path.join(dir, 'src.mkv'), out = path.join(dir, 'out.mp4');
  const gen = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=24', '-f', 'lavfi', '-i',
    "aevalsrc='sin(2*PI*(500+150*mod(floor(t),20))*t)*lt(mod(t,1),0.2)':s=48000:c=stereo", '-t', '90', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '240', '-bf', '3',
    '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '192k', '-f', 'matroska', src]);
  assert.equal(gen.status, 0);
  const keyframes = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', src]).stdout.toString()
    .split('\n').filter((l) => /K/.test(l)).map((l) => +l.split(',')[0]);
  const info = { video: 'h264', eightBit: true, audio: 'ac3', audioIndex: 0, height: 90 };

  // how many seconds the sound is ahead of the picture at the start of the output, from the tones and the first picture timestamp
  const measure = (t) => {
    const { args } = compatArgs(src, info, { t });
    args.splice(args.indexOf('-f'), 0, '-t', '14');          // enough to hear a beep
    args[args.length - 1] = out;
    assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
    const vs = +spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-read_intervals', '%+#1', '-of', 'csv=p=0', out]).stdout.toString().split('\n')[0];
    const pcm = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-vn', '-t', '14', '-f', 'f32le', '-ac', '1', '-ar', '8000', '-'], { maxBuffer: 1e8 }).stdout;
    const f = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length >> 2);
    let s = f.findIndex((v) => Math.abs(v) > 0.1);
    assert.ok(s >= 0, 'sound present');
    let z = 0; const n = 960;
    for (let i = s + 200; i < s + 200 + n; i++) if ((f[i - 1] < 0) !== (f[i] < 0)) z++;
    const sec = (((Math.round((z / 2 / (n / 8000) - 500) / 150)) % 20) + 20) % 20, K = [...keyframes].reverse().find((x) => x <= t);
    let beepAt = Math.round((t - sec) / 20) * 20 + sec; while (beepAt < K - 1) beepAt += 20; while (beepAt > K + 14) beepAt -= 20;
    const heard = beepAt, shown = K + (s / 8000 - vs);
    return heard - shown;
  };
  for (const t of [37.3, 62.9, 14.2]) assert.ok(Math.abs(measure(t)) < 0.35, `at ${t}s the sound is ${measure(t).toFixed(2)} s from the picture`);
});

test('a converted stream keeps the film’s own time, whichever keyframe it starts on', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  // every picture carries its own number as 12 black and white bars; B-frames, a keyframe every 5 s, and sound that needs converting
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-clock-')), src = path.join(dir, 'src.mkv'), out = path.join(dir, 'out.mp4'), W = 192, H = 32, N = 24 * 40;
  const raw = Buffer.alloc(N * W * H * 3 / 2, 128);
  for (let f = 0; f < N; f++) for (let y = 0; y < H; y++) for (let b = 0; b < 12; b++) raw.fill(f >> b & 1 ? 235 : 16, f * W * H * 1.5 + y * W + b * 16, f * W * H * 1.5 + y * W + b * 16 + 16);
  const gen = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', '24', '-i', '-', '-f', 'lavfi', '-i', 'sine=440:sample_rate=48000:duration=40',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '120', '-sc_threshold', '0', '-bf', '3', '-c:a', 'ac3', '-f', 'matroska', src], { input: raw, maxBuffer: 1e8 });
  assert.equal(gen.status, 0, String(gen.stderr));
  const first = (opts, media = {}) => {
    const { args } = compatArgs(src, { video: 'h264', eightBit: true, audio: 'ac3', audioIndex: 0, height: H, ...media }, opts);
    args.splice(args.lastIndexOf('-f'), 0, '-t', String(opts.clock ? opts.t + 4 : 4)); args[args.length - 1] = out;
    assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
    const says = +spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-read_intervals', '%+#1', '-of', 'csv=p=0', out]).stdout.toString().split(/[\n,]/)[0];
    const px = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 1e8 }).stdout;
    let n = 0; for (let b = 0; b < 12; b++) if (px[W * 16 + b * 16 + 8] > 128) n |= 1 << b;
    return { film: n / 24, says };
  };
  for (const t of [0, 12, 15, 33.4]) for (const media of [{}, { eightBit: false }]) {   // copied; re-encoded
    const r = first({ t, clock: true }, media);
    assert.ok(Math.abs(r.says - 10 - r.film) < 0.01, `asked for ${t}: the picture is ${r.film} s, the stream says ${(r.says - 10).toFixed(3)}`);
    assert.ok(r.film <= t + 0.05 && t - r.film < 10.1, `asked for ${t}: starts at ${r.film}`);
  }
  // without the film's clock the keyframe's own time is passed: it has to start on that one, not on the one before
  for (const t of [5, 15]) assert.equal(first({ t }).film, t);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compat arguments: copied video starts on a keyframe without trimming the audio, transcoded video is cut exactly', () => {
  const copy = compatArgs('u', { video: 'h264', eightBit: true, audio: 'ac3' }, { t: 30 });
  assert.equal(copy.copyVideo, true);
  assert.ok(copy.args.includes('-noaccurate_seek'));
  assert.ok(!copy.args.join(' ').includes('first_pts'), 'trimming the audio to start at t desynchronises it from the keyframe-aligned video');
  assert.ok(!copy.args.includes('-reconnect'), 'a local file needs no reconnecting');
  const remote = compatArgs('https://host/file.mkv', { video: 'h264', eightBit: true, audio: 'ac3' }, { t: 30, delay: 0.2 });
  assert.equal(remote.args.filter((x) => x === '-reconnect_on_network_error').length, 2, 'both inputs reconnect after a dropped connection');
  assert.ok(remote.args.indexOf('-reconnect') < remote.args.indexOf('-i'), 'reconnect options come before the input');
  const hevc = compatArgs('u', { video: 'hevc', audio: 'ac3', height: 2160 }, { t: 30 });
  assert.equal(hevc.copyVideo, false);
  assert.ok(!hevc.args.includes('-noaccurate_seek'));
  assert.ok(hevc.args.join(' ').includes('libx264'));
});

test('compat arguments on the graphics card: decode with CUDA, 8-bit H.264 from NVENC, copied video never touches the card', () => {
  const g = compatArgs('https://host/file.mkv', { video: 'hevc', eightBit: false, audio: 'eac3', height: 2160 }, { t: 30, delay: 0.3, encoder: 'nvenc', hwDecode: true });
  const a = g.args, j = a.join(' ');
  assert.equal(g.encoder, 'nvenc');
  assert.ok(j.includes('-c:v h264_nvenc') && !j.includes('libx264'));
  assert.equal(a.filter((x) => x === '-hwaccel').length, 1, 'only the video input is decoded on the card');
  assert.ok(a.indexOf('-hwaccel') < a.indexOf('-i'));
  assert.match(a[a.indexOf('-vf') + 1], /^scale=-2:'min\(1080,ih\)':flags=bilinear,format=yuv420p$/, '4K is scaled down and 10-bit becomes 8-bit');
  const noDec = compatArgs('u', { video: 'mpeg4', audio: 'mp3', height: 480 }, { encoder: 'nvenc', hwDecode: false });
  assert.ok(!noDec.args.includes('-hwaccel'));
  assert.equal(noDec.args[noDec.args.indexOf('-vf') + 1], 'format=yuv420p');
  const copy = compatArgs('u', { video: 'h264', eightBit: true, audio: 'ac3' }, { encoder: 'nvenc', hwDecode: true });
  assert.equal(copy.encoder, 'copy');
  assert.ok(!copy.args.includes('-hwaccel') && !copy.args.join(' ').includes('nvenc'));
  assert.equal(compatArgs('u', { video: 'hevc', audio: 'ac3', height: 1080 }, {}).encoder, 'x264');
});

test('graphics card: errors from the card send work to the processor, a failure rests the card, three in a row turn it off', () => {
  const gpu = require('../src/lib/gpu');
  assert.ok(gpu.gpuError('[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10)'));
  assert.ok(gpu.gpuError('[AVHWDeviceContext @ 0x1] Cannot load libcuda.so.1'));
  assert.ok(!gpu.gpuError('https://host/x.mkv: Server returned 404 Not Found'));
  const st = gpu._state;
  Object.assign(st, { checked: true, nvenc: true, cudaDecode: true, failures: 0, disabled: '', restUntil: 0 });
  assert.equal(gpu.useGpu(), true);
  gpu.failed('boom');
  assert.equal(gpu.useGpu(), false, 'rests after a failure');
  st.restUntil = 0; assert.equal(gpu.useGpu(), true);
  gpu.failed('boom'); gpu.failed('boom');
  st.restUntil = 0;
  assert.equal(gpu.useGpu(), false, 'off after three failures in a row');
  assert.ok(gpu.report().disabled);
  Object.assign(st, { failures: 0, disabled: '', restUntil: 0, nvenc: false });
});

test('live conversion on the graphics card keeps deinterlacing and scaling', () => {
  const { ffmpegArgs } = require('../src/lib/live');
  const a = ffmpegArgs('http://x/1.ts', { video: 'mpeg2video', audio: 'mp2', interlaced: true, height: 1080 }, 0, 720, 'nvenc');
  assert.ok(a.includes('h264_nvenc') && !a.includes('libx264'));
  assert.equal(a[a.indexOf('-vf') + 1], "yadif=0:-1:1,scale=-2:'min(720,ih)',format=yuv420p");
  assert.ok(ffmpegArgs('http://x/1.ts', { video: 'h264', audio: 'aac', height: 1080 }, 0, 1080, 'nvenc').includes('copy'));
});

test('a picture with an empty part, as where a release was put together from pieces, is mended on the way; short pieces, so that playing starts soon', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-mend-')), src = path.join(dir, 'src.mkv'), odd = path.join(dir, 'odd.mkv'), out = path.join(dir, 'out.mp4');
  assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=12', '-f', 'lavfi', '-i', 'sine=d=12', '-c:v', 'libx264', '-g', '240', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', src]).status, 0);
  // four zero bytes in front of one picture: a part of length nothing (the sizes around it are put right)
  const d = fs.readFileSync(src), vint = (i, keep) => { const n = Math.clz32(d[i]) - 23; let v = keep ? d[i] : d[i] & (0xff >> n); for (let k = 1; k < n; k++) v = v * 256 + d[i + k]; return [v, n]; };
  const put = (p, m, v) => { for (let q = m - 1; q >= 0; q--) { d[p + q] = v % 256; v = Math.floor(v / 256); } d[p] |= 0x80 >> (m - 1); };
  let i = d.indexOf(Buffer.from('1F43B675', 'hex')), cl = null; const pics = [];
  while (i < d.length - 12) { const [id, n] = vint(i, true), [size, m] = vint(i + n, false), at = i + n + m; if (id === 0x1F43B675) { cl = [i + n, m, size]; i = at; continue; } if (id === 0xA3 && d[at] === 0x81 && size > 200 && size < 16000) pics.push({ cl, sz: i + n, m, size, at: at + 4 }); i = at + size; }
  const k = pics[pics.length >> 1]; put(k.cl[0], k.cl[1], k.cl[2] + 4); put(k.sz, k.m, k.size + 4);
  fs.writeFileSync(odd, Buffer.concat([d.subarray(0, k.at), Buffer.alloc(4), d.subarray(k.at)]));
  const { args } = compatArgs(odd, { video: 'h264', eightBit: true, audio: 'ac3', audioIndex: 0, height: 90 }, { t: 0, clock: true }); args[args.length - 1] = out;
  assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
  const b = fs.readFileSync(out), count = (n) => { let c = 0; for (let p = b.indexOf(n); p >= 0; p = b.indexOf(n, p + 4)) c++; return c; };
  assert.ok(count('moof') >= 20, `${count('moof')} pieces for 12 s`);
  // every picture in it is made of whole parts, end to end: what the browser insists on
  const pk = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,size', '-of', 'csv=p=0', out]).stdout.toString().trim().split('\n').map((l) => l.split(',').map(Number));
  assert.ok(pk.length >= 287, `${pk.length} pictures`);
  for (const [size, pos] of pk) { let p = pos; while (p + 4 <= pos + size) { const n = b.readUInt32BE(p); assert.ok(n > 0, 'no empty part'); p += 4 + n; } assert.equal(p, pos + size); }
});

test('with the film’s own times, asked for a scene’s first picture it begins with that one', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-exact-')), src = path.join(dir, 'src.mkv'), out = path.join(dir, 'out.mp4');
  for (const bf of ['3', '0']) for (const [t, k] of [[10, 10], [9.8, 0], [20, 20], [14, 10]]) {
    if (t === 10) assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=30', '-f', 'lavfi', '-i', 'sine=d=30', '-c:v', 'libx264', '-g', '240', '-bf', bf, '-pix_fmt', 'yuv420p', '-c:a', 'ac3', src]).status, 0);
    const { args } = compatArgs(src, { video: 'h264', eightBit: true, audio: 'ac3', audioIndex: 0, height: 90 }, { t, clock: true }); args[args.length - 1] = out;
    assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
    const says = +spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-read_intervals', '%+#1', '-of', 'csv=p=0', out]).stdout.toString().split(/[\n,]/)[0];
    // (ffprobe adds two pictures' time where there are B-frames)
    assert.ok(Math.abs(says - 10 - k) < 0.1, `asked for ${t}: begins at ${says - 10}`);
  }
});
