'use strict';
const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');
var APPINFO = { players: {}, languages: {} };

// Tiny DOM helper: h('div', {class:'x', onclick}, child|string...) — text is never parsed as HTML.
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'style' && !k.startsWith('data-')) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}

async function api(path, body) {
  const res = await fetch('/api' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500);
}

const fmtSize = (b) => (b ? (b / 1e9 >= 1 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB') : '');
const showErr = (e) => h('div', { class: 'err' }, e.message || String(e));
/** Inline error with a Retry button, so one failed lookup doesn't take the whole page down. */
const retryBox = (e, retry) => h('div', { class: 'err retry' }, h('span', {}, (e && e.message) || 'Something went wrong.'), h('button', { class: 'btn sm ghost', onclick: retry }, 'Retry'));
const settled = (results, i) => (results[i].status === 'fulfilled' ? { value: results[i].value } : { error: results[i].reason });
const libraryIds = new Set(); // titles in the user's library, so cover art can offer "+" only where it makes sense

// Colour palettes (swatch previews mirror the :root[data-color] rules in style.css). Any colour works in dark or light.
const COLORS = {
  violet: { name: 'Violet', h: 235, sat: 50, ah: 262, asat: 62 },
  blue: { name: 'Blue', h: 220, sat: 52, ah: 212, asat: 72 },
  ocean: { name: 'Ocean', h: 200, sat: 52, ah: 188, asat: 70, al: 32 },
  green: { name: 'Green', h: 162, sat: 36, ah: 150, asat: 52, al: 33 },
  orange: { name: 'Orange', h: 18, sat: 26, ah: 20, asat: 64 },
  rose: { name: 'Rose', h: 328, sat: 32, ah: 338, asat: 56 },
  graphite: { name: 'Graphite', h: 235, sat: 7, ah: 235, asat: 14 },
};
let appearance = { color: 'violet', mode: 'dark', black: false, hue: 200, tint: true, second: '', hue2: 235 };
const lightQuery = matchMedia('(prefers-color-scheme: light)');
const hue360 = (v, or = 0) => (Number.isFinite(Number(v)) ? ((Math.round(Number(v)) % 360) + 360) % 360 : or);
/** The second colour that goes with a hue: the background, the panels and the other half of two-coloured blocks. Reds and yellows sit
 *  on night blue, greens on teal, blues on indigo, violets on navy, pinks on purple; in between, in between (so the slider glides). */
const PAIRS = [[0, 250], [20, 230], [60, 224], [105, 202], [150, 190], [190, 214], [212, 234], [262, 235], [300, 252], [338, 268], [360, 250]];
function partnerOf(hue) {
  const i = Math.max(1, PAIRS.findIndex(([h]) => h >= hue)), [h0, p0] = PAIRS[i - 1], [h1, p1] = PAIRS[i];
  return Math.round(p0 + ((p1 - p0) * (hue - h0)) / (h1 - h0));
}
const secondMode = (a) => a.second || (a.tint === false ? 'grey' : 'auto');
/** The custom colour's palette: the two hues, how strong the surfaces are (dark yellows and greens turn to mud at full strength), and how
 *  dark the accent has to be to read on white in light mode. */
function customPalette(a) {
  const hue = hue360(a.hue), mode = secondMode(a), h2 = mode === 'own' ? hue360(a.hue2, 235) : mode === 'opposite' ? (hue + 180) % 360 : mode === 'grey' ? hue : partnerOf(hue);
  const mud = Math.max(0, 1 - Math.abs(h2 - 70) / 70);
  const lin = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4), sat = 0.62;
  const lumOf = (l, s) => { const k = s * Math.min(l, 1 - l), f = (n) => { const t = (n + hue / 30) % 12; return lin(l - k * Math.max(-1, Math.min(t - 3, 9 - t, 1))); }; return 0.2126 * f(0) + 0.7152 * f(8) + 0.0722 * f(4); };
  let al = 0.42; while (al > 0.2 && 1.05 / (lumOf(al, sat * 0.95) + 0.05) < 4.9) al -= 0.01;   // (accent text on white)
  let fl = 0.28; while (fl > 0.16 && 1.05 / (lumOf(fl, sat) + 0.05) < 6.5) fl -= 0.01;           // (white text on the field)
  return { '--h': h2, '--ah': hue, '--sat': mode === 'grey' ? '7%' : `${Math.round(48 - 24 * mud)}%`, '--asat': '62%', '--al': `${Math.round(al * 100)}%`, '--fl': `${Math.round(fl * 100)}%` };
}
function applyAppearance(next) {
  appearance = { ...appearance, ...next };
  if (!COLORS[appearance.color] && appearance.color !== 'custom') appearance.color = 'violet';
  const d = document.documentElement.dataset, st = document.documentElement.style;
  d.color = appearance.color;
  // a colour of the viewer's own (Settings > General); index.html puts the same values back before the first paint
  appearance.vars = appearance.color === 'custom' ? customPalette(appearance) : null;
  for (const v of ['--h', '--ah', '--sat', '--asat', '--al', '--fl']) if (appearance.vars) st.setProperty(v, appearance.vars[v]); else st.removeProperty(v);
  d.black = appearance.black ? '1' : '0';
  d.mode = appearance.mode === 'system' ? (lightQuery.matches ? 'light' : 'dark') : appearance.mode === 'light' ? 'light' : 'dark';
  try { localStorage.setItem('ss.appearance', JSON.stringify(appearance)); } catch { /* optional */ }
}
lightQuery.addEventListener('change', () => { if (appearance.mode === 'system') applyAppearance({}); });

const resLabel = (r) => (r === '2160p' ? '4K' : r);
const RES_ORDER = ['2160p', '1440p', '1080p', '720p', '576p', '480p', '360p'];

// ---------- cards ----------
function card(m, prog, onRemove, onOpen) {
  const id = m.id || m.imdb_id;
  const play = h('button', { class: 'playbtn', title: 'Play', 'aria-label': `Play ${m.name}`, onclick: (e) => { e.preventDefault(); e.stopPropagation(); (onOpen || quickPlay)(m); } });
  setIcon(play, 'play');
  const c = h('a', { class: 'card', href: `#/detail/${m.type}/${id}`, 'data-tt': m.type === 'series' ? id : null, 'data-anime': /^kitsu:/.test(id) ? id : null },
    h('div', { class: 'img', style: m.poster ? `background-image:url("${encodeURI(m.poster)}")` : '' },
      m.imdbRating && h('span', { class: 'rate' }, '★ ' + m.imdbRating), h('div', { class: 'badges' }), play),
    h('div', { class: 't', title: m.name }, m.name, h('small', {}, m.season ? `${m.upNext ? 'Next: ' : ''}S${m.season} E${m.episode}` : m.releaseInfo || m.year || '')));   // always two lines, so every cover in a row is the same height
  if (!onRemove && !libraryIds.has(id) && /^(tt\d+|kitsu:\d+)$/.test(id)) {
    const a = h('button', { class: 'rm add', title: 'Add to library', 'aria-label': 'Add to library', onclick: async (e) => {
      e.preventDefault(); e.stopPropagation();
      try {
        await api('/library/add', { id, type: m.type, name: m.name, poster: m.poster, genres: m.genres || [] });
        libraryIds.add(id); a.remove(); toast('Added to library');
      } catch (err) { toast(err.message); }
    } });
    setIcon(a, 'plus'); c.append(a);
  }
  if (onRemove) {
    const x = h('button', { class: 'rm', title: 'Remove', 'aria-label': 'Remove', onclick: (e) => { e.preventDefault(); e.stopPropagation(); onRemove(c); } });
    setIcon(x, 'close'); c.append(x);
  }
  if (onOpen) {
    c.addEventListener('click', (e) => { e.preventDefault(); onOpen(m); });
    const i = h('a', { class: 'rm info', title: 'Details', 'aria-label': 'Details', href: `#/detail/${m.type}/${id}`, onclick: (e) => e.stopPropagation() });
    setIcon(i, 'info'); c.append(i);
  }
  if (prog && prog.dur) c.querySelector('.img').append(h('div', { class: 'prog' }, h('i', { style: `width:${Math.min(100, (prog.pos / prog.dur) * 100)}%` })));
  return c;
}
/** Mark series cards that have aired episodes the user hasn't watched. Cheap and best-effort: the page never waits for it. */
let newEps = null;
async function applyBadges() {
  try { if (!newEps || Date.now() - newEps.at > 5 * 60 * 1000) newEps = { at: Date.now(), map: await api('/new-episodes') }; } catch { return; }
  for (const c of view.querySelectorAll('.card[data-tt]')) {
    const n = newEps.map[c.dataset.tt];
    if (n && !c.querySelector('.newbadge')) (c.querySelector('.badges') || c.querySelector('.img')).prepend(h('span', { class: 'newbadge', title: `${n} unwatched episode${n > 1 ? 's' : ''}` }, n > 9 ? '9+ new' : `${n} new`));
  }
}
const scroller = (items, prog, onRemove, onOpen) => h('div', { class: 'scroller' }, items.map((m) => card(m, prog && prog(m), onRemove, onOpen)));
const skeletons = (n = 8) => h('div', { class: 'scroller' }, Array.from({ length: n }, () => h('div', { class: 'skel' })));
const section = (title, body) => [h('h2', { class: 'sec' }, title), body];

// ---------- views ----------
async function home() {
  view.replaceChildren(h('div', { class: 'skel hero-skel' }), ...section('Popular movies', skeletons()));
  const games = tonightsGame();
  const [libR, moviesR, seriesR, cfgR] = await Promise.allSettled([api('/library'), api('/catalog?type=movie'), api('/catalog?type=series'), api('/config')]);
  const lib = libR.status === 'fulfilled' ? libR.value : { continueWatching: [] };
  if (lib.library) { libraryIds.clear(); lib.library.forEach((m) => libraryIds.add(m.id)); }
  const cfg = cfgR.status === 'fulfilled' ? cfgR.value : { hasRealDebridKey: true };
  const movies = moviesR.status === 'fulfilled' ? moviesR.value : [];
  const series = seriesR.status === 'fulfilled' ? seriesR.value : [];
  const out = [];
  // on top: a game that's on now (or about to start) in the sports on the rail; else what you're in the middle of and what's popular
  const g = await games, top = g ? gameHero(g) : await heroSlides(lib.continueWatching || [], movies);
  setPage(g ? 'On tonight' : 'Home');
  if (top) out.push(top);
  if (!cfg.hasRealDebridKey && !cfg.torrentioUrl) {
    out.push(h('div', { class: 'notice' }, 'Add your Real-Debrid API key in ', h('a', { href: '#/settings/accounts/realDebridKey' }, 'Settings'), ' to start streaming.'));
  }
  if (lib.continueWatching.length) {
    out.push(...section('Keep watching', h('div', { class: 'scroller keep' }, lib.continueWatching.map(keepTile))));
  }
  const moreTile = (type) => {
    const t = h('a', { class: 'card more', href: `#/discover/${type}` }, h('span', { 'data-icon': 'arrowRight' }), 'Load more');
    setIcon(t.firstChild, 'arrowRight'); return t;
  };
  const row = (title, r, items, type) => {
    if (r.status !== 'fulfilled') return section(title, retryBox(r.reason, () => home()));
    const list = scroller(items); list.append(moreTile(type));
    return section(title, list);
  };
  const chans = h('section', { class: 'onnow', hidden: true });
  out.splice(top ? 1 : 0, 0, chans);
  out.push(...row('Popular movies', moviesR, movies, 'movie'), ...row('Popular series', seriesR, series, 'series'));
  view.replaceChildren(...out);
  applyBadges(); Anime.badges(view);
  // the channels come after the page is up: a provider's list can be long, and nothing here waits for it
  const paintChans = async () => {
    let list = await Live.nowOn(12); if (!chans.isConnected || !list.length) return;
    // whole rows: one, or two when there are more favorites than fit in it (or on a narrow window)
    const cols = Math.max(1, Math.floor((view.clientWidth - 2 * parseFloat(getComputedStyle(view).paddingLeft) + 14) / 284));
    list = list.slice(0, cols * (cols < 4 || list.filter((c) => c.fav).length > cols ? 2 : 1));
    const focused = chans.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    chans.replaceChildren(h('div', { class: 'sec-row' }, h('h2', { class: 'sec' }, 'Your channels right now'), h('a', { href: '#/live' }, 'Open the guide')), h('div', { class: 'onnow-grid' }, list.map(nowCard)));
    chans.hidden = false; if (focused) { const b = chans.querySelector(`[data-id="${focused}"]`); if (b) b.focus({ preventScroll: true }); }
  };
  if (cfg.hasXtream !== false) paintChans().catch(() => {});
  // while Home stays open: the score every half minute, what's on every two
  let n = 0; clearInterval(home.timer);
  home.timer = setInterval(async () => {
    if (!chans.isConnected) return clearInterval(home.timer);
    if (document.hidden || document.body.classList.contains('playing')) return;
    if (++n % 4 === 0) paintChans().catch(() => {});
    const box = view.querySelector('.ghero'); if (!box) return;
    const now = await tonightsGame(25000); if (now && box.isConnected && !box.contains(document.activeElement)) box.replaceWith(gameHero(now));
  }, 30000);
}

/** What's on one of your channels: its number, until when, and the show. */
const nowCard = (c) => h('button', { type: 'button', class: 'onnow-card', 'data-id': c.id, title: `Watch ${c.name}`, onclick: () => c.watch() },
  h('b', { class: 'num' + (String(c.num).length > 3 ? ' long' : '') }, String(c.num)), h('span', { class: 'ch' }, c.p ? `${c.name}, until ${clockText(c.p.end)}` : c.name), h('span', { class: 'show' }, c.p ? c.p.title : 'No programme details'),
  h('i', { class: 'bar' }, h('u', { style: `width:${c.p ? Math.min(100, ((Date.now() - c.p.start) / (c.p.end - c.p.start)) * 100) : 0}%` })));
const clockText = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** Something you're in the middle of: its picture, where you are in it, one click to carry on. */
function keepTile(c) {
  const left = c.dur && c.pos ? Math.max(1, Math.round((c.dur - c.pos) / 60)) : 0, ep = c.season ? `season ${c.season}, episode ${c.episode}` : '';
  const sub = c.upNext ? `Next up: ${ep}` : [ep && ep.replace(/^s/, 'S'), left && `${left} min left`].filter(Boolean).join(', ');
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
  const act = (icon, label, fn) => { const b = h('button', { type: 'button', class: 'keep-x', title: label, 'aria-label': `${label}: ${c.name}`, onclick: (e) => { e.preventDefault(); e.stopPropagation(); fn(); } }); setIcon(b, icon); return b; };
  const el = h('div', { class: 'keep-tile card', 'data-id': c.id }, h('button', { type: 'button', class: 'keep-go', title: `${c.upNext || !c.pos ? 'Play' : 'Resume'} ${c.name}`, onclick: () => resumeWatching(c) }, img,
    h('span', { class: 'keep-cap' }, h('b', {}, c.name), h('span', {}, sub))), h('div', { class: 'keep-acts' },
    act('info', 'Details', () => { location.hash = `#/detail/${c.type}/${c.id}`; }),
    act('close', 'Remove', async () => { try { await api('/continue/remove', { id: c.id }); } catch (e) { return toast(e.message); } const row = el.parentElement; el.remove(); if (row && !row.children.length) { row.previousElementSibling.remove(); row.remove(); } })),
    c.dur && c.pos && !c.upNext ? h('i', { class: 'keep-prog', style: `width:${Math.min(100, (c.pos / c.dur) * 100)}%` }) : null);
  // its wide artwork, asked for once the tile is near the screen; the cover, cropped, when it has none
  const io = new IntersectionObserver((es) => {
    if (!es.some((e) => e.isIntersecting)) return;
    io.disconnect();
    api(`/meta?type=${c.type}&id=${c.id}`).catch(() => null).then((m) => { const src = (m && m.background) || c.poster; if (!src) return; img.onload = () => img.classList.add('in'); img.onerror = () => { if (c.poster && img.src !== c.poster) img.src = c.poster; }; img.src = src; });
  }, { rootMargin: '200px' });
  io.observe(el);
  return el;
}

// ---------- the live game on top of Home ----------
/** The game to show: one that's on (it stays the same one while it's on; the closest to begin with), else one starting within three hours. */
async function tonightsGame(maxAge) {
  const all = await Promise.race([SportsView.tonight(maxAge).catch(() => []), new Promise((r) => setTimeout(() => r([]), maxAge ? 15000 : 2500))]);
  const main = (gs) => { const top = gs.filter((g) => !g.lg.college || SportsView.notable(g)); return top.length ? top : gs; };
  const live = main(all.filter(SportsView.isOn)), gap = (g) => Math.abs((g.home.score || 0) - (g.away.score || 0));
  const g = live.find((x) => x.id === tonightsGame.id) || live.sort((a, b) => gap(a) - gap(b))[0]
    || main(all.filter((x) => x.state === 'scheduled' && !x.postponed && x.start - Date.now() < 3 * 3600000 && x.start > Date.now() - 1800000))[0];
  if (g) { tonightsGame.id = g.id; g.count = all.filter((x) => x.league === g.league && !x.postponed).length; }
  return g || null;
}
// the lines of each sport's field, faint behind the score (viewBox 1264 x 372, the middle at 657)
const FIELD = {
  basketball: '<circle cx="657" cy="186" r="120"/><circle cx="657" cy="186" r="42"/><path d="M0 60h190a126 126 0 010 252H0M1264 60h-190a126 126 0 000 252h190"/>',
  hockey: '<circle cx="657" cy="186" r="96"/><path d="M400 0v372M914 0v372"/><circle cx="170" cy="186" r="84"/><circle cx="1110" cy="186" r="84"/>',
  football: '<path d="M57 0v372M177 0v372M297 0v372M417 0v372M537 0v372M657 0v372M777 0v372M897 0v372M1017 0v372M1137 0v372M1257 0v372"/>',
  baseball: '<path d="M657 372L380 95 657-182 934 95zM150 372A560 560 0 011164 372"/><circle cx="657" cy="150" r="34"/>',
};
function gameHero(g) {
  const on = SportsView.isOn(g), [a, b] = SportsView.colours(g), clock = on ? SportsView.clockOf(g, g.lg).long : '';
  const team = (t, cls) => h('div', { class: `gh-team ${cls}` }, on ? h('b', {}, String(t.score ?? 0)) : SportsView.logoImg(t, 'gh-logo', true), h('span', {}, `${t.rank ? `#${t.rank} ` : ''}${t.short || t.name}`));
  const art = h('div', { class: 'gh-art', 'aria-hidden': 'true' });
  art.innerHTML = `<i></i><svg viewBox="0 0 1264 372" preserveAspectRatio="xMidYMid slice"><g fill="none" stroke="#fff" stroke-opacity=".13" stroke-width="3">${FIELD[g.lg.sport] || ''}</g></svg><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="M58 0L46 100" stroke="#fff" stroke-width="5" vector-effect="non-scaling-stroke"/></svg>`;
  const go = h('button', { class: 'btn big', onclick: async () => { go.disabled = true; try { await SportsView.watchBest(g); } finally { go.disabled = false; } } }, (() => { const x = h('span', { style: 'display:contents' }); setIcon(x, 'play'); return x; })(), on ? 'Watch live' : 'Open the channel');
  return h('section', { class: 'ghero', style: `--a:${a};--b:${b}`, 'aria-label': `${g.away.name} at ${g.home.name}` }, art, h('div', { class: 'gh-in' },
    h('div', { class: 'gh-when' }, on && h('span', { class: 'livetag' }, 'Live'), h('span', {}, on ? clock : `${g.lg.label}, ${new Date(g.start).getHours() >= 17 ? 'tonight' : 'today'} at ${SportsView.timeOf(g.start)}${g.broadcasts.length ? `, on ${g.broadcasts.join(', ')}` : ''}`)),
    h('div', { class: 'gh-teams' }, team(g.away, 'away'), team(g.home, 'home')),
    h('div', { class: 'gh-acts' }, go, h('a', { class: 'btn big field', href: `#/sports/${g.league}` }, g.count > 1 ? `All ${g.count} ${g.lg.label} games today` : `${g.lg.label} page`))));
}

/** The home banner: what you're in the middle of first (Resume, time left), then popular titles; up to five slides, cross-fading
 *  every 9 s (paused while the pointer is on it), with dots to jump. Artwork for the titles you're watching comes from their details
 *  (cached by the server); a slow answer is skipped rather than waited for. */
let lastInput = Date.now();
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
async function heroSlides(cont, movies) {
  const withArt = await Promise.all(cont.slice(0, 3).map((c) => Promise.race([api(`/meta?type=${c.type}&id=${c.id}`).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))])
    .then((m) => (m && m.background ? { c, m } : null))));
  const slides = withArt.filter(Boolean).map(({ c, m }) => {
    const left = c.dur && c.pos ? Math.max(1, Math.round((c.dur - c.pos) / 60)) : 0;
    const what = c.season ? `Season ${c.season}, episode ${c.episode}${c.episodeName ? `: ${c.episodeName}` : ''}` : '';
    // (a show whose last episode was finished: its next one, from the start)
    return { bg: m.background, label: c.upNext ? 'Up next' : 'Keep watching', title: m.name || c.name, meta: [what, left ? `${left} min left` : ''], desc: m.description,
      progress: c.dur ? c.pos / c.dur : 0, primary: [c.upNext || !c.pos ? 'Play' : 'Resume', () => resumeWatching(c)], href: `#/detail/${c.type}/${c.id}` };
  });
  for (const m of movies.filter((x) => x.background && x.description)) {
    if (slides.length >= 5) break;
    slides.push({ bg: m.background, label: 'Popular now', title: m.name, meta: [m.imdbRating && `★ ${m.imdbRating}`, m.releaseInfo, ...(m.genres || []).slice(0, 2)], desc: m.description,
      primary: ['Play', () => quickPlay({ ...m, type: 'movie' })], href: `#/detail/movie/${m.id}` });
  }
  if (!slides.length) return null;
  let i = 0, timer = null, hover = false;
  // Only the slide showing and the next one carry their picture: each is a full-screen image, and all five decoded at once (every
  // turn, for hours with Home left open, and all over again when the computer woke from sleep) is what ran the window out of
  // image memory: it crashed in Chromium's image decoder three times.
  const pic = (k) => `url("${encodeURI(slides[k].bg)}")`;
  const els = slides.map((sl, k) => h('div', { class: 'hero hero-slide' + (k ? '' : ' on'), style: k <= 1 ? `background-image:${pic(k)}` : '', 'aria-hidden': k ? 'true' : 'false' },
    h('div', {}, h('span', { class: 'hero-label' }, sl.label), h('h1', {}, sl.title),
      h('div', { class: 'meta' }, sl.meta.filter(Boolean).map((x) => h('span', { class: 'dot' }, x))),
      sl.progress > 0 && h('div', { class: 'hero-prog' }, h('i', { style: `width:${Math.round(sl.progress * 100)}%` })),
      h('p', {}, sl.desc || ''),
      h('div', { class: 'row' }, h('button', { class: 'btn big', onclick: sl.primary[1] }, (() => { const x = h('span', { style: 'display:contents' }); setIcon(x, 'play'); return x; })(), sl.primary[0]), h('a', { class: 'btn big ghost', href: sl.href }, 'Details')))));
  const dots = h('div', { class: 'hero-dots' }, slides.map((_, k) => h('button', { class: k ? '' : 'on', 'aria-label': `Slide ${k + 1}`, onclick: () => go(k) })));
  const box = h('div', { class: 'hero-car', onmouseenter: () => (hover = true), onmouseleave: () => (hover = false) }, ...els, slides.length > 1 ? dots : null);
  function go(k) {
    i = (k + slides.length) % slides.length;
    const next = (i + 1) % slides.length;
    els[i].style.backgroundImage = pic(i); els[next].style.backgroundImage = pic(next);
    els.forEach((e, n) => { e.classList.toggle('on', n === i); e.setAttribute('aria-hidden', n === i ? 'false' : 'true'); });
    [...dots.children].forEach((d, n) => d.classList.toggle('on', n === i));
    // the others let go of theirs once the cross-fade (0.8 s) is over
    setTimeout(() => els.forEach((e, n) => { if (n !== i && n !== (i + 1) % slides.length) e.style.backgroundImage = ''; }), 1000);
  }
  // Turns only while someone could be looking: not under a player, not while the window is in the background or minimised, and not
  // after 10 minutes without anyone touching the mouse or keyboard (Home left open all day).
  if (slides.length > 1) timer = setInterval(() => {
    if (!document.body.contains(box)) return clearInterval(timer);
    if (!hover && !document.hidden && document.hasFocus() && Date.now() - lastInput < 10 * 60000 && !document.body.classList.contains('playing')) go(i + 1);
  }, 9000);
  return box;
}

// Discover remembers what has been loaded (per type and genre) and the genre you picked, so Back restores the same list.
const discoverCache = new Map();   // "type|genre" -> { items, skip, done }
const discoverGenre = { movie: '', series: '' };

async function discover(type) {
  let genre = discoverGenre[type] || '';
  const grid = h('div', { class: 'grid' });
  const more = h('button', { class: 'btn ghost', onclick: () => load() }, 'Load more');
  const genres = ['', 'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller'];
  const sel = h('select', { class: 'pill', onchange: () => { genre = sel.value; discoverGenre[type] = genre; show(); } },
    genres.map((g) => h('option', { value: g, selected: g === genre }, g || 'All genres')));
  const entry = () => { const k = `${type}|${genre}`; if (!discoverCache.has(k)) discoverCache.set(k, { items: [], skip: 0, done: false }); return discoverCache.get(k); };

  let note = null;   // the "end of list" or error message under the grid
  const setNote = (el) => { note && note.remove(); note = el; if (el) grid.after(el); };
  async function load(attempt = 0) {
    const e = entry(), mine = genre;
    more.disabled = true; setNote(null);
    try {
      let items = await api(`/catalog?type=${type}&genre=${encodeURIComponent(mine)}&skip=${e.skip}`);
      e.skip += items.length;                                        // advance by what the service sent, duplicates included
      const seen = new Set(e.items.map((m) => m.id || m.imdb_id));
      items = items.filter((m) => !seen.has(m.id || m.imdb_id));     // pages can overlap
      e.items.push(...items);
      if (genre !== mine) return;
      grid.append(...items.map((m) => card(m)));
      if (!items.length && e.skip && attempt < 2 && e.lastGot) return load(attempt + 1); // a page of only repeats: keep going
      e.lastGot = items.length > 0 || e.lastGot;
      e.done = !items.length;
      more.hidden = e.done;
      if (e.done) setNote(h('p', { class: 'subtle', style: 'text-align:center;margin-top:20px' }, e.items.length ? 'You’ve reached the end of the list.' : 'Nothing found.'));
    } catch (err) {
      if (genre === mine) setNote(retryBox(err, () => load()));      // the button below still works too
    }
    more.disabled = false;
  }
  /** Draw the list from memory (instant, so scroll restore works), and fetch the first page only if there's nothing yet. */
  function show() {
    const e = entry();
    setNote(null);
    grid.replaceChildren(...e.items.map((m) => card(m)));
    more.hidden = e.done; more.disabled = false;
    if (e.done) setNote(h('p', { class: 'subtle', style: 'text-align:center;margin-top:20px' }, 'You’ve reached the end of the list.'));
    if (!e.items.length) load();
  }
  const seg = h('div', { class: 'seg' },
    h('button', { class: type === 'movie' ? 'on' : '', onclick: () => (location.hash = '#/discover/movie') }, 'Movies'),
    h('button', { class: type === 'series' ? 'on' : '', onclick: () => (location.hash = '#/discover/series') }, 'Series'),
    h('button', { onclick: () => (location.hash = '#/discover/anime') }, 'Anime'));
  view.replaceChildren(h('div', { class: 'filters' }, seg, sel), grid, h('p', { style: 'text-align:center;margin-top:28px' }, more));
  show();
}

// ---------- one search for everything: movies, shows, anime, live channels, NBA teams ----------
let liveIndex = null;   // { at, channels }: the provider's channel list, kept for a few minutes for searching
async function liveChannels() {
  if (liveIndex && Date.now() - liveIndex.at < 10 * 60 * 1000) return liveIndex.channels;
  const d = await api('/live/browse');
  liveIndex = { at: Date.now(), channels: d.configured ? d.channels : [], favorites: new Set(d.favorites || []) };
  return liveIndex.channels;
}
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
/** Every word of the search somewhere in the name; names that start with it first, then favourites, then shortest. */
function matchByWords(list, q, nameOf, limit) {
  const words = norm(q).split(/[^a-z0-9+]+/).filter(Boolean);
  if (!words.length) return [];
  const nq = norm(q).trim();
  return list.map((x) => ({ x, n: norm(nameOf(x)) })).filter((o) => words.every((w) => o.n.includes(w)))
    .sort((a, b) => (b.n.startsWith(nq) - a.n.startsWith(nq)) || ((liveIndex && liveIndex.favorites.has(b.x.id)) - (liveIndex && liveIndex.favorites.has(a.x.id))) || a.n.length - b.n.length)
    .slice(0, limit).map((o) => o.x);
}
/** NBA teams the search names: by nickname, city or abbreviation ("warriors", "golden state", "gsw"). */
const TEAM_ALT = { gs: ['gsw'], ny: ['nyk'], sa: ['sas'], no: ['nop', 'nola'], utah: ['uta'], wsh: ['was'], bkn: ['brk'], phx: ['pho'] };
function matchTeams(teams, q) {
  const nq = norm(q).trim();
  if (nq.length < 2) return [];
  return teams.filter((t) => {
    const ab = norm(t.abbr);
    if (nq === ab || (TEAM_ALT[ab] || []).includes(nq)) return true;
    if (nq.length < 3) return false;
    return [t.name, t.short, t.location].map(norm).some((n) => n.startsWith(nq) || n.split(' ').some((w) => w.startsWith(nq)) || (nq.includes(' ') && n.includes(nq)));
  });
}

async function searchView(q) {
  const box = (cls) => h('div', { class: cls });
  const teamsBox = box('srch-teams'), liveBox = box('srch-live'), movieBox = box(''), seriesBox = box(''), animeBox = box('');
  setPage(`Results for “${q}”`);
  view.replaceChildren(teamsBox, liveBox, movieBox, seriesBox, animeBox);
  movieBox.replaceChildren(...section('Movies', skeletons()));
  const grid = (items) => h('div', { class: 'grid' }, items.map((x) => card(x)));
  let found = 0;
  const done = () => { if (!found && !view.querySelector('.srch-none')) view.append(h('div', { class: 'empty srch-none' }, `Nothing found for “${q}”.`)); };

  const jobs = [
    api(`/catalog?type=movie&q=${encodeURIComponent(q)}`).then((r) => { movieBox.replaceChildren(...(r.length ? section('Movies', grid(r)) : [])); found += r.length; }, (e) => movieBox.replaceChildren(...section('Movies', retryBox(e, () => searchView(q))))),
    api(`/catalog?type=series&q=${encodeURIComponent(q)}`).then((r) => { seriesBox.replaceChildren(...(r.length ? section('Shows', grid(r)) : [])); found += r.length; }, () => {}),
    api(`/anime/catalog?kind=trending&genre=&q=${encodeURIComponent(q)}&skip=0`).then((r) => { if (r.length) { animeBox.replaceChildren(...section('Anime', grid(r))); Anime.badges(animeBox); found += r.length; } }, () => {}),
    liveChannels().then((all) => {
      const hits = matchByWords(all, q, (c) => c.name, 12);
      if (!hits.length) return;
      found += hits.length;
      const more = matchByWords(all, q, (c) => c.name, 1000).length - hits.length;
      liveBox.replaceChildren(h('h2', { class: 'sec' }, 'Live TV', more > 0 && h('span', { class: 'count' }, `+${more} more`)),
        h('div', { class: 'srch-chans' }, hits.map((c) => h('button', { class: 'srch-chan', title: `Watch ${c.name}`, onclick: () => Live.watchChannel(c) },
          c.logo ? h('img', { src: c.logo, alt: '', loading: 'lazy' }) : h('span', { class: 'srch-num' }, c.num),
          h('span', {}, h('b', {}, c.name.replace(/^\s*[A-Za-z0-9+]{1,5}\s*\|\s*/, '')), h('small', {}, `Channel ${c.num}`)),
          liveIndex.favorites.has(c.id) && h('i', { class: 'srch-fav' }, '★')))));
    }, () => {}),
    // the teams of every sport on the home bar, a row per league
    SportsView.leagues().then(({ leagues, tabs }) => Promise.allSettled(tabs.map((key) => leagues.find((l) => l.key === key)).filter(Boolean).map(async (l) => {
      const hits = matchTeams(await SportsView.teams(l), q).slice(0, 12);
      if (!hits.length) return;
      found += hits.length;
      const d0 = new Date(); d0.setHours(0, 0, 0, 0); const d1 = new Date(d0); d1.setDate(d0.getDate() + (l.weekly ? 7 : 1));
      const today = await api(`/sports/today?league=${l.key}&from=${+d0}&to=${+d1}`).then((r) => r.games, () => []);
      const box = h('div', { class: 'srch-league', style: `order:${tabs.indexOf(l.key)}` });
      teamsBox.append(box);
      box.replaceChildren(h('h2', { class: 'sec' }, l.name), h('div', { class: 'srch-teamrow' }, hits.map((t) => {
        const g = today.find((x) => x.home.id === t.id || x.away.id === t.id);
        const vs = g && (g.home.id === t.id ? `vs ${g.away.nick || g.away.abbr}` : `@ ${g.home.nick || g.home.abbr}`);
        const day = g && l.weekly && new Date(g.start).toDateString() !== new Date().toDateString() ? new Date(g.start).toLocaleDateString([], { weekday: 'short' }) + ' ' : '';
        const when = g && (g.state === 'live' ? `Live now ${vs}` : g.state === 'final' ? `Final ${vs}` : `${day}${new Date(g.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ${vs}`);
        return h('div', { class: 'srch-team', style: `--c:${t.color || '#555'}` },
          h('a', { href: `#/sports/${l.key}/team/${t.id}`, class: 'srch-team-main' }, t.logo ? h('img', { src: t.logo, alt: '' }) : h('span', { class: 'nba-abbr' }, t.abbr),
            h('span', {}, h('b', {}, t.name), h('small', {}, t.wins != null ? `${t.wins}-${t.losses}` : 'Team page'))),
          g && h('button', { class: 'btn sm' + (g.state === 'live' ? '' : ' ghost'), onclick: () => (g.state === 'final' ? SportsView.openBox(g) : SportsView.openGame(g)) }, g.state === 'final' ? `${when}, box score` : `${when}, where to watch`));
      })));
    })), () => {}),
  ];
  await Promise.allSettled(jobs);
  done();
}

async function libraryView() {
  const { library } = await api('/library');
  const saved = (() => { try { return JSON.parse(localStorage.getItem('ss.libraryFilter')) || {}; } catch { return {}; } })();
  let type = ['movie', 'series'].includes(saved.type) ? saved.type : 'all', genre = saved.genre || '';
  const items = [...library];
  const body = h('div');
  const genresFor = (t) => [...new Set(items.filter((m) => t === 'all' || m.type === t).flatMap((m) => m.genres || []))].sort();
  const seg = h('div', { class: 'seg' });
  const sel = h('select', { class: 'pill', onchange: () => { genre = sel.value; render(); } });

  async function remove(el) {
    await api('/library/remove', { id: el.dataset.id });
    libraryIds.delete(el.dataset.id);
    items.splice(items.findIndex((m) => m.id === el.dataset.id), 1);
    render();
  }
  const gridOf = (list) => h('div', { class: 'grid' }, list.map((x) => { const c = card(x, null, remove); c.dataset.id = x.id; return c; }));

  function render() {
    try { localStorage.setItem('ss.libraryFilter', JSON.stringify({ type, genre })); } catch { /* optional */ }
    seg.replaceChildren(...[['all', 'All'], ['movie', 'Movies'], ['series', 'Series']].map(([v, label]) =>
      h('button', { class: type === v ? 'on' : '', onclick: () => { type = v; render(); } }, label)));
    const genres = genresFor(type);
    if (genre && !genres.includes(genre)) genre = '';
    sel.replaceChildren(h('option', { value: '' }, 'All genres'), ...genres.map((g) => h('option', { value: g, selected: g === genre }, g)));
    sel.hidden = !genres.length;

    const byName = (a, b) => a.name.localeCompare(b.name);
    const out = [];
    // Sorted by type first (movies, then series), then by genre.
    for (const t of type === 'all' ? ['movie', 'series'] : [type]) {
      const list = items.filter((m) => m.type === t && (!genre || (m.genres || []).includes(genre))).sort(byName);
      if (!list.length) continue;
      if (type === 'all') out.push(h('h2', { class: 'sec' }, t === 'movie' ? 'Movies' : 'Series', h('span', { class: 'count' }, list.length)));
      if (genre) { out.push(gridOf(list)); continue; }
      const groups = new Map();
      for (const m of list) { const g = (m.genres || [])[0] || 'Other'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(m); }
      const names = [...groups.keys()].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
      for (const g of names) {
        if (names.length > 1) out.push(h('h3', { class: 'grp' }, g, h('span', { class: 'count' }, groups.get(g).length)));
        out.push(gridOf(groups.get(g)));
      }
    }
    body.replaceChildren(...(out.length ? out : [h('div', { class: 'empty' }, items.length ? 'Nothing matches those filters.' : 'Nothing saved yet. Open a title and press “Add to library”.')]));
  }
  view.replaceChildren(h('div', { class: 'filters' }, seg, sel), body);
  render();
  applyBadges(); Anime.badges(view);
}

// ---------- people ----------
/** "Cast: A, B, C" where every name opens that person's other work. */
function credits(label, names, fromId) {
  names = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.trim());
  if (!names.length) return null;
  const out = [h('span', { class: 'subtle' }, label + ': ')];
  names.forEach((n, i) => { if (i) out.push(h('span', { class: 'subtle' }, ', ')); out.push(h('a', { class: 'person', href: '#/person/' + encodeURIComponent(n) + (fromId ? '/' + fromId : ''), title: `More from ${n}` }, n)); });
  return h('div', { class: 'credits' }, out);
}

