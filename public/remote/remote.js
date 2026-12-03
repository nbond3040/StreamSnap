'use strict';
/* StreamSnap phone remote. Talks only to the remote server (src/lib/remote.js): /r/state (what the PC is playing), /r/cmd (do
   something on the PC) and /r/api/... (a few of the app's read-only requests, for browsing). */
const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
const ICON = {
  play: '<path d="M8 5v14l11-7z"/>', pause: '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>',
  back30: '<path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/>', fwd30: '<path d="M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z"/>',
  vol: '<path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/>', mute: '<path d="M3 9v6h4l5 5V4L7 9zm16.6 3 2.4-2.4-1.4-1.4-2.4 2.4-2.4-2.4-1.4 1.4 2.4 2.4-2.4 2.4 1.4 1.4 2.4-2.4 2.4 2.4 1.4-1.4z"/>',
  up: '<path d="M7 14l5-5 5 5z"/>', down: '<path d="M7 10l5 5 5-5z"/>', full: '<path d="M5 5h5v2H7v3H5zm9 0h5v5h-2V7h-3zM5 14h2v3h3v2H5zm12 0h2v5h-5v-2h3z"/>',
  cc: '<path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm4 5a2 2 0 0 0-2 2 2 2 0 0 0 2 2h2v-1H8a1 1 0 0 1 0-2h2v-1zm6 0a2 2 0 0 0-2 2 2 2 0 0 0 2 2h2v-1h-2a1 1 0 0 1 0-2h2v-1z"/>',
  stop: '<path d="M6 6h12v12H6z"/>', search: '<path d="M10 4a6 6 0 1 0 3.5 10.9l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/>',
};
// (an <svg> has to be made in the SVG namespace: made like any other element it's never drawn)
const icon = (n) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.innerHTML = ICON[n]; return s; };

