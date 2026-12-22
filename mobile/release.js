'use strict';
const parts = v => String(v).split('.').map(Number);
const newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
/** What a release's text says is new, apart from what is only new on the computer. */
const notes = body => String(body || '').split('\n').map(l => /^\s*[-*]\s+(?!Computer:)(?:Phone:\s*)?(.+)/.exec(l)).filter(Boolean).map(l => l[1].replace(/[*`_]/g, '').trim().slice(0, 200)).filter(Boolean).slice(0, 12).map(l => l[0].toUpperCase() + l.slice(1));
/** The app in a release of StreamSnap's, when it is newer than this one: { version, url, size, notes }, else null. */
function release(r, current) {
  for (const a of (r && r.assets) || []) {
    const m = /^StreamSnap-Android-(\d+\.\d+\.\d+)\.apk$/.exec(a.name || '');
    if (m && newer(m[1], current) && a.size > 1e6 && /^https:\/\/github\.com\/nbond3040\/StreamSnap-Downloads\//i.test(a.browser_download_url || '')) {
      return { version: m[1], url: a.browser_download_url, size: a.size, notes: notes(r.body) };
    }
  }
  return null;
}
module.exports = { newer, release };
