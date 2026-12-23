'use strict';
/* Notices that this computer's own way onto the internet changed: another Wi-Fi network, the cable pulled, a VPN, or waking from sleep. The
   connections from before are dead then, but nothing says so: they just stay silent. Whoever plays something asks to be told, and starts
   its requests again at once instead of waiting for them.
   (Moving between two access points of one network keeps the address, and mostly the connections: that needs no telling, and where it
   does cost one, lib/hls.js notices the silence.) */
const os = require('os');

const EVERY_MS = 1500, SLEPT_MS = 10000;
const NOT_OURS = /^(docker|veth|br-|virbr|vmnet|vboxnet|vEthernet|lo)/i;   // (containers and virtual machines come and go)
/** This computer's addresses, as one text. (IPv6 by its network: a computer changes the rest of it by itself every few hours.) */
function addresses(all = os.networkInterfaces()) {
  const out = new Set();
  for (const [name, list] of Object.entries(all)) for (const a of list || []) {
    if (a.internal || NOT_OURS.test(name)) continue;
    const v6 = a.family === 'IPv6' || a.family === 6;
    if (v6 && /^fe80/i.test(a.address)) continue;
    out.add(v6 ? a.address.split(':').slice(0, 4).join(':') : a.address);
  }
  return [...out].sort().join(' ');
}

const told = new Set();
let timer = null, last = '', at = 0;
function look() {
  const now = Date.now(), slept = now - at > SLEPT_MS; at = now;
  let is; try { is = addresses(); } catch { return; }
  const changed = is !== last; last = is;
  if (!changed && !slept) return;
  for (const fn of [...told]) { try { fn({ why: changed ? (is ? 'changed' : 'gone') : 'woke', online: !!is }); } catch { /* the next one */ } }
}
/** Calls fn({ why: changed | gone | woke, online }) from now on. Returns what stops it. */
function onChange(fn) {
  told.add(fn);
  if (!timer) { try { last = addresses(); } catch { last = ''; } at = Date.now(); timer = setInterval(look, EVERY_MS); if (timer.unref) timer.unref(); }
  return () => { told.delete(fn); if (!told.size) { clearInterval(timer); timer = null; } };
}

module.exports = { onChange, addresses, _look: look };