async function api(path) {
  const r = await fetch('/r/api' + path);
  if (r.status === 401) { location.replace('/'); throw new Error('Not paired'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Failed (${r.status})`);
  return j;
}
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600); }
async function cmd(body, msg) {
  if (navigator.vibrate) navigator.vibrate(12);
  try {
    const r = await fetch('/r/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 401) return location.replace('/');
    if (!r.ok) return toast((await r.json().catch(() => ({}))).error || 'That didn’t work');
    if (msg) toast(msg);
    setTimeout(poll, 250);
  } catch { toast('Couldn’t reach the PC'); }
}
const play = (item, label) => { closeSheet(); cmd({ type: 'play', item }, `Starting ${label || item.name} on the PC…`); };
const fmt = (s) => { s = Math.max(0, Math.round(s || 0)); const hh = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0'); return hh ? `${hh}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };

// ---------- tabs ----------
let tab = (() => { try { return localStorage.getItem('rm.tab') || 'now'; } catch { return 'now'; } })();
function show(t) {
  tab = t; try { localStorage.setItem('rm.tab', t); } catch { /* fine */ }
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  window.scrollTo(0, 0);
  ({ now: nowTab, browse: browseTab, live: liveTab, nba: nbaTab })[t]();
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));

// ---------- now playing ----------
let state = { kind: 'idle' }, dragging = false;
async function poll() {
  try {
    const r = await fetch('/r/state');
    if (r.status === 401) return location.replace('/');
    state = await r.json();
    $('#conn').className = state.app ? '' : 'off';
    $('#conn').textContent = state.app ? 'Connected' : 'PC app closed';
  } catch { $('#conn').className = 'off'; $('#conn').textContent = 'Offline'; }
  if (tab === 'now') paintNow();
}
setInterval(() => { if (!document.hidden) poll(); }, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

let nowEls = null;
function nowTab() { nowEls = null; paintNow(); }
function paintNow() {
  const s = state;
  if (!s.app) { nowEls = null; view.replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'StreamSnap isn’t open on the PC'), 'Open it there, then come back.')); return; }
  if (s.kind === 'idle') { nowEls = null; view.replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'Nothing playing'), 'Pick something in Browse, Live TV or NBA and it starts on the PC.')); return; }
  // built once per kind, then only updated (so dragging a slider isn't interrupted every second)
  if (!nowEls || nowEls.kind !== s.kind) nowEls = s.kind === 'live' ? buildLive() : buildVod();
  const e = nowEls;
  e.art.src = s.poster || '/icon.svg'; e.title.textContent = s.title || ''; e.sub.textContent = s.sub || '';
  e.playBtn.replaceChildren(icon(s.paused ? 'play' : 'pause'));
  e.muteBtn.replaceChildren(icon(s.muted || !s.volume ? 'mute' : 'vol'));
  if (!e.volDrag) e.vol.value = s.muted ? 0 : s.volume;
  if (e.seek && !dragging) { e.seek.max = String(Math.max(1, s.dur || 1)); e.seek.value = String(s.pos || 0); e.pos.textContent = fmt(s.pos); e.dur.textContent = s.dur ? fmt(s.dur) : '--:--'; }
  if (!view.contains(e.root)) view.replaceChildren(e.root);
}
function volumeRow(e) {
  e.muteBtn = h('button', { 'aria-label': 'Mute', onclick: () => cmd({ type: 'ctl', action: 'mute' }) });
  e.vol = h('input', { type: 'range', min: '0', max: '1', step: '0.05', 'aria-label': 'Volume' });
  e.vol.addEventListener('input', () => { e.volDrag = true; clearTimeout(e.volT); e.volT = setTimeout(() => cmd({ type: 'ctl', action: 'volume', value: +e.vol.value }), 60); });
  e.vol.addEventListener('change', () => setTimeout(() => (e.volDrag = false), 1200));
  return h('div', { class: 'vol' }, e.muteBtn, e.vol);
}
function buildVod() {
  const e = { kind: 'vod' };
  e.art = h('img', { class: 'np-art', alt: '' }); e.title = h('div', { class: 'np-title' }); e.sub = h('div', { class: 'np-sub' });
  e.seek = h('input', { type: 'range', class: 'seek', min: '0', max: '1', step: '1', 'aria-label': 'Position' });
  e.pos = h('span'); e.dur = h('span');
  e.seek.addEventListener('input', () => { dragging = true; e.pos.textContent = fmt(+e.seek.value); });
  e.seek.addEventListener('change', () => { cmd({ type: 'ctl', action: 'seek', value: +e.seek.value }); setTimeout(() => (dragging = false), 1500); });
  e.playBtn = h('button', { class: 'main', 'aria-label': 'Play or pause', onclick: () => cmd({ type: 'ctl', action: 'toggle' }) });
  e.root = h('div', { class: 'np' }, e.art, e.title, e.sub, e.seek, h('div', { class: 'times' }, e.pos, e.dur),
    h('div', { class: 'ctl' },
      h('button', { 'aria-label': 'Back 30 seconds', onclick: () => cmd({ type: 'ctl', action: 'skip', value: -30 }) }, icon('back30')),
      e.playBtn,
      h('button', { 'aria-label': 'Forward 30 seconds', onclick: () => cmd({ type: 'ctl', action: 'skip', value: 30 }) }, icon('fwd30'))),
    volumeRow(e),
    h('div', { class: 'row2' },
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'captions' }) }, icon('cc'), 'Captions'),
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'fullscreen' }) }, icon('full'), 'Fullscreen'),
      h('button', { class: 'danger', onclick: () => cmd({ type: 'ctl', action: 'stop' }, 'Stopped') }, icon('stop'), 'Stop')),
    h('div', { class: 'row2' },
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'subdelay', value: -0.5 }, 'Captions earlier') }, 'Captions −0.5 s'),
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'subdelay', value: 0.5 }, 'Captions later') }, 'Captions +0.5 s')));
  return e;
}
function buildLive() {
  const e = { kind: 'live' };
  e.art = h('img', { class: 'np-art logo', alt: '' }); e.title = h('div', { class: 'np-title' }); e.sub = h('div', { class: 'np-sub' });
  e.playBtn = h('button', { class: 'main', 'aria-label': 'Play or pause', onclick: () => cmd({ type: 'ctl', action: 'toggle' }) });
  e.root = h('div', { class: 'np' }, e.art, h('span', { class: 'np-badge' }, 'LIVE'), e.title, e.sub,
    h('div', { class: 'ctl' },
      h('button', { 'aria-label': 'Previous channel', onclick: () => cmd({ type: 'ctl', action: 'channel', value: -1 }) }, icon('up'), h('small', {}, 'CH')),
      e.playBtn,
      h('button', { 'aria-label': 'Next channel', onclick: () => cmd({ type: 'ctl', action: 'channel', value: 1 }) }, icon('down'), h('small', {}, 'CH'))),
    volumeRow(e),
    h('div', { class: 'row2' },
      h('button', { onclick: () => show('live') }, icon('search'), 'Channels'),
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'fullscreen' }) }, icon('full'), 'Fullscreen'),
      h('button', { class: 'danger', onclick: () => cmd({ type: 'ctl', action: 'stop' }, 'Stopped') }, icon('stop'), 'Stop')));
  return e;
}

