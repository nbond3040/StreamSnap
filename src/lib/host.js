'use strict';
/* What the server needs from the desktop app around it, wherever it runs.

   In the desktop app the server runs in its own process (an Electron utility process, desktop/server-host.cjs), apart from
   Chromium's main process: a server freeze no longer freezes the window's main thread, the live buffers no longer share memory
   with Chromium's (the Dec 13 crash was Chromium's main process running out of memory), and a server crash can be restarted
   without the window going down. The few things the server asked Electron for directly now come over the parent port:
   - the processes' metrics (CPU), pushed every 5 s by the main process;
   - the graphics status and info, asked for when a report is made;
   - "restart StreamSnap" (Settings' Restart now);
   - the key that opens the logins (lib/secrets.js), sent by the main process as the server starts.
   Outside the desktop app (the command line server) there is no host: these answer null. */

let parent = null, metrics = null, seq = 0, vaultTo = null;
const waiting = new Map();

function attach(port) {
  parent = port;
  port.on('message', (e) => {
    const m = e && e.data !== undefined ? e.data : e;
    if (!m || typeof m !== 'object') return;
    if (m.metrics) metrics = m.metrics;
    if (m.vault && vaultTo) vaultTo(m.vault);
    if (m.reply) { const done = waiting.get(m.reply); if (done) { waiting.delete(m.reply); done(m.value); } }
  });
}
/** Who takes the logins' key when the main process sends it (desktop/server-host.cjs, before attach). */
const onVault = (fn) => { vaultTo = fn; };
const attached = () => !!parent;
/** In the desktop app (in its own process, or in the main process as before). */
const desktop = () => attached() || (!!process.versions.electron && process.type === 'browser');

/** Electron's app.getAppMetrics(): pushed by the main process, or read directly when the server runs inside it. */
function appMetrics() {
  if (parent) return metrics;
  if (process.versions.electron && process.type === 'browser') { try { return require('electron').app.getAppMetrics(); } catch { return null; } }
  return null;
}

function ask(what, ms = 8000) {
  if (!parent) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    parent.postMessage({ ask: what, id });
    const t = setTimeout(() => { if (waiting.delete(id)) resolve(null); }, ms);
    if (t.unref) t.unref();
  });
}

/** { status: app.getGPUFeatureStatus(), info: app.getGPUInfo('complete') } */
async function gpu() {
  if (parent) return ask('gpu');
  if (!(process.versions.electron && process.type === 'browser')) return null;
  const { app } = require('electron');
  return { status: app.getGPUFeatureStatus(), info: await app.getGPUInfo('complete').catch(() => null) };
}

/** Start again. swap: { dir, script }, a new Windows folder to put in place in between (lib/updates.js). */
function restart(swap) {
  if (parent) { parent.postMessage({ restart: true, swap }); return true; }
  if (typeof global.streamsnapRestart === 'function') { global.streamsnapRestart(swap); return true; }
  return false;
}

/** Tell the main process something (no answer): the number of streams playing, for its crash breadcrumbs. */
function tell(msg) { if (parent) parent.postMessage(msg); }

module.exports = { attach, onVault, attached, desktop, appMetrics, gpu, restart, tell };
