'use strict';
/* A StreamSnap started for real, and its window driven over its debugging port: for the checks of the packaged app (live-check.js,
   stream-check.js). Needs Node 22 (its own WebSocket). */
const fs = require('fs');
const path = require('path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param start(cmd, args, env, log)  starts a program (and stops it at the end)
 *  @param name  before each line it prints, when several run at once
 *  -> { send, run(expression), until(what, expression, secs), shot(name), errors } */
async function open({ start, exe, args = [], env = {}, port, cdp, profile, out, log, name = '' }) {
  start(exe, [...args, `--remote-debugging-port=${cdp}`, `--user-data-dir=${profile}`], { STREAMSNAP_NO_DESKTOP: '1', STREAMSNAP_NO_SWEEP: '1', STREAMSNAP_PORT: String(port), ...env }, log);
  let page = null;
  for (let i = 0; i < 120 && !page; i++) { await sleep(500); page = await fetch(`http://127.0.0.1:${cdp}/json/list`).then((r) => r.json()).then((l) => l.find((x) => x.type === 'page' && x.url.includes(`:${port}`)), () => null); }
  if (!page) throw new Error(`${name}the window never opened`);
  const ws = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map(), errors = []; let n = 0;
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
  const send = (method, params = {}) => new Promise((ok) => { waiting.set(++n, ok); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'script error'); return r.result.result.value; };
  const shot = async (file) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `${file}.png`), Buffer.from(r.result.data, 'base64')); };
  const until = async (what, expression, secs = 30) => { const t = Date.now(); for (;;) { const v = await run(expression); if (v) { console.log(`ok   ${name}${what} (${((Date.now() - t) / 1000).toFixed(1)} s)`); return v; } if (Date.now() - t > secs * 1000) { await shot(`failed${name && `-${name.replace(/\W+/g, '')}`}`); throw new Error(`${name}${what}: not within ${secs} s. On screen: ${await run('document.body.innerText.replace(/\\s+/g, " ").slice(0, 400)')}`); } await sleep(300); } };
  await send('Runtime.enable'); await send('Page.enable'); await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  return { send, run, until, shot, errors };
}
module.exports = { open, sleep };
