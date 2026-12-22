'use strict';
/* A newer StreamSnap (src/lib/updates.js): an icon above Settings in the menu while there is one, the row in Settings that says what's
   new and installs it, and one line after an update that it's done. Nothing is installed without a click. */
const Updates = (() => {
  let st = null, timer = null;
  const listeners = new Set();
  const moving = () => !!st && ['checking', 'preparing', 'restarting'].includes(st.status);
  const news = () => !!st && ['available', 'preparing', 'ready'].includes(st.status);
  function take(s) {
    st = s; clearTimeout(timer); timer = setTimeout(poll, moving() ? 700 : 5 * 60000);
    const a = document.getElementById('railUpdate'); if (a) { a.hidden = !news(); window.dispatchEvent(new Event('resize')); }   // (the menu measures its room again)
    for (const f of [...listeners]) f();
  }
  async function poll() {
    try { take(await api('/update')); } catch { clearTimeout(timer); timer = setTimeout(poll, st && st.status === 'restarting' ? 1000 : 60000); }   // (it's starting again)
  }
  async function start() {
    await poll();
    const u = st && st.updated;
    let seen = 0; try { seen = Number(localStorage.getItem('ss.updated')) || 0; localStorage.setItem('ss.updated', String((u && u.at) || seen)); } catch { /* optional */ }
    if (u && u.at > seen && Date.now() - u.at < 3600000) toast('StreamSnap was updated. What’s new is in Settings.');
  }
  const act = (what) => async () => { try { take(await api(`/update/${what}`, {})); } catch (e) { toast(e.message); } };

  const list = (notes, more) => { const all = notes.slice(0, 8), rest = notes.length - all.length + (more || 0); return h('ul', { class: 'upd-notes' }, all.map((n) => h('li', {}, n)), rest > 0 && h('li', { class: 'more' }, `and ${rest} more`)); };
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 60 ? `${m} minutes ago` : m < 120 ? 'an hour ago' : m < 1440 ? `${Math.round(m / 60)} hours ago` : new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }); };
  /** The row in Settings. */
  function panel() {
    const box = h('div', { class: 'upd', 'aria-live': 'polite' });
    const draw = () => {
      if (!st) return box.replaceChildren(h('div', { class: 'set-name' }, 'StreamSnap'));
      const same = !st.version || st.version === st.current, s = st.status, btn = (text, fn, ghost) => h('button', { type: 'button', class: 'btn sm' + (ghost ? ' ghost' : ''), onclick: fn }, text);
      const page = h('a', { class: 'btn sm', href: st.page, target: '_blank', rel: 'noopener' }, 'Open the download page');
      const line = {
        idle: () => ['StreamSnap ' + st.current, '', btn('Look for updates', act('check'), true)],
        checking: () => ['StreamSnap ' + st.current, 'Looking for updates…'],
        current: () => ['StreamSnap ' + st.current, `Up to date. Checked ${ago(st.checkedAt)}.`, btn('Look again', act('check'), true)],
        available: () => [same ? 'A newer version is ready' : `StreamSnap ${st.version} is ready`, st.kind === 'page' ? `You have ${st.current}. Download the new one to update.` : same ? 'It installs by itself, then StreamSnap starts again.' : `You have ${st.current}. It installs by itself, then StreamSnap starts again.`, st.kind === 'page' ? page : btn('Update and restart', act('install'))],
        preparing: () => ['Updating', `${st.step || 'Getting ready'}${st.part != null ? `, ${Math.round(st.part * 100)}%` : ''}…`],
        ready: () => ['The update is ready', st.waiting === 'you' ? 'It’s in place. Start StreamSnap again to use it.' : st.waiting === 'recording' ? 'A recording is running. Restart when it’s done, or now: that stops it.' : 'Something is playing. Restart when you like.', st.waiting !== 'you' && btn('Restart now', act('install'))],
        restarting: () => ['Updating', 'StreamSnap is starting again…'],
        failed: () => ['StreamSnap ' + st.current, st.error, btn('Try again', act(st.version ? 'install' : 'check')), st.version && st.kind !== 'git' && h('a', { class: 'btn sm ghost', href: st.page, target: '_blank', rel: 'noopener' }, 'Download page')],
      }[s]();
      const [head, text, ...tools] = line, upd = !news() && st.updated;
      box.replaceChildren(...[h('div', { class: 'upd-head' }, h('div', { class: 'set-lab' }, h('div', { class: 'set-name' }, head), text && h('div', { class: 'set-hint' }, text)), h('div', { class: 'set-inline' }, ...tools.filter(Boolean))),
        s === 'preparing' && h('div', { class: 'upd-bar' + (st.part == null ? ' busy' : '') }, h('i', { style: `width:${Math.round((st.part || 0) * 100)}%` })),
        news() && st.notes.length > 0 && list(st.notes, st.more),
        upd && upd.notes.length > 0 && h('details', {}, h('summary', {}, `What changed in the last update, ${new Date(upd.at).toLocaleDateString([], { month: 'long', day: 'numeric' })}`), list(upd.notes))].filter(Boolean));
    };
    listeners.add(draw); draw(); poll();
    const gone = setInterval(() => { if (!box.isConnected) { listeners.delete(draw); clearInterval(gone); } }, 5000);
    return box;
  }
  return { start, panel, state: () => st };
})();
