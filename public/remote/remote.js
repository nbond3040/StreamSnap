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
  skip: '<path d="M4 5l8 7-8 7zM12 5l8 7-8 7z"/>', back30: '<path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/>', fwd30: '<path d="M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z"/>',
  vol: '<path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/>', mute: '<path d="M3 9v6h4l5 5V4L7 9zm16.6 3 2.4-2.4-1.4-1.4-2.4 2.4-2.4-2.4-1.4 1.4 2.4 2.4-2.4 2.4 1.4 1.4 2.4-2.4 2.4 2.4 1.4-1.4z"/>',
  up: '<path d="M7 14l5-5 5 5z"/>', down: '<path d="M7 10l5 5 5-5z"/>', full: '<path d="M5 5h5v2H7v3H5zm9 0h5v5h-2V7h-3zM5 14h2v3h3v2H5zm12 0h2v5h-5v-2h3z"/>',
  next: '<path d="M5 5v14l11-7zM17 5h2.5v14H17z"/>',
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
  if (e.skip) { e.skip.hidden = !s.skip; e.skip.lastChild.textContent = s.skip || ''; }
  if (e.next) { e.next.hidden = !s.next; e.next.lastChild.textContent = s.next ? `Next: ${s.next}` : ''; }
  if (e.past) { e.past.hidden = !s.rewind; e.badge.textContent = s.behind ? `${fmt(s.behind)} BEHIND LIVE` : 'LIVE'; }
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
  e.skip = h('button', { class: 'nextep', hidden: true, onclick: () => cmd({ type: 'ctl', action: 'skipintro' }) }, icon('skip'), h('span'));
  e.next = h('button', { class: 'nextep', hidden: true, onclick: () => cmd({ type: 'ctl', action: 'next' }, 'Next episode') }, icon('next'), h('span'));
  e.root = h('div', { class: 'np' }, e.art, e.title, e.sub, e.seek, h('div', { class: 'times' }, e.pos, e.dur),
    h('div', { class: 'ctl' },
      h('button', { 'aria-label': 'Back 30 seconds', onclick: () => cmd({ type: 'ctl', action: 'skip', value: -30 }) }, icon('back30')),
      e.playBtn,
      h('button', { 'aria-label': 'Forward 30 seconds', onclick: () => cmd({ type: 'ctl', action: 'skip', value: 30 }) }, icon('fwd30'))),
    e.skip, e.next, volumeRow(e),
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
  e.badge = h('span', { class: 'np-badge' }, 'LIVE');
  e.root = h('div', { class: 'np' }, e.art, e.badge, e.title, e.sub,
    h('div', { class: 'ctl' },
      h('button', { 'aria-label': 'Previous channel', onclick: () => cmd({ type: 'ctl', action: 'channel', value: -1 }) }, icon('up'), h('small', {}, 'CH')),
      e.playBtn,
      h('button', { 'aria-label': 'Next channel', onclick: () => cmd({ type: 'ctl', action: 'channel', value: 1 }) }, icon('down'), h('small', {}, 'CH'))),
    e.past = h('div', { class: 'row2' },
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'skip', value: -30 }) }, '−30 s'),
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'skip', value: 30 }) }, '+30 s'),
      h('button', { onclick: () => cmd({ type: 'ctl', action: 'live' }, 'Going live') }, 'Go live')),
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
// Same narrowing as the PC: a Lineup of US networks (the provider's copies behind each row), Events, and only plain US TV in the
// lists and search unless "Show every channel" is on (local stations, 24/7 loops, event slots and other countries come back then).
const remember = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* fine */ } };
let liveData = null, liveAt = 0, L = null, evData = null, evAt = 0, evFor = null, epgObs = null;
const epgNow = new Map();   // channel id -> { title, end }
const liveSel = { mode: remember('rm.liveMode', 'lineup'), cat: '', q: '' };
const isSep = (n) => /^[#=*~_\-\s]{2,}.*[#=*~_\-\s]{2,}$/.test(n) && /[A-Za-z0-9]/.test(n);
const tidy = (n) => n.replace(/^\s*[A-Za-z0-9+]{1,5}\s*\|\s*/, '').replace(/^[#=*~_\-\s]+|[#=*~_\-\s]+$/g, '').trim() || n;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function prepareLive(d) {
  const every = remember('rm.every', false), hidden = new Set((d.hidden || []).map(String)), kinds = d.kinds || {};
  const byId = new Map(d.channels.map((c) => [c.id, c])), copyIds = new Set(), localIds = new Set(d.localIds || []);
  const lineup = [];
  let num = 0, group = null;
  for (const r of d.lineup || []) {
    const copies = r.ids.map((id) => byId.get(id)).filter(Boolean);
    if (!copies.length) continue;
    copies.forEach((c) => copyIds.add(c.id));
    lineup.push({ id: copies[0].id, num: ++num, name: r.name, group: r.group, logo: (copies.find((c) => c.logo) || {}).logo || '', copies: copies.length, newGroup: r.group !== group });
    group = r.group;
  }
  const shownCat = (id) => !hidden.has(String(id)) && (every || (kinds[id] || 'standard') === 'standard');
  const counts = new Map(); for (const c of d.channels) counts.set(c.cat, (counts.get(c.cat) || 0) + 1);
  const cats = (d.categories || []).filter((c) => shownCat(c.id) && counts.get(c.id));
  const chans = d.channels.filter((c) => shownCat(c.cat) && !isSep(c.name));
  return { every, byId, lineup, cats, chans, copyIds, localIds, fav: new Set(d.favorites || []) };
}

async function liveTab() {
  if (!liveData || Date.now() - liveAt > 10 * 60000) {
    view.replaceChildren(h('p', { class: 'subtle' }, 'Loading channels…'));
    try { liveData = await api('/live/browse'); liveAt = Date.now(); L = null; } catch (e) { view.replaceChildren(h('div', { class: 'empty' }, e.message)); return; }
  }
  if (!liveData.configured) { view.replaceChildren(h('div', { class: 'empty' }, h('b', {}, 'Live TV isn’t set up'), 'Add your provider in StreamSnap’s Settings on the PC.')); return; }
  L = L || prepareLive(liveData);
  if (liveSel.mode === 'cat' && !L.cats.some((c) => String(c.id) === liveSel.cat)) liveSel.mode = 'lineup';
  if (liveSel.mode === 'fav' && !L.fav.size) liveSel.mode = 'lineup';
  const input = h('input', { type: 'search', placeholder: liveSel.mode === 'events' ? 'Search events' : 'Search channels', autocomplete: 'off', value: liveSel.q });
  const chips = h('div', { class: 'chips' });
  const list = h('div', { class: 'list' });
  const pickMode = (mode, cat = '') => { liveSel.mode = mode; liveSel.cat = cat; liveSel.q = ''; if (mode !== 'cat') keep('rm.liveMode', mode); liveTab(); };
  chips.replaceChildren(...[
    h('button', { class: liveSel.mode === 'lineup' ? 'on' : '', onclick: () => pickMode('lineup') }, 'Lineup'),
    h('button', { class: liveSel.mode === 'events' ? 'on' : '', onclick: () => pickMode('events') }, 'Events'),
    L.fav.size > 0 && h('button', { class: liveSel.mode === 'fav' ? 'on' : '', onclick: () => pickMode('fav') }, '★ Favorites'),
    h('button', { class: liveSel.mode === 'all' ? 'on' : '', onclick: () => pickMode('all') }, L.every ? 'All channels' : 'All TV'),
    ...L.cats.slice(0, 80).map((c) => h('button', { class: liveSel.mode === 'cat' && liveSel.cat === String(c.id) ? 'on' : '', onclick: () => pickMode('cat', String(c.id)) }, L.every ? c.name : tidy(c.name)))].filter(Boolean));
  const every = h('label', { class: 'every' }, h('input', { type: 'checkbox', checked: L.every || null, onchange: (e) => { keep('rm.every', e.target.checked); L = null; evData = null; liveTab(); } }),
    h('span', {}, 'Show every channel'), h('small', {}, 'local stations, 24/7 channels, event slots, other countries'));
  input.addEventListener('input', () => { liveSel.q = input.value; liveSel.mode === 'events' ? drawEvents(list) : drawChannels(list); });
  view.replaceChildren(h('div', { class: 'search' }, icon('search'), input), chips, list, every);
  liveSel.mode === 'events' ? drawEvents(list) : drawChannels(list);
  const on = chips.querySelector('.on'); if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function channelRow(c) {
  const lineupRow = c.copies != null;
  const name = lineupRow ? c.name : tidy(c.name);
  const now = h('small', { class: 'now' }, lineupRow && c.copies > 1 ? `${c.copies} copies` : `Channel ${c.num}`);
  const el = h('button', { class: 'item', 'data-id': c.id, onclick: () => cmd({ type: 'channel', ch: { id: c.id, num: c.num, name, logo: c.logo || '' } }, `Tuning to ${name}…`) },
    c.logo ? h('img', { src: c.logo, alt: '', loading: 'lazy', onerror: (e) => e.target.replaceWith(h('span', { class: 'lg' }, c.num || 'TV')) }) : h('span', { class: 'lg' }, c.num || 'TV'),
    h('div', {}, h('b', {}, name), now), L.fav.has(c.id) && h('span', { class: 'fav' }, '★'));
  paintNowRow(el, c.id);
  return el;
}
function paintNowRow(el, id) {
  const p = epgNow.get(id); if (!p || p.end < Date.now()) return;
  el.querySelector('.now').textContent = `Now: ${p.title} · until ${clock(p.end)}`;
}
/** What's on, fetched for the rows as they scroll into view. */
function watchEpg(list) {
  epgObs && epgObs.disconnect();
  const pending = new Set(); let t;
  epgObs = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { pending.add(Number(e.target.dataset.id)); epgObs.unobserve(e.target); }
    clearTimeout(t);
    t = setTimeout(async () => {
      const ids = [...pending].filter((id) => !epgNow.has(id)); pending.clear();
      for (let i = 0; i < ids.length; i += 30) {
        try {
          const out = await api('/live/epg?limit=2&ids=' + ids.slice(i, i + 30).join(','));
          for (const [id, progs] of Object.entries(out)) { const p = (progs || []).find((x) => x.start <= Date.now() && x.end > Date.now()); if (p) epgNow.set(Number(id), { title: p.title, end: p.end }); }
        } catch { /* rows work without it */ }
      }
      ids.forEach((id) => list.querySelectorAll(`.item[data-id="${id}"]`).forEach((el) => paintNowRow(el, id)));
    }, 200);
  }, { rootMargin: '200px' });
  list.querySelectorAll('.item[data-id]').forEach((el) => epgObs.observe(el));
}

function drawChannels(list) {
  const q = liveSel.q.trim().toLowerCase(), m = liveSel.mode;
  let rows;
  if (q) {   // the lineup's own rows first, then other channels (not their copies; local stations only with every channel on)
    const own = L.every ? [] : L.lineup.filter((r) => r.name.toLowerCase().includes(q));
    rows = [...own, ...L.chans.filter((c) => (L.every || (!L.copyIds.has(c.id) && !L.localIds.has(c.id))) && (c.name.toLowerCase().includes(q) || String(c.num) === q))];
  } else if (m === 'lineup') rows = L.lineup;
  else if (m === 'fav') rows = liveData.channels.filter((c) => L.fav.has(c.id));
  else if (m === 'cat') rows = L.chans.filter((c) => String(c.cat) === liveSel.cat);
  else rows = L.chans;
  const out = [];
  for (const r of rows.slice(0, 200)) {
    if (!q && m === 'lineup' && r.newGroup) out.push(h('div', { class: 'sec' }, r.group));
    out.push(channelRow(r));
  }
  if (rows.length > 200) out.push(h('p', { class: 'subtle' }, `${rows.length - 200} more: search to narrow it down`));
  if (!rows.length) out.push(h('div', { class: 'empty' }, q ? 'No channels match.' : 'No channels here.'));
  list.replaceChildren(...out);
  watchEpg(list);
}

async function drawEvents(list) {
  const all = L.every;
  if (!evData || evFor !== all || Date.now() - evAt > 60000) {
    list.replaceChildren(h('p', { class: 'subtle' }, 'Finding today’s events…'));
    try { evData = await api('/live/events' + (all ? '?all=1' : '')); evAt = Date.now(); evFor = all; }
    catch (e) { list.replaceChildren(h('div', { class: 'empty' }, `Couldn’t load events: ${e.message}`)); return; }
    if (liveSel.mode !== 'events' || !list.isConnected) return;
  }
  const scope = remember('rm.evScope', 'major'), now = Date.now(), q = liveSel.q.trim().toLowerCase();
  const evs = (evData.events || []).filter((e) => (scope === 'all' || e.major) && e.end > now && (!q || `${e.title} ${e.sportLabel}`.toLowerCase().includes(q)));
  const day = (ms) => new Date(ms).toDateString(), today = day(now), tomorrow = day(now + 86400000);
  const groups = [['Live now', []], ['Starting soon', []], ['Later today', []], ['Tomorrow', []], ['Later', []]];
  for (const e of evs) groups[!e.timeKnown || e.start <= now ? 0 : e.start - now < 3600000 ? 1 : day(e.start) === today ? 2 : day(e.start) === tomorrow ? 3 : 4][1].push(e);
  const card = (e) => {
    const live = e.timeKnown && e.start <= now;
    const when = !e.timeKnown ? 'Time not listed' : live ? `Started ${clock(e.start)}` : (day(e.start) === today ? '' : new Date(e.start).toLocaleDateString([], { weekday: 'short' }) + ' ') + clock(e.start);
    return h('button', { class: 'item ev', onclick: () => cmd({ type: 'event', title: e.title, feeds: e.feeds }, `Starting ${e.title} on the PC…`) },
      h('div', {}, h('small', { class: 'sport' }, e.sportLabel, live && h('span', { class: 'livetag' }, 'LIVE')), h('b', {}, e.title), h('small', {}, `${when} · ${e.feeds.length} feed${e.feeds.length === 1 ? '' : 's'}`)));
  };
  const seg = h('div', { class: 'chips scope' }, ...[['major', 'Major'], ['all', 'Everything']].map(([v, label]) => h('button', { class: scope === v ? 'on' : '', onclick: () => { keep('rm.evScope', v); drawEvents(list); } }, label)));
  const body = groups.filter(([, items]) => items.length).flatMap(([label, items]) => [h('div', { class: 'sec' }, label), ...items.map(card)]);
  list.replaceChildren(seg, ...(body.length ? body : [h('div', { class: 'empty' }, q ? 'No events match.' : scope === 'major' ? 'No major events right now. Try Everything.' : 'No events right now.')]));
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
