'use strict';
/**
 * StreamSnap's server in its own process (an Electron utility process started by desktop/main.cjs), apart from Chromium's main
 * process: its freezes and memory no longer hold up or take down the window. argv: the port. Tells the parent { ready: port }
 * once listening, { failed } if it can't, and every 15 s how many streams are playing.
 */
const host = require('../src/lib/host'), secrets = require('../src/lib/secrets'), config = require('../src/lib/config');
const port = Number(process.argv[process.argv.length - 1]);
/** The logins' key (vault.cjs) comes as the first message; a second one follows when the wallet opened late. */
let started = false;
host.onVault((v) => { secrets.unlock(v); try { config.sealSecrets(); require('../src/lib/offline').sealSources(); } catch { /* read-only */ } if (!started) { started = true; start(); } });
host.attach(process.parentPort);
setTimeout(() => { if (!started) { started = true; start(); } }, 5000).unref();
function start() {
  const server = require('../src/server').createServer(port);
  server.once('error', (e) => { process.parentPort.postMessage({ failed: String(e.message || e).slice(0, 200) }); setTimeout(() => process.exit(1), 100); });
  server.listen(port, '127.0.0.1', () => process.parentPort.postMessage({ ready: port }));
}
const health = require('../src/lib/health');
setInterval(() => host.tell({ status: { live: health.active(), mem: process.memoryUsage() } }), 15000).unref();
