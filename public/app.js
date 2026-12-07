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
  violet: { name: 'Violet', h: 240, sat: 18, ah: 252 },
  blue: { name: 'Blue', h: 222, sat: 24, ah: 216 },
  ocean: { name: 'Ocean', h: 196, sat: 26, ah: 194 },
  green: { name: 'Green', h: 150, sat: 20, ah: 148 },
  orange: { name: 'Orange', h: 24, sat: 22, ah: 24 },
  rose: { name: 'Rose', h: 336, sat: 22, ah: 338 },
  graphite: { name: 'Graphite', h: 240, sat: 4, ah: 222 },
};
let appearance = { color: 'violet', mode: 'dark', black: false };
const lightQuery = matchMedia('(prefers-color-scheme: light)');
function applyAppearance(next) {
  appearance = { ...appearance, ...next };
  if (!COLORS[appearance.color]) appearance.color = 'violet';
  const d = document.documentElement.dataset;
  d.color = appearance.color;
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
    h('div', { class: 't', title: m.name }, m.name, h('small', {}, m.season ? `S${m.season} E${m.episode}` : m.releaseInfo || m.year || '')));   // always two lines, so every cover in a row is the same height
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
  view.replaceChildren(h('div', { style: 'height:360px' }), ...section('Popular movies', skeletons()));
  const [libR, moviesR, seriesR, cfgR] = await Promise.allSettled([api('/library'), api('/catalog?type=movie'), api('/catalog?type=series'), api('/config')]);
  const lib = libR.status === 'fulfilled' ? libR.value : { continueWatching: [] };
  if (lib.library) { libraryIds.clear(); lib.library.forEach((m) => libraryIds.add(m.id)); }
  const cfg = cfgR.status === 'fulfilled' ? cfgR.value : { hasRealDebridKey: true };
  const movies = moviesR.status === 'fulfilled' ? moviesR.value : [];
  const series = seriesR.status === 'fulfilled' ? seriesR.value : [];
  const out = [];
  const hero = await heroSlides(lib.continueWatching || [], movies);
  if (hero) out.push(hero);
  if (!cfg.hasRealDebridKey && !cfg.torrentioUrl) {
    out.push(h('div', { class: 'notice' }, 'Add your Real-Debrid API key in ', h('a', { href: '#/settings' }, 'Settings'), ' to start streaming.'));
  }
  if (lib.continueWatching.length) {
    const byId = new Map(lib.continueWatching.map((c) => [c.id, c]));
    const remove = async (el) => { await api('/continue/remove', { id: el.dataset.id }); const row = el.parentElement; el.remove(); if (!row.children.length) { row.previousElementSibling.remove(); row.remove(); } };
    const list = scroller(lib.continueWatching.map((c) => ({ ...c, name: c.name })), (m) => byId.get(m.id), remove, resumeWatching);
    [...list.children].forEach((el, i) => { el.dataset.id = lib.continueWatching[i].id; });
    out.push(...section('Continue watching', list));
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
  out.push(...row('Popular movies', moviesR, movies, 'movie'), ...row('Popular series', seriesR, series, 'series'));
  view.replaceChildren(...out);
  applyBadges(); Anime.badges(view);
}

/** The home banner: what you're in the middle of first (Resume, time left), then popular titles; up to five slides, cross-fading
 *  every 9 s (paused while the pointer is on it), with dots to jump. Artwork for the titles you're watching comes from their details
 *  (cached by the server); a slow answer is skipped rather than waited for. */
