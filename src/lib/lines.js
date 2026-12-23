'use strict';
/* The lines to the IPTV providers, kept open between requests.

   A segmented channel asks for something every few seconds: its playlist, then a segment every 10 s or so. Node closes an idle line
   after 4 s unless the server says it keeps them longer, and nginx, which most of these providers run, doesn't say: so every segment
   opened a new connection (and a new TLS session), and every channel change started from nothing. One line per provider host is kept
   for a minute instead, and let go a few seconds after the last channel on that provider closes.

   A line the provider closed in the meantime fails the moment it's used: that request is sent once more on a fresh one. */
const { PROVIDER_UA } = require('./channel-list');

const KEEP_MS = 60000, LET_GO_MS = 5000;
const lines = new Map();   // provider index -> { agent, timer }

/** Node's own HTTP agent class (undici, which fetch uses; Node doesn't export it, but its global one shows what it is). */
let Agent;
function agentClass() {
  if (Agent !== undefined) return Agent;
  try { fetch('data:,').catch(() => {}); } catch { /* no fetch */ }   // (loaded with the first fetch)
  const g = globalThis[Symbol.for('undici.globalDispatcher.1')];
  return (Agent = g && typeof g.constructor === 'function' && typeof g.dispatch === 'function' ? g.constructor : null);
}
function line(p) {
  let l = lines.get(p);
  if (!l) {
    let agent = null;
    try { const A = agentClass(); if (A) agent = new A({ keepAliveTimeout: KEEP_MS, keepAliveMaxTimeout: KEEP_MS }); } catch { /* plain fetch then */ }
    lines.set(p, l = { agent, timer: null });
  }
  clearTimeout(l.timer); l.timer = null;
  return l;
}

const LOST = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);
/** GET `url` from provider `p` (its index), as VLC, over its kept line. */
async function get(p, url, { signal, headers = {} } = {}) {
  const l = line(p);
  const go = (fresh) => fetch(url, { headers: { 'user-agent': PROVIDER_UA, ...headers }, redirect: 'follow', signal, ...(l.agent && !fresh ? { dispatcher: l.agent } : {}) });
  try { return await go(false); }
  catch (e) {
    if ((signal && signal.aborted) || !LOST.has(e && e.cause && e.cause.code)) throw e;
    return go(true);
  }
}
/** The line to provider `p` went dead (or, without `p`, all of them: this computer's network changed): the next request opens a new one.
 *  What still goes on over the old one isn't disturbed. */
function renew(p) {
  for (const k of p == null ? [...lines.keys()] : [p]) { const l = lines.get(k); if (!l) continue; clearTimeout(l.timer); lines.delete(k); if (l.agent) l.agent.close().catch(() => {}); }
}
/** Nothing of ours plays on provider `p` any more: its idle lines close in a few seconds (not at once: the next channel uses them). */
function letGo(p) {
  const l = lines.get(p);
  if (!l || l.timer) return;
  l.timer = setTimeout(() => { if (lines.get(p) === l) lines.delete(p); if (l.agent) l.agent.close().catch(() => {}); }, LET_GO_MS);
  if (l.timer.unref) l.timer.unref();
}

module.exports = { get, letGo, renew, _lines: lines };
