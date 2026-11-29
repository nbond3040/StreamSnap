'use strict';
// AI upscaling for Live TV. A channel sent at 720p (or 1080i) is enlarged on the graphics card by FSRCNNX, a small neural network
// trained to restore detail when doubling an image (src/shaders, LGPL-3.0, by igv), run through ffmpeg's libplacebo filter on
// Vulkan, then encoded again on the card (NVENC) at a high bitrate. It only runs when the screen has more pixels than the channel
// (the network needs at least a 1.3x enlargement to have anything to add) and only when a startup test shows this computer can.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const gpuenc = require('./gpu');
const diag = require('./diag');

const SHADER_SRC = path.join(__dirname, '..', 'shaders', 'FSRCNNX_x2_8-0-4-1.glsl');
const state = { checked: false, ok: false, device: null, detail: '', broken: '', used: 0 };
let checking = null;
const force = () => String(process.env.STREAMSNAP_UPSCALE || '').toLowerCase();   // 'force' (testing: allowed without NVENC) | 'off'

/** The shader's path as ffmpeg's filter syntax can take it unquoted (copied somewhere plain if the install path has odd characters). */
let shaderPath = null;
function shader() {
  if (shaderPath) return shaderPath;
  if (/^[\w./-]+$/.test(SHADER_SRC)) return (shaderPath = SHADER_SRC);
  const copy = path.join(os.tmpdir(), 'streamsnap-FSRCNNX_x2_8-0-4-1.glsl');
  try { fs.copyFileSync(SHADER_SRC, copy); } catch { /* checked by the test run */ }
  return (shaderPath = copy);
}

/** Options that go before the input: the Vulkan device the filter runs on (the NVIDIA card when there is one). */
const deviceArgs = (dev = state.device) => ['-init_hw_device', `vulkan=vk${dev ? `:${dev}` : ''}`, '-filter_hw_device', 'vk'];

/** The filter: FSRCNNX doubles the picture, libplacebo then sizes it to `h` (high-quality downscaling if 2x overshoots). */
const filter = (h) => `format=yuv420p,libplacebo=w=-2:h=${h}:upscaler=ewa_lanczossharp:downscaler=ewa_lanczos:custom_shader_path=${shader()}:format=yuv420p`;

/** Encoder options for an upscaled picture: on the card, at a bitrate that keeps the restored detail (it only travels inside this computer). */
const encodeArgs = (h) => (state.cpuTest ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p'] : [...gpuenc.nvencArgs(h), '-bf', '0']);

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
    else if (!fs.existsSync(SHADER_SRC)) state.detail = 'the upscaler shader is missing from this install';
    else {
      const list = await runFf(['-hide_banner', '-filters'], 10000);
      if (!/\blibplacebo\b/.test(list.stdout)) state.detail = 'this ffmpeg has no libplacebo filter';
      else {
        let last = '';
        for (const dev of ['NVIDIA', '']) {          // the NVIDIA card by name first, then whatever Vulkan offers
          const t0 = Date.now();
          const r = await runFf(['-hide_banner', '-v', 'error', ...deviceArgs(dev), '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24', '-t', '0.5', '-vf', filter(360), ...encodeArgs(360), '-f', 'null', '-']);
          if (!r.err) { state.ok = true; state.device = dev; state.detail = `FSRCNNX test ok in ${Date.now() - t0} ms on ${dev || 'the default Vulkan device'}`; break; }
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

/** The height to upscale a channel of `srcH` to, for a screen `screenH` pixels tall; 0 = leave it as it is. */
function plan(srcH, screenH) {
  if (!state.ok || state.broken || !srcH || !screenH) return 0;
  if (!state.cpuTest && !gpuenc.useGpu()) return 0;
  if (screenH < srcH * 1.3) return 0;                    // nothing for the network to add
  const h = Math.min(screenH, srcH * 2, 2160);
  return h - (h % 2);
}

/** Did ffmpeg fail because of the upscaler (so the channel should be tried again without it)? */
const upscaleError = (text) => /libplacebo|vulkan|VK_ERROR|custom_shader|spirv|shaderc/i.test(String(text || ''));
function broke(why) { state.broken = String(why || 'failed').slice(0, 200); diag.log('upscale.broken', { why: state.broken }); }

const report = () => ({ available: state.ok && !state.broken, device: state.device, detail: state.detail, broken: state.broken || null, used: state.used });

module.exports = { detect, plan, filter, deviceArgs, encodeArgs, upscaleError, broke, report, _state: state };
