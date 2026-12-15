'use strict';
// Video conversion on the graphics card. When ffmpeg can encode on an NVIDIA card (NVENC), conversions decode there too (NVDEC) and
// encode H.264 there, leaving the processor almost idle; 4K HEVC that took every core with x264 runs several times faster than real
// time. Checked once with a tiny test encode, so a card, driver or ffmpeg build that can't do it is never used. A conversion that
// fails on the card is retried on the processor, and after repeated failures the card is left alone until the app restarts.
const { execFile } = require('child_process');
const config = require('./config');
const diag = require('./diag');

const state = { checked: false, nvenc: false, cudaDecode: false, detail: '', failures: 0, disabled: '', used: 0, fellBack: 0, restUntil: 0 };
let checking = null;

const runFf = (args, timeout = 20000) => new Promise((resolve) => execFile('ffmpeg', args, { timeout, maxBuffer: 4e6 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
const firstLine = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';

/** The encoder options used for conversions, also used by the startup test so an option this ffmpeg doesn't know is caught there. */
function nvencArgs(maxH = 1080) {
  const kbps = maxH <= 480 ? 2500 : maxH <= 720 ? 5000 : maxH <= 1080 ? 9000 : maxH <= 1440 ? 16000 : 25000;
  return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-profile:v', 'high', '-rc', 'vbr', '-cq', '23',
    '-b:v', `${kbps}k`, '-maxrate', `${kbps * 2}k`, '-bufsize', `${kbps * 4}k`, '-g', '48', '-forced-idr', '1'];
}

/** Find out (once) whether this computer can convert on an NVIDIA card. STREAMSNAP_ENCODER=cpu|nvenc overrides it (for testing). */
function detect() {
  if (checking) return checking;
  checking = (async () => {
    const force = String(process.env.STREAMSNAP_ENCODER || '').toLowerCase();
    if (force === 'cpu') { state.detail = 'turned off (STREAMSNAP_ENCODER=cpu)'; }
    else if (force === 'nvenc') { state.nvenc = true; state.cudaDecode = true; state.detail = 'forced (STREAMSNAP_ENCODER=nvenc)'; }
    else {
      const list = await runFf(['-hide_banner', '-encoders'], 10000);
      if (list.err || !/\bh264_nvenc\b/.test(list.stdout)) state.detail = list.err ? 'ffmpeg not available' : 'this ffmpeg has no NVIDIA encoder';
      else {
        const t0 = Date.now();
        const enc = await runFf(['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24', '-t', '1', '-vf', 'format=yuv420p', ...nvencArgs(1080), '-f', 'null', '-']);
        if (enc.err) state.detail = `test encode failed: ${firstLine(enc.stderr).slice(0, 160) || 'no output'}`;
        else {
          state.nvenc = true;
          const dec = await runFf(['-hide_banner', '-v', 'error', '-init_hw_device', 'cuda=gpu', '-f', 'lavfi', '-i', 'nullsrc=s=64x64', '-frames:v', '1', '-f', 'null', '-'], 10000);
          state.cudaDecode = !dec.err;
          state.detail = `NVENC test encode ok in ${Date.now() - t0} ms${state.cudaDecode ? ', CUDA decoding available' : ', decoding stays on the processor'}`;
        }
      }
    }
    state.checked = true;
    diag.log('gpu.detect', { nvenc: state.nvenc, cudaDecode: state.cudaDecode, detail: state.detail });
    return state;
  })();
  return checking;
}

/** Whether new conversions should go to the graphics card right now. */
function useGpu() {
  if (!state.nvenc || state.disabled || Date.now() < state.restUntil) return false;
  return config.loadConfig().videoEncoder !== 'cpu';
}

/** ffmpeg options that go before the video input: decode on the card. Frames come back to memory, so any filter still works, and a
 *  format the card can't decode is decoded by the processor instead (ffmpeg does that by itself). */
const decodeArgs = () => (state.cudaDecode ? ['-hwaccel', 'cuda'] : []);

/** A conversion on the card failed before producing anything. */
function failed(why, fields = {}) {
  state.failures++; state.fellBack++;
  state.restUntil = Date.now() + 10 * 60000;   // let the card rest a while (another app may be holding its encoder) before trying it again
  if (state.failures >= 3 && !state.disabled) state.disabled = String(why || 'failed repeatedly').slice(0, 200);
  diag.log('gpu.fallback', { why: String(why || '').slice(0, 200), failures: state.failures, disabled: !!state.disabled, ...fields });
}
function worked() { state.failures = 0; state.used++; }

/** Did ffmpeg's error text come from the card (so the processor should try), rather than from the source? */
// (not when the input simply had nothing in it: "Nothing was written ... received no packets" names the encoder too, and once moved
// a whole evening of NBA to the processor when the provider had sent nothing for a few seconds)
const NO_INPUT = /received no packets|Nothing was written into output|Output file is empty|Invalid data found when processing input|Connection reset|End of file/i;
const gpuError = (text) => !NO_INPUT.test(String(text || '')) && /nvenc|cuda|nvdec|cuvid|OpenEncodeSession|No capable devices|hwaccel|Device creation failed|libnvidia|nvcuda/i.test(String(text || ''));

const report = () => ({ nvenc: state.nvenc, cudaDecode: state.cudaDecode, inUse: useGpu(), resting: Date.now() < state.restUntil, detail: state.detail, disabled: state.disabled || null, conversions: state.used, fellBackToCpu: state.fellBack, setting: config.loadConfig().videoEncoder || 'auto' });

module.exports = { detect, useGpu, decodeArgs, nvencArgs, failed, worked, gpuError, report, _state: state };
