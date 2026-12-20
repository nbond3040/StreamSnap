'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-vsr-'));   // config.videoEncoder: default (auto)
const vsr = require('../src/lib/vsr');
const gpu = require('../src/lib/gpu');
const live = require('../src/lib/live');

const ready = () => { Object.assign(gpu._state, { nvenc: true, disabled: '', restUntil: 0 }); Object.assign(vsr._state, { ok: true, broken: '' }); };
const ch = (o = {}) => ({ video: 'h264', audio: 'aac', interlaced: false, width: 1280, height: 720, fps: 60, rate: '60000/1001', ...o });

test('VSR plan: channels under 1080 lines are enlarged to 1080p, keeping their shape; the rest play as usual', () => {
  ready();
  assert.deepEqual(vsr.plan(ch(), { mode: 'streaming' }), { inW: 1280, inH: 720, outW: 1920, outH: 1080, rate: '60000/1001', mode: 'streaming', matrix: '709' });
  assert.equal(vsr.plan(ch({ width: 720, height: 576, fps: 25, rate: '25/1' }), { mode: 'ultra' }).matrix, '601', 'SD colours');
  assert.equal(vsr.plan(ch({ width: 720, height: 576, interlaced: true, fps: 25, rate: '25/1' }), { mode: 'ultra' }).outW, 1350, '4:3-ish SD keeps its shape (even width)');
  assert.equal(vsr.plan(ch({ width: 1920, height: 1080 }), { mode: 'ultra' }), null, 'a 1080p channel is left alone (and keeps being copied)');
  assert.equal(vsr.plan(ch({ width: 1440, height: 1080, interlaced: true }), { mode: 'ultra' }), null, '1080i too');
  assert.equal(vsr.plan(ch({ width: 1706, height: 960 }), { mode: 'ultra' }), null, 'under 1.2x there is nothing to gain');
  assert.equal(vsr.plan(ch(), { mode: 'streaming', maxH: 720 }), null, 'not when the player lowered the quality');
  assert.equal(vsr.plan(ch({ width: 320, height: 180 }), { mode: 'ultra' }), null, 'too small for the model');
  assert.equal(vsr.plan(ch({ width: 426, height: 240 }), { mode: 'ultra' }).outH, 960, 'at most 4x');
  assert.equal(vsr.plan(ch(), { mode: 'streaming', maxFps: 30 }).rate, '30', 'the 30 fps cap applies as it does without VSR');
  assert.equal(vsr.plan(ch({ rate: '' }), { mode: 'ultra' }), null, 'an unknown frame rate: as usual');
  assert.equal(vsr.plan(ch({ width: 0 }), { mode: 'ultra' }), null, 'an unknown size: as usual');
  assert.equal(vsr.plan(ch(), { mode: 'denoise' }), null, 'only the two models offered');
  assert.equal(vsr.plan(ch(), { mode: 'ultra', skip: ['720p60'] }), null, 'a kind of channel the card could not keep up with');
  assert.ok(vsr.plan(ch(), { mode: 'ultra', skip: ['720p30'] }));
  vsr._state.broken = 'x'; assert.equal(vsr.plan(ch(), { mode: 'ultra' }), null, 'after a failure it stays off');
  ready(); gpu._state.nvenc = false; assert.equal(vsr.plan(ch(), { mode: 'ultra' }), null, 'needs the NVIDIA encoder');
  ready(); vsr._state.ok = false; assert.equal(vsr.plan(ch(), { mode: 'ultra' }), null, 'needs the SDK working');
  ready();
});

test('VSR format key matches what the player remembers', () => {
  assert.equal(vsr.formatKey(ch()), '720p60');
  assert.equal(vsr.formatKey(ch({ height: 1080, interlaced: true, fps: 30 })), '1080i30');
  assert.equal(vsr.formatKey({}), '');
});

