'use strict';
// Enhance for Live TV: a channel with fewer lines than the screen is cleaned up and enlarged on the graphics card instead of by the
// browser. IPTV sports arrive heavily compressed (a 720p60 channel at ~3.5 Mbit/s), so the steps are:
//   1. hqdn3d: a light spatial + temporal denoise at the channel's own size, which calms the compression noise and shimmer
//   2. libplacebo (Vulkan): EWA Lanczos enlargement with anti-ringing (no halos), debanding for gradients
//   3. src/shaders/streamsnap-cas.glsl: gentle contrast-adaptive sharpening of the enlarged picture
// then it's encoded again on the card (NVENC) at a high bitrate. A neural upscaler (FSRCNNX) was tried first: it sharpened the
// compression noise along with the detail and looked worse than the browser's own enlarging on these channels.
// Only when the screen has at least 1.3x the channel's lines and a startup test shows this computer can.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const gpuenc = require('./gpu');
const diag = require('./diag');

const SHADER_SRC = path.join(__dirname, '..', 'shaders', 'streamsnap-cas.glsl');
const state = { checked: false, ok: false, device: null, detail: '', broken: '', used: 0 };
let checking = null;
const force = () => String(process.env.STREAMSNAP_UPSCALE || '').toLowerCase();   // 'force' (testing: allowed without NVENC) | 'off'

/** The shader's path as ffmpeg's filter syntax can take it unquoted (copied somewhere plain if the install path has odd characters). */
let shaderPath = null;
function shader() {
  if (shaderPath) return shaderPath;
  if (/^[\w./-]+$/.test(SHADER_SRC)) return (shaderPath = SHADER_SRC);
  const copy = path.join(os.tmpdir(), 'streamsnap-cas.glsl');
  try { fs.copyFileSync(SHADER_SRC, copy); } catch { /* checked by the test run */ }
  return (shaderPath = copy);
}

/** Options that go before the input: the Vulkan device the filter runs on (the NVIDIA card when there is one). */
const deviceArgs = (dev = state.device) => ['-init_hw_device', `vulkan=vk${dev ? `:${dev}` : ''}`, '-filter_hw_device', 'vk'];

/** The filter chain (see the top of this file). */
const filter = (h) => `hqdn3d=2:1.5:4:3,format=yuv420p,libplacebo=w=-2:h=${h}:upscaler=ewa_lanczos:antiringing=0.8:deband=1:custom_shader_path=${shader()}:format=yuv420p`;

/** Encoder options for an upscaled picture: on the card, at a bitrate that keeps the restored detail (it only travels inside this computer). */
// The usual settings (gpu.js) are sized for converting movies; an upscaled live picture is re-encoded only to cross from ffmpeg to the
// player on this computer, so it gets far more bits (later options win in ffmpeg): sports at 16 Mbit/s smeared the restored detail.
const encodeArgs = (h) => (state.cpuTest ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p']
  : [...gpuenc.nvencArgs(h), '-bf', '0', '-cq', '19', '-b:v', h > 1440 ? '45M' : '30M', '-maxrate', h > 1440 ? '80M' : '60M', '-bufsize', h > 1440 ? '80M' : '60M']);

const runFf = (args, timeout = 30000) => new Promise((resolve) => execFile('ffmpeg', args, { timeout, maxBuffer: 4e6 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));

/** Find out (once) whether this computer can upscale: libplacebo in ffmpeg, a Vulkan device, and the NVIDIA encoder. */
function detect() {
  if (checking) return checking;
  checking = (async () => {
    await gpuenc.detect();
    const f = force();
    state.cpuTest = f === 'force' && !gpuenc._state.nvenc;
    if (f === 'off') state.detail = 'turned off (STREAMSNAP_UPSCALE=off)';
    else if (!gpuenc._state.nvenc && f !== 'force') state.detail = 'needs the NVIDIA encoder';
    else if (!fs.existsSync(SHADER_SRC)) state.detail = 'the sharpening shader is missing from this install';
    else {
      const list = await runFf(['-hide_banner', '-filters'], 10000);
      if (!/\blibplacebo\b/.test(list.stdout)) state.detail = 'this ffmpeg has no libplacebo filter';
      else {
        let last = '';
        for (const dev of ['NVIDIA', '']) {          // the NVIDIA card by name first, then whatever Vulkan offers
          const t0 = Date.now();
          const r = await runFf(['-hide_banner', '-v', 'error', ...deviceArgs(dev), '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24', '-t', '0.5', '-vf', filter(360), ...encodeArgs(360), '-f', 'null', '-']);
          if (!r.err) { state.ok = true; state.device = dev; state.detail = `enhance test ok in ${Date.now() - t0} ms on ${dev || 'the default Vulkan device'}`; break; }
          last = r.stderr.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' | ').slice(0, 200);
        }
        if (!state.ok) state.detail = `test failed: ${last || 'no output'}`;
      }
    }
    state.checked = true;
    diag.log('upscale.detect', { ok: state.ok, device: state.device, detail: state.detail });
    return state;
  })();
  return checking;
}

// How many output pixels a second to aim for at first: 1440p at 60 frames a second kept up on an RTX 4060 laptop GPU (720p60 source),
// 2016p60 from a 1080p60 source didn't (both measured with the heavier neural upscaler that came before). Each channel's format then learns its own limit from the player (`cap`).
const PIXEL_RATE = 2560 * 1440 * 60;

/** The height to upscale a channel of `srcH` (at `fps`) to, for a screen `screenH` pixels tall; 0 = leave it as it is.
 *  `cap`: the most this kind of channel managed here before (0 = it couldn't keep up at all). */
function plan(srcH, screenH, fps = 0, cap) {
  if (!state.ok || state.broken || !srcH || !screenH || cap === 0) return 0;
  if (!state.cpuTest && !gpuenc.useGpu()) return 0;
  let h = Math.min(screenH, srcH * 2, 2160);
  if (fps > 0) h = Math.min(h, Math.floor(Math.sqrt((PIXEL_RATE * 9) / 16 / fps)));
  if (cap > 0) h = Math.min(h, cap);
  h -= h % 2;
  return h >= srcH * 1.3 ? h : 0;                        // under 1.3x the browser's own enlarging is as good
}

/** Did ffmpeg fail because of the upscaler (so the channel should be tried again without it)? */
const upscaleError = (text) => /libplacebo|vulkan|VK_ERROR|custom_shader|spirv|shaderc/i.test(String(text || ''));
function broke(why) { state.broken = String(why || 'failed').slice(0, 200); diag.log('upscale.broken', { why: state.broken }); }

const report = () => ({ available: state.ok && !state.broken, device: state.device, detail: state.detail, broken: state.broken || null, used: state.used });

module.exports = { detect, plan, filter, deviceArgs, encodeArgs, upscaleError, broke, report, _state: state };
