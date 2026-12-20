'use strict';
// RTX Video Super Resolution for Live TV: NVIDIA's VFX SDK (the model behind RTX VSR on Windows) enlarges channels with fewer lines
// than 1080 on the NVIDIA card, between decoding and the NVENC encode. Linux has no driver-level VSR, so the SDK runs in a small
// Python worker (src/vsr/worker.py, the `nvidia-vfx` package) fed raw frames by one ffmpeg and read by another (live.vsrArgs).
//
// Offered only when the SDK is found and a startup test runs it here (bin/install-vsr.sh installs it). Two models, the user's pick
// in Settings > Live TV: "streaming" (Streaming ultra, made for compressed streams) and "ultra" (Ultra). Measured on a 1.1-3.7 Mbit/s
// NFL RedZone feed (RTX 4060 laptop): only these two, enlarging 720p to 1080p, looked any different from the plain picture; the
// denoise models and anything on a 1080p channel did not, so 1080p channels are left as they are (and keep being copied untouched).
// The worker steps its model down when the card can't keep up; the player turns it off for that kind of channel if even that fails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const gpuenc = require('./gpu');
const diag = require('./diag');

const WORKER = path.join(__dirname, '..', 'vsr', 'worker.py');
const MODES = { streaming: 'Streaming ultra', ultra: 'Ultra' };
const TARGET_H = 1080;   // what Live TV converts to at most (gpu.nvencArgs, the player's quality ceiling)
const state = { checked: false, ok: false, python: '', detail: '', ms: {}, broken: '', used: 0 };
let checking = null;

/** The environment bin/install-vsr.sh makes. */
const venv = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'streamsnap', 'vsr');
/** Where the SDK's Python lives: STREAMSNAP_VSR_PYTHON, or the environment bin/install-vsr.sh makes. */
function python() {
  if (process.env.STREAMSNAP_VSR_PYTHON) return process.env.STREAMSNAP_VSR_PYTHON;
  const p = path.join(venv(), 'bin', 'python');
  return fs.existsSync(p) ? p : '';
}
/** 'none' (never installed), 'ok', or 'broken': installed, but its Python is gone. A system upgrade that moves to a new Python
 *  (Fedora 45) removes the one the environment was made with: its bin/python then points at nothing. */
function installState() {
  if (process.env.STREAMSNAP_VSR_PYTHON) return 'ok';
  const p = path.join(venv(), 'bin', 'python');
  let link = false; try { fs.lstatSync(p); link = true; } catch { /* none */ }
  if (fs.existsSync(p)) return 'ok';
  return link || fs.existsSync(venv()) ? 'broken' : 'none';
}
const REINSTALL = 'Run bin/install-vsr.sh again (it makes a fresh one), then Check again.';
// what an environment made for another Python says when the system's has changed under it: its packages aren't found
const STALE = /No module named|ModuleNotFoundError|ImportError|cannot open shared object|libpython\S* |error while loading shared libraries/i;

/** Find out (once) whether VSR works here: the NVIDIA encoder, the SDK, and a test frame through both models. */
function detect() {
  if (checking) return checking;
  checking = (async () => {
    await gpuenc.detect();
    const py = python();
    if (String(process.env.STREAMSNAP_VSR || '').toLowerCase() === 'off') state.detail = 'turned off (STREAMSNAP_VSR=off)';
    else if (!gpuenc._state.nvenc) state.detail = 'needs the NVIDIA encoder';
    else if (process.platform === 'win32') state.detail = 'on Windows the NVIDIA driver does RTX Video Super Resolution for the window (NVIDIA app: RTX Video Enhancement)';
    else if (!py && installState() === 'broken') { state.stale = true; state.detail = `its Python stopped working: this computer’s Python was updated (a system upgrade). ${REINSTALL}`; }
    else if (!py) state.detail = 'the NVIDIA VFX SDK isn’t installed (bin/install-vsr.sh)';
    else {
      const t0 = Date.now();
      // the first run builds the models for this card (TensorRT), which can take a while; later runs load them
      const r = await new Promise((resolve) => execFile(py, ['-I', WORKER, '--check'], { timeout: 240000, maxBuffer: 1e6 },
        (err, stdout, stderr) => resolve({ err, out: String(stdout || ''), errText: String(stderr || '') })));
      let j = null; try { j = JSON.parse(r.out.trim().split('\n').pop()); } catch { /* below */ }
      if (j && j.ok) {
        state.ok = true; state.python = py; state.ms = { ultra: j.ultra_ms, streaming: j.streaming_ms };
        state.detail = `VFX SDK ${j.sdk} on ${j.gpu}: 720p to 1080p takes ${j.ultra_ms} ms (Ultra), ${j.streaming_ms} ms (Streaming ultra); test in ${Date.now() - t0} ms`;
      } else {
        const why = String((j && j.error) || r.errText.trim().split('\n').pop() || (r.err && r.err.message) || 'no output');
        // an environment made for the Python the system had before (a system upgrade): the SDK's packages aren't there for this one
        if (STALE.test(why) || STALE.test(r.errText)) { state.stale = true; state.detail = `its Python environment no longer matches this computer’s Python (a system upgrade?): ${why.slice(0, 120)}. ${REINSTALL}`; }
        else state.detail = `test failed: ${why}`.slice(0, 300);
      }
    }
    state.checked = true;
    diag.log('vsr.detect', { ok: state.ok, detail: state.detail });
    return state;
  })();
  return checking;
}