async function personView(name, from) {
  view.replaceChildren(h('div', { class: 'backbar' }, h('button', { class: 'btn ghost sm', onclick: goBack }, '← Back')), h('h2', { class: 'sec' }, name), h('div', { class: 'subtle', style: 'margin-bottom:12px' }, 'Looking up their work…'), skeletons());
  let out;
  try { out = await api('/person?name=' + encodeURIComponent(name) + (from ? '&from=' + from : '')); }
  catch (e) { return view.replaceChildren(h('h2', { class: 'sec' }, name), retryBox(e, () => personView(name, from))); }
  let role = '';
  const body = h('div'), seg = h('div', { class: 'seg' });
  const roles = ['Director', 'Actor', 'Writer'].filter((r) => out.items.some((m) => m.roles.includes(r)));
  const grid = (list) => h('div', { class: 'grid' }, list.map((x) => { const c = card(x); if (x.character) { const sm = c.querySelector('.t small'); sm.textContent = [sm.textContent, 'as ' + x.character].filter(Boolean).join(', '); sm.title = sm.textContent; } return c; }));
  function render() {
    seg.replaceChildren(...(roles.length > 1 ? [['', 'All'], ...roles.map((r) => [r, r === 'Actor' ? 'Acting' : r === 'Director' ? 'Directing' : 'Writing'])] : []).map(([v, label]) =>
      h('button', { class: role === v ? 'on' : '', onclick: () => { role = v; render(); } }, label)));
    const items = out.items.filter((m) => !role || m.roles.includes(role));
    const parts = [];
    for (const [t, title] of [['movie', 'Movies'], ['series', 'Series']]) {
      const list = items.filter((m) => m.type === t);
      if (list.length) parts.push(h('h3', { class: 'grp' }, title, h('span', { class: 'count' }, list.length)), grid(list));
    }
    if (!parts.length) parts.push(h('div', { class: 'empty' }, 'No credits found for this person.'));
    if (!role && out.other.length) parts.push(h('h3', { class: 'grp' }, 'Other matches', h('span', { class: 'count' }, out.other.length)), h('p', { class: 'subtle' }, 'Titles that matched the name but whose credits couldn’t be checked.'), grid(out.other));
    body.replaceChildren(...parts);
  }
  const head = h('div', { class: 'phead' },
    out.photo && h('img', { class: 'pphoto', src: out.photo, alt: '' }),
    h('div', {}, h('h2', { class: 'sec', style: 'margin:0' }, out.name || name, h('span', { class: 'count' }, out.items.length)),
      h('div', { class: 'subtle' }, [out.department, out.born && 'Born ' + out.born].filter(Boolean).join(', ')),
      out.bio && h('p', { class: 'pbio' }, out.bio)));
  const notes = [];
  if (out.needsKey) notes.push(h('div', { class: 'notice' }, 'This only shows the best-known credits. For complete filmographies add a free TMDB API key in ', h('a', { href: '#/settings/accounts/tmdbKey' }, 'Settings'), '.'));
  else if (out.notice) notes.push(h('div', { class: 'notice warn' }, 'Couldn’t load the full filmography (' + out.notice + '), showing the best-known credits instead.'));
  view.replaceChildren(h('div', { class: 'backbar' }, h('button', { class: 'btn ghost sm', onclick: goBack }, '← Back')), head, ...notes, h('div', { class: 'filters' }, seg), body);
  render();
}