// ---------- browse ----------
function tile(m, onclick) {
  const pct = m.dur ? Math.min(100, Math.round((m.pos / m.dur) * 100)) : 0;
  return h('button', { class: 'tile', onclick },
    m.poster ? h('img', { src: m.poster, alt: '', loading: 'lazy' }) : h('div', { class: 'ph' }, m.name),
    h('b', {}, m.name), m.season ? h('small', {}, `S${m.season} E${m.episode}`) : m.releaseInfo ? h('small', {}, m.releaseInfo) : null,
    pct > 0 && h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })));
}
function section(title, items, onTap) { return items.length ? [h('h2', {}, title), h('div', { class: 'rail' }, items.map((m) => tile(m, () => onTap(m))))] : []; }
async function browseTab() {
  const results = h('div');
  let t;
  const input = h('input', { type: 'search', placeholder: 'Search movies & shows', autocomplete: 'off', enterkeyhint: 'search' });
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => search(input.value.trim()), 400); });
  view.replaceChildren(h('div', { class: 'search' }, icon('search'), input), results);
  const home = h('div', {}, h('p', { class: 'subtle' }, 'Loading…'));
  results.replaceChildren(home);
  async function search(q) {
    if (!q) { results.replaceChildren(home); return; }
    results.replaceChildren(h('p', { class: 'subtle' }, 'Searching…'));
    const [mv, sr] = await Promise.all([api(`/catalog?type=movie&q=${encodeURIComponent(q)}`).catch(() => []), api(`/catalog?type=series&q=${encodeURIComponent(q)}`).catch(() => [])]);
    if (input.value.trim() !== q) return;
    const all = [...mv.map((m) => ({ ...m, type: 'movie' })), ...sr.map((m) => ({ ...m, type: 'series' }))];
    results.replaceChildren(all.length ? h('div', { class: 'grid', style: 'margin-top:12px' }, all.map((m) => tile(m, () => openTitle(m)))) : h('div', { class: 'empty' }, 'Nothing found.'));
  }
  try {
    const [lib, pm, ps] = await Promise.all([api('/library'), api('/catalog?type=movie').catch(() => []), api('/catalog?type=series').catch(() => [])]);
    home.replaceChildren(
      ...section('Continue watching', lib.continueWatching || [], (m) => openTitle(m, true)),
      ...section('Your library', lib.library || [], (m) => openTitle(m)),
      ...section('Popular movies', pm.map((m) => ({ ...m, type: 'movie' })), (m) => openTitle(m)),
      ...section('Popular shows', ps.map((m) => ({ ...m, type: 'series' })), (m) => openTitle(m)));
  } catch (e) { home.replaceChildren(h('div', { class: 'empty' }, e.message)); }
}