async function heroSlides(cont, movies) {
  const withArt = await Promise.all(cont.slice(0, 3).map((c) => Promise.race([api(`/meta?type=${c.type}&id=${c.id}`).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))])
    .then((m) => (m && m.background ? { c, m } : null))));
  const slides = withArt.filter(Boolean).map(({ c, m }) => {
    const left = c.dur && c.pos ? Math.max(1, Math.round((c.dur - c.pos) / 60)) : 0;
    const what = c.season ? `S${c.season} E${c.episode}${c.episodeName ? ' · ' + c.episodeName : ''}` : '';
    return { bg: m.background, label: 'Continue watching', title: m.name || c.name, meta: [what, left ? `${left} min left` : ''], desc: m.description,
      progress: c.dur ? c.pos / c.dur : 0, primary: ['▶ Resume', () => resumeWatching(c)], href: `#/detail/${c.type}/${c.id}` };
  });
  for (const m of movies.filter((x) => x.background && x.description)) {
    if (slides.length >= 5) break;
    slides.push({ bg: m.background, label: 'Popular now', title: m.name, meta: [m.imdbRating && `★ ${m.imdbRating}`, m.releaseInfo, ...(m.genres || []).slice(0, 2)], desc: m.description,
      primary: ['▶ Play', () => quickPlay({ ...m, type: 'movie' })], href: `#/detail/movie/${m.id}` });
  }
  if (!slides.length) return null;
  let i = 0, timer = null, hover = false;
  const els = slides.map((sl, k) => h('div', { class: 'hero hero-slide' + (k ? '' : ' on'), style: `background-image:url("${encodeURI(sl.bg)}")`, 'aria-hidden': k ? 'true' : 'false' },
    h('div', {}, h('span', { class: 'hero-label' }, sl.label), h('h1', {}, sl.title),
      h('div', { class: 'meta' }, sl.meta.filter(Boolean).map((x) => h('span', { class: 'dot' }, x))),
      sl.progress > 0 && h('div', { class: 'hero-prog' }, h('i', { style: `width:${Math.round(sl.progress * 100)}%` })),
      h('p', {}, sl.desc || ''),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: sl.primary[1] }, sl.primary[0]), h('a', { class: 'btn ghost', href: sl.href }, 'Details')))));
  const dots = h('div', { class: 'hero-dots' }, slides.map((_, k) => h('button', { class: k ? '' : 'on', 'aria-label': `Slide ${k + 1}`, onclick: () => go(k) })));
  const box = h('div', { class: 'hero-car', onmouseenter: () => (hover = true), onmouseleave: () => (hover = false) }, ...els, slides.length > 1 ? dots : null);
  function go(k) {
    i = (k + slides.length) % slides.length;
    els.forEach((e, n) => { e.classList.toggle('on', n === i); e.setAttribute('aria-hidden', n === i ? 'false' : 'true'); });
    [...dots.children].forEach((d, n) => d.classList.toggle('on', n === i));
  }
  // (not while a player covers it: each turn decodes a full-screen picture, and under a playing show that went on for an hour)
  if (slides.length > 1) timer = setInterval(() => { if (!document.body.contains(box)) return clearInterval(timer); if (!hover && !document.hidden && !document.body.classList.contains('playing')) go(i + 1); }, 9000);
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
  view.replaceChildren(h('h1', { class: 'srch-h' }, 'Results for ', h('span', {}, `“${q}”`)), teamsBox, liveBox, movieBox, seriesBox, animeBox);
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
    api('/nba/teams').then(async (teams) => {
      const hits = matchTeams(teams, q);
      if (!hits.length) return;
      found += hits.length;
      const d0 = new Date(); d0.setHours(0, 0, 0, 0); const d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
      const today = await api(`/nba/today?from=${+d0}&to=${+d1}`).then((r) => r.games, () => []);
      teamsBox.replaceChildren(h('h2', { class: 'sec' }, 'NBA'), h('div', { class: 'srch-teamrow' }, hits.map((t) => {
        const g = today.find((x) => x.home.id === t.id || x.away.id === t.id);
        const vs = g && (g.home.id === t.id ? `vs ${g.away.nick || g.away.abbr}` : `@ ${g.home.nick || g.home.abbr}`);
        const when = g && (g.state === 'live' ? `Live now ${vs}` : g.state === 'final' ? `Final ${vs}` : `${new Date(g.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ${vs}`);
        return h('div', { class: 'srch-team', style: `--c:${t.color || '#555'}` },
          h('a', { href: `#/nba/team/${t.id}`, class: 'srch-team-main' }, t.logo ? h('img', { src: t.logo, alt: '' }) : h('span', { class: 'nba-abbr' }, t.abbr),
            h('span', {}, h('b', {}, t.name), h('small', {}, t.wins != null ? `${t.wins}-${t.losses}` : 'Team page'))),
          g && h('button', { class: 'btn sm' + (g.state === 'live' ? '' : ' ghost'), onclick: () => (g.state === 'final' ? NBAView.openBox(g) : NBAView.openGame(g)) }, g.state === 'final' ? `${when} · Box score` : `${when} · Where to watch`));
      })));
    }, () => {}),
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
    body.replaceChildren(...(out.length ? out : [h('div', { class: 'empty' }, items.length ? 'Nothing matches those filters.' : 'Nothing saved yet. Open a title and press “+ Library”.')]));
  }
  view.replaceChildren(h('h2', { class: 'sec' }, 'My library'), h('div', { class: 'filters' }, seg, sel), body);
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
  const grid = (list) => h('div', { class: 'grid' }, list.map((x) => { const c = card(x); if (x.character) { const sm = c.querySelector('.t small'); sm.textContent = [sm.textContent, 'as ' + x.character].filter(Boolean).join(' · '); sm.title = sm.textContent; } return c; }));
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
      h('div', { class: 'subtle' }, [out.department, out.born && 'Born ' + out.born].filter(Boolean).join(' · ')),
      out.bio && h('p', { class: 'pbio' }, out.bio)));
  const notes = [];
  if (out.needsKey) notes.push(h('div', { class: 'notice' }, 'This only shows the best-known credits. For complete filmographies add a free TMDB API key in ', h('a', { href: '#/settings' }, 'Settings'), '.'));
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
  const label = (e) => (isAnime ? `Episode ${e.episode} · ${e.title}` : `S${e.season} E${e.episode} · ${e.title}`);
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
      toast('Downloading — see the Downloads page');
    } catch (err) { toast(err.message); b.disabled = false; }
  } });
  setIcon(b, 'download');
  return b;
}