// ---------- detail ----------
/** Fetch streams + captions for one movie/episode and bundle everything the player needs. */
async function buildContext(base, vid, ep, episodes) {
  const q = `type=${base.type}&id=${vid}`;
  const isAnime = /^kitsu:/.test(vid);
  const [res, subs] = await Promise.all([api('/streams?' + q + (isAnime && Anime.pref() ? `&audio=${Anime.pref()}` : '')), api('/subtitles?' + q).catch(() => [])]);
  const idx = ep ? episodes.findIndex((e) => e.vid === vid) : -1;
  const nxt = idx >= 0 ? episodes[idx + 1] : null;
  const label = (e) => (isAnime ? `Episode ${e.episode}: ${e.title}` : `Season ${e.season}, episode ${e.episode}: ${e.title}`);
  return {
    type: base.type, vid, title: base.name, subtitleLine: ep ? label(ep) : '', key: `${base.type}:${vid}`,
    meta: { type: base.type, id: base.id, name: base.name, poster: base.poster, videoId: vid, season: ep?.season, episode: ep?.episode },
    picks: res.picks, anime: res.anime || null, hidden: res.hidden, languageFallback: !!res.languageFallback, total: res.total, language: res.language, subs,
    series: ep ? { episodes, load: (e) => buildContext(base, e.vid, e, episodes) } : null,
    next: nxt ? { label: label(nxt), load: () => buildContext(base, nxt.vid, nxt, episodes) } : null,
  };
}

