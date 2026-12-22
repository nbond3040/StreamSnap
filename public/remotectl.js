'use strict';
/* The app window's half of the phone remote (server: src/lib/remote.js). Commands from a paired phone arrive over an event stream and
   are carried out with the app's own functions, exactly as if clicked here; what's playing is reported back every second so the
   phone can show it. Uses resumeWatching()/toast()/api() from app.js, Player.remote, Live.remote and Live.watchChannel. */
const RemoteCtl = (() => {
  let es = null, lastSent = '', lastAt = 0, inFlight = false;

  function status() {
    if (typeof Player !== 'undefined' && Player.remote.active()) return Player.remote.status();
    if (typeof Live !== 'undefined' && Live.remote && Live.remote.active()) return Live.remote.status();
    return { kind: 'idle' };
  }
  /** Report what's playing: at once when it changed, otherwise every few seconds (the phone treats silence as "nothing").
   *  One at a time, given up after 5 s, and the response (empty) always finished with: every unread response kept a pipe open in
   *  the window, one a second, until the window ran out of them (Dec 13: 2,940 open files, then every request refused, then a crash). */
  function report(force) {
    if (inFlight) return;
    const s = status(), key = JSON.stringify({ ...s, pos: undefined });
    if (!force && key === lastSent && Date.now() - lastAt < (s.kind === 'idle' ? 15000 : 5000)) return;
    lastSent = key; lastAt = Date.now(); inFlight = true;
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 5000);
    fetch('/api/remote/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s), signal: ac.signal })
      .then((r) => r.body && r.body.cancel()).catch(() => {})
      .finally(() => { clearTimeout(timer); inFlight = false; });
  }

  async function run(c) {
    try {
      // the phone app brought something new (Settings > Phone): Home and the library are drawn again, unless something is playing over them
      if (c.type === 'synced') { if (/^#?\/?(library)?$/.test(location.hash) && !Player.remote.active() && !Live.remote.active()) route(); return; }
      if (c.type === 'play') { toast(`From your phone: ${c.item.name || 'playing'}`); await resumeWatching(c.item); }
      else if (c.type === 'channel') await Live.watchChannel(c.ch);
      else if (c.type === 'event') { toast(`From your phone: ${c.title}`); await Live.watchEvent(c.title, c.feeds); }
      else if (c.type === 'game') {
        const r = await api(`/nba/game?id=${encodeURIComponent(c.id)}&start=${c.start}`);
        const ok = (r.streams || []).filter((s) => !s.failed);
        if (!ok.length) return toast('No channel found for that game');
        const pick = (s) => ({ id: s.id, num: s.num, name: s.name, logo: s.logo });
        await Live.watchChannel(pick(ok[0]), sameBroadcastFirst(ok[0], ok.slice(1)).map(pick));
      } else if (c.type === 'ctl') {
        if (Player.remote.active()) Player.remote.ctl(c.action, c.value);
        else if (Live.remote.active()) Live.remote.ctl(c.action, c.value);
      }
    } catch (e) { toast(e.message || 'The phone’s request didn’t work'); }
    setTimeout(() => report(true), 300);
  }

  function connect() {
    if (es || typeof EventSource === 'undefined') return;
    es = new EventSource('/api/remote/events');   // reconnects by itself if the app's server restarts
    es.onmessage = (e) => { let c; try { c = JSON.parse(e.data); } catch { return; } run(c); };
  }
  connect();
  setInterval(() => report(false), 1000);
  return { report };
})();