// a title's sheet: Play / Resume for a movie; for a series, Continue plus the episodes by season
function closeSheet() { $('#sheet').hidden = true; }
$('#sheet .sheet-back').addEventListener('click', closeSheet);
async function openTitle(m, resume) {
  const id = m.id || m.imdb_id, type = m.type === 'series' ? 'series' : 'movie';
  const card = $('#sheet .sheet-card');
  const item = { id, type, name: m.name, poster: m.poster || '' };
  card.replaceChildren(h('div', { class: 'sheet-head' }, m.poster && h('img', { src: m.poster, alt: '' }), h('div', {}, h('h3', {}, m.name), h('small', { class: 'subtle' }, 'Loading…'))));
  $('#sheet').hidden = false;
  let meta = {};
  try { meta = await api(`/meta?type=${type}&id=${encodeURIComponent(id)}`); } catch { /* the buttons still work */ }
  if (meta.type === 'movie' && type === 'series') item.type = 'movie';
  const info = [meta.year || meta.releaseInfo, meta.runtime, meta.imdbRating && `★ ${meta.imdbRating}`].filter(Boolean).join(' · ');
  const head = h('div', { class: 'sheet-head' }, (meta.poster || m.poster) && h('img', { src: meta.poster || m.poster, alt: '' }),
    h('div', {}, h('h3', {}, meta.name || m.name), h('small', { class: 'subtle' }, info), meta.description && h('p', {}, meta.description)));
  if (item.type === 'movie') {
    card.replaceChildren(head, h('button', { class: 'big', onclick: () => play(item) }, icon('play'), resume || m.pos ? 'Resume on the PC' : 'Play on the PC'));
    return;
  }
  // episode ids as the app builds them (app.js buildEpisodes): tt…:season:episode, or kitsu:…:episode for anime
  const vidOf = (v) => (/^kitsu:/.test(id) ? `${id}:${v.episode}` : `${id}:${v.season}:${v.episode}`);
  const eps = (meta.videos || []).filter((v) => v.season != null && v.episode != null).map((v) => ({ ...v, vid: vidOf(v) })).sort((a, b) => a.season - b.season || a.episode - b.episode);
  const seasons = [...new Set(eps.map((v) => v.season))];
  const cur = m.videoId ? eps.find((v) => v.vid === m.videoId) : null;
  const sel = h('select', { 'aria-label': 'Season' }, seasons.map((s) => h('option', { value: s }, s === 0 ? 'Specials' : `Season ${s}`)));
  sel.value = String(cur ? cur.season : (seasons.find((s) => s > 0) ?? seasons[0]));
  const list = h('div', { class: 'eps' });
  const watched = meta.watched || {};
  const draw = () => list.replaceChildren(...eps.filter((v) => String(v.season) === sel.value).map((v) => h('button', { onclick: () => play({ ...item, videoId: v.vid }, `S${v.season} E${v.episode}`) },
    h('b', {}, v.episode), h('span', {}, v.name || v.title || `Episode ${v.episode}`), watched[`series:${v.vid}`] && h('i', {}, '✓'))));
  sel.addEventListener('change', draw); draw();
  card.replaceChildren(head, h('button', { class: 'big', onclick: () => (cur ? play({ ...item, videoId: cur.vid }, `S${cur.season} E${cur.episode}`) : play(item)) }, icon('play'), cur ? `Continue S${cur.season} E${cur.episode}` : 'Play on the PC'), ...(eps.length > 1 ? [sel] : []), list);
}

// ---------- live TV ----------
let liveData = null;
async function liveTab() {
  view.replaceChildren(h('p', { class: 'subtle' }, 'Loading channels…'));
  try { liveData = liveData || await api('/live/browse'); } catch (e) { view.replaceChildren(h('div', { class: 'empty' }, e.message)); return; }
  if (!liveData.configured) { view.replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'Live TV isn’t set up'), 'Add your provider in StreamSnap’s Settings on the PC.')); return; }
  const fav = new Set(liveData.favorites || []), hidden = new Set(liveData.hidden || []);
  const chans = liveData.channels.filter((c) => !hidden.has(String(c.cat || c.category_id || '')));
  const cats = (liveData.categories || []).filter((c) => !hidden.has(String(c.id)));
  let mode = fav.size ? 'fav' : 'all', catId = '';
  const input = h('input', { type: 'search', placeholder: 'Search channels', autocomplete: 'off' });
  const chips = h('div', { class: 'chips' });
  const list = h('div', { class: 'list' });
  const row = (c) => h('button', { class: 'item', onclick: () => cmd({ type: 'channel', ch: { id: c.id, num: c.num, name: c.name, logo: c.logo || '' } }, `Tuning to ${c.name}…`) },
    c.logo ? h('img', { src: c.logo, alt: '', loading: 'lazy' }) : h('span', { class: 'lg' }, c.num || 'TV'), h('div', {}, h('b', {}, c.name), h('small', {}, `Channel ${c.num}`)), fav.has(c.id) && h('span', { class: 'fav' }, '★'));
  function draw() {
    chips.replaceChildren(...[
      fav.size > 0 && h('button', { class: mode === 'fav' ? 'on' : '', onclick: () => { mode = 'fav'; draw(); } }, '★ Favorites'),
      h('button', { class: mode === 'all' && !catId ? 'on' : '', onclick: () => { mode = 'all'; catId = ''; draw(); } }, 'All'),
      ...cats.slice(0, 60).map((c) => h('button', { class: catId === String(c.id) ? 'on' : '', onclick: () => { mode = 'all'; catId = String(c.id); draw(); } }, c.name))].filter(Boolean));
    const q = input.value.trim().toLowerCase();
    let shown = q ? chans.filter((c) => c.name.toLowerCase().includes(q)) : mode === 'fav' ? chans.filter((c) => fav.has(c.id)) : catId ? chans.filter((c) => String(c.cat || c.category_id) === catId) : chans;
    list.replaceChildren(...[...shown.slice(0, 200).map(row), shown.length > 200 && h('p', { class: 'subtle' }, `${shown.length - 200} more: search to narrow it down`), !shown.length && h('div', { class: 'empty' }, 'No channels.')].filter(Boolean));
  }
  input.addEventListener('input', draw);
  view.replaceChildren(h('div', { class: 'search' }, icon('search'), input), chips, list);
  draw();
}