test('VSR arguments: the decoder\'s own NV12 at a steady rate, sound beside it, NV12 straight into NVENC and the usual MP4', () => {
  ready();
  const p = vsr.plan(ch({ interlaced: true }), { mode: 'streaming' });
  const io = { rgbOut: '/x/decoded', rgbIn: '/x/enlarged', audioOut: '/x/sound', audioIn: '/x/sound' };
  const { decode, encode } = live.vsrArgs('pipe:0', ch({ interlaced: true }), 250, p, io);
  assert.equal(decode[decode.indexOf('-vf') + 1], 'yadif=0:-1:1,fps=fps=60000/1001:start_time=0,scale=1280:720,format=nv12');
  assert.ok(decode.indexOf('-f') < decode.indexOf('-i'), 'mpegts input options before -i');
  assert.equal(decode[decode.indexOf('rawvideo') + 1], '/x/decoded');
  assert.equal(decode[decode.lastIndexOf('-af') + 1], 'aresample=async=1000:first_pts=0,adelay=250:all=1', 'the sound starts at 0 too, with the A/V offset');
  assert.equal(decode[decode.length - 1], '/x/sound');
  assert.deepEqual(encode.slice(encode.indexOf('-pix_fmt'), encode.indexOf('-pix_fmt') + 8), ['-pix_fmt', 'nv12', '-video_size', '1920x1080', '-framerate', '60000/1001', '-i', '/x/enlarged']);
  assert.ok(encode.includes('h264_nvenc'));
  assert.equal(encode[encode.indexOf('-vf') + 1], 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', 'labels only: no conversion left in the encoder');
  assert.ok(!encode.includes('-colorspace'), 'as output options ffmpeg converts the whole picture');
  assert.deepEqual(encode.slice(-3), ['-frag_duration', '1000000', 'pipe:1']);
  const silent = live.vsrArgs('pipe:0', ch({ audio: '' }), 0, p, io);
  assert.ok(!silent.decode.includes('nut') && !silent.encode.includes('nut'), 'no sound: no sound link');
});

test('the usual live arguments are unchanged by the refactor', () => {
  const a = live.ffmpegArgs('pipe:0', ch({ video: 'mpeg2video', audio: 'opus' }), 0, 1080, 'cpu', 0);
  assert.ok(a.includes('libx264'));
  assert.equal(a[a.indexOf('-c:a') + 1], 'copy', 'Opus with no offset is copied');
  const b = live.ffmpegArgs('pipe:0', ch({ audio: 'aac' }), -300, 1080, 'cpu', 0);
  assert.equal(b[b.indexOf('-c:v') + 1], 'copy');
  assert.equal(b[b.indexOf('-af') + 1], 'aresample=async=1000:first_pts=0,atrim=start=0.300,asetpts=PTS-STARTPTS');
  assert.deepEqual(b.slice(-11), ['-avoid_negative_ts', 'make_zero', '-flush_packets', '1', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1']);
});

test('VSR errors are told apart from other failures', () => {
  assert.ok(vsr.vsrError('vsr: Traceback (most recent call last):'));
  assert.ok(vsr.vsrError('NVCV_ERR_CUDA'));
  assert.ok(!vsr.vsrError('[h264 @ 0x1] non-existing PPS 0 referenced'));
  assert.ok(!vsr.vsrError('Connection refused'));
});

test('the worker says plainly when the SDK is missing, instead of failing', () => {
  let py = 'python3';
  try { execFileSync(py, ['--version']); } catch { return; }
  const out = execFileSync(py, ['-I', path.join(__dirname, '..', 'src', 'vsr', 'worker.py'), '--check'], { env: { ...process.env, PYTHONPATH: '' } }).toString();
  const j = JSON.parse(out.trim());
  assert.equal(j.ok, false);
  assert.match(j.error, /ModuleNotFoundError|No module/);
});

// (Linux only: the SDK's own Python environment; on Windows the NVIDIA driver does VSR, so there's nothing installed to break)
test('VSR after a system upgrade (Fedora 45): installed but its Python gone is "broken", not "not installed", and says what to do', { skip: process.platform === 'win32' && 'Linux only' }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-vsrdata-'));
  const was = { xdg: process.env.XDG_DATA_HOME, py: process.env.STREAMSNAP_VSR_PYTHON };
  process.env.XDG_DATA_HOME = data; delete process.env.STREAMSNAP_VSR_PYTHON;
  t.after(() => { if (was.xdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = was.xdg; if (was.py !== undefined) process.env.STREAMSNAP_VSR_PYTHON = was.py; vsr.recheck().catch(() => {}); });
  assert.equal(vsr.installState(), 'none');
  const bin = path.join(data, 'streamsnap', 'vsr', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync('/usr/bin/python3.0-gone', path.join(bin, 'python'));   // what the upgrade leaves: a link to a removed Python
  assert.equal(vsr.installState(), 'broken');
  // with the NVIDIA encoder there, the check says why and how to fix it, and the report keeps the button (installed)
  gpu._state.nvenc = true;
  t.after(() => { gpu._state.nvenc = false; });
  const real = gpu.detect; gpu.detect = async () => gpu._state;
  t.after(() => { gpu.detect = real; });
  await vsr.recheck();
  const r = vsr.report();
  assert.equal(r.available, false);
  assert.equal(r.installed, process.platform !== 'win32');
  assert.equal(r.stale, true);
  assert.match(r.reason, /Python was updated.*install-vsr\.sh again/);
});
