'use strict';
/* Home: the sections the viewer chose (Settings > Home; homeplan.js knows which there are), top to bottom. Each one is fetched and drawn on
   its own: a slow or failing service holds up its own section only, and rows far down the page wait until they're nearly in view.
   Settings draws the same sections in its preview (Home.preview). Uses h()/api()/card()/view... from app.js at call time. */
const Home = (() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const recall = () => { try { return JSON.parse(localStorage.getItem('ss.home.had')) || {}; } catch { return {}; } };
  /** Which of the sections that aren't always there had something to show the last time: those get their place kept while they load. */
  function had(id, v) { const all = recall(); if (v === undefined) return !!all[id]; if (!!all[id] !== v) { all[id] = v; try { localStorage.setItem('ss.home.had', JSON.stringify(all)); } catch { /* optional */ } } return v; }

  /** What the sections of one page share: each list is asked for once. still: a picture of Home (the preview), nothing in it moves. */
  function context({ still = false, limit = Infinity, width = null } = {}) {
    const asked = new Map(), once = (k, fn) => { if (!asked.has(k)) { const p = fn(); asked.set(k, p); p.catch(() => asked.delete(k)); } return asked.get(k); };
    return { still, limit, width: width || (() => view.clientWidth - 2 * parseFloat(getComputedStyle(view).paddingLeft)),
      library: () => once('library', async () => { const l = await api('/library'); libraryIds.clear(); l.library.forEach((m) => libraryIds.add(m.id)); return l; }),
      catalog: (type, genre = '') => once(`${type}|${genre}`, () => api(`/catalog?type=${type}${genre ? `&genre=${encodeURIComponent(genre)}` : ''}`)),
      anime: (kind) => once(`anime|${kind}`, () => api(`/anime/catalog?kind=${kind}&genre=&q=&skip=0`).then((r) => r.items)) };
  }

  // ---------- the sections ----------
  const heading = (title, link) => (link ? h('div', { class: 'sec-row' }, h('h2', { class: 'sec' }, title), link) : h('h2', { class: 'sec' }, title));
  const moreTile = (label, href, before) => { const t = h('a', { class: 'card more', href, onclick: before }, h('span', {}), label); setIcon(t.firstChild, 'arrowRight'); return t; };
  /** A row of covers, with a last tile that opens the whole list. */
  async function covers(ctx, title, items, more) {
    await Promise.race([ctx.library().catch(() => {}), sleep(1500)]);   // (so a cover offers "+" only when it isn't in the library)
    if (!items.length) return null;
    const row = scroller(items.slice(0, ctx.limit)); if (more && !ctx.still) row.append(more);
    return [heading(title), row];
  }
  const byGenre = (type, genre = '') => async (ctx, s) => covers(ctx, s.name, await ctx.catalog(type, genre), moreTile('Load more', `#/discover/${type}`, () => { discoverGenre[type] = genre; }));
  const animeList = (kind) => async (ctx, s) => covers(ctx, s.name, await ctx.anime(kind), moreTile('Load more', '#/discover/anime', () => Anime.setList(kind)));

  // id -> (ctx, section) => what's in it, or null when there's nothing to show now. Throws when it couldn't be asked.
  const DRAW = {
    popular: (ctx) => banner(ctx),
    async continue(ctx, s) {
      const { continueWatching: list } = await ctx.library();
      return list.length ? [heading(s.name), h('div', { class: 'scroller keep' }, list.slice(0, ctx.limit).map(keepTile))] : null;
    },
    movies: byGenre('movie'), series: byGenre('series'),
    async new(ctx, s) {
      const [lib, count] = await Promise.all([ctx.library(), newEpisodes()]);
      const shows = new Map([...lib.library, ...lib.continueWatching].filter((m) => m.type === 'series' && count[m.id]).map((m) => [m.id, { id: m.id, type: m.type, name: m.name, poster: m.poster, releaseInfo: `${count[m.id]} new episode${count[m.id] > 1 ? 's' : ''}` }]));
      return covers(ctx, s.name, [...shows.values()], null);
    },
    async library(ctx, s) { const { library } = await ctx.library(); return covers(ctx, s.name, library.slice(0, 40), moreTile('See all', '#/library')); },
    async game() { const g = await tonightsGame(); return g ? [gameHero(g)] : null; },
    async games(ctx, s) {
      const all = [...await SportsView.tonight(ctx.still ? 60000 : 25000)].sort((a, b) => GameLook.ORDER[a.state] - GameLook.ORDER[b.state] || a.start - b.start);
      return all.length ? [heading(s.name), h('div', { class: 'scroller games' }, all.slice(0, ctx.limit).map((g) => SportsView.card(g, false, (x) => (x.state === 'final' ? SportsView.openBox(x) : SportsView.openGame(x)))))] : null;
    },
    async channels(ctx, s) {
      let list = await Live.nowOn(12); if (!list.length) return null;
      // whole rows: one, or two when there are more favorites than fit in it (or on a narrow window)
      const cols = Math.max(1, Math.floor((ctx.width() + 14) / 284));
      list = list.slice(0, cols * (cols < 4 || list.filter((c) => c.fav).length > cols ? 2 : 1));
      return [heading(s.name, h('a', { href: '#/live' }, 'Open the guide')), h('div', { class: 'onnow-grid' }, list.map(nowCard))];
    },
    anime: animeList('trending'), airing: animeList('airing'), topanime: animeList('rating'),
  };
  const drawerOf = (s) => DRAW[s.id] || byGenre(s.type === 'movies' ? 'movie' : 'series', s.genre);

  // the room a section takes while it's on its way
  const waiting = (s) => (s.look === 'banner' || s.look === 'game' ? [h('div', { class: 'skel hero-skel' })]
    : [heading(s.name), s.look === 'covers' ? skeletons() : h('div', { class: 'scroller' }, Array.from({ length: 5 }, () => h('div', { class: 'skel tile-skel ' + s.id })))]);

  /** One section of the page. start() fetches and draws it (once); again() brings it up to date where it stands. */
  function part(id, ctx) {
    const s = HomePlan.get(id), draw = drawerOf(s), el = h('section', { class: 'hsec', 'data-sec': id, 'aria-label': s.name });
    let going = null;
    const show = (body) => { el.replaceChildren(...(body || [])); el.hidden = !body; if (s.maybe) had(id, !!body); applyBadges(el); Anime.badges(el); };
    const keepRoom = () => { el.replaceChildren(...waiting(s)); el.hidden = !!s.maybe && !had(id); };
    const run = () => draw(ctx, s).then(show, (e) => { el.hidden = false; el.replaceChildren(...(s.look === 'banner' ? [] : [heading(s.name)]), retryBox(e, () => { keepRoom(); going = run(); })); });
    keepRoom();
    return { id, s, el, start: () => (going = going || run()),
      async again() {
        if (s.look === 'game' && el.contains(document.activeElement)) return;
        let body; try { body = await draw(ctx, s); } catch { return; }   // (couldn't ask: what's there stays)
        if (!el.isConnected) return;
        const row = el.querySelector('.scroller'), at = row ? row.scrollLeft : 0, on = el.contains(document.activeElement) ? document.activeElement.dataset.id : null;
        show(body);
        const now = el.querySelector('.scroller'); if (now) now.scrollLeft = at;
        if (on) { const b = el.querySelector(`[data-id="${CSS.escape(on)}"]`); if (b) b.focus({ preventScroll: true }); }
      } };
  }

  // ---------- the page ----------
  let turn = 0, timer = null, seen = null;
  const customize = (label) => h('a', { class: 'btn ghost', href: '#/settings/home' }, label);
  async function open() {
    const mine = ++turn, here = () => mine === turn && document.body.dataset.page === 'home';
    clearInterval(timer); if (seen) seen.disconnect();
    const cfg = await api('/config').catch(() => ({ hasRealDebridKey: true }));
    if (!here()) return;
    const ctx = context(), parts = HomePlan.clean(cfg.homeSections).map((id) => part(id, ctx));
    const title = () => { if (here()) $('#pageTitle').textContent = (parts.find((p) => !p.el.hidden) || {}).id === 'game' ? 'On tonight' : 'Home'; };
    const pen = h('span', { style: 'display:contents' }); setIcon(pen, 'sliders');
    setPage('Home', h('a', { class: 'btn home-edit', href: '#/settings/home', title: 'Choose what’s on Home' }, pen, 'Customize'));
    // everything that's quick, and the first few rows, right away; what answers within a moment is there when the page appears
    const first = parts.filter((p, i) => !p.s.slow || i < 3), ready = Promise.all(first.map((p) => p.start().then(title)));
    await Promise.race([ready, sleep(350)]);
    if (!here()) return;
    const out = parts.map((p) => p.el);
    if (!cfg.hasRealDebridKey && !cfg.torrentioUrl) out.splice(1, 0, h('div', { class: 'notice' }, 'Add your Real-Debrid API key in ', h('a', { href: '#/settings/accounts/realDebridKey' }, 'Settings'), ' to start streaming.'));
    view.replaceChildren(...out); title();
    seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { seen.unobserve(e.target); parts.find((p) => p.el === e.target).start(); } }, { rootMargin: '900px 0px' });
    parts.forEach((p) => { if (!first.includes(p)) seen.observe(p.el); });
    ready.then(() => {
      if (!here() || parts.some((p) => !p.el.hidden)) return;
      view.append(h('div', { class: 'empty home-none' }, h('p', {}, parts.length ? 'Nothing to show right now: the sections you chose appear when they have something in them.' : 'There’s nothing on Home yet.'), customize('Choose what’s on Home')));
    });
    // while Home stays open: the scores every half minute, what's on every two
    let n = 0;
    timer = setInterval(async () => {
      if (!here()) return clearInterval(timer);
      if (document.hidden || document.body.classList.contains('playing')) return;
      n++;
      await Promise.all(parts.filter((p) => p.s.id === 'game' || p.s.id === 'games' || (p.s.id === 'channels' && n % 4 === 0)).map((p) => p.again()));
      const none = view.querySelector('.home-none'); if (none && parts.some((p) => !p.el.hidden)) none.remove();
      title();
    }, 30000);
  }

  /** A section as it looks on Home now, for the preview in Settings; what isn't there at the moment says when it is. */
  function preview(id, ctx) {
    const s = HomePlan.get(id), el = h('section', { class: 'hsec', 'data-sec': id }, waiting(s));
    const note = (text) => el.replaceChildren(h('div', { class: 'hed-note' }, h('b', {}, s.name), h('span', {}, text)));
    drawerOf(s)(ctx, s).then((body) => { if (!body) return note(s.none || 'Nothing in it right now.'); el.replaceChildren(...body); applyBadges(el); }, () => note('Couldn’t be loaded right now. It’s tried again when you open Home.'));
    return el;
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
      act('close', 'Remove', async () => { try { await api('/continue/remove', { id: c.id }); } catch (e) { return toast(e.message); } const row = el.parentElement; el.remove(); if (row && !row.children.length) row.closest('.hsec').hidden = true; })),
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

  // ---------- tonight's game ----------
  /** The game to show: one that's on (it stays the same one while it's on; the closest to begin with), else one starting within three hours. */
  async function tonightsGame(maxAge) {
    const all = await Promise.race([SportsView.tonight(maxAge).catch(() => []), new Promise((r) => setTimeout(() => r([]), maxAge ? 15000 : 2500))]);
    const g = GameLook.heroGame(all, tonightsGame.id);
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

  /** The banner: popular movies and shows, one of each in turn, six in all, cross-fading every 9 s (paused while the pointer is on it), with
   *  dots to jump. A title without wide artwork in the list gets it from its details; a slow answer is skipped rather than waited for. */
  let lastInput = Date.now();
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
  async function banner(ctx) {
    let failed = null;
    const [movies, shows] = await Promise.all(['movie', 'series'].map(async (type) => {
      const list = await ctx.catalog(type).catch((e) => { failed = e; return []; });
      const full = await Promise.all(list.slice(0, 8).map((m) => (m.background && m.description ? m
        : Promise.race([api(`/meta?type=${type}&id=${m.id}`).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))]))));
      return full.filter((m) => m && m.background).map((m) => ({ ...m, id: m.id || m.imdb_id, type }));
    }));
    const mixed = Array.from({ length: Math.max(movies.length, shows.length) }, (_, k) => [movies[k], shows[k]]).flat().filter(Boolean).slice(0, 6);
    if (!mixed.length && failed) throw failed;
    const slides = mixed.map((m) => ({ bg: m.background, label: m.type === 'movie' ? 'Popular movie' : 'Popular TV show', title: m.name, meta: [m.imdbRating && `★ ${m.imdbRating}`, m.releaseInfo, ...(m.genres || []).slice(0, 2)],
      desc: m.description, primary: ['Play', () => quickPlay(m)], href: `#/detail/${m.type}/${m.id}` }));
    if (!slides.length) return null;
    let i = 0, timer = null, hover = false;
    // Only the slide showing and the next one carry their picture: each is a full-screen image, and all of them decoded at once (every
    // turn, for hours with Home left open, and all over again when the computer woke from sleep) is what ran the window out of
    // image memory: it crashed in Chromium's image decoder three times.
    const pic = (k) => `url("${encodeURI(slides[k].bg)}")`;
    const els = slides.map((sl, k) => h('div', { class: 'hero hero-slide' + (k ? '' : ' on'), style: k <= 1 ? `background-image:${pic(k)}` : '', 'aria-hidden': k ? 'true' : 'false' },
      h('div', {}, h('span', { class: 'hero-label' }, sl.label), h('h1', {}, sl.title),
        h('div', { class: 'meta' }, sl.meta.filter(Boolean).map((x) => h('span', { class: 'dot' }, x))),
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
    if (slides.length > 1 && !ctx.still) timer = setInterval(() => {
      if (!document.body.contains(box)) return clearInterval(timer);
      if (!hover && !document.hidden && document.hasFocus() && Date.now() - lastInput < 10 * 60000 && !document.body.classList.contains('playing')) go(i + 1);
    }, 9000);
    return [box];
  }

  return { view: open, preview, context };
})();