function renderStreams(box, ctx, cfg) {
  const hid = ctx.hidden;
  const note = ctx.anime ? `${ctx.total} found · ${ctx.anime.kind === 'dub' ? 'dubbed' : 'subbed'}${ctx.anime.fallback ? ` (no ${ctx.anime.wanted === 'dub' ? 'dub' : 'sub'} found for this episode)` : ''}` : `${ctx.total} found · ${ctx.language} audio only` + (hid.language ? ` · ${hid.language} other-language hidden` : '') + (hid.uncached ? ` · ${hid.uncached} uncached hidden` : '') + (hid.audio ? ` · ${hid.audio} with no ${ctx.language} audio track hidden` : '');
  if (!ctx.picks.length) {
    box.replaceChildren(h('div', { class: 'panel' }, h('h3', {}, 'Streams'), h('div', { class: 'empty' }, `No ${ctx.language} streams cached on Real-Debrid for this title.`), h('p', { class: 'subtle' }, note)));
    return;
  }
  const withAlt = (res, alt) => ({ ...ctx, picks: ctx.picks.map((p) => (p.resolution === res ? { ...p, stream: alt } : p)) });
  // One stream is picked (the one Play starts); everything else waits behind "Choose a different stream", closed by default.
  const best = ctx.picks.find((p) => p.resolution === bestPick(ctx, cfg.preferredResolution)) || ctx.picks[0];
  const b = best.stream, options = ctx.picks.reduce((n, p) => n + 1 + p.alternatives.length, 0);
  const about = [b.source && b.source.toUpperCase(), b.codec && b.codec.toUpperCase(), b.hdr && 'HDR', fmtSize(b.size), ctx.languageFallback && (b.audioLangs || []).length ? (b.audioLangs || []).join('/').toUpperCase() : ''].filter(Boolean).join(' · ');
  box.replaceChildren(h('div', { class: 'panel auto-panel' },
    ctx.languageFallback && h('div', { class: 'notice warn' }, `No ${ctx.language} streams were found for this title, so every available stream is shown. Check each one's audio language.`),
    h('div', { class: 'auto-pick' },
      h('div', { class: 'q r' + best.resolution }, resLabel(best.resolution)),
      h('div', { class: 'auto-what' }, h('b', {}, 'Picked for you'), h('small', {}, about || 'Best match for your settings')),
      dlButton(ctx, b)),
    h('details', { class: 'alts streams-more' }, h('summary', {}, `Choose a different stream · ${options} available`),
    h('div', { class: 'picks' }, ctx.picks.map((p) => h('div', { class: 'pick' },
      h('div', { class: 'q r' + p.resolution }, resLabel(p.resolution)),
      h('div', { class: 'fn' }, p.stream.filename), streamChips(p.stream, ctx.languageFallback),
      h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => Player.open(ctx, p.resolution) }, '▶ Play'), dlButton(ctx, p.stream)),
      p.alternatives.length > 0 && h('details', { class: 'alts' }, h('summary', {}, `${p.alternatives.length} other options`),
        p.alternatives.map((a) => h('div', { class: 'alt' }, h('span', {}, `${fmtSize(a.size)} · ${a.source || '?'} ${a.codec} · 👤${a.seeders}`),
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
  if (li >= 0) return last.finished ? episodes[li + 1] || episodes[li] : episodes[li];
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
      const el = card({ id: p.id, type: 'movie', name: p.name, poster: p.poster, releaseInfo: [p.year, i === here + 1 && 'Next'].filter(Boolean).join(' · ') });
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
  const setPlay = (text, onclick) => { for (const b of playBtns) { b.textContent = text; b.disabled = !onclick; b.onclick = onclick || null; } };
  const libBtn = h('button', { class: 'btn ghost' }, meta.inLibrary ? '✓ In library' : '+ Library');
  libBtn.onclick = async () => { const r = await api('/library', base); r.inLibrary ? libraryIds.add(id) : libraryIds.delete(id); libBtn.textContent = r.inLibrary ? '✓ In library' : '+ Library'; };
  let inContinue = !!meta.inContinue;
  const keepLabel = () => (inContinue ? '✓ Keep watching' : '+ Keep watching');
  const keepBtn = h('button', { class: 'btn ghost', title: 'Show this title in Continue watching on the home page' }, keepLabel());
  keepBtn.onclick = async () => {
    await api(inContinue ? '/continue/remove' : '/continue/add', base);
    inContinue = !inContinue; keepBtn.textContent = keepLabel();
    toast(inContinue ? 'Added to Continue watching' : 'Removed from Continue watching');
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
      setPlay(`▶ Play ${resLabel(res)}`, () => Player.open(ctx, res));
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
      h('div', { class: 'ep-label' }, e.season === 0 ? `Special ${e.episode}` : `Season ${e.season} · Episode ${e.episode}`),
      h('h2', {}, e.title),
      h('div', { class: 'meta' }, [when, e.watched && '✓ Watched'].filter(Boolean).map((c) => h('span', { class: 'dot' }, c))),
      e.overview && h('p', { class: 'ep-desc' }, e.overview),
      h('div', { class: 'row' }, ...[epPlay,
        prev && h('button', { class: 'btn ghost sm', title: `${prev.season ? `S${prev.season} ` : ''}E${prev.episode} · ${prev.title}`, onclick: () => pickEpisode(prev) }, '‹ Previous'),
        next && h('button', { class: 'btn ghost sm', title: `${next.season ? `S${next.season} ` : ''}E${next.episode} · ${next.title}`, onclick: () => pickEpisode(next) }, 'Next ›')].filter(Boolean))));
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
function diagCard(check) {
  const sum = h('div', { class: 'subtle', style: 'margin:6px 0 10px' }, 'Loading…');
  const where = h('small', { class: 'subtle' });
  api('/diagnostics').then((d) => {
    const s = d.last24h;
    where.textContent = `Log file: ${d.file}`;
    sum.replaceChildren(h('div', {}, `Last 24 hours: ${s.stalls.count} stall${s.stalls.count === 1 ? '' : 's'} (${s.stalls.seconds} s)` + (s.stalls.afterSkips ? `, plus ${s.stalls.afterSkips} short wait${s.stalls.afterSkips === 1 ? '' : 's'} after skipping` : '') + (s.provider.medianKbps ? ` · provider delivered a median ${(s.provider.medianKbps / 1000).toFixed(1)} Mbit/s` : '')),
      h('ul', { class: 'diag-findings' }, s.findings.map((f) => h('li', {}, f))));
  }).catch(() => { sum.textContent = 'Couldn’t read the log.'; });
  const save = async () => {
    try {
      const r = await fetch('/api/diagnostics/report?days=7');
      if (!r.ok) throw new Error('The report couldn’t be made.');
      const blob = new Blob([JSON.stringify(await r.json(), null, 1)], { type: 'application/json' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `streamsnap-diagnostics-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a); a.click(); a.remove();
      toast('Report saved. Send that file back to have the buffering looked at.');
    } catch (e) { toast(e.message); }
  };
  const clear = async () => { await api('/diagnostics/clear', {}).catch(() => {}); toast('Diagnostics log cleared'); sum.textContent = 'Nothing recorded yet.'; };
  return h('div', { class: 'card2' }, h('h2', {}, 'Diagnostics'),
    check('diagnostics', 'Keep a diagnostics log', 'Records stalls, how fast your provider delivers, and what the app was doing at the time. No web addresses, keys or passwords are recorded.'),
    sum,
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', onclick: save }, 'Save diagnostics report'), h('button', { type: 'button', class: 'btn ghost', onclick: clear }, 'Clear log')),
    where);
}

/** Settings > Phone remote: switch it on, scan the code with the phone's camera, and see (or forget) the paired phones. */
function remoteCard() {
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
        r.devices.map((d) => h('div', { class: 'rm-dev' }, h('span', {}, d.name, h('small', { class: 'subtle' }, ` · used ${ago(d.seen)}`)),
          h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => draw(await api('/remote/forget', { id: d.id })) }, 'Forget')))) : null;
      body.replaceChildren(...[
        r.pairUrl ? h('div', { class: 'rm-pair' }, qrSvg(r.pairUrl),
          h('div', {}, h('b', {}, 'Scan with your phone’s camera'),
            h('p', { class: 'subtle' }, 'Or open ', h('code', {}, r.urls[0]), ' in the phone’s browser and enter the code:'),
            h('div', { class: 'rm-pin' }, r.pin.replace(/(\d{3})(\d{3})/, '$1 $2')),
            h('small', { class: 'subtle' }, 'The code works once and changes every 15 minutes. Add the page to your phone’s home screen to open it like an app.'),
            r.urls.length > 1 && h('small', { class: 'subtle', style: 'display:block;margin-top:6px' }, 'Other addresses for this computer: ' + r.urls.slice(1).join(', '))))
          : h('p', { class: 'notice warn' }, 'This computer doesn’t seem to be on a home network (no local address found).'),
        devices,
        h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => toggle(false) }, 'Turn off phone remote'))].filter(Boolean));
      timer = setTimeout(async () => { if (document.body.contains(body)) draw(await api('/remote/info').catch(() => r)); }, 20000);   // new code, newly paired phones
    }
  }
  api('/remote/info').then(draw).catch((e) => body.replaceChildren(h('p', { class: 'subtle' }, e.message)));
  return h('div', { class: 'card2' }, h('h2', {}, 'Phone remote'), body);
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

async function settings() {
  const [cfg, info, vsr] = await Promise.all([api('/config'), api('/info'), api('/vsr').catch(() => null)]);
  const f = h('form', { class: 'settings' });
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
  const text = (name, type = 'text', ph = '') => h('input', { name, type, value: type === 'password' ? '' : cfg[name] || '', placeholder: ph, autocomplete: 'off' });
  const check = (name, label, hint) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name, checked: !!cfg[name] }), h('div', {}, h('div', {}, label), hint && h('small', { class: 'subtle' }, hint)));
  const select = (name, opts) => h('select', { name }, Object.entries(opts).map(([v, t]) => h('option', { value: v, selected: v === cfg[name] }, t)));
  const p = info.players;
  const liveTest = h('span', { class: 'subtle' });
  const liveTest2 = h('span', { class: 'subtle' });
  async function testLive(second) {
    const v = (n) => f.elements[n].value, k = second ? 'xtream2' : 'xtream', out = second ? liveTest2 : liveTest;
    out.className = 'subtle'; out.textContent = 'Testing…';
    try {
      const r = await api('/live/test', { url: v(`${k}Url`), user: v(`${k}User`), pass: v(`${k}Pass`), second: !!second });
      out.className = 'subtle ok';
      out.textContent = `✓ Connected · ${r.status}` + (r.expires ? ` · expires ${new Date(r.expires).toLocaleDateString()}` : '') + (r.maxConnections ? ` · ${r.maxConnections} connection${r.maxConnections > 1 ? 's' : ''}` : '');
    } catch (e) { out.className = 'subtle bad'; out.textContent = e.message; }
  }
  const save = (patch) => api('/config', patch).catch((e) => toast(e.message));
  const modeSeg = h('div', { class: 'seg' });
  const swatches = h('div', { class: 'themes' });
  // Live TV display options apply immediately and are saved as you click
  const liveOpts = { size: cfg.liveTextSize || 'large', layout: cfg.liveLayout || 'dropdowns' };
  const sizeSeg = h('div', { class: 'seg' }), layoutSeg = h('div', { class: 'seg' });
  function drawLiveOpts() {
    const seg = (el, pairs, key, field, after) => el.replaceChildren(...pairs.map(([v, label]) =>
      h('button', { type: 'button', class: liveOpts[key] === v ? 'on' : '', onclick: () => { liveOpts[key] = v; api('/config', { [field]: v }).catch((e) => toast(e.message)); after && after(v); drawLiveOpts(); } }, label)));
    seg(sizeSeg, [['standard', 'Standard'], ['large', 'Large'], ['xlarge', 'Extra large']], 'size', 'liveTextSize', (v) => { document.documentElement.dataset.livesize = v; });
    seg(layoutSeg, [['dropdowns', 'Top bar'], ['grouped', 'Sidebar'], ['drilldown', 'Drill-down']], 'layout', 'liveLayout');
  }
  drawLiveOpts();
  const blackBox = h('input', { type: 'checkbox', checked: appearance.black, onchange: () => { applyAppearance({ black: blackBox.checked }); save({ pureBlack: blackBox.checked }); drawAppearance(); } });
  const blackRow = h('label', { class: 'check' }, blackBox, h('div', {}, h('div', {}, 'True black background'), h('small', { class: 'subtle' }, 'Dark mode only. Saves power on OLED screens.')));
  function drawAppearance() {
    const dark = document.documentElement.dataset.mode === 'dark';
    modeSeg.replaceChildren(...[['dark', 'Dark'], ['light', 'Light'], ['system', 'System']].map(([m, label]) =>
      h('button', { type: 'button', class: appearance.mode === m ? 'on' : '', onclick: () => { applyAppearance({ mode: m }); save({ themeMode: m }); drawAppearance(); } }, label)));
    blackRow.hidden = !dark;
    swatches.replaceChildren(...Object.entries(COLORS).map(([id, c]) => {
      const bg = dark ? (appearance.black ? '#000' : `hsl(${c.h} ${c.sat}% 5.5%)`) : `hsl(${c.h} ${c.sat * 1.5}% 96%)`;
      const bar = dark ? `hsl(${c.h} ${c.sat}% ${appearance.black ? 12 : 18.5}%)` : `hsl(${c.h} ${c.sat * 1.2}% 88%)`;
      const accent = dark ? `hsl(${c.ah} 100% 68%)` : `hsl(${c.ah} 78% 54%)`;
      return h('button', { type: 'button', class: 'theme' + (appearance.color === id ? ' on' : ''), onclick: () => { applyAppearance({ color: id }); save({ themeColor: id }); drawAppearance(); } },
        h('span', { class: 'sw', style: `background:${bg}` }, h('i', { style: `top:10px;right:28px;background:${bar}` }), h('i', { style: `top:24px;right:50px;background:${bar}` }), h('b', { style: `background:${accent}` })), h('span', {}, c.name));
    }));
  }
  drawAppearance();
  f.append(
    h('div', { class: 'card2' }, h('h2', {}, 'Appearance'),
      h('div', { class: 'row2' }, h('span', {}, 'Mode'), modeSeg), blackRow,
      h('div', { class: 'field' }, h('span', {}, 'Color'), swatches)),
    h('div', { class: 'card2' }, h('h2', {}, 'Accounts'),
      field(`Real-Debrid API key${cfg.hasRealDebridKey ? ` — saved (ends ${cfg.realDebridKeyHint})` : ''}`, text('realDebridKey', 'password', cfg.hasRealDebridKey ? 'Leave blank to keep the saved key' : 'real-debrid.com/apitoken'), 'Stored only on this computer.'),
      field(`TMDB API key (optional)${cfg.hasTmdbKey ? ' — saved' : ''}`, text('tmdbKey', 'password', cfg.hasTmdbKey ? 'Leave blank to keep the saved key' : 'themoviedb.org/settings/api'),
        'Adds a "collection" row to movie pages linking sequels, prequels and spin-offs. A free TMDB account gives you a key.'),
      cfg.hasTmdbKey && check('clearTmdbKey', 'Remove the saved TMDB key'),
      field('Torrentio config URL (optional)', text('torrentioUrl', 'text', 'https://torrentio.strem.fun/…/manifest.json'), 'Torrentio has no separate API key. Leave blank to use the defaults.')),
    h('div', { class: 'card2' }, h('h2', {}, 'Live TV'),
      h('p', { class: 'subtle', style: 'margin:0' }, 'Connect an Xtream Codes IPTV service to watch live channels. Leave the server blank to turn Live TV off.'),
      field('Server URL', text('xtreamUrl', 'text', 'http://example.com:8080')),
      field('Username', text('xtreamUser', 'text', '')),
      field(`Password${cfg.hasXtreamPass ? ' — saved' : ''}`, text('xtreamPass', 'password', cfg.hasXtreamPass ? 'Leave blank to keep the saved password' : '')),
      h('div', { class: 'row2' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => testLive(false) }, 'Test connection'), liveTest),
      // a second provider: both providers' channels in one list; the best copy plays and the other provider's stands by
      h('details', { class: 'prov2', open: !!cfg.xtream2Url },
        h('summary', {}, cfg.xtream2Url ? `Second provider — ${cfg.xtream2Name || 'Provider 2'}` : 'Add a second provider'),
        h('p', { class: 'subtle', style: 'margin:.4em 0' }, 'Channels from both providers show up together, and the Lineup, Events and NBA games pick the best copy from either. While you watch, the same channel or game is kept ready on the other provider, and playback moves over to it, at the same moment, if the one you’re watching stops or stalls.'),
        field('Server URL', text('xtream2Url', 'text', 'http://example.org:8080')),
        field('Username', text('xtream2User', 'text', '')),
        field(`Password${cfg.hasXtream2Pass ? ' — saved' : ''}`, text('xtream2Pass', 'password', cfg.hasXtream2Pass ? 'Leave blank to keep the saved password' : '')),
        h('div', { class: 'row2' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => testLive(true) }, 'Test connection'), liveTest2),
        field('Names (optional)', h('div', { class: 'row2' }, text('xtreamName', 'text', 'Provider 1'), text('xtream2Name', 'text', 'Provider 2')), 'Shown on categories and in the player, to tell the two apart.'),
        field('Backup stream', select('liveBackup', { on: 'Keep the other provider’s copy ready (uses twice the data)', off: 'Off: only the stream you’re watching is connected (no switching mid-stream)' }),
          'Ready means the switch is instant and lands on the same moment. Each provider’s plan needs one connection free for it.')),
      field('Live delay', select('liveDelay', { low: 'Low: about 4 s behind live', balanced: 'Balanced: about 8 s behind (recommended)', stable: 'Extra stable: about 20 s behind' }),
        'How much of the channel is kept ready ahead of what you see. More rides out longer pauses at the provider; less keeps you closer to live.'),
      field('Frame rate', (() => { const sel = select('liveFps', { auto: 'Automatic: 30 fps if this computer drops frames at 60 (recommended)', 30: 'Always 30 fps on 50/60 fps channels', original: 'Always the channel’s own frame rate' });
        sel.addEventListener('change', () => { cfg.liveFps = sel.value; cfg.liveFpsCut = false; api('/config', { liveFps: sel.value, liveFpsCut: false }).catch((err) => toast(err.message)); });
        return sel; })(),
        cfg.liveFps === 'auto' && cfg.liveFpsCut ? h('span', {}, 'On now: this computer dropped frames on a 60 fps channel, so those play at 30. ',
          h('button', { type: 'button', class: 'btn ghost sm', onclick: (e) => { cfg.liveFpsCut = false; api('/config', { liveFpsCut: false }).then(() => { e.target.closest('small').textContent = 'It will check again the next time a 60 fps channel plays.'; }).catch((err) => toast(err.message)); } }, 'Try 60 fps again'))
          : 'Sports channels often run at 60 fps. A computer that can’t show that many drops frames, which looks like stutter; an even 30 looks smoother.'),
      // RTX Video Super Resolution (lib/vsr.js): only when NVIDIA's VFX SDK works here. Saved at once (two settings in one choice).
      vsr && vsr.available && field('RTX Video Super Resolution', (() => {
        const sel = h('select', { name: 'liveVsrChoice' }, Object.entries({ off: 'Off', streaming: 'Streaming ultra: made for compressed streams, crisper text and edges', ultra: 'Ultra: stays closer to the original picture' })
          .map(([v, t]) => h('option', { value: v, selected: v === (cfg.liveVsr ? (cfg.liveVsrMode === 'ultra' ? 'ultra' : 'streaming') : 'off') }, t)));
        sel.addEventListener('change', () => {
          const patch = sel.value === 'off' ? { liveVsr: false } : { liveVsr: true, liveVsrMode: sel.value };
          Object.assign(cfg, patch); api('/config', patch).catch((err) => toast(err.message));
        });
        return sel; })(),
        'NVIDIA’s AI model enlarges channels under 1080p to 1080p on your graphics card. 1080p channels play as they are. Also in the player: the AI button, or U to turn it on and off.'),
      field('Stream format', select('liveFormat', { auto: 'Automatic: segmented (HLS) when the provider offers it', ts: 'Continuous stream (.ts) only' }),
        'Segmented streams pick up exactly where they left off when the provider drops the connection. Channels without them use the continuous stream.'),
      h('div', { class: 'row2' }, h('span', {}, 'Text size'), sizeSeg),
      h('div', { class: 'row2' }, h('span', {}, 'Category list'), layoutSeg),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: cfg.liveTidyNames !== false, onchange: (e) => api('/config', { liveTidyNames: e.target.checked }).catch((err) => toast(err.message)) }),
        h('div', {}, h('div', {}, 'Tidy channel names'), h('small', { class: 'subtle' }, 'Remove country prefixes like “US|” (the category already shows the country).')))),
    h('div', { class: 'card2' }, h('h2', {}, 'Streams'),
      field('Native language', select('nativeLanguage', info.languages), 'Only streams with this audio are chosen.'),
      field('Starting quality', select('preferredResolution', { '2160p': '4K', '1080p': '1080p', '720p': '720p', '480p': '480p' }), 'Used by the Play button. You can change it any time in the player.'),
      check('includeMultiAudio', 'Accept multi-audio releases that include my language'),
      check('assumeUntaggedNative', 'English: treat releases with no language tag as English'),
      check('verifyAudio', 'Verify audio language by inspecting the files', 'Uses ffmpeg to read each candidate’s audio tracks, so releases without your language are never picked. Slightly slower.'),
      check('allowUncached', 'Allow streams not cached on Real-Debrid', 'Slow: Real-Debrid has to download them first.'),
      field('HDR / Dolby Vision', select('hdrPolicy', { allow: 'Allow', avoid: 'Avoid when an SDR option exists', only: 'HDR only' })),
      field('Downloads & recordings folder', text('downloadDir', 'text', '~/Videos/StreamSnap'), 'Absolute path. Leave blank for ~/Videos/StreamSnap.'),
      field('Anime audio', select('animeAudio', { sub: 'Subbed: Japanese audio with subtitles', dub: 'Dubbed: audio in my language' }), 'What Play starts with for anime. You can switch while watching.'),
      check('autoplayNext', 'Autoplay next episode', 'When an episode ends, the next one starts after a short countdown. You can cancel it.'),
      check('subtitles', 'Fetch captions in my language', 'Captions are always off until you turn them on in the player.')),
    remoteCard(),
    diagCard(check),
    h('div', { class: 'card2' }, h('h2', {}, 'Playback'),
      field('Player', select('player', { browser: 'Built-in player (quality switching, captions, next episode)', auto: 'External: mpv → VLC', mpv: 'External: mpv', vlc: 'External: VLC' }),
        `Detected: ${[p.mpv && 'mpv', p.vlc && 'VLC', p.ffmpeg && 'ffmpeg'].filter(Boolean).join(', ') || 'nothing'}.` + (p.ffmpeg ? '' : ' Install ffmpeg (sudo apt install ffmpeg) so the built-in player can convert unsupported audio/video formats.')),
      p.ffmpeg && field('Video conversion', select('videoEncoder', { auto: 'Automatic: graphics card when available', cpu: 'Processor only' }), encoderNote(info.encoder))),
    h('div', {}, h('button', { class: 'btn', type: 'submit' }, 'Save settings')));
  f.onsubmit = async (e) => {
    e.preventDefault();
    const body = { resolutions: cfg.resolutions };
    for (const el of f.elements) if (el.name) body[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    if (!body.realDebridKey) body.keepKey = true;
    try { await api('/config', body); Anime.setPref(''); toast('Settings saved'); } catch (err) { toast(err.message); }
  };
  view.replaceChildren(f);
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
  const iconBtn = (icon, title, fn) => { const b = h('button', { class: 'btn ghost sm', title, 'aria-label': title, onclick: fn }); setIcon(b, icon); return b; };
  const bar = (frac) => h('div', { class: 'dlbar' }, h('i', { style: `width:${Math.max(0, Math.min(100, frac * 100))}%` }));

  function dlRow(j) {
    const st = { queued: j.waiting ? 'Waiting for playback to finish' : 'Queued', downloading: `Downloading ${j.total ? Math.round((j.bytes / j.total) * 100) + '%' : ''} · ${j.kbps ? (j.kbps / 8000).toFixed(1) + ' MB/s' : '…'}`, paused: 'Paused', done: fmtGB(j.bytes || j.total), error: j.error || 'Failed' }[j.status] || j.status;
    const btns = [];
    if (j.status === 'done') btns.push(h('button', { class: 'btn sm', onclick: () => playOffline(j.id) }, '▶ Play'));
    if (j.status === 'downloading' || j.status === 'queued') btns.push(iconBtn('pauseSm', 'Pause', act('/offline/pause', j.id)));
    if (j.status === 'paused' || j.status === 'error') btns.push(h('button', { class: 'btn ghost sm', onclick: act('/offline/resume', j.id) }, j.status === 'error' ? 'Retry' : 'Resume'));
    btns.push(iconBtn('trash', 'Delete', act('/offline/remove', j.id)));
    return h('div', { class: 'dlrow ' + j.status },
      h('div', { class: 'dlinfo' }, h('b', {}, j.title, j.subtitle && h('span', { class: 'subtle' }, '  ' + j.subtitle), h('span', { class: 'chip' }, j.resolution === '2160p' ? '4K' : j.resolution)),
        h('div', { class: 'subtle' + (j.status === 'error' ? ' bad' : '') }, st), (j.status === 'downloading' || (j.status === 'paused' && j.bytes)) && j.total > 0 && bar(j.bytes / j.total)),
      h('div', { class: 'dlbtns' }, btns));
  }
  function recRow(r) {
    const st = { scheduled: `Scheduled · ${clockT(r.start)} – ${clockT(r.end).split(', ').pop()}`, recording: `Recording now · ${fmtGB(r.bytes)} · until ${clockT(r.end).split(', ').pop()}`, done: `${clockT(r.start)} · ${fmtGB(r.bytes)}`, processing: 'Finishing up… (making it seekable)', error: r.error || 'Failed' }[r.status] || r.status;
    const btns = [];
    if (r.status === 'done') btns.push(h('button', { class: 'btn sm', onclick: () => playOffline(r.id) }, '▶ Play'));
    if (r.status === 'recording') btns.push(h('button', { class: 'btn ghost sm', onclick: act('/dvr/stop', r.id) }, 'Stop'));
    btns.push(iconBtn('trash', r.status === 'scheduled' ? 'Cancel' : 'Delete', act('/offline/remove', r.id)));
    return h('div', { class: 'dlrow ' + r.status },
      h('div', { class: 'dlinfo' }, h('b', {}, r.status === 'recording' && h('span', { class: 'recdot' }), r.title), h('div', { class: 'subtle' + (r.status === 'error' ? ' bad' : '') }, st)),
      h('div', { class: 'dlbtns' }, btns));
  }
  function render() {
    const free = data.freeBytes != null ? ` · ${fmtGB(data.freeBytes)} free` : '';
    const out = [h('div', { class: 'subtle', style: 'margin:-6px 0 18px' }, `Saved in ${data.dir}${free}. Downloads pause while anything is playing, so they never cause buffering.`)];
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

// ---------- router ----------
// In-app history: lets the Back button return to the previous page and restore where you had scrolled to.
const nav = { stack: [], scroll: new Map() };
const goBack = () => (nav.stack.length > 1 ? history.back() : (location.hash = '#/'));

async function route() {
  const hash = location.hash || '#/';
  const [, page, a, b] = hash.split('/');
  const here = nav.stack[nav.stack.length - 1];
  if (here !== undefined) nav.scroll.set(here, window.scrollY); // where the page we're leaving was scrolled to
  let restore = 0;
  if (here === hash) restore = window.scrollY;                                   // re-render of the same page (e.g. player closed)
  else if (nav.stack[nav.stack.length - 2] === hash) { nav.stack.pop(); restore = nav.scroll.get(hash) || 0; } // going back
  else nav.stack.push(hash);
  document.querySelectorAll('#top [data-nav]').forEach((n) => n.classList.toggle('on', n.dataset.nav === (page || 'home')));
  document.body.dataset.page = page || 'home';
  if (page !== 'detail') clearBackdrop();   // lets a page change the layout (the NBA tab uses the whole width of a big screen)
  try {
    if (!page) await home();
    else if (page === 'discover') await (a === 'anime' ? Anime.discover() : discover(a === 'series' ? 'series' : 'movie'));
    else if (page === 'search') await searchView(decodeURIComponent(a));
    else if (page === 'library') await libraryView();
    else if (page === 'live') await Live.view();
    else if (page === 'detail') await detail(a, b);
    else if (page === 'settings') await settings();
    else if (page === 'downloads') await offlineView();
    else if (page === 'nba') await NBAView.view(a, b);
    else if (page === 'calendar') location.replace('#/nba');   // the calendar became the NBA tab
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
  if (cfg.status === 'fulfilled') applyAppearance({ color: cfg.value.themeColor, mode: cfg.value.themeMode, black: cfg.value.pureBlack });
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
    h('span', {}, memory ? 'StreamSnap reloaded its window because it was using too much memory. ' : 'StreamSnap closed unexpectedly. ', h('b', {}, [p.title, p.sub && p.sub.split(' · ')[0]].filter(Boolean).join(' · ')), ` was at ${mm}:${ss}.`),
    h('button', { class: 'btn sm', onclick: () => { box.remove(); Diag.log('recover.resume', { auto: false }); resumeWatching(item); } }, 'Resume'),
    h('button', { class: 'btn sm ghost', onclick: () => box.remove() }, 'Dismiss'));
  document.body.append(box);
  setTimeout(() => box.remove(), 60000);
}