const available = () => state.ok && !state.broken && gpuenc.useGpu();

/** Why it isn't available right now ('' when it is): shown beside a greyed-out AI button rather than the button just vanishing. */
function reason() {
  if (available()) return '';
  if (!state.checked) return 'still being checked';
  if (state.ok && state.broken) return `it stopped working while a channel played (${state.broken.slice(0, 120)}); it’s off until StreamSnap restarts`;
  if (state.ok && !gpuenc.useGpu()) return gpuenc._state.disabled ? 'the graphics card’s encoder kept failing, so StreamSnap stopped using it until it restarts' : 'the graphics card is resting after a failed conversion (a few minutes), or conversions are set to the processor';
  return state.detail;
}

/** Check again (after bin/install-vsr.sh, or a driver update), without restarting. */
function recheck() {
  checking = null;
  Object.assign(state, { checked: false, ok: false, python: '', detail: '', ms: {}, broken: '', stale: false });
  return detect();
}

/**
 * What to do with a channel: { inW, inH, outW, outH, rate, mode } to enlarge it, or null to play it as usual.
 * @param info   the channel's probe (chanquality.analyze): width, height, rate
 * @param maxH   the player's quality ceiling; maxFps: the player's frame-rate cap (as in live.ffmpegArgs)
 */
function plan(info, { mode, maxH = 1080, maxFps = 0, skip = [] } = {}) {
  if (!MODES[mode] || !available() || !info || !info.video || !info.width || !info.height || !info.rate) return null;
  if (skip.includes(formatKey(info))) return null;   // the player found the card can't keep up with this kind of channel
  // 1080i shows about 900 lines' worth (chanquality), but a deinterlaced 1080 picture can't be enlarged within 1080: as usual
  const outH = Math.min(maxH, TARGET_H, info.height * 4);   // the SDK enlarges up to 4x
  if (info.height < 240 || outH < info.height * 1.2) return null;   // nothing worth enlarging (a 1080p channel, a lowered quality)
  const outW = Math.round((info.width * outH) / info.height / 2) * 2;
  let rate = info.rate;
  if (maxFps && info.fps > maxFps + 1) rate = info.fps >= 55 ? String(maxFps) : String(Math.round(info.fps / 2));   // as ffmpegArgs
  // the channel's colours: HD uses BT.709, SD BT.601 (the enlarged picture is always written as BT.709)
  return { inW: info.width - (info.width % 2), inH: info.height - (info.height % 2), outW, outH, rate, mode, matrix: info.height >= 720 ? '709' : '601' };
}

/** A kind of channel, as the player remembers what VSR can't keep up with: "720p60", "1080i30". */
const formatKey = (info) => (info && info.height ? `${info.height}${info.interlaced ? 'i' : 'p'}${info.fps || ''}` : '');

/** The worker's frame rate as a number (for its time budget). */
const rateNum = (r) => { const [a, b] = String(r).split('/').map(Number); return b ? a / b : a || 0; };

/**
 * Start a channel's conversion through VSR: decode -> worker -> encode. `argsFor(io)` gives the two ffmpeg command lines
 * (live.vsrArgs) for the links in `io`. Returns something that looks like one ffmpeg process to lib/livesession.js: stdin (the
 * channel's MPEG-TS), stdout (fragmented MP4), stderr (the encoder's progress, and every part's errors), pid (the encoder, for its
 * processor use), on('close'), kill(). `onEvent` gets the worker's reports ({ vsr: 'start' | 'step' | 'end', quality, ... }).
 *
 * The parts are linked by named pipes in a private folder, not by Node's own child pipes: those are socket pairs, and a 1080p
 * frame (8 MB) crossing them in small pieces held the whole chain to 23 frames a second where the same commands in a shell (kernel
 * pipes) ran at 60. Node never handles the raw frames.
 */
