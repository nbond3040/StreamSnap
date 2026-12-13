'use strict';
/* How Chromium draws StreamSnap's window on Linux, decided before Chromium starts (desktop/main.cjs).

   The white flashing of the whole window came from frames the window's graphics process could not import ("Buffer handle is
   null. Not creating a mailbox from it", 30 a second: one per video frame). Chromium then drops the window's frame and the
   window shows white. Two things fed it:
   - Chromium decoding the video itself (VA-API) and handing the frames to the compositor, a path that often fails on Linux
     (X11/XWayland). StreamSnap's own ffmpeg already does the heavy work (on the NVIDIA card where there is one), so the window
     decodes the small H.264 it is sent on the processor instead: a few percent of one core.
   - The window's graphics put on the wrong chip. The earlier rule ("the chip the computer started its screen on", boot_vga) chose
     the NVIDIA card on a laptop whose screen the AMD chip drives. Now: the chip with a screen connected, never NVIDIA while
     another chip drives a screen, and no choice at all when it isn't clear (Chromium's own default is right then).
   If frames keep failing anyway, a self-check moves one step down a ladder at the next start: window video decoding off, then
   the whole window composited on the processor. */
const fs = require('fs');
const path = require('path');

const NVIDIA = '0x10de';

/** The render nodes (/dev/dri/renderD*) with their vendor, and whether a screen is connected to that chip. */
function scanNodes(base = '/sys/class/drm') {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
  let names;
  try { names = fs.readdirSync(base); } catch { return []; }
  const devOf = (n) => { try { return fs.realpathSync(path.join(base, n, 'device')); } catch { return ''; } };
  // card1-eDP-1, card0-HDMI-A-1: connectors, each with status "connected" or not
  const connected = new Set();
  for (const n of names) {
    const m = /^(card\d+)-/.exec(n);
    if (m && read(path.join(base, n, 'status')) === 'connected') connected.add(devOf(m[1]));
  }
  return names.filter((n) => /^renderD\d+$/.test(n)).sort().map((n) => {
    const dev = devOf(n);
    return { node: `/dev/dri/${n}`, vendor: read(path.join(dev, 'vendor')), bootVga: read(path.join(dev, 'boot_vga')) === '1', screen: !!dev && connected.has(dev) };
  });
}

/** Which render node to hand Chromium (--render-node-override), or null to leave its default. */
function pickNode(nodes) {
  if (!nodes || nodes.length < 2) return null;
  const others = nodes.filter((x) => x.vendor && x.vendor !== NVIDIA);
  const driving = others.filter((x) => x.screen);
  if (driving.length === 1) return driving[0];
  // no connector information (some drivers): the only non-NVIDIA chip, when there is exactly one
  if (!nodes.some((x) => x.screen) && others.length === 1 && nodes.some((x) => x.vendor === NVIDIA)) return others[0];
  return null;
}

// Environment variables that move an app's OpenGL onto the NVIDIA card (PRIME offload, "launch with dedicated graphics").
const PRIME_VARS = ['__NV_PRIME_RENDER_OFFLOAD', '__NV_PRIME_RENDER_OFFLOAD_PROVIDER', '__GLX_VENDOR_LIBRARY_NAME', '__VK_LAYER_NV_optimus', 'DRI_PRIME'];

/**
 * Chromium switches for the window. cfg: the saved settings. Returns { features, disable, switches, decode, compositing, strip }.
 * decode: 'gpu' | 'cpu' (who decodes video in the window); compositing: 'gpu' | 'cpu'.
 */
function plan(cfg = {}, { platform = process.platform, env = process.env, nodes = [] } = {}) {
  const out = { features: [], disable: [], switches: [], decode: 'gpu', compositing: 'gpu', strip: [], node: null };
  if (platform !== 'linux') return out;
  out.decode = cfg.windowVideoDecode === 'gpu' ? 'gpu' : 'cpu';   // 'auto' (the default) is the processor on Linux
  out.compositing = cfg.windowCompositing === 'cpu' ? 'cpu' : 'gpu';
  if (out.decode === 'gpu') out.features.push('VaapiVideoDecoder', 'VaapiVideoDecodeLinuxGL', 'AcceleratedVideoDecodeLinuxGL', 'VaapiIgnoreDriverChecks', 'PlatformHEVCDecoderSupport');
  else { out.disable.push('VaapiVideoDecoder', 'VaapiVideoDecodeLinuxGL', 'AcceleratedVideoDecodeLinuxGL'); out.switches.push(['disable-accelerated-video-decode']); }
  if (out.compositing === 'cpu') out.switches.push(['disable-gpu-compositing']);
  if (cfg.uiRaster !== 'gpu') out.switches.push(['disable-gpu-rasterization']);
  out.switches.push(['ignore-gpu-blocklist']);
  out.node = pickNode(nodes);
  if (out.node && !env.STREAMSNAP_NO_RENDER_NODE) out.switches.push(['render-node-override', out.node.node]);
  // on a machine where another chip drives the screen, nothing may push the window onto the NVIDIA card (ffmpeg, NVENC and RTX
  // upscaling talk to the card directly and don't need these)
  if (nodes.some((x) => x.vendor === NVIDIA) && nodes.some((x) => x.vendor && x.vendor !== NVIDIA)) out.strip = PRIME_VARS.filter((k) => env[k] != null && env[k] !== '');
  return out;
}

/**
 * The self-check, once a minute with that minute's count of failed frame imports. Two bad minutes in a row (100 or more each):
 * the next step down for the next start. Returns null, or { patch, step } to save.
 */
function floodCheck(state, failures, cfg) {
  state.bad = failures >= 100 ? (state.bad || 0) + 1 : 0;
  if (state.bad < 2 || state.done) return null;
  state.done = true;
  if (cfg.windowVideoDecode === 'gpu') return { step: 'video decoding on the processor', patch: { windowVideoDecode: 'cpu', windowDrawNote: 'frames failed with video decoded on the graphics chip' } };
  if (cfg.windowCompositing !== 'cpu') return { step: 'window composited on the processor', patch: { windowCompositing: 'cpu', windowDrawNote: 'frames failed with the window composited on the graphics chip' } };
  return { step: 'none left', patch: null };
}

/** Native Wayland whose graphics process keeps failing at startup: back to XWayland for the next start. */
function waylandCheck(state, now, startedAt, native) {
  if (!native || now - startedAt > 90000) return null;
  state.crashes = (state.crashes || 0) + 1;
  if (state.crashes < 3 || state.done) return null;
  state.done = true;
  return { windowSystem: 'x11', windowSystemSet: true, windowDrawNote: 'the graphics process failed 3 times at start on native Wayland' };
}

module.exports = { scanNodes, pickNode, plan, floodCheck, waylandCheck, PRIME_VARS, NVIDIA };
