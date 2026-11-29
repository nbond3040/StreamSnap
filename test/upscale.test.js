'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

test('AI upscaling: only when the screen has clearly more pixels than the channel, at most 2x and 4K', () => {
  const up = require('../src/lib/upscale');
  Object.assign(up._state, { ok: true, broken: '', cpuTest: true });
  assert.equal(up.plan(720, 1600), 1440, '2x is the most the network adds');
  assert.equal(up.plan(720, 1080), 1080);
  assert.equal(up.plan(1080, 1200), 0, 'under 1.3x there is nothing to restore');
  assert.equal(up.plan(1080, 2160), 2160);
  assert.equal(up.plan(1080, 4320), 2160, 'never past 4K');
  assert.equal(up.plan(576, 1081), 1080, 'even heights only');
  assert.equal(up.plan(1080, 2016, 60), 1440, 'a 1080p60 channel starts at 1440p, the pixel rate that kept up');
  assert.equal(up.plan(720, 1440, 60), 1440);
  assert.equal(up.plan(1080, 2016, 30), 2016);
  assert.equal(up.plan(1080, 2016, 60, 0), 0, 'learned: this kind of channel could not keep up');
  assert.equal(up.plan(720, 1600, 60, 1080), 1080, 'learned cap');
  assert.equal(up.plan(0, 1600), 0, 'unknown size: leave it');
  up._state.broken = 'x'; assert.equal(up.plan(720, 1600), 0, 'after a failure it stays off');
  up._state.broken = ''; up._state.ok = false; assert.equal(up.plan(720, 1600), 0);
  assert.ok(up.upscaleError('[libplacebo @ 0x1] Failed creating Vulkan device!'));
  assert.ok(!up.upscaleError('Connection refused'));
});

test('live arguments with AI upscaling: Vulkan device first, deinterlace then FSRCNNX, always re-encoded', () => {
  const up = require('../src/lib/upscale');
  Object.assign(up._state, { ok: true, broken: '', cpuTest: false, device: 'NVIDIA' });
  const { ffmpegArgs } = require('../src/lib/live');
  const a = ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 720, interlaced: true }, 0, 1080, 'nvenc', 1440);
  assert.deepEqual(a.slice(a.indexOf('-init_hw_device'), a.indexOf('-init_hw_device') + 4), ['-init_hw_device', 'vulkan=vk:NVIDIA', '-filter_hw_device', 'vk']);
  assert.ok(a.indexOf('-init_hw_device') < a.indexOf('-i'));
  const vf = a[a.indexOf('-vf') + 1];
  assert.match(vf, /^yadif=0:-1:1,format=yuv420p,libplacebo=w=-2:h=1440:.*custom_shader_path=[^:,]*FSRCNNX_x2_8-0-4-1\.glsl:format=yuv420p$/);
  assert.ok(a.includes('h264_nvenc') && !a.includes('copy'), 'an H.264 channel that would be copied is re-encoded when upscaled');
  assert.equal(a[a.lastIndexOf('-b:v') + 1], '30M', 'an upscaled picture only travels inside this computer: plenty of bits');
  assert.equal(a[a.lastIndexOf('-cq') + 1], '19');
  const plain = ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 720 }, 0, 1080, 'nvenc', 0);
  assert.ok(!plain.includes('-init_hw_device') && plain.includes('copy'));
  Object.assign(up._state, { ok: false, device: null });
});

test('the bundled FSRCNNX shader is intact and keeps its licence header', () => {
  const f = fs.readFileSync(path.join(__dirname, '..', 'src', 'shaders', 'FSRCNNX_x2_8-0-4-1.glsl'), 'utf8');
  assert.match(f, /GNU Lesser General Public/);
  assert.equal((f.match(/\/\/!HOOK LUMA/g) || []).length, 14);
  assert.equal(require('crypto').createHash('sha256').update(f).digest('hex'), 'e800dbc5c1c95185cc82216c597724533ff5f2880179f256eef600f03e8dc2ae');
});

test('live feed: the MSE type is read from the stream header, with the real H.264 profile', (t) => {
  global.window = global.window || {};
  const { LiveFeed } = require('../public/msefeed.js');
  let mp4;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssmime-'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-profile:v', 'main', '-level', '3.0', '-c:a', 'libopus', '-strict', '-2',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path.join(dir, 'a.mp4')]);
    mp4 = fs.readFileSync(path.join(dir, 'a.mp4'));
  } catch { return t.skip('ffmpeg with libx264 not available'); }
  assert.equal(LiveFeed.mimeOf(mp4), 'video/mp4; codecs="avc1.4d401e,opus"');
  assert.equal(LiveFeed.mimeOf(mp4.subarray(0, 200)), null, 'not until the whole header is there');
});