function chain(argsFor, plan, onEvent = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsnap-vsr-'));   // mode 0700
  const io = { rgbOut: path.join(dir, 'decoded'), rgbIn: path.join(dir, 'enlarged'), audioOut: path.join(dir, 'sound'), audioIn: path.join(dir, 'sound') };
  execFileSync('mkfifo', ['-m', '600', io.rgbOut, io.rgbIn, io.audioOut]);
  // Opening a named pipe waits for the other end, and ffmpeg opens all its outputs before it writes anything: the decoder waited
  // for the encoder to open the sound while the encoder waited for its first picture, which needed the decoder. So this process
  // holds every pipe open (read-write, which never waits) until the encoder has produced something, by when all have opened theirs;
  // after that, a part that ends still passes end-of-file down the line.
  let held = [io.rgbOut, io.rgbIn, io.audioOut].map((f) => fs.openSync(f, fs.constants.O_RDWR | fs.constants.O_NONBLOCK));
  const release = () => { for (const fd of held) { try { fs.closeSync(fd); } catch { /* closed */ } } held = []; };
  const args = argsFor(io);
  const out = new EventEmitter();
  const stderr = new PassThrough();
  const dec = spawn('ffmpeg', args.decode, { stdio: ['pipe', 'ignore', 'pipe'] });
  const work = spawn(state.python || python(), ['-I', WORKER, '--run', '--in', `${plan.inW}x${plan.inH}`, '--out', `${plan.outW}x${plan.outH}`,
    '--fps', String(rateNum(plan.rate)), '--mode', plan.mode, '--matrix', plan.matrix, '--from', io.rgbOut, '--to', io.rgbIn], { stdio: ['ignore', 'ignore', 'pipe'] });
  const enc = spawn('ffmpeg', args.encode, { stdio: ['ignore', 'pipe', 'pipe'] });
  const procs = [dec, work, enc];
  state.used++;
  enc.stdout.once('data', release);
  const failsafe = setTimeout(release, 30000);   // nothing in 30 s: let a part stuck on its pipes see the end

  // errors from the decoder and the worker go into the same stream as the encoder's, so the usual checks see them
  const lines = (p, onLine) => {
    let buf = '';
    p.stderr.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) onLine(l); }
    });
  };
  lines(dec, (l) => stderr.write(`${l}\n`));
  lines(work, (l) => {
    let j = null; if (l.startsWith('{')) try { j = JSON.parse(l); } catch { /* not ours */ }
    if (j && j.vsr) onEvent(j); else stderr.write(`vsr: ${l}\n`);
  });
  enc.stderr.on('data', (d) => stderr.write(d));

  const killAll = (sig = 'SIGKILL') => { for (const p of procs) { try { p.kill(sig); } catch { /* gone */ } } };
  // A part that ends passes end-of-file down the line, so the encoder finishes what it has and ends last. One that ends before the
  // next has opened its pipe would leave that one waiting for ever: a part that fails takes the rest with it.
  for (const p of [dec, work]) p.on('exit', (code, sig) => { if (code || sig) setTimeout(killAll, 2000); });
  enc.on('close', (code) => {
    clearTimeout(failsafe); release(); killAll(); stderr.end();
    fs.rm(dir, { recursive: true, force: true }, () => {});
    out.emit('close', code);
  });
  for (const p of procs) p.on('error', (e) => { stderr.write(`vsr: ${p === work ? 'the worker' : 'ffmpeg'} couldn't start: ${e.message}\n`); killAll(); });

  return Object.assign(out, { stdin: dec.stdin, stdout: enc.stdout, stderr, pid: enc.pid, workerPid: work.pid, kill: killAll });
}

/** Did the conversion fail because of VSR itself (so the channel should be tried again without it)? */
const vsrError = (text) => /^vsr:|nvvfx|NvVFX|NVCV_ERR|TensorRT|cupy|Traceback/im.test(String(text || ''));
function broke(why) { state.broken = String(why || 'failed').slice(0, 200); diag.log('vsr.broken', { why: state.broken }); }

// installed: VSR was set up here (bin/install-vsr.sh), working or not: the AI button and the Settings row then stay, with the reason
const report = () => ({ available: available(), installed: process.platform !== 'win32' && installState() !== 'none', checked: state.checked, detail: state.detail, reason: reason(),
  stale: !!state.stale, broken: state.broken || null, used: state.used, ms: state.ms, modes: MODES });

module.exports = { detect, recheck, available, plan, chain, formatKey, vsrError, broke, report, installState, MODES, _state: state, _python: python };