function bestPick(ctx, preferred) {
  const order = (r) => RES_ORDER.indexOf(r);
  const atOrBelow = ctx.picks.filter((p) => order(p.resolution) >= order(preferred));
  return (atOrBelow[0] || ctx.picks[ctx.picks.length - 1]).resolution;
}

function streamChips(s, showLangs) {
  return h('div', { class: 'chips' },
    h('span', { class: 'chip ' + (s.cached ? 'ok' : 'warn') }, s.cached ? 'cached' : 'not cached'),
    s.size > 0 && h('span', { class: 'chip' }, fmtSize(s.size)), s.source && h('span', { class: 'chip' }, s.source),
    s.codec && h('span', { class: 'chip' }, s.codec), s.hdr && h('span', { class: 'chip' }, 'HDR'),
    s.audioLangs && s.audioLangs.length > 0 && h('span', { class: 'chip ok' }, '🔊 ' + s.audioLangs.join('/')),
    showLangs && h('span', { class: 'chip warn' }, '🔊 ' + (s.langs && s.langs.length ? s.langs.join(' / ') : 'language unknown')),
    h('span', { class: 'chip' }, `👤 ${s.seeders}`), s.languageMatch === 'multi' && h('span', { class: 'chip' }, 'multi-audio'));
}

/** Save a stream for offline viewing (it downloads in the background, and waits while anything is playing). */
function dlButton(ctx, s) {
  const b = h('button', { class: 'btn ghost sm', title: 'Download for offline viewing', 'aria-label': 'Download', onclick: async (e) => {
    e.stopPropagation(); b.disabled = true;
    try {
      await api('/offline/download', { ref: s.ref, title: ctx.title, subtitle: ctx.subtitleLine || '', meta: ctx.meta });
      toast('Downloading. See the Downloads page.');
    } catch (err) { toast(err.message); b.disabled = false; }
  } });
  setIcon(b, 'download');
  return b;
}