// ---------- NBA ----------
let teamsById = null;
async function nbaTab() {
  view.replaceChildren(h('h2', {}, 'Today'), h('p', { class: 'subtle' }, 'Loading games…'));
  const d0 = new Date(); d0.setHours(0, 0, 0, 0); const d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
  try {
    const [r, teams] = await Promise.all([api(`/nba/today?from=${+d0}&to=${+d1}`), teamsById ? null : api('/nba/teams').catch(() => [])]);
    if (teams) teamsById = new Map(teams.map((t) => [t.id, t]));
    const list = r.games.length ? r.games : r.next ? r.next.games : [];
    const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const card = (g) => {
      const side = (t) => ({ ...t, ...(teamsById.get(t.id) || {}), logo: t.logo || (teamsById.get(t.id) || {}).logo, score: t.score, winner: t.winner });
      const a = side(g.away), hm = side(g.home), played = g.state !== 'scheduled';
      const lead = (t, o) => (g.state === 'final' ? t.winner : (t.score ?? 0) > (o.score ?? 0));
      const half = (t, o, cls) => h('div', { class: cls }, t.logo ? h('img', { src: t.logo, alt: t.abbr }) : h('b', {}, t.abbr), played && h('span', { class: 'sc' + (lead(t, o) ? ' lead' : '') }, t.score ?? 0));
      const status = g.state === 'scheduled' ? time(g.start) : g.state === 'live' ? g.detail || 'Live' : 'Final';
      return h('button', { class: 'game', onclick: () => (g.state === 'final' ? toast('That game is over') : cmd({ type: 'game', id: g.id, start: g.start }, `Finding the best channel for ${a.nick || a.abbr} @ ${hm.nick || hm.abbr}…`)) },
        h('div', { class: 'match', style: `--away:${a.color || '#333'};--home:${hm.color || '#222'}` }, half(a, hm, 'a'), half(hm, a, 'h'),
          g.state === 'live' && h('span', { class: 'tag live' }, '● LIVE'), g.state === 'final' && h('span', { class: 'tag' }, 'FINAL')),
        h('div', { class: 'under' }, h('b', {}, `${a.short || a.nick || a.abbr} @ ${hm.short || hm.nick || hm.abbr}`), h('span', { class: g.state === 'live' ? 'live' : '' }, status)));
    };
    view.replaceChildren(h('h2', {}, r.games.length ? 'Today' : r.next ? `Next: ${new Date(r.next.from).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}` : 'Today'),
      list.length ? h('div', { class: 'games' }, list.map(card)) : h('div', { class: 'empty' }, 'No games today or in the next week.'),
      h('p', { class: 'subtle', style: 'text-align:center;margin-top:16px' }, 'Tap a game to watch it on the PC on the best channel.'));
  } catch (e) { view.replaceChildren(h('div', { class: 'empty' }, e.message)); }
}

poll().then(() => show(tab === 'now' && state.kind === 'idle' && state.app ? 'browse' : tab));