function renderStreams(box, ctx, cfg) {
  const hid = ctx.hidden;
  const note = ctx.anime ? `${ctx.total} found, ${ctx.anime.kind === 'dub' ? 'dubbed' : 'subbed'}${ctx.anime.fallback ? ` (no ${ctx.anime.wanted === 'dub' ? 'dub' : 'sub'} found for this episode)` : ''}` : `${ctx.total} found · ${ctx.language} audio only` + (hid.language ? ` · ${hid.language} other-language hidden` : '') + (hid.uncached ? ` · ${hid.uncached} uncached hidden` : '') + (hid.audio ? ` · ${hid.audio} with no ${ctx.language} audio track hidden` : '');
  if (!ctx.picks.length) {
    box.replaceChildren(h('div', { class: 'panel' }, h('h3', {}, 'Streams'), h('div', { class: 'empty' }, `No ${ctx.language} streams cached on Real-Debrid for this title.`), h('p', { class: 'subtle' }, note)));
    return;
  }
  const withAlt = (res, alt) => ({ ...ctx, picks: ctx.picks.map((p) => (p.resolution === res ? { ...p, stream: alt } : p)) });
  // One stream is picked (the one Play starts); everything else waits behind "Choose a different stream", closed by default.
  const best = ctx.picks.find((p) => p.resolution === bestPick(ctx, cfg.preferredResolution)) || ctx.picks[0];
  const b = best.stream, options = ctx.picks.reduce((n, p) => n + 1 + p.alternatives.length, 0);
  const about = [b.source && b.source.toUpperCase(), b.codec && b.codec.toUpperCase(), b.hdr && 'HDR', fmtSize(b.size), ctx.languageFallback && (b.audioLangs || []).length ? (b.audioLangs || []).join('/').toUpperCase() : ''].filter(Boolean).join(', ');
  box.replaceChildren(h('div', { class: 'panel auto-panel' },
    ctx.languageFallback && h('div', { class: 'notice warn' }, `No ${ctx.language} streams were found for this title, so every available stream is shown. Check each one's audio language.`),
    h('div', { class: 'auto-pick' },
      h('div', { class: 'q r' + best.resolution }, resLabel(best.resolution)),
      h('div', { class: 'auto-what' }, h('b', {}, 'Picked for you'), h('small', {}, about || 'Best match for your settings')),
      dlButton(ctx, b)),
    h('details', { class: 'alts streams-more' }, h('summary', {}, `Choose a different stream (${options} available)`),
    h('div', { class: 'picks' }, ctx.picks.map((p) => h('div', { class: 'pick' },
      h('div', { class: 'q r' + p.resolution }, resLabel(p.resolution)),
      h('div', { class: 'fn' }, p.stream.filename), streamChips(p.stream, ctx.languageFallback),
      h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => Player.open(ctx, p.resolution) }, 'Play'), dlButton(ctx, p.stream)),
      p.alternatives.length > 0 && h('details', { class: 'alts' }, h('summary', {}, `${p.alternatives.length} other options`),
        p.alternatives.map((a) => h('div', { class: 'alt' }, h('span', {}, `${fmtSize(a.size)}, ${a.source || '?'} ${a.codec}, ${a.seeders} seeders`),
          h('span', { class: 'row' }, h('button', { class: 'btn ghost sm', onclick: () => Player.open(withAlt(p.resolution, a), p.resolution) }, 'Play'), dlButton(ctx, a)))))))),
    h('p', { class: 'subtle', style: 'margin:12px 0 0' }, note))));
}

/** Regular episodes (specials only if there is nothing else), sorted, with watched flags. */
function buildEpisodes(meta, id) {
  const all = (meta.videos || []).filter((v) => v.season != null && v.episode != null);
  const regular = all.filter((v) => v.season > 0);
  return (regular.length ? regular : all)
    .map((v) => ({ vid: /^kitsu:/.test(id) ? `${id}:${v.episode}` : `${id}:${v.season}:${v.episode}`, season: v.season, episode: v.episode, title: v.name || v.title || `Episode ${v.episode}`,
      thumbnail: v.thumbnail || '', overview: v.overview || v.description || '', released: v.released || v.firstAired || '', watched: !!meta.watched[/^kitsu:/.test(id) ? `series:${id}:${v.episode}` : `series:${id}:${v.season}:${v.episode}`] }))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

/** Where to pick a series up: the episode in progress, else the one after the last finished, else the first unwatched. */
function startEpisode(meta, episodes) {
  const last = meta.lastWatched, li = last ? episodes.findIndex((e) => e.vid === last.videoId) : -1;
  // (finished: the next one not watched yet, as Continue watching offers it)
  if (li >= 0) return last.finished ? episodes.slice(li + 1).find((e) => !e.watched) || episodes[li + 1] || episodes[li] : episodes[li];
  return episodes.find((e) => !e.watched) || episodes[0];
}

/** Play button on a cover: straight into playback with no detail page (best stream, or where you left off). */
const quickPlay = (m) => resumeWatching({ id: m.id || m.imdb_id, type: m.type, name: m.name, poster: m.poster });

/** Continue watching: reopen the same stream (or the closest match) at the saved position. */
async function resumeWatching(item) {
  const detailHash = `#/detail/${item.type}/${item.id}`;
  const base = { id: item.id, type: item.type, name: item.name, poster: item.poster };
  toast(item.pos ? 'Resuming…' : 'Finding the best stream…');
  try {
    const cfg = await api('/config');
    let ctx;
    if (item.type === 'series' || /^kitsu:/.test(item.id)) {
      // Pinned series have no saved episode yet, so work out where to start from the watch history.
      const meta = await api(`/meta?type=series&id=${item.id}`);
      if (meta.anime && meta.type === 'movie') { base.type = 'movie'; item = { ...item, type: 'movie' }; }
      const episodes = buildEpisodes(meta, item.id);
      const ep = base.type === 'movie' ? null : (item.videoId && episodes.find((e) => e.vid === item.videoId)) || startEpisode(meta, episodes);
      if (!ep && base.type !== 'movie') throw new Error('No episodes listed for this series');
      ctx = ep ? await buildContext(base, ep.vid, ep, episodes) : await buildContext(base, item.id, null);
    } else ctx = await buildContext(base, item.id, null);
    if (!ctx.picks.length) { toast('No streams available right now'); location.hash = detailHash; return; }
    const saved = item.stream || (await api('/resume?key=' + encodeURIComponent(ctx.key)).catch(() => ({}))).stream || {};
    let res = ctx.picks.some((p) => p.resolution === saved.resolution) ? saved.resolution : bestPick(ctx, cfg.preferredResolution);
    for (const p of ctx.picks) { // prefer the exact release that was playing
      const hit = [p.stream, ...p.alternatives].find((s) => saved.filename && s.filename === saved.filename);
      if (hit) { ctx = { ...ctx, picks: ctx.picks.map((q) => (q === p ? { ...q, stream: hit } : q)) }; res = p.resolution; break; }
    }
    Player.open(ctx, res);
  } catch (e) { toast(e.message); location.hash = detailHash; }
}

/** "More in this collection": sequels, prequels and spin-offs from TMDB's franchise data (needs a TMDB key). */
async function loadCollection(box, id) {
  try {
    const c = await api('/collection?id=' + id);
    if (!c.parts || c.parts.length < 2) return;
    const here = c.parts.findIndex((p) => p.id === id);
    const cards = c.parts.map((p, i) => {
      const el = card({ id: p.id, type: 'movie', name: p.name, poster: p.poster, releaseInfo: [p.year, i === here + 1 && 'Next'].filter(Boolean).join(', ') });
      if (p.id === id) { el.classList.add('current'); el.removeAttribute('href'); el.title = 'You are here'; el.querySelector('.playbtn')?.remove(); el.querySelector('.add')?.remove(); }
      return el;
    });
    box.replaceChildren(h('h2', { class: 'sec' }, c.name, h('span', { class: 'count' }, `${c.parts.length} films`)), h('div', { class: 'scroller' }, cards));
  } catch { /* the collection row is a bonus; stay quiet on failure */ }
}

/** The cast as cards: photo and character when TMDB knows them (with a key), initials otherwise. Each opens the person's page. */
function castCards(meta, id, { grid = false } = {}) {
  const names = (meta.cast || []).filter((n) => typeof n === 'string' && n.trim()).slice(0, 15);
  if (!names.length) return null;
  const hue = (n) => [...n].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
  const initials = (n) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const from = meta.imdb_id || id;
  const cardFor = (c) => h('a', { class: 'cast-card', href: '#/person/' + encodeURIComponent(c.name) + '/' + from, title: `More from ${c.name}` },
    c.photo ? h('img', { src: c.photo, alt: '', loading: 'lazy' }) : h('span', { class: 'cast-ph', style: `--h:${hue(c.name)}` }, initials(c.name)),
    h('b', {}, c.name), c.character && h('small', {}, c.character));
  // a row like the others (same scrollbar, wheel scrolls it), or a wrapping grid when it sits in a column
  const row = h('div', { class: grid ? 'cast-grid' : 'scroller cast-row' }, names.map((n) => cardFor({ name: n })));
  if (/^tt\d+$/.test(from)) api('/cast?id=' + from).then((list) => { if (list.length) row.replaceChildren(...list.slice(0, 15).map(cardFor)); }).catch(() => {});
  return h('section', { class: 'cast' }, h('h2', { class: 'sec' }, 'Cast'), row);
}
/** The whole page takes on the title's artwork: blurred, dimmed, behind everything (cleared on leaving the page). */
function setBackdrop(url) {
  if (!url) return clearBackdrop();
  document.body.style.setProperty('--backdrop', `url("${encodeURI(url)}")`);
  document.body.classList.add('has-backdrop');
}
function clearBackdrop() { document.body.classList.remove('has-backdrop'); }
const detailSkeleton = () => h('div', { class: 'dskel' }, h('div', { class: 'skel dskel-poster' }), h('div', { class: 'dskel-lines' },
  h('div', { class: 'skel', style: 'width:46%;height:38px' }), h('div', { class: 'skel', style: 'width:30%;height:16px' }), h('div', { class: 'skel', style: 'width:80%;height:14px' }),
  h('div', { class: 'skel', style: 'width:72%;height:14px' }), h('div', { class: 'skel', style: 'width:36%;height:44px;border-radius:999px;margin-top:12px' })));

let lastCtx = null;   // the stream list on screen (the page's own selection, for preparing its pick)
async function detail(type, id) {
  view.replaceChildren(detailSkeleton());
  const [meta, cfg] = await Promise.all([api(`/meta?type=${type}&id=${id}`), api('/config')]);
  setBackdrop(meta.background || meta.poster);
  if (meta.anime && meta.type) type = meta.type;   // a Kitsu title knows whether it is a film or a series
  const base = { id, type, name: meta.name, poster: meta.poster, genres: meta.genres || [] };
  const streamsBox = h('div');
  const seasonsBox = h('div');   // anime: the other seasons and related films, filled in when the franchise is known
  if (/^kitsu:/.test(id)) api('/anime/franchise?id=' + id).then((fr) => Anime.renderSeasons(seasonsBox, fr)).catch(() => {});
  const playBtn = h('button', { class: 'btn', disabled: true }, 'Finding streams…');
  const playBtns = [playBtn];   // series add the episode card's button: both play the selected episode
  const setPlay = (text, onclick) => { for (const b of playBtns) { b.replaceChildren(...(onclick ? [(() => { const x = h('span', { style: 'display:contents' }); setIcon(x, 'play'); return x; })()] : []), text); b.disabled = !onclick; b.onclick = onclick || null; } };
  const libBtn = h('button', { class: 'btn ghost' }, meta.inLibrary ? 'In library' : 'Add to library');
  libBtn.onclick = async () => { const r = await api('/library', base); r.inLibrary ? libraryIds.add(id) : libraryIds.delete(id); libBtn.textContent = r.inLibrary ? 'In library' : 'Add to library'; };
  let inContinue = !!meta.inContinue;
  const keepLabel = () => (inContinue ? 'In Keep watching' : 'Add to Keep watching');
  const keepBtn = h('button', { class: 'btn ghost', title: 'Show this title in Keep watching on Home' }, keepLabel());
  keepBtn.onclick = async () => {
    await api(inContinue ? '/continue/remove' : '/continue/add', base);
    inContinue = !inContinue; keepBtn.textContent = keepLabel();
    toast(inContinue ? 'Added to Keep watching' : 'Removed from Keep watching');
  };

  const metaLine = [meta.year || meta.releaseInfo, meta.runtime].filter(Boolean);
  const backIcon = h('span', { style: 'display:inline-flex' });
  setIcon(backIcon, 'back');
  const backBtn = h('button', { class: 'btn ghost sm back', onclick: goBack }, backIcon, 'Back');
  const hero = h('div', { class: 'dhero', style: meta.background ? `--hero-img:url("${encodeURI(meta.background)}")` : '' },
    h('div', { class: 'backbar' }, backBtn),
    h('div', { class: 'dwrap' },
      meta.poster && h('img', { class: 'poster', src: meta.poster, alt: '' }),
      h('div', { class: 'dinfo' }, h('h1', {}, meta.name),
        h('div', { class: 'meta' }, meta.imdbRating && h('span', { class: 'star' }, '★ ' + meta.imdbRating), metaLine.map((c) => h('span', { class: 'dot' }, c))),
        h('div', { class: 'chips' }, (meta.genres || []).map((g) => h('span', { class: 'chip' }, g))),
        h('p', { class: 'desc' }, meta.description || ''),
        credits('Directed by', meta.director, meta.imdb_id || id),
        h('div', { class: 'actions' }, playBtn, keepBtn, libBtn))));

  function ready(ctx) {
    renderStreams(streamsBox, ctx, cfg);
    if (ctx.picks.length) {
      const res = bestPick(ctx, cfg.preferredResolution);
      // still on this page (and this episode) a moment later: get the picked stream ready, so Play starts at once
      const here = location.hash, pickRef = (ctx.picks.find((p) => p.resolution === res) || ctx.picks[0]).stream.ref;
      setTimeout(() => { if (location.hash === here && ctx === lastCtx) api('/prepare', { ref: pickRef }).catch(() => {}); }, 1500);
      lastCtx = ctx;
      setPlay(`Play ${resLabel(res)}`, () => Player.open(ctx, res));
    } else setPlay('No streams');
  }
  const fail = (e) => { streamsBox.replaceChildren(showErr(e)); setPlay('Unavailable'); };

  if (type === 'movie') {
    const collBox = h('div');
    view.replaceChildren(...[hero, seasonsBox, h('div', { style: 'margin-top:24px' }, streamsBox), castCards(meta, id), collBox].filter(Boolean));
    loadCollection(collBox, id);
    streamsBox.replaceChildren(h('div', { class: 'panel' }, h('div', { class: 'skel', style: 'aspect-ratio:auto;height:90px;flex:none' })));
    buildContext(base, id, null).then(ready, fail);
    return;
  }

  // Series: episode list on the left; on the right the selected episode, its stream and the cast.
  const episodes = buildEpisodes(meta, id);
  const seasons = [...new Set(episodes.map((e) => e.season))];
  // Reopen where the user left off: the episode in progress, or the one after the last one they finished.
  const start = startEpisode(meta, episodes);

  const epBox = h('div', { class: 'eps' });
  const sSel = h('select', { class: 'pill', onchange: () => drawEps() }, seasons.map((s) => h('option', { value: s }, s === 0 ? 'Specials' : `Season ${s}`)));
  let selected = start;
  const epPlay = h('button', { class: 'btn' });
  playBtns.push(epPlay);
  const epCard = h('div', { class: 'panel ep-card' });
  function drawCard(e) {
    const i = episodes.indexOf(e), prev = episodes[i - 1], next = episodes[i + 1];
    const aired = e.released ? new Date(e.released) : null, ok = aired && !Number.isNaN(aired.getTime());
    const when = ok && `${aired > Date.now() ? 'Airs' : 'Aired'} ${aired.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
    const ph = h('div', { class: 'ep-thumb ph' }, h('span', {}, `E${e.episode}`));
    const thumb = e.thumbnail ? h('img', { class: 'ep-thumb', src: e.thumbnail, alt: '', onerror: () => thumb.replaceWith(ph) }) : ph;
    epCard.replaceChildren(thumb, h('div', { class: 'ep-info' },
      h('div', { class: 'ep-label' }, e.season === 0 ? `Special ${e.episode}` : `Season ${e.season}, episode ${e.episode}`),
      h('h2', {}, e.title),
      h('div', { class: 'meta' }, [when, e.watched && 'Watched'].filter(Boolean).map((c) => h('span', { class: 'dot' }, c))),
      e.overview && h('p', { class: 'ep-desc' }, e.overview),
      h('div', { class: 'row' }, ...[epPlay,
        prev && h('button', { class: 'btn ghost sm', title: `${prev.season ? `S${prev.season} ` : ''}E${prev.episode}: ${prev.title}`, onclick: () => pickEpisode(prev) }, 'Previous'),
        next && h('button', { class: 'btn ghost sm', title: `${next.season ? `S${next.season} ` : ''}E${next.episode}: ${next.title}`, onclick: () => pickEpisode(next) }, 'Next')].filter(Boolean))));
  }
  function pickEpisode(e) {
    selected = e;
    if (Number(sSel.value) !== e.season) sSel.value = e.season;   // Previous/Next can cross into another season
    drawEps(); drawCard(e);
    epBox.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    setPlay('Finding streams…');
    streamsBox.replaceChildren(h('div', { class: 'panel' }, h('div', { class: 'skel', style: 'aspect-ratio:auto;height:90px;flex:none' })));
    buildContext(base, e.vid, e, episodes).then((ctx) => { if (selected === e) ready(ctx); }, fail);
  }
  function drawEps() {
    const season = Number(sSel.value);
    epBox.replaceChildren(...episodes.filter((e) => e.season === season).map((e) => h('div', { class: 'ep' + (selected && e.vid === selected.vid ? ' on' : ''), tabindex: 0, onclick: () => pickEpisode(e) },
      h('span', { class: 'n' }, e.episode), h('span', { class: 'nm' }, e.title), e.watched && h('span', { class: 'w' }, '✓'))));
  }
  if (!episodes.length) { view.replaceChildren(hero, h('div', { class: 'empty' }, 'No episodes listed for this series.')); return; }
  sSel.value = start.season;
  if (/^kitsu:/.test(id) && seasons.length < 2) sSel.hidden = true;   // an anime entry is a single season; the others are on the Seasons row above
  view.replaceChildren(...[hero, seasonsBox, h('div', { class: 'dlayout' },
    h('div', { class: 'panel' }, h('h3', {}, 'Episodes', sSel), epBox),
    h('div', { class: 'dside' }, ...[epCard, streamsBox, castCards(meta, id, { grid: true })].filter(Boolean)))].filter(Boolean));
  pickEpisode(start);
  epBox.querySelector('.on')?.scrollIntoView({ block: 'center' });
}

// ---------- settings ----------
/** Settings > Diagnostics: what the log saw in the last day, and the report to send when playback misbehaves. */
/** Settings > Phone remote: switch it on, scan the code with the phone's camera, and see (or forget) the paired phones. */
function remoteCard({ title = true } = {}) {
  const body = h('div', {});
  let timer = null;
  const qrSvg = (text) => { try { const q = qrcode(0, 'M'); q.addData(text); q.make(); const box = h('div', { class: 'rm-qr' }); box.innerHTML = q.createSvgTag({ cellSize: 5, margin: 3, scalable: true }); return box; } catch { return null; } };
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return !t ? '' : m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 * 2 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  async function draw(r) {
    clearTimeout(timer);
    if (!document.body.contains(body) && r) return;   // left Settings
    const toggle = async (on) => { try { draw(await api('/remote/enable', { on })); } catch (e) { toast(e.message); } };
    if (!r.enabled) {
      body.replaceChildren(h('p', { class: 'subtle', style: 'margin:0 0 10px' }, 'Control StreamSnap from your phone: see what’s playing, pause, skip, change the volume or channel, and start movies, shows, channels and games. Your phone needs to be on the same Wi-Fi.'),
        h('button', { type: 'button', class: 'btn', onclick: () => toggle(true) }, 'Turn on phone remote'));
    } else {
      const devices = r.devices.length ? h('div', { class: 'rm-devs' }, h('b', {}, 'Paired phones'),
        r.devices.map((d) => h('div', { class: 'rm-dev' }, h('span', {}, d.name, h('small', { class: 'subtle' }, `, used ${ago(d.seen)}`)),
          h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => draw(await api('/remote/forget', { id: d.id })) }, 'Forget')))) : null;
      body.replaceChildren(...[
        r.pairUrl ? h('div', { class: 'rm-pair' }, qrSvg(r.pairUrl),
          h('div', {}, h('b', {}, 'Scan with your phone’s camera'),
            // no code required (the default): the address is all a phone on the home network needs
            r.open ? h('p', { class: 'subtle' }, 'Or open ', h('code', {}, r.urls[0]), ' in the phone’s browser. Any phone on your home network can.')
              : h('p', { class: 'subtle' }, 'Or open ', h('code', {}, r.urls[0]), ' in the phone’s browser and enter the code:'),
            !r.open && h('div', { class: 'rm-pin' }, r.pin.replace(/(\d{3})(\d{3})/, '$1 $2')),
            h('small', { class: 'subtle' }, (r.open ? '' : 'The code works once and changes every 15 minutes. ') + 'Add the page to your phone’s home screen to open it like an app.'),
            r.urls.length > 1 && h('small', { class: 'subtle', style: 'display:block;margin-top:6px' }, 'Other addresses for this computer: ' + r.urls.slice(1).join(', '))))
          : h('p', { class: 'notice warn' }, 'This computer doesn’t seem to be on a home network (no local address found).'),
        devices,
        h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => toggle(false) }, 'Turn off phone remote'))].filter(Boolean));
      timer = setTimeout(async () => { if (document.body.contains(body)) draw(await api('/remote/info').catch(() => r)); }, 20000);   // new code, newly paired phones
    }
  }
  api('/remote/info').then(draw).catch((e) => body.replaceChildren(h('p', { class: 'subtle' }, e.message)));
  return title ? h('div', { class: 'card2' }, h('h2', {}, 'Phone remote'), body) : body;
}

/** What the Video conversion setting says about this computer's graphics card. */
function encoderNote(e) {
  if (!e) return '';
  if (e.disabled) return `The graphics card stopped working for conversions this session, so the processor is used until StreamSnap restarts (${e.disabled}).`;
  if (e.nvenc && e.setting === 'cpu') return 'An NVIDIA graphics card is available, but conversions are set to use the processor.';
  if (e.nvenc && e.resting) return 'A conversion just failed on the graphics card, so the processor is used for the next few minutes.';
  if (e.nvenc) return `NVIDIA graphics card found: videos this app window can't play directly are converted on it${e.cudaDecode ? ' (decoding and encoding)' : ''}, leaving the processor free. If one ever fails there, it's converted on the processor instead.`;
  return `No graphics card encoder this ffmpeg can use (${e.detail || 'not found'}), so conversions run on the processor.`;
}

// ---------- downloads & recordings ----------
const fmtGB = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB');
const clockT = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

async function playOffline(id) {
  try {
    const r = await api('/offline/play?id=' + id);
    const meta = r.recording ? { type: 'rec', id: 'rec' + id } : r.meta;
    const type = r.recording ? 'rec' : (meta.type || 'movie');
    Player.open({
      type, vid: meta.videoId || meta.id, title: r.title, subtitleLine: r.subtitle, key: r.recording ? `rec:${id}` : `${type}:${meta.videoId || meta.id}`, meta,
      picks: [{ resolution: r.stream.resolution, stream: r.stream, alternatives: [] }], hidden: {}, subs: [], series: null, next: null,
    }, r.stream.resolution);
  } catch (e) { toast(e.message); }
}

async function offlineView() {
  let data = await api('/offline');
  const body = h('div');
  let timer;
  const act = (path, id) => async () => { try { await api(path, { id }); await refresh(); } catch (e) { toast(e.message); } };
  const iconBtn = (icon, title, fn) => { const b = h('button', { class: 'btn ghost ico-only', title, 'aria-label': title, onclick: fn }); setIcon(b, icon); return b; };
  const bar = (frac) => h('div', { class: 'dlbar' }, h('i', { style: `width:${Math.max(0, Math.min(100, frac * 100))}%` }));

  function dlRow(j) {
    const st = { queued: j.waiting ? 'Waiting for playback to finish' : 'Queued', downloading: `Downloading ${j.total ? Math.round((j.bytes / j.total) * 100) + '%' : ''}${j.kbps ? `, ${(j.kbps / 8000).toFixed(1)} MB/s` : '…'}`, paused: 'Paused', done: fmtGB(j.bytes || j.total), error: j.error || 'Failed' }[j.status] || j.status;
    const btns = [];
    if (j.status === 'done') btns.push(h('button', { class: 'btn', onclick: () => playOffline(j.id) }, 'Play'));
    if (j.status === 'downloading' || j.status === 'queued') btns.push(iconBtn('pauseSm', 'Pause', act('/offline/pause', j.id)));
    if (j.status === 'paused' || j.status === 'error') btns.push(h('button', { class: 'btn ghost', onclick: act('/offline/resume', j.id) }, j.status === 'error' ? 'Retry' : 'Resume'));
    btns.push(iconBtn('trash', 'Delete', act('/offline/remove', j.id)));
    return h('div', { class: 'dlrow ' + j.status },
      h('div', { class: 'dlinfo' }, h('b', {}, j.title, j.subtitle && h('span', { class: 'subtle' }, '  ' + j.subtitle), h('span', { class: 'chip' }, j.resolution === '2160p' ? '4K' : j.resolution)),
        h('div', { class: 'subtle' + (j.status === 'error' ? ' bad' : '') }, st), (j.status === 'downloading' || (j.status === 'paused' && j.bytes)) && j.total > 0 && bar(j.bytes / j.total)),
      h('div', { class: 'dlbtns' }, btns));
  }
  function recRow(r) {
    const st = { scheduled: `${clockT(r.start)} to ${clockT(r.end).split(', ').pop()}`, recording: `Recording now, until ${clockT(r.end).split(', ').pop()}. ${fmtGB(r.bytes)} so far`, done: `${clockT(r.start)}, ${fmtGB(r.bytes)}`, processing: 'Finishing up…', error: r.error || 'Failed' }[r.status] || r.status;
    const btns = [];
    if (r.status === 'done') btns.push(h('button', { class: 'btn', onclick: () => playOffline(r.id) }, 'Play'));
    if (r.status === 'recording') btns.push(h('button', { class: 'btn ghost', onclick: act('/dvr/stop', r.id) }, 'Stop'));
    btns.push(iconBtn('trash', r.status === 'scheduled' ? 'Cancel' : 'Delete', act('/offline/remove', r.id)));
    return h('div', { class: 'dlrow ' + r.status },
      h('div', { class: 'dlinfo' }, h('b', {}, r.status === 'recording' && h('span', { class: 'recdot' }), r.title), h('div', { class: 'subtle' + (r.status === 'error' ? ' bad' : '') }, st)),
      h('div', { class: 'dlbtns' }, btns));
  }
  function render() {
    const free = data.freeBytes != null ? ` (${fmtGB(data.freeBytes)} free)` : '';
    const out = [h('div', { class: 'set-about', style: 'margin-top:20px' }, `Saved in ${data.dir}${free}. Downloads pause while anything is playing, so they never cause buffering.`)];
    out.push(h('h2', { class: 'sec' }, 'Recordings', h('span', { class: 'count' }, data.recordings.length)));
    out.push(data.recordings.length ? h('div', { class: 'dllist' }, data.recordings.map(recRow)) : h('div', { class: 'empty' }, 'Nothing recorded. In Live TV, press the record button on a channel, or pick a programme in the guide.'));
    out.push(h('h2', { class: 'sec' }, 'Downloads', h('span', { class: 'count' }, data.downloads.length)));
    out.push(data.downloads.length ? h('div', { class: 'dllist' }, data.downloads.map(dlRow)) : h('div', { class: 'empty' }, 'Nothing downloaded. Use the download button next to a stream on a title’s page.'));
    body.replaceChildren(...out);
  }
  async function refresh() { try { data = await api('/offline'); render(); } catch { /* keep the last view */ } }
  view.replaceChildren(body); render();
  timer = setInterval(() => { if (!location.hash.startsWith('#/downloads') || !body.isConnected) return clearInterval(timer); if (document.getElementById('player').hidden) refresh(); }, 2000);
}

// ---------- the page's header (index.html #bar): its name and its own controls, beside the search ----------
const PAGE_TITLES = { home: 'Home', discover: 'Discover', library: 'Library', downloads: 'Downloads', live: '', settings: 'Settings' };
function setPage(title, ...tools) {
  $('#pageTitle').textContent = title;
  $('#pageTools').replaceChildren(...tools.flat().filter(Boolean));
}

// ---------- router ----------
// In-app history: lets the Back button return to the previous page and restore where you had scrolled to.
const nav = { stack: [], scroll: new Map() };
const goBack = () => (nav.stack.length > 1 ? history.back() : (location.hash = '#/'));

async function route() {
  const hash = location.hash || '#/';
  const [, page, a, b, c] = hash.split('/');
  const here = nav.stack[nav.stack.length - 1];
  if (here !== undefined) nav.scroll.set(here, window.scrollY); // where the page we're leaving was scrolled to
  let restore = 0;
  if (here === hash) restore = window.scrollY;                                   // re-render of the same page (e.g. player closed)
  else if (nav.stack[nav.stack.length - 2] === hash) { nav.stack.pop(); restore = nav.scroll.get(hash) || 0; } // going back
  else nav.stack.push(hash);
  setPage(PAGE_TITLES[page || 'home'] || '');
  document.body.classList.toggle('bar-slim', ['live', 'sports', 'nba', 'settings', 'detail'].includes(page));   // (the search as one button there)
  const navKey = page === 'sports' ? `sports-${a || 'nba'}` : page === 'nba' ? 'sports-nba' : page || 'home';
  document.querySelectorAll('#top [data-nav]').forEach((n) => n.classList.toggle('on', n.dataset.nav === navKey));
  document.body.dataset.page = page || 'home';
  if (page !== 'detail') clearBackdrop();   // lets a page change the layout (the NBA tab uses the whole width of a big screen)
  try {
    if (!page) await home();
    else if (page === 'discover') await (a === 'anime' ? Anime.discover() : discover(a === 'series' ? 'series' : 'movie'));
    else if (page === 'search') await searchView(decodeURIComponent(a));
    else if (page === 'library') await libraryView();
    else if (page === 'live') await Live.view();
    else if (page === 'detail') await detail(a, b);
    else if (page === 'settings') await settings(a, b && decodeURIComponent(b));
    else if (page === 'downloads') await offlineView();
    else if (page === 'sports') await SportsView.view(a, b, c);
    else if (page === 'nba') await SportsView.view('nba', a, b);   // (the NBA tab's old addresses)
    else if (page === 'calendar') location.replace('#/sports/nba');   // the calendar became the NBA tab
    else if (page === 'person') await personView(decodeURIComponent(a), b);
  } catch (e) { view.replaceChildren(showErr(e)); }
  window.scrollTo(0, restore);
}
window.onPlayerClosed = () => { newEps = null; if (/^#?\/?$|detail/.test(location.hash.replace('#', '')) || !location.hash) route(); };
addEventListener('hashchange', route);
$('#search').onsubmit = (e) => {
  e.preventDefault();
  const input = e.target.elements.q, q = input.value.trim();
  if (q) location.hash = '#/search/' + encodeURIComponent(q);
  input.value = ''; input.blur(); // the box is for the next search; the results page shows what was searched
};

// Whole-window fullscreen (button next to Settings, and F11)
function toggleAppFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen().catch(() => toast('Fullscreen isn’t available here.'));
}
function syncFullscreenButton() {
  const on = !!document.fullscreenElement, b = $('#appFull');
  setIcon(b.firstElementChild, on ? 'exitFullscreen' : 'fullscreen');
  b.title = on ? 'Exit fullscreen (F11)' : 'Fullscreen (F11)'; b.setAttribute('aria-label', b.title);
}
$('#appFull').onclick = toggleAppFullscreen;
document.addEventListener('fullscreenchange', syncFullscreenButton);
addEventListener('keydown', (e) => { if (e.key === 'F11') { e.preventDefault(); toggleAppFullscreen(); } });

// Over a horizontally scrolling row the wheel scrolls that row, not the page.
// Each wheel notch moves one cover. Rows snap to covers, so a raw scroll shorter than half a cover (a notch is ~100 px, a cover on a wide
// screen ~200 px) would just snap back. Small trackpad scrolls add up until they make one step.
const wheelState = new WeakMap();   // row -> { acc, target, timer }
view.addEventListener('wheel', (e) => {
  const row = e.target.closest && e.target.closest('.scroller');
  if (!row || row.scrollWidth <= row.clientWidth || e.ctrlKey) return;
  if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;                   // a sideways trackpad swipe scrolls the row by itself
  e.preventDefault();
  const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * row.clientWidth : e.deltaY;
  const first = row.querySelector('.card, .skel, .cast-card');
  const step = first ? first.getBoundingClientRect().width + (parseFloat(getComputedStyle(row).columnGap) || 16) : 200;
  const st = wheelState.get(row) || { acc: 0, target: null, timer: null };
  st.acc += px;
  const n = Math.trunc(st.acc / 90);
  if (n) {
    st.acc -= n * 90;
    const base = st.target != null ? st.target : Math.round(row.scrollLeft / step) * step;
    st.target = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, base + n * step));
    row.scrollTo({ left: st.target, behavior: 'smooth' });
  }
  clearTimeout(st.timer);
  st.timer = setTimeout(() => { st.acc = 0; st.target = null; }, 350);
  wheelState.set(row, st);
}, { passive: false });
// Tell the server what this window can decode: HEVC (on the graphics chip) can then be passed through instead of re-encoded on the CPU.
(() => {
  const ok = (c) => {
    const t = `video/mp4; codecs="${c}"`;
    try { return document.createElement('video').canPlayType(t) !== '' || !!(window.MediaSource && MediaSource.isTypeSupported(t)); } catch { return false; }
  };
  // HEVC that claimed support but failed to decode (see hevcFailed in player.js) is left to the converter for a week, or until this
  // window's browser version changes (a driver or app update may fix it): otherwise every HEVC title pays a failed attempt first.
  let broken = null; try { broken = JSON.parse(localStorage.getItem('ss.hevcBroken')); } catch { /* none */ }
  const skip = broken && broken.ua === navigator.userAgent && Date.now() - broken.at < 7 * 86400000;
  // for the diagnostics: whether each codec would decode on the graphics chip ("hardware") or the processor ("software")
  const hwOf = async (c) => {
    try { const r = await navigator.mediaCapabilities.decodingInfo({ type: 'media-source', video: { contentType: `video/mp4; codecs="${c}"`, width: 1920, height: 1080, bitrate: 8e6, framerate: 30 } });
      return !r.supported ? 'no' : r.powerEfficient ? 'hardware' : 'software'; } catch { return 'unknown'; }
  };
  Promise.all([hwOf('avc1.640028'), hwOf('hvc1.1.6.L153.90')]).then(([h264, hevc]) => api('/caps', {
    hevc: !skip && ok('hvc1.1.6.L153.90'), hevc10: !skip && ok('hvc1.2.4.L153.90'), mse: !!window.MediaSource, hw: { h264, hevc, ...(skip ? { hevcSkipped: 'failed before' } : {}) } })).catch(() => {});
})();
// For the diagnostics: the screen's real refresh rate, measured (60 fps video on a screen that isn't really refreshing at 60, or under
// a compositor that paces frames badly, drops frames however fast the computer is)
(function measureDisplay() {
  if (document.hidden) return document.addEventListener('visibilitychange', measureDisplay, { once: true });
  const times = []; const step = (t) => { times.push(t); if (times.length < 91) requestAnimationFrame(step); else done(); }; requestAnimationFrame(step);
  function done() {
    const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
    const mid = gaps[gaps.length >> 1];
    Diag.log('display', { hz: mid ? Math.round(1000 / mid) : null, late: gaps.filter((g) => g > mid * 1.5).length, dpr: window.devicePixelRatio, w: screen.width, h: screen.height });
  }
})();
/** Passed-through HEVC didn't decode in this window after all: stop offering it (see above), so the next title is converted straight away. */
function hevcFailed() {
  try { localStorage.setItem('ss.hevcBroken', JSON.stringify({ ua: navigator.userAgent, at: Date.now() })); } catch { /* optional */ }
  api('/caps', { hevc: false, hevc10: false, mse: !!window.MediaSource, reason: 'failed' }).catch(() => {});
}
Promise.allSettled([api('/info'), api('/library'), api('/config')]).then(([info, lib, cfg]) => {
  if (info.status === 'fulfilled') APPINFO = info.value;
  if (lib.status === 'fulfilled') lib.value.library.forEach((m) => libraryIds.add(m.id));
  if (cfg.status === 'fulfilled') applyAppearance({ color: cfg.value.themeColor, mode: cfg.value.themeMode, black: cfg.value.pureBlack, hue: cfg.value.themeCustomHue, tint: cfg.value.themeCustomTint, second: cfg.value.themeSecond, hue2: cfg.value.themeSecondHue });
  SportsView.renderNav(cfg.status === 'fulfilled' ? cfg.value.sportsTabs : ['nba']);
}).finally(() => { route(); offerRecovery(); });

/**
 * The app stopped while something was playing (a crash: closing the window on purpose clears this). After the window reloads
 * itself (?recovered=1, see desktop/main.cjs) playback carries straight on; after a fresh start the offer waits for a click.
 */
// While a player covers the whole window, the page under it isn't drawn at all (body.playing; style.css). It kept rendering under the
// opaque player: the home banner cross-faded full-screen artwork every 9 s for as long as a show played or sat paused, and the
// window's image-decode memory ran out after 10-15 minutes: the window crashed (twice, the same spot: Chromium's image decode
// cache, out of memory). Picture-in-picture hides the player, so the page shows and draws again then.
(function watchPlayers() {
  const players = ['player', 'livePlayer'].map((id) => document.getElementById(id)).filter(Boolean);
  const sync = () => document.body.classList.toggle('playing', players.some((p) => !p.hidden));
  const mo = new MutationObserver(sync);
  for (const p of players) mo.observe(p, { attributes: true, attributeFilter: ['hidden'] });
  sync();
})();

function offerRecovery() {
  const auto = /[?&]recovered=1/.test(location.search), memory = /[?&]recovered=memory/.test(location.search);
  if (auto || memory) history.replaceState(null, '', location.pathname + location.hash);
  let p = null; try { p = JSON.parse(localStorage.getItem('ss.playing')); localStorage.removeItem('ss.playing'); } catch { /* none */ }
  if (!p || !p.meta || !p.meta.id || !/^(movie|series):/.test(p.key || '') || Date.now() - p.at > 30 * 60000) return;   // not downloads/recordings
  const m = p.meta, item = { id: m.id, type: m.type, name: m.name || p.title, poster: m.poster, videoId: m.videoId, stream: m.stream };
  if (auto) { Diag.log('recover.resume', { auto: true }); return resumeWatching(item); }
  const mm = Math.floor((p.pos || 0) / 60), ss = String(Math.floor((p.pos || 0) % 60)).padStart(2, '0');
  const box = h('div', { class: 'recover', role: 'status' },
    h('span', {}, memory ? 'StreamSnap reloaded its window because it was using too much memory. ' : 'StreamSnap closed unexpectedly. ', h('b', {}, [p.title, p.sub && p.sub.split(/ · |: /)[0]].filter(Boolean).join(', ')), ` was at ${mm}:${ss}.`),
    h('button', { class: 'btn sm', onclick: () => { box.remove(); Diag.log('recover.resume', { auto: false }); resumeWatching(item); } }, 'Resume'),
    h('button', { class: 'btn sm ghost', onclick: () => box.remove() }, 'Dismiss'));
  document.body.append(box);
  setTimeout(() => box.remove(), 60000);
}
