'use strict';
/* Live TV on one screen: the programme picked on top (what it is, watch, record), the lists as a row of buttons, and the guide under
   them, channels down the side and time across. Then the player.
   Uses h()/api()/toast()/setIcon() from app.js at call time. */
const Live = (() => {
  const $ = (s) => document.querySelector(s);
  const PAGE = 60; // rows rendered at a time
  let data = null, fav = new Set(), epg = new Map(); // epg: channel id -> { at, list }
  let playlist = [], idx = -1, current = null;

  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const nowOf = (list, t = Date.now()) => (list || []).find((p) => p.start <= t && p.end > t);
  const nextOf = (list, t = Date.now()) => (list || []).find((p) => p.start > t);
  const initials = (n) => n.replace(/[^\p{L}\p{N} ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'TV';

  /** Programme info for these channels; `limit` listings each (the guide grid asks for more, to fill hours ahead). */
  async function fetchEpg(ids, limit = 4) {
    const need = ids.filter((id) => { const e = epg.get(id); return !e || e.limit < limit || Date.now() - e.at > 3 * 60 * 1000; });
    for (let i = 0; i < need.length; i += 30) {
      try {
        const out = await api(`/live/epg?limit=${limit}&ids=` + need.slice(i, i + 30).map((id) => (epgAlts.get(id) || [id]).join('~')).join(','));
        for (const [id, list] of Object.entries(out)) epg.set(Number(id), { at: Date.now(), list, limit });
      } catch { /* the list still works without programme info */ }
    }
  }

  // ---------- data helpers ----------
  let cfg = { liveTextSize: 'large', liveTidyNames: true };
  let cats = [], catById = new Map(), hidden = new Set();
  // The standard lineup (one row per network, the provider's copies behind it) and which categories are plain US TV: unless
  // "Show every channel" is on, local stations, 24/7 loops, event slots and other countries stay out of the list and search.
  let lineupRows = [], copyIds = new Set(), localIds = new Set(), chById = new Map(), every = false;
  const epgAlts = new Map();   // a Lineup row's id -> all its copies: its listings come from the first copy that has them
  const state = { sel: { type: 'fav' }, q: '', catQ: '' };
  const store = (k, v) => { try { v === undefined ? JSON.parse(localStorage.getItem(k)) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* optional */ } };
  const recall = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const n = (x) => x.toLocaleString();

  const isSep = (name) => /^[#=*~_\-\s]{2,}.*[#=*~_\-\s]{2,}$/.test(name) && /[A-Za-z0-9]/.test(name);
  const cleanLabel = (name) => name.replace(/^[#=*~_\-\s]+|[#=*~_\-\s]+$/g, '').trim();
  /** "US| ESPN HD", "US: ESPN HD" -> "ESPN HD" (the country is already shown by the category) */
  const disp = (ch) => (cfg.liveTidyNames ? cleanLabel(ch.name.replace(/^\s*(?:[A-Za-z0-9+]{1,5}\s*\||[A-Z]{2,3}:\s)\s*/, '')) : cleanLabel(ch.name)) || ch.name;

  function prepare() {
    every = recall('ss.liveEvery', false);
    hidden = new Set(data.hidden || []);
    chById = new Map(data.channels.map((c) => [c.id, c]));
    lineupRows = []; copyIds = new Set(); localIds = new Set(data.localIds || []); epgAlts.clear();
    let num = 0, group = null;
    for (const r of data.lineup || []) {
      const copies = r.ids.map((id) => chById.get(id)).filter(Boolean);
      if (!copies.length) continue;
      if (r.group !== group) { group = r.group; lineupRows.push({ id: -lineupRows.length - 1, name: `## ${group} ##` }); }
      copies.forEach((c) => copyIds.add(c.id));
      // the network's own logo (lib/netlogos.js) where there is a correct one, else the first copy's from the provider
      lineupRows.push({ id: copies[0].id, num: ++num, name: r.name, logo: r.logo || (copies.find((c) => c.logo) || {}).logo || '', netLogo: !!r.logo, group: r.group, cat: copies[0].cat, copies });
      if (copies.length > 1) epgAlts.set(copies[0].id, copies.map((c) => c.id));
    }
    const counts = new Map();
    for (const c of data.channels) counts.set(c.cat, (counts.get(c.cat) || 0) + 1);
    cats = data.categories.map((c) => {
      const m = /^\s*([^|]{1,12}?)\s*\|\s*(.+)$/.exec(c.name);
      return { id: c.id, name: c.name, region: m ? m[1].trim().toUpperCase() : 'Other', label: m ? m[2].trim() : c.name, count: counts.get(c.id) || 0 };
    }).filter((c) => c.count > 0);
    catById = new Map(cats.map((c) => [c.id, c]));
  }
  const kindOf = (catId) => (data.kinds || {})[catId] || 'standard';
  const shownCats = () => cats.filter((c) => !hidden.has(c.id) && (every || kindOf(c.id) === 'standard'));
  const lineupCount = () => lineupRows.filter((r) => !isSep(r.name)).length;
  function regions() {
    const map = new Map();
    for (const c of shownCats()) { if (!map.has(c.region)) map.set(c.region, { name: c.region, cats: [], count: 0 }); const r = map.get(c.region); r.cats.push(c); r.count += c.count; }
    return [...map.values()].sort((a, b) => (a.name === 'Other') - (b.name === 'Other') || b.count - a.count);
  }

  /** The channels for the current selection, or global search results when something is typed. */
  function pool(s = state.sel, query = state.q) {
    const q = query.trim().toLowerCase();
    const shown = new Set(shownCats().map((c) => c.id));
    if (q && !every) {   // the lineup's own rows first, then other plain TV channels (not their copies, not local stations)
      const rows = lineupRows.filter((r) => !isSep(r.name) && r.name.toLowerCase().includes(q));
      return [...rows, ...data.channels.filter((c) => shown.has(c.cat) && !copyIds.has(c.id) && !localIds.has(c.id) && !isSep(c.name) && (c.name.toLowerCase().includes(q) || String(c.num) === q))];
    }
    if (q) return data.channels.filter((c) => shown.has(c.cat) && !isSep(c.name) && (c.name.toLowerCase().includes(q) || String(c.num) === q));
    if (s.type === 'lineup') return lineupRows;
    if (s.type === 'group') return lineupRows.filter((r) => r.group === s.id);
    if (s.type === 'fav') return favRows();
    if (s.type === 'cat') return data.channels.filter((c) => c.cat === s.id);
    if (s.type === 'region') return data.channels.filter((c) => shown.has(c.cat) && catById.get(c.cat).region === s.id);
    return data.channels.filter((c) => shown.has(c.cat)); // all
  }
  /** The favourites: a starred copy of a network stands for the network (its best copy plays, the others behind it). */
  function favRows() {
    const seen = new Set();
    return data.channels.filter((c) => fav.has(c.id)).map((c) => rowOf(c) || c).filter((c) => !seen.has(c.id) && seen.add(c.id));
  }
  const isFav = (ch) => !!ch && (ch.copies || [ch]).some((c) => fav.has(c.id));
  const chipOf = (sel) => (['region', 'cat', 'all'].includes(sel.type) ? 'all' : sel.type === 'group' ? `group:${sel.id}` : sel.type);
  function choose(sel) { picked = null; state.sel = sel; state.q = ''; store('ss.liveSel', sel); draw(); }

  // ---------- the page ----------
  async function view() {
    const root = $('#view');
    root.replaceChildren(h('div', { class: 'tv' }, h('div', { class: 'skel tv-skel-pre' }), h('div', { class: 'skel tv-skel-grid' })));
    try { [data, cfg] = await Promise.all([api('/live/browse'), api('/config')]); }
    catch (e) { return root.replaceChildren(h('div', { class: 'live-empty' }, h('h2', {}, 'Couldn’t load Live TV'), h('p', { class: 'subtle' }, e.message), h('div', { class: 'row2', style: 'justify-content:center' }, h('button', { class: 'btn', onclick: view }, 'Try again'), h('a', { class: 'btn ghost', href: '#/settings/live' }, 'Settings')))); }
    if (!data.configured && cfg.vault && cfg.vault.locked.length) {   // (the note above says why, and what brings them back)
      return root.replaceChildren(h('div', { class: 'live-empty' }, h('h2', {}, 'Live TV is waiting for your login'), h('p', { class: 'subtle' }, 'Your provider’s username and password are saved, but locked right now.')));
    }
    if (!data.configured) {
      return root.replaceChildren(h('div', { class: 'live-empty' }, h('h2', {}, 'Live TV isn’t set up yet'),
        h('p', { class: 'subtle' }, 'Add your Xtream server, username and password in Settings to watch live channels.'), h('a', { class: 'btn', href: '#/settings/live/providers' }, 'Open Settings')));
    }
    document.documentElement.dataset.livesize = cfg.liveTextSize || 'large';
    fav = new Set(data.favorites);
    prepare();
    const saved = recall('ss.liveSel', null);
    state.sel = saved && usable(saved) ? saved : { type: lineupCount() ? 'lineup' : 'all' };
    state.q = '';
    draw();
  }
  const groups = () => [...new Set(lineupRows.map((r) => r.group).filter(Boolean))];
  const hasEvents = () => Object.values(data.kinds || {}).includes('events');
  const usable = (s) => s.type === 'all' || s.type === 'fav' || (s.type === 'lineup' && lineupCount() > 0) || (s.type === 'games' && hasEvents()) || (s.type === 'group' && groups().includes(s.id))
    || (s.type === 'cat' && shownCats().some((c) => c.id === s.id)) || (s.type === 'region' && regions().some((r) => r.name === s.id));

  let preBox, toolBox, listBox, rowsObs;
  const GROUP_NAME = { 'Movies & premium': 'Movies' };
  function draw() {
    if (!usable(state.sel)) state.sel = { type: lineupCount() ? 'lineup' : 'all' };   // it left the list
    preBox = h('section', { class: 'tv-pre', 'aria-label': 'Selected programme' });
    toolBox = h('div', { class: 'tv-tools' });
    listBox = h('section', { class: 'tv-guide', 'aria-label': 'Guide' });
    const chips = [lineupCount() && ['lineup', 'Lineup', { type: 'lineup' }], hasEvents() && ['games', 'Games tonight', { type: 'games' }], ['fav', 'Favorites', { type: 'fav' }],
      ...groups().map((g) => [`group:${g}`, GROUP_NAME[g] || g, { type: 'group', id: g }]), ['all', 'All channels', { type: 'all' }]].filter(Boolean);
    const bar = h('div', { class: 'tabs bare tv-chips', role: 'group', 'aria-label': 'Lists' }, chips.map(([k, label, sel]) => h('button', { type: 'button', class: 'tab', 'data-chip': k, onclick: () => choose(sel) }, label)));
    const mark = () => bar.querySelectorAll('.tab').forEach((b) => { const on = !state.q.trim() && b.dataset.chip === chipOf(state.sel); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    const input = h('input', { type: 'search', placeholder: state.sel.type === 'games' ? 'Find a game' : 'Find a channel', 'aria-label': state.sel.type === 'games' ? 'Find a game' : 'Find a channel', value: state.q, autocomplete: 'off' });
    let t; input.oninput = () => { state.q = input.value; clearTimeout(t); t = setTimeout(() => { mark(); fillList(); }, 160); };
    input.onkeydown = (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); clearTimeout(t); if (state.q !== lastQ) { mark(); fillList(); } gridKey && gridKey('first'); } };
    const ic = h('span'); setIcon(ic, 'search');
    mark();
    $('#view').replaceChildren(h('div', { class: 'tv' }, preBox, h('div', { class: 'tv-bar' }, bar, h('label', { class: 'tv-find' }, ic, input)), toolBox, listBox));
    const on = bar.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    drawTools(); fillList();
  }

  /** The second row, only where a list has choices of its own: All channels (country, category, what's hidden) and Games tonight. */
  function drawTools() {
    const s = state.sel;
    if (chipOf(s) === 'all') {
      const rs = regions(), regionOf = s.type === 'region' ? s.id : s.type === 'cat' ? (catById.get(s.id) || {}).region : null;
      const total = shownCats().reduce((a, c) => a + c.count, 0);
      const regSel = h('select', { 'aria-label': 'Country or group', onchange: () => choose(regSel.value === '*' ? { type: 'all' } : { type: 'region', id: regSel.value }) },
        h('option', { value: '*' }, `${every ? 'Everything' : 'All TV channels'} (${n(total)})`), ...rs.map((r) => h('option', { value: r.name }, `${r.name} (${n(r.count)})`)));
      regSel.value = regionOf || '*';
      const catSel = regionOf ? h('select', { 'aria-label': 'Category', onchange: () => choose(catSel.value === '*' ? { type: 'region', id: regionOf } : { type: 'cat', id: catSel.value }) },
        h('option', { value: '*' }, `All ${regionOf}`), ...((rs.find((r) => r.name === regionOf) || {}).cats || []).map((c) => h('option', { value: c.id }, `${c.label} (${n(c.count)})`))) : null;
      if (catSel) catSel.value = s.type === 'cat' ? s.id : '*';
      const box = h('input', { type: 'checkbox', checked: every, onchange: () => { every = box.checked; store('ss.liveEvery', every); evCache = null; draw(); } });
      toolBox.replaceChildren(...[regSel, catSel, h('label', { class: 'tv-every', title: 'Also list local stations, 24/7 channels, event slots and other countries' }, box, h('span', {}, 'Show every channel')),
        h('button', { class: 'btn ghost sm', onclick: () => manageCategories() }, 'Manage categories')].filter(Boolean));
    } else if (s.type !== 'games') toolBox.replaceChildren();
  }

  // ---------- the programme picked: what it is, watch it, record it ----------
  let picked = null;   // { ch, p } or { ev }
  /** Two colours on a slant, with big figures: a game's teams and score, or a channel's number and name. */
  function picture({ num, name, game }) {
    if (game) {
      const played = game.state !== 'scheduled' && !game.postponed;
      const side = (t, cls) => h('span', { class: `pic-side ${cls}` }, t.logo && !played ? h('img', { src: t.logo, alt: '' }) : h('b', {}, played ? String(t.score ?? 0) : t.abbr || ''), h('span', {}, t.short || t.nick || t.abbr));
      const [a, b] = SportsView.colours(game);
      return h('div', { class: 'tv-pic game', style: `--a:${a};--b:${b}` }, side(game.away, 'away'), side(game.home, 'home'),
        SportsView.isOn(game) && h('span', { class: 'livetag' }, SportsView.clockOf(game, game.lg).short));
    }
    const long = String(num).length;
    return h('div', { class: 'tv-pic' }, h('b', { class: 'pic-num', style: long > 3 ? `font-size:${long > 4 ? 84 : 108}px` : '' }, String(num)), h('span', { class: 'pic-name' }, name));
  }
  const both = (copies) => (((data && data.providers) || []).length > 1 ? (provCount(copies) > 1 ? 'On both providers' : `Only on ${provLabel(copies[0].p || 0)}`) : '');
  const icon = (name) => { const s = h('span', { style: 'display:contents' }); setIcon(s, name); return s; };
  function paintPre() {
    if (!preBox) return;
    if (!picked) { preBox.replaceChildren(); return; }
    const now = Date.now(), { ch, p, ev } = picked;
    let num, name, when, head, about, game = null, act, copies, buttons;
    if (ev) {
      const live = ev.timeKnown && ev.start <= now, feeds = ev.feeds.map((id) => chById.get(id)).filter(Boolean);
      game = SportsView.gameFor(ev.title, ev.start || now, ev.end || now + 3 * 3600000);
      num = ev.sportLabel; name = ''; head = ev.title; copies = both(feeds);
      when = [ev.sportLabel, !ev.timeKnown ? 'time not listed' : live ? `started ${clock(ev.start)}` : `${day2(ev.start, now) || 'today '}at ${clock(ev.start)}`].join(', ');
      about = [`${feeds.length} feed${feeds.length === 1 ? '' : 's'}, best picture first.`, game && gameLine(game)].filter(Boolean).join(' ');
      act = live || !ev.timeKnown ? 'Watch live' : 'Open the channel';
      buttons = [h('button', { class: 'btn big', onclick: () => watchEv(ev) }, icon('play'), act),
        ev.timeKnown && ev.end > now && feeds.length > 0 && h('button', { class: 'btn big ghost', onclick: () => record(feeds[0], { start: Math.max(ev.start, now), end: ev.end, padded: true, alts: feeds.slice(1).map((c) => c.id) }, ev.title.slice(0, 120)) }, 'Record')];
    } else {
      const on = !p || (p.start <= now && p.end > now), on2 = isFav(ch), row = ch;
      num = ch.num; name = disp(ch); copies = both(ch.copies || [ch]);
      if (p) game = SportsView.gameFor(`${p.title} ${p.desc || ''}`, p.start, p.end);
      when = `${num} ${name}, ${!p ? 'on now' : on ? `on until ${clock(p.end)}` : `${day2(p.start, now)}${clock(p.start)} to ${clock(p.end)}`}`;
      head = p ? p.title : name;
      about = p ? [game && gameLine(game), p.desc].filter(Boolean).join(' ') : epg.get(ch.id) ? 'The provider sends no programme details for this channel.' : '';
      act = on ? 'Watch live' : `Watch ${name}`;
      buttons = [h('button', { class: 'btn big', onclick: () => play(row, playable) }, icon('play'), act),
        h('button', { class: 'btn big ghost', title: p ? '' : 'Records the next hour', onclick: () => (p ? record(row, { start: p.start, end: p.end, padded: true }, `${name} - ${p.title}`.slice(0, 120)) : record(row, { minutes: 60 })) }, p ? 'Record' : 'Record an hour'),
        h('button', { class: 'btn big ghost', onclick: () => toggleFav(row.id) }, on2 ? 'Remove from favorites' : 'Add to favorites')];
    }
    preBox.replaceChildren(picture({ num, name, game }), h('div', { class: 'tv-txt' },
      h('div', { class: 'tv-about' }, h('span', { class: 'tv-when' }, when), h('h1', { title: head }, head), about && h('p', {}, about)),
      h('div', { class: 'tv-acts' }, ...buttons.filter(Boolean), copies && h('span', { class: 'tv-copies' }, copies))));
  }
  const gameLine = (g) => (g.state === 'scheduled' || g.postponed ? '' : g.state === 'final' ? SportsView.leadLine(g) : `${SportsView.leadLine(g)}, ${SportsView.clockOf(g, g.lg).long.replace(/^./, (c) => c.toLowerCase())}.`);
  function pick(x, quiet) {
    if (picked && picked.ch === x.ch && picked.p === x.p && picked.ev === x.ev && !quiet) return;
    picked = x; paintPre();
    listBox.querySelectorAll('.gg-row.picked, .gg-prog.picked').forEach((e) => e.classList.remove('picked'));
    const key = x.ev ? x.ev.key : x.ch.id, r = listBox.querySelector(`.gg-row[data-id="${CSS.escape(String(key))}"]`);
    if (!r) return;
    r.classList.add('picked');
    const b = [...r.querySelectorAll('.gg-prog')].find((e) => (x.ev ? true : x.p && e._p && e._p.start === x.p.start)); if (b) b.classList.add('picked');
  }

  // ---------- games and shows the provider puts on its event slots, one row per event however many slots carry it ----------
  let evCache = null;   // { at, all, body }
  const evScope = () => recall('ss.evScope', 'major'), evSport = () => recall('ss.evSport', '');
  const watchEv = (e) => { Diag.log('events.watch', { sport: e.sport, feeds: e.feeds.length, major: !!e.major }); playFeeds(e.title, e.feeds); };
  async function eventsList() {
    if (!evCache || evCache.all !== every || Date.now() - evCache.at > 60000) {
      if (!evCache) listBox.replaceChildren(h('div', { class: 'empty' }, 'Finding today’s games…'));
      evCache = { at: Date.now(), all: every, body: await api('/live/events' + (every ? '?all=1' : '')) };
    }
    const all = (evCache.body.events || []).map((e) => ({ ...e, key: e.id })), now = Date.now(), q = state.q.trim().toLowerCase(), scope = evScope(), sport = evSport();
    const inScope = all.filter((e) => (scope === 'all' || e.major) && e.end > now);
    const sports = [...new Map(inScope.map((e) => [e.sport, e.sportLabel])).entries()].sort((a, b) => inScope.filter((e) => e.sport === b[0]).length - inScope.filter((e) => e.sport === a[0]).length);
    if (state.sel.type === 'games') {
      const sel = h('select', { 'aria-label': 'Sport', onchange: () => { store('ss.evSport', sel.value); fillList(); } }, h('option', { value: '' }, 'All sports'), ...sports.map(([k, label]) => h('option', { value: k }, label)));
      sel.value = sports.some(([k]) => k === sport) ? sport : '';
      const checked = evCache.body.checked || [];
      toolBox.replaceChildren(h('div', { class: 'seg', role: 'group' }, [['major', 'Major'], ['all', 'Everything']].map(([v, label]) => h('button', { type: 'button', class: scope === v ? 'on' : '', 'aria-pressed': String(scope === v), onclick: () => { store('ss.evScope', v); fillList(); } }, label))), sel,
        h('span', { class: 'subtle' }, checked.length ? `Times checked against the ${checked.map((k) => k.toUpperCase()).join(', ')} schedule${checked.length > 1 ? 's' : ''}` : 'Times as the provider lists them'));
    }
    const mine = sports.some(([k]) => k === sport) ? sport : '';
    // on now first (and slots that give no time), then by start
    return { all, list: inScope.filter((e) => (!mine || e.sport === mine) && (!q || `${e.title} ${e.sportLabel}`.toLowerCase().includes(q))).sort((a, b) => (b.timeKnown && b.start <= now) - (a.timeKnown && a.start <= now) || a.start - b.start) };
  }
  const provCount = (list) => new Set(list.map((c) => (typeof c === 'object' ? c : chById.get(c) || {}).p || 0)).size;
  /** An event's slots, best first, under the event's own name: a dead one falls through to the next. */
  function playFeeds(title, ids) {
    const feeds = ids.map((id) => chById.get(id)).filter(Boolean);
    if (!feeds.length) return toast('That event’s channels are gone. Try again in a minute.');
    const list = feeds.map((c, i) => ({ ...c, name: feeds.length > 1 ? `${title}, feed ${i + 1}` : title }));
    gameList = list.length > 1 ? list : null; gameTried = new Set();
    play(list[0], list);
  }
  const day2 = (ms, now) => { const d = new Date(ms); return d.toDateString() === new Date(now).toDateString() ? '' : d.toLocaleDateString([], { weekday: 'short' }) + ' '; };

  // ---------- the guide: channels down the side, time across the top, each programme a block as long as it runs ----------
  const SLOT = 30 * 60000, HOURS = 6;
  let playable = [], gridKey = null, gridTick = null, lastQ = '', fillN = 0;
  addEventListener('resize', () => { clearTimeout(addEventListener.t); addEventListener.t = setTimeout(() => { if (listBox && listBox.isConnected && $('#livePlayer').hidden) fillList(true); }, 250); });

  async function fillList(keep = false) {
    rowsObs && rowsObs.disconnect(); clearInterval(gridTick);
    lastQ = state.q; const mine = ++fillN, was = keep && listBox.firstElementChild ? { x: listBox.firstElementChild.scrollLeft, y: listBox.firstElementChild.scrollTop } : null;
    SportsView.tonight().then(() => { if (mine === fillN && picked) paintPre(); }).catch(() => {});
    if (state.sel.type !== 'games') { grid(pool().filter((c) => !isSep(c.name)), null, was); return; }
    let r; try { r = await eventsList(); } catch (e) { if (mine === fillN) listBox.replaceChildren(h('div', { class: 'empty' }, `Couldn’t load the games: ${e.message}`)); return; }
    if (mine === fillN && listBox.isConnected) grid(r.list, r, was);
  }

  /** @param evs  the events (Games tonight): rows are games rather than channels */
  function grid(rows, evs, was) {
    playable = evs ? [] : rows;
    const w = Math.max(400, listBox.clientWidth - (evs ? 336 : 216)), slots = Math.max(2, Math.floor(w / 200)), ppm = w / slots / 30;   // whole half hours fill the width
    const t0 = Math.floor(Date.now() / SLOT) * SLOT;   // (this half hour: providers list nothing before what's on, and a gap there tells nothing)
    const span = evs ? Math.min(30, Math.max(HOURS, Math.ceil((Math.max(0, ...rows.map((e) => e.start)) - t0) / 3600000) + 3)) : HOURS;
    const t1 = t0 + span * 3600000, width = Math.round((t1 - t0) / 60000 * ppm);
    const x = (t) => Math.round((Math.min(Math.max(t, t0), t1) - t0) / 60000 * ppm);
    const times = h('div', { class: 'gg-times', style: `width:${width}px` });
    for (let t = t0; t < t1; t += SLOT) { const d = new Date(t); times.append(h('span', { style: `left:${x(t)}px` }, (d.getHours() === 0 && d.getMinutes() === 0 ? day2(t, Date.now()) : '') + clock(t))); }
    const line = h('i', { class: 'gg-line' }), tag = h('b', { class: 'gg-tag' });
    const body = h('div', { class: 'gg-body' }, line);
    const step = (d) => scroller.scrollBy({ left: d * Math.round(SLOT / 60000 * ppm) * Math.max(1, slots - 1), behavior: 'smooth' });
    const nb = (name, label, fn) => h('button', { type: 'button', class: 'gg-nb', title: label, 'aria-label': label, onclick: fn }, icon(name));
    const corner = h('div', { class: 'gg-corner' }, nb('chevLeft', 'Earlier', () => step(-1)), h('button', { type: 'button', class: 'gg-nb txt', onclick: () => scroller.scrollTo({ left: 0, behavior: 'smooth' }) }, 'Now'), nb('chevRight', 'Later', () => step(1)));
    const scroller = h('div', { class: 'gg' + (evs ? ' games' : '') }, h('div', { class: 'gg-head' }, corner, h('div', { class: 'gg-tl', style: `width:${width}px` }, times, tag)), body);
    if (!rows.length) {
      picked = null; paintPre(); gridKey = null;
      const none = state.q.trim() ? `Nothing here matches “${state.q.trim()}”.` : state.sel.type === 'fav' ? 'No favorites yet. Pick a channel in the Lineup and press Add to favorites.'
        : evs ? (evScope() === 'major' && evs.all.length ? 'No major games left today. Try Everything.' : 'No games right now.') : 'No channels here.';
      listBox.replaceChildren(h('div', { class: 'empty' }, none));
      return;
    }
    listBox.replaceChildren(scroller);

    const keyOf = (r) => (evs ? r.key : r.id);
    function block(r, p, l, w2) {
      const now = Date.now(), on = p.start <= now && p.end > now;
      const open = () => (evs ? watchEv(r) : play(r, playable));
      const b = h('button', { type: 'button', class: 'gg-prog', style: `left:${l}px;width:${w2}px`, title: `${p.title}\n${clock(p.start)} to ${clock(p.end)}`,
        // what's on now plays at once; something later is shown above, to read about or record
        onclick: () => { const live = p.start <= Date.now() && p.end > Date.now(); if (live) open(); else pick(evs ? { ev: r } : { ch: r, p }); },
        onfocus: () => pick(evs ? { ev: r } : { ch: r, p }) }, h('span', {}, p.title));
      b._p = p; b.classList.toggle('on', on); b.classList.toggle('past', p.end <= now);
      return b;
    }
    function paintTrack(el, r) {
      const track = el.lastElementChild;
      if (evs) { track.replaceChildren(block(r, { title: `${r.sportLabel}, ${r.feeds.length} feed${r.feeds.length === 1 ? '' : 's'}`, start: r.timeKnown ? r.start : t0, end: r.end }, x(r.start), Math.max(60, x(r.end) - x(r.start) - 4))); return; }
      const list = (epg.get(r.id) || {}).list; if (!list) return;
      const progs = list.filter((p) => p.end > t0 && p.start < t1);
      track.replaceChildren(...(progs.length ? progs.map((p) => { const l = x(p.start); return block(r, p, l, Math.max(4, x(p.end) - l - 4)); })
        : [h('button', { type: 'button', class: 'gg-prog none', style: 'left:0;right:4px', onclick: () => play(r, playable), onfocus: () => pick({ ch: r }) }, h('span', {}, 'No programme details'))]));
      if (picked && picked.ch === r) pick({ ch: r, p: picked.p ? progs.find((p) => p.start === picked.p.start) || nowOf(list) : nowOf(list) }, true);
    }
    function gridRow(r) {
      const name = evs ? r.title : disp(r), num = evs ? (!r.timeKnown || r.start <= Date.now() ? 'Live' : clock(r.start).replace(/\s?[AP]M$/i, '')) : String(r.num);
      const go = () => (evs ? watchEv(r) : play(r, playable));
      return h('div', { class: 'gg-row', 'data-id': keyOf(r) },
        h('div', { class: 'ch' + (num === 'Live' ? ' live' : ''), role: 'button', tabindex: 0, 'data-id': keyOf(r), title: evs ? r.title : `Watch ${r.name}`, onclick: go, onfocus: () => pick(evs ? { ev: r } : { ch: r, p: nowOf((epg.get(r.id) || {}).list) }), onkeydown: (e) => { if (e.key === 'Enter') go(); } },
          h('span', { class: 'num' + (num.length > 3 && !evs ? ' long' : '') }, num), h('b', { class: 'name' }, name), !evs && isFav(r) && h('i', { class: 'favmark', title: 'Favorite' }, icon('starFill'))),
        h('div', { class: 'gg-track', style: `width:${width}px` }, evs ? null : h('div', { class: 'gg-load' })));
    }
    // rows (and their listings) are made as they scroll into view
    let shown = 0; const pending = new Set(); let timer; const byKey = new Map();
    rowsObs = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        if (e.target.classList.contains('sentinel')) { more(); continue; }
        pending.add(Number(e.target.dataset.id)); rowsObs.unobserve(e.target);
      }
      clearTimeout(timer);
      timer = setTimeout(async () => { const ids = [...pending]; pending.clear(); if (!ids.length) return; await fetchEpg(ids, 12); ids.forEach((id) => { const o = byKey.get(id); if (o && o.el.isConnected) paintTrack(o.el, o.r); }); }, 120);
    }, { root: scroller, rootMargin: '300px 0px' });
    const sentinel = h('div', { class: 'sentinel' });
    function more() {
      sentinel.remove();
      for (const r of rows.slice(shown, shown + PAGE)) {
        const el = gridRow(r); byKey.set(keyOf(r), { el, r }); body.append(el);
        if (evs || (epg.get(r.id) || {}).limit >= 12) paintTrack(el, r);
        if (!evs) rowsObs.observe(el);   // (asked again when what's kept is older than 3 minutes)
      }
      shown += PAGE;
      if (shown < rows.length) { body.append(sentinel); rowsObs.observe(sentinel); }
    }
    more();

    // the pointer resting on a programme shows it above (passing over others on the way to a button up there doesn't)
    let rest; const over = (e) => { const b = e.target.closest('.gg-prog, .ch'); clearTimeout(rest); if (!b) return; rest = setTimeout(() => { const o = byKey.get(evs ? b.closest('.gg-row').dataset.id : Number(b.closest('.gg-row').dataset.id)); if (o && b.isConnected && b.matches(':hover')) pick(evs ? { ev: o.r } : { ch: o.r, p: b._p || nowOf((epg.get(o.r.id) || {}).list) }); }, 320); };
    body.addEventListener('mouseover', over); body.addEventListener('mouseleave', () => clearTimeout(rest));

    // arrows: up and down keep to the time you're at, left and right go through the channel's programmes
    let at = Date.now();
    gridKey = (dir) => {
      const cur = document.activeElement && document.activeElement.closest('.gg-row'), i = cur ? [...byKey.values()].findIndex((o) => o.el === cur) : -1;
      const j = i < 0 || dir === 'first' ? Math.max(0, dir === 'first' ? 0 : rows.findIndex((r) => picked && (evs ? r.key === (picked.ev || {}).key : r === picked.ch))) : dir === 'up' ? Math.max(0, i - 1) : dir === 'down' ? Math.min(rows.length - 1, i + 1) : i;
      if (j >= shown - 2 && shown < rows.length) more();
      const o = byKey.get(keyOf(rows[j])), blocks = [...o.el.querySelectorAll('.gg-prog')];
      let b;
      if (i >= 0 && (dir === 'left' || dir === 'right')) {
        const k = blocks.indexOf(document.activeElement); b = blocks[k + (dir === 'right' ? 1 : -1)] || (k > 0 || dir === 'right' ? blocks[k] : null); if (b && b._p) at = Math.max(Date.now(), b._p.start + 1);
      } else b = blocks.find((e) => e._p && e._p.start <= at && e._p.end > at) || blocks.find((e) => !e.classList.contains('past'));
      const el = b || o.el.firstElementChild;
      el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest', inline: b && b.offsetWidth < scroller.clientWidth / 2 ? 'nearest' : 'start' });
    };

    function placeNow() {
      if (!scroller.isConnected) return clearInterval(gridTick);
      const now = Date.now(), l = x(now); line.style.left = tag.style.left = `${l}px`; tag.textContent = clock(now).replace(/\s?[AP]M$/i, '');
      const t1x = l + tag.offsetWidth; times.querySelectorAll('span').forEach((s) => { s.style.visibility = s.offsetLeft < t1x + 4 && s.offsetLeft + s.offsetWidth > l - 4 ? 'hidden' : ''; });   // (no half hour under the clock)
      body.querySelectorAll('.gg-prog').forEach((b) => { if (!b._p) return; b.classList.toggle('on', b._p.start <= now && b._p.end > now); b.classList.toggle('past', b._p.end <= now); });
      // the line has moved on: start the guide at this half hour again (not while someone is looking further along, or watching)
      if (now - t0 > SLOT + 10 * 60000 && scroller.scrollLeft < 8 && $('#livePlayer').hidden && !document.hidden) fillList(true);
    }
    gridTick = setInterval(placeNow, 30000); placeNow();
    if (was) { scroller.scrollTop = was.y; scroller.scrollLeft = was.x; }
    // what's shown above to begin with: what was picked if it's in this list, else the channel watched last, else the first
    const last = recall('ss.live.last', null);
    const first = evs ? rows.find((r) => picked && picked.ev && r.key === picked.ev.key) || rows[0] : rows.find((r) => picked && picked.ch && r.id === picked.ch.id) || (!state.q.trim() && rows.find((r) => r.id === last)) || rows[0];
    pick(evs ? { ev: first } : { ch: first, p: picked && picked.ch && picked.ch.id === first.id && picked.p ? picked.p : nowOf((epg.get(first.id) || {}).list) }, true);
  }
  // the guide's keys, while the page itself is in front
  addEventListener('keydown', (e) => {
    if (document.body.dataset.page !== 'live' || !gridKey || !$('#livePlayer').hidden || !$('#player').hidden || document.querySelector('.modal, .gm-back, .dd-menu:not([hidden])') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.matches && e.target.matches('input, textarea, select')) return;
    const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
    if (dir) { e.preventDefault(); gridKey(dir); }
    else if (e.key === '/') { const i = document.querySelector('.tv-find input'); if (i) { e.preventDefault(); i.focus(); i.select(); } }
  });

  async function toggleFav(id) {
    const row = lineupRows.find((r) => r.id === id && r.copies), mine = row ? row.copies.filter((c) => fav.has(c.id)).map((c) => c.id) : [];
    try { for (const x of mine.length ? mine : [id]) fav = new Set((await api('/live/favorite', { id: x })).favorites); } catch (e) { return toast(e.message); }
    const on = isFav(row || { id });
    if (!listBox || !listBox.isConnected) return;
    if (state.sel.type === 'fav' && !state.q.trim() && $('#livePlayer').hidden) return fillList(true);
    const cell = listBox.querySelector(`.ch[data-id="${id}"]`);
    if (cell) { const m = cell.querySelector('.favmark'); if (m) m.remove(); if (on) cell.append(h('i', { class: 'favmark', title: 'Favorite' }, icon('starFill'))); }
    if (picked && picked.ch) paintPre();
  }

  // --- hide the categories you never watch (there can be hundreds) ---
  function manageCategories(onDone) {
    const q = h('input', { type: 'search', placeholder: 'Find a category', autocomplete: 'off' });
    const list = h('div', { class: 'mc-list' });
    const modal = h('div', { class: 'modal', onclick: (e) => { if (e.target === modal) done(); } },
      h('div', { class: 'modal-card' },
        h('div', { class: 'mc-head' }, h('h2', {}, 'Manage categories'), h('button', { class: 'btn sm', onclick: done }, 'Done')),
        h('p', { class: 'subtle', style: 'margin:0 0 10px' }, 'Untick the categories you don’t want. Hidden ones disappear from the list and from search.'), q, list));
    async function setHidden(ids, hide) {
      try { hidden = new Set((await api('/live/hide', { ids, hide })).hidden); } catch (e) { toast(e.message); }
      paintList();
    }
    function paintList() {
      const term = q.value.trim().toLowerCase(), byRegion = new Map();
      for (const c of cats) { if (term && !(c.region + ' ' + c.label).toLowerCase().includes(term)) continue; if (!byRegion.has(c.region)) byRegion.set(c.region, []); byRegion.get(c.region).push(c); }
      const groups = [...byRegion.entries()].sort((a, b) => (a[0] === 'Other') - (b[0] === 'Other') || a[0].localeCompare(b[0]));
      list.replaceChildren(...groups.flatMap(([region, items]) => {
        const allShown = items.every((c) => !hidden.has(c.id));
        return [h('div', { class: 'mc-region' }, h('b', {}, region), h('small', {}, `${items.length}`), h('span', { class: 'grow' }),
          h('button', { class: 'btn ghost sm', onclick: () => setHidden(items.map((c) => c.id), allShown) }, allShown ? 'Hide all' : 'Show all')),
          ...items.map((c) => h('label', { class: 'mc-item' }, h('input', { type: 'checkbox', checked: !hidden.has(c.id), onchange: (e) => setHidden([c.id], !e.target.checked) }), h('span', {}, c.label), h('small', {}, n(c.count))))];
      }));
      if (!groups.length) list.append(h('div', { class: 'subtle' }, 'No matching categories.'));
    }
    q.oninput = paintList;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); done(); } };
    function done() {
      modal.remove(); document.removeEventListener('keydown', onKey, true);
      const s = state.sel; if (s.type === 'cat' && hidden.has(s.id)) state.sel = { type: 'all' };
      if (onDone) onDone(); else draw();
    }
    document.addEventListener('keydown', onKey, true);
    document.body.append(modal); paintList(); q.focus();
  }

  // ---------- the player ----------
  const video = $('#liveVideo');
  let idle, infoTimer, startTimer;
  let liveMaxH = 1080;   // quality ceiling for converted channels; steps down by itself if this computer can't keep up
  let feed = null, mseOff = false;   // the buffered feed (msefeed.js); off when this browser can't take a channel that way
  // Simple mode (Settings > Live TV > Playback): this window's own HLS player reads the provider's stream, which the server only passes
  // on (lib/livedirect.js), the way the phone app plays it: no conversion, no backup copy, no switching. A channel it can't play
  // (a format this window can't decode, a provider with no HLS) goes through the conversion instead, for the rest of this run.
  let direct = null;                 // the hls.js player, while simple mode plays
  const directOff = new Map();       // channel id -> { until, why }: channels that need the conversion, for a while
  // Channels under 1080 lines (id -> when seen): with the AI on, those are what it enlarges, so they go through the conversion. The AI
  // being on used to send every channel there, 1080p ones too, which it leaves as they are: "simple mode" never once was (Dec 21).
  const small = (() => { try { return new Map(JSON.parse(localStorage.getItem('ss.live.small')) || []); } catch { return new Map(); } })();
  const saveSmall = () => { while (small.size > 300) small.delete(small.keys().next().value); try { localStorage.setItem('ss.live.small', JSON.stringify([...small])); } catch { /* fine */ } };
  const isSmall = (id) => Date.now() - (small.get(id) || 0) < 12 * 3600000;   // (an event slot carries something else tomorrow)
  const directWaits = new Map();     // channel id -> { n, since }: waits for a free connection this tune (at most 3, 2 minutes)
  // Cold failover (simple mode): nothing is kept ready on the other provider, but when the stream playing really dies (the provider
  // stops sending or drops the channel, or the picture stays frozen with nothing left for 20 s) the next copy is tuned: the same
  // channel on the other provider, or the game's next feed. A few seconds' gap, like changing channel. The copy the viewer chose
  // stays the one to come back to: tuning in again starts from it.
  // (unreachable: the provider's playlist or segments failing to load, not merely late: 6 s after the picture stops is enough then)
  const FROZEN_MS = 20000, DEAD_MS = 6000, SOFT_GAP_MS = 3 * 60000;
  // tried: copy id -> when it failed (a copy is passed over for 5 minutes, then it may be the one to go back to); moves: when each
  // automatic move happened (at most 4 in 10 minutes: past that, every copy is failing and the viewer is told)
  const TRIED_MS = 5 * 60000;
  const freshFo = () => ({ origin: null, tried: new Map(), softAt: 0, moves: [], ended: false, endedAt: 0 });
  // An outage (the internet, or the provider): waited out rather than given up on. since: when it began; n: how often it was tried again
  let fo = freshFo(), outage = null;

  // Settings > Live delay: seconds kept ready ahead of what's shown; the server starts a segmented (HLS) channel a little further back
  const cushion = () => ({ low: 4, balanced: 8, stable: 20 })[cfg.liveDelay] || 8;
  // 50/60 fps channels at 30 when this computer can't show 60 without dropping frames (Settings > Live TV frame rate)
  const fps30 = () => cfg.liveFps === '30' || (cfg.liveFps !== 'original' && cfg.liveFpsCut === true);
  const streamUrl = () => `/api/live/stream/${current.id}?t=${Date.now()}` + (liveMaxH < 1080 ? `&q=${liveMaxH}` : '') + `&backlog=${cushion() + 4}` + (fps30() ? '&fps=30' : '') + vsrParam();

  // ---- RTX Video Super Resolution (server: lib/vsr.js): NVIDIA's AI model enlarges channels under 1080p to 1080p on the graphics
  // card. The AI button (or Settings > Live TV) picks Off, Streaming ultra or Ultra; U turns it on and off. Shown only when the server
  // found NVIDIA's VFX SDK working. ----
  let vsrInfo = (window.APPINFO || {}).vsr || null;
  let vsrNow = '', vsrSource = '';   // what the server does with the channel playing ("720>1080", "no"), and the channel's format ("720p60")
  // channel formats where the card couldn't keep up even with the lighter models: those play as they are (kept on this computer)
  const vsrSkip = (() => { try { return JSON.parse(localStorage.getItem('ss.live.vsrskip')) || {}; } catch { return {}; } })();
  const saveVsrSkip = () => { try { localStorage.setItem('ss.live.vsrskip', JSON.stringify(vsrSkip)); } catch { /* fine */ } };
  const VSR_NAMES = { streaming: 'Streaming ultra', ultra: 'Ultra' };
  const vsrAvailable = () => !!(vsrInfo && vsrInfo.available);
  const vsrMode = () => (cfg && cfg.liveVsrMode === 'ultra' ? 'ultra' : 'streaming');
  // asked for before the server's check has finished too: the server waits for it and plays the channel as usual if VSR can't run
  const vsrWanted = () => !!(cfg && cfg.liveVsr === true) && (!vsrInfo || !vsrInfo.checked || vsrAvailable());
  const vsrActive = () => /^\d+>\d+$/.test(vsrNow);
  function vsrParam() {
    if (!vsrWanted()) return '';
    const skip = Object.keys(vsrSkip);
    return `&vsr=${vsrMode()}` + (skip.length ? `&vsrskip=${encodeURIComponent(skip.join(','))}` : '');
  }
  function refreshVsrInfo() { api('/vsr').then((r) => { vsrInfo = r; paintVsr(); }).catch(() => {}); }
  // installed here but not working right now (a system upgrade broke its Python, the card is resting): the button stays, greyed
  // out, and its menu says why (it used to just disappear)
  const vsrBroken = () => !vsrAvailable() && !!(vsrInfo && vsrInfo.installed && vsrInfo.checked);
  function paintVsr() {
    $('#lpVsrWrap').hidden = !vsrAvailable() && !vsrBroken();
    const b = $('#lpVsr'), on = vsrWanted(), [from, to] = vsrNow.split('>');
    b.classList.toggle('unavail', vsrBroken());
    if (vsrBroken()) { b.classList.remove('on', 'idle'); b.title = `RTX Video Super Resolution isn’t working right now: ${vsrInfo.reason || vsrInfo.detail}`; return; }
    b.classList.toggle('on', on && vsrActive());
    b.classList.toggle('idle', on && !vsrActive());
    b.title = !on ? 'RTX Video Super Resolution: off. Click to choose (U turns it on)'
      : vsrActive() ? `RTX Video Super Resolution, ${VSR_NAMES[vsrMode()]}: ${from}p enlarged to ${to}p on your graphics card (U turns it off)`
      : vsrSource && vsrSkip[vsrSource] ? `RTX Video Super Resolution is on, but stopped for ${vsrSource} channels: your graphics card couldn’t keep up. Choose a model in this menu to try again.`
      : vsrNow === 'off' ? `RTX Video Super Resolution is on, but paused for this channel: the graphics card fell behind. Tune in again to retry it.`
      : vsrNow === 'no' ? `RTX Video Super Resolution is on (${VSR_NAMES[vsrMode()]}). This channel already has 1080 lines, so it plays as it is.`
      : `RTX Video Super Resolution is on (${VSR_NAMES[vsrMode()]})`;
  }
  function setVsr(on, mode = vsrMode()) {
    const retry = on && !!vsrSource && !!vsrSkip[vsrSource];
    if (retry) { delete vsrSkip[vsrSource]; saveVsrSkip(); }   // chosen again: give this kind of channel another go
    if (on === vsrWanted() && mode === vsrMode() && !retry && !(on && direct && video.videoHeight > 0 && video.videoHeight < 1000)) return;   // (chosen again on a channel playing without it: now)
    cfg.liveVsr = on; cfg.liveVsrMode = mode;
    api('/config', { liveVsr: on, liveVsrMode: mode }).catch((err) => toast(err.message));
    Diag.log('vsr.toggle', { on, mode });
    toast(on ? `RTX Video Super Resolution: ${VSR_NAMES[mode]}` : 'RTX Video Super Resolution off');
    paintVsr();
    if (!isOn()) return;
    // a channel playing directly at 1080 lines looks the same either way: no restart for that
    if (direct && direct.played && (!on || video.videoHeight >= 1000)) { vsrNow = on ? 'no' : ''; return paintVsr(); }
    if (on && direct && video.videoHeight > 0) { small.set(current.id, Date.now()); saveSmall(); }
    tune(true, current);
  }
  function buildVsrMenu() {
    const menu = $('#lpVsrMenu'), on = vsrWanted();
    if (vsrBroken()) {
      const again = h('button', { onclick: async (e) => {
        e.stopPropagation(); again.disabled = true; again.firstChild.textContent = 'Checking…';
        try { vsrInfo = await api('/vsr/recheck', {}); } catch { /* the reason stays */ }
        paintVsr(); buildVsrMenu();
        if (vsrAvailable()) { toast('RTX Video Super Resolution works again'); if (vsrWanted() && current) tune(true, current); }
      } }, h('span', {}, 'Check again'));
      menu.replaceChildren(h('div', { class: 'mh' }, 'RTX Video Super Resolution'),
        h('div', { class: 'subtle note' }, `Not working right now: ${vsrInfo.reason || vsrInfo.detail}`), again);
      return;
    }
    const item = (label, sel, fn, small) => h('button', { class: sel ? 'on' : '', onclick: (e) => { e.stopPropagation(); menu.hidden = true; fn(); } }, h('span', {}, label, small && h('small', { class: 'subtle' }, small)));
    menu.replaceChildren(h('div', { class: 'mh' }, 'RTX Video Super Resolution'),
      item('Off', !on, () => setVsr(false)),
      item('Streaming ultra', on && vsrMode() === 'streaming', () => setVsr(true, 'streaming'), 'Made for compressed streams: crisper text and edges'),
      item('Ultra', on && vsrMode() === 'ultra', () => setVsr(true, 'ultra'), 'Stays closer to the original picture'),
      h('div', { class: 'subtle note' }, 'Channels under 1080p are enlarged to 1080p by NVIDIA’s AI model on your graphics card. 1080p channels play as they are.'));
  }
  $('#lpVsr').onclick = (e) => openMenu('#lpVsrMenu', buildVsrMenu)(e);
  // ---- two providers: the server keeps the same channel (or game) ready on the other one, and switches to it (lib/livesession.js) ----
  let sid = '', sess = null, switchedAt = 0;
  /** What could stand in for the channel playing: a game's other feeds or the game card's other channels (best first), else the
   *  other copies of its network in the Lineup (which hold both providers' copies). */
  function altsOf(ch) {
    const list = gameList && gameList.some((c) => c.id === ch.id) ? gameList : ((lineupRows || []).find((r) => r.copies && r.copies.some((c) => c.id === ch.id)) || {}).copies || [];
    return list.map((c) => c.id).filter((id) => id !== ch.id).slice(0, 12);
  }
  const provLabel = (i) => ((data && data.providers) || []).find((p) => p.idx === i)?.label || '';
  const providerIdx = (id) => (Number(id) >= 1e9 ? 1 : 0);   // (provider 2's channel ids start at 1 000 000 000: lib/providers.js)
  const twoProviders = () => ((data && data.providers) || []).length > 1;
  let format = null, conv = null;   // { height, fps } of what's playing directly, once known; what the server says about a converted one
  let phase = '';                  // what the picture is doing: '' playing, 'spin' starting, 'wait' stopped for a moment, 'err' nothing
  /** The block beside the programme: how it plays and from whom (words first, a dot for a glance). Everything else about the stream is in its menu. */
  function health() {
    if (!current) return;
    const el = $('#lpSrc'), p = provLabel(conv && !direct ? conv.providerIdx || 0 : providerIdx(current.id)) || 'Your provider';
    const h0 = (direct && format && format.height) || video.videoHeight, fps = direct ? format && format.fps : conv && conv.fps ? Math.round(conv.capped ? 30 : conv.fps) : 0;
    const pic = h0 ? `${h0}p${fps ? ` at ${fps}` : ''}` : '';
    let kind = 'good', head, sub = pic ? `${p}, ${pic}` : p;
    if (phase === 'err') { kind = 'bad'; head = 'No picture'; sub = `${p}, not playing`; }
    else if (phase === 'out') { kind = 'bad'; head = 'No picture'; sub = `${p}, not answering`; }
    else if (phase === 'wait') { kind = 'warn'; head = 'Buffering'; }
    else if (phase === 'spin') { kind = 'warn'; head = 'Starting'; sub = p; }
    else if (direct) head = 'Playing directly';
    else {
      head = vsrActive() ? 'AI upscaling' : 'Converted';
      const st = conv && (conv.standby || (sess && sess.standby && sess.standby.state === 'ready' ? sess.standby.label : ''));
      if (!simple() && twoProviders()) head = st ? 'Backup ready' : sess && sess.standby ? 'Finding a backup' : sess && (sess.recording || []).length ? 'Recording, no backup' : 'No backup';
    }
    el.className = `lp-health ${kind}`;
    const head0 = el.querySelector('b'), sub0 = el.querySelector('span');
    if (head0 && head0.textContent === head && sub0.textContent === sub) return;
    el.replaceChildren(h('b', {}, h('i'), head), h('span', {}, sub));
  }
  const showSource = (info) => { conv = info; health(); };
  /** The other provider's copy of what's playing, to move to by hand (simple mode): the first in the server's order. */
  const otherCopy = () => (simple() && current ? copiesOf(fo.origin || current).find((c) => providerIdx(c.id) !== providerIdx(current.id)) : null);
  const standbyReady = () => (!simple() && conv && conv.standby) || (sess && sess.standby && sess.standby.state === 'ready' ? sess.standby.label : '');
  async function moveByHand() {
    if (standbyReady()) return switchSource('manual');
    if (!simple() || !otherCopy()) return toast(twoProviders() ? 'The other provider has no copy of this channel ready.' : 'There’s no other copy of this channel.');
    const mine = current, list = await ranked(copiesOf(fo.origin || current).filter((c) => providerIdx(c.id) !== providerIdx(mine.id)));
    if (current !== mine || !isOn()) return;
    if (!fo.origin) fo.origin = mine;
    Diag.log('live.moved', { from: `live:${mine.id}`, to: `live:${list[0].id}`, by: 'viewer' });
    fo.tried.delete(list[0].id);
    tune(true, list[0]);
  }
  function buildSrcMenu() {
    const menu = $('#lpSrcMenu'); if (!current) return;
    const item = (label, key, fn) => h('button', { onclick: (e) => { e.stopPropagation(); menu.hidden = true; fn(); } }, h('span', {}, label), key && h('kbd', {}, key));
    const to = standbyReady() || (otherCopy() ? provLabel(providerIdx(otherCopy().id)) : '');
    const differs = !!standbyReady() && sess && sess.standby && sess.standby.same === false;   // (the server compares the two sounds)
    const why = direct ? 'As the provider sends it, straight to this window.' : simple() ? `Converted on this computer: ${pathWhy}.` : 'Converted on this computer, with a copy of the channel kept ready where there is one (Full mode).';
    menu.replaceChildren(h('div', { class: 'note' }, why),
      item('Refresh the stream', 'R', refresh),
      to && item(`Switch to ${to}${differs ? ' (a different broadcast)' : ''}`, 'B', moveByHand),
      item('Live TV settings', '', () => { close(); location.hash = '#/settings/live'; }));
  }
  const menus = ['#lpSrcMenu', '#lpRecMenu', '#lpVsrMenu'];
  const openMenu = (sel, build) => (e) => { e.stopPropagation(); const m = $(sel), was = m.hidden; menus.forEach((x) => { $(x).hidden = true; }); if (was) { build(); m.hidden = false; } };
  document.addEventListener('click', () => menus.forEach((x) => { $(x).hidden = true; }));
  $('#lpSrc').onclick = openMenu('#lpSrcMenu', buildSrcMenu);
  async function pollSession() {
    if (!sid || direct || !isOn()) return;
    const mine = sid;
    const v = $('#liveVideo'), ahead = v && v.buffered.length ? Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime) : 0;
    try { const st = await api(`/live/session?sid=${mine}&ahead=${ahead.toFixed(1)}`); if (mine === sid) { sess = st; showSource({ provider: st.provider, providerIdx: st.providerIdx }); } } catch { /* next time */ }
  }
  setInterval(pollSession, 8000);
  // Audio delay for the channel playing ([ earlier, ] later, \ back to 0): remembered per channel (copies of a channel carry the
  // sound at different offsets), applied a moment after the last press by a seamless rejoin
  let delayNow = 0, delayTimer = null;
  function nudgeAudio(d) {
    if (!sid) return;
    // (\: the viewer's delay for this channel cleared: back to automatic, which keeps lip-sync across switches between copies)
    delayNow = d == null ? null : Math.max(-3000, Math.min(3000, ((sess && sess.audioDelay) ?? delayNow ?? 0) + d));
    if (sess && delayNow != null) sess.audioDelay = delayNow;
    toast(delayNow == null ? 'Sound timing back to automatic on this channel' : delayNow ? `Sound ${Math.abs(delayNow)} ms ${delayNow > 0 ? 'later' : 'earlier'} on this channel ([ ] to adjust, \\ for automatic)` : 'Sound in its original timing on this channel');
    clearTimeout(delayTimer);
    delayTimer = setTimeout(() => api('/live/audiodelay', { sid, ms: delayNow }).then((r) => { if (sess) sess.audioDelay = r.ms; Diag.log('live.audiodelay.set', { ms: delayNow }); }).catch((err) => toast(err.message)), 700);
  }
  async function switchSource(reason = 'manual') {
    if (!sid) return;
    try {
      const st = await api('/live/switch', { sid, reason });
      switchedAt = Date.now();
      if (reason === 'manual') toast(`Switching to ${st.provider}…`);
      Diag.log('live.switch.asked', { reason, to: st.provider });
    } catch (e) { if (reason === 'manual') toast(e.message); }
  }
  let srcInfo = { fps: 0, capped: false };   // what the server said about the channel playing (frame rate, and whether it was halved)
  let generation = 0, retryTimer;
  function stopFeed() {
    keepStill();
    generation++;
    clearTimeout(retryTimer); clearTimeout(delayTimer); clearTimeout(waitTimer);
    delayNow = 0;
    if (direct) {
      const d = direct; direct = null;
      clearTimeout(d.frozen); clearInterval(d.start); clearInterval(d.watch); clearTimeout(d.measure); video.removeEventListener('playing', d.onPlaying); video.removeEventListener('waiting', d.onWaiting); video.removeEventListener('ended', d.onEnded);
      try { d.hls.destroy(); } catch { /* gone */ }
      api('/live/direct/stop', { sid: d.sid }).catch(() => {});
    }
    sid = null; sess = null; conv = null;
    if (feed) { feed.stop(); feed = null; }
  }
  // what simple mode plays itself: HLS (unless set to the continuous stream), at the channel's own size and frame rate, without the
  // AI enlarging (those need the conversion)
  /** A channel is on: in the player, or in picture in picture (the player is hidden then, and everything that keeps a channel going
   *  used to stop with it: a stream that ended there stayed frozen until the player was opened again). */
  const isOn = () => !!current && (!$('#livePlayer').hidden || lpPip);
  const simple = () => cfg.livePlayback !== 'full';
  /** Why simple mode can't play this channel itself ('' when it can): said beside the channel, and logged. */
  function notDirect() {
    if (!simple()) return 'full playback';
    const off = directOff.get(current.id);
    if (off && off.until > Date.now()) return off.why;
    if (typeof Hls === 'undefined' || !Hls.isSupported()) return 'no HLS player here';
    if (cfg.liveFormat === 'ts') return 'continuous .ts format';
    if (liveMaxH < 1080) return `lowered to ${liveMaxH}p`;
    if (cfg.liveFps === '30') return '30 fps setting';
    if (vsrWanted() && isSmall(current.id)) return 'AI upscaling';
    return '';
  }
  let waitTimer = null, pathWhy = '';
  // channels that can't be started from the first bytes of a piece (see the error handler in startDirect)
  // (for two weeks: then tried afresh, as a whole piece first makes each start a second or two slower)
  const whole = (() => { try { return new Map((JSON.parse(localStorage.getItem('ss.live.whole')) || []).filter(([, at]) => Date.now() - at < 14 * 86400000)); } catch { return new Map(); } })();
  const saveWhole = () => { while (whole.size > 300) whole.delete(whole.keys().next().value); try { localStorage.setItem('ss.live.whole', JSON.stringify([...whole])); } catch { /* fine */ } };
  /** Play the channel with the window's HLS player (simple mode). */
  function startDirect() {
    const mine = current, gen = generation, key = `live:${mine.id}`, t0 = performance.now(), quickStart = !whole.has(mine.id);
    sid = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); sess = null;
    // A download that broke off part-way (no status at all) is asked for again like a server error is: hls.js only does that by itself
    // while the computer says it's offline, and gave the whole channel up over one cut segment.
    const shouldRetry = (policy, count, isTimeout, res, retry) => retry || (!!policy && count < policy.maxNumRetry && (!res || !res.code));
    const hls = new Hls({
      // how far behind live it plays: two or three of the provider's segments (Settings > Live delay), and up to a minute ready ahead
      liveSyncDurationCount: cfg.liveDelay === 'low' ? 2 : 3, maxBufferLength: cfg.liveDelay === 'stable' ? 60 : 30, maxMaxBufferLength: 120,
      backBufferLength: 30, enableWorker: true, lowLatencyMode: false, startFragPrefetch: true, autoStartLoad: false,
      // The first piece is played as it arrives: these providers cut the broadcast into 10-12 s pieces of about 8 MB, and waiting for a
      // whole one was half of every channel change. (hls.js calls this experimental: only the first piece, see below)
      progressive: quickStart,
      // a refusal (4xx) isn't retried (it waits for a free connection below); a provider slow to answer is, with growing pauses
      playlistLoadPolicy: { default: { maxTimeToFirstByteMs: 10000, maxLoadTimeMs: 20000, timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000, shouldRetry } } },
      fragLoadPolicy: { default: { maxTimeToFirstByteMs: 10000, maxLoadTimeMs: 60000, timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 8, retryDelayMs: 1000, maxRetryDelayMs: 8000, shouldRetry } } },
    });
    direct = { hls, sid, mine, media: 0, failed: false };
    const d = direct;
    health();
    // Start at the beginning of a piece, two or three back from live. (By itself hls.js aims for a moment in the middle of one, and most
    // of that piece has to arrive before the picture can.)
    hls.on(Hls.Events.MANIFEST_PARSED, (e, m) => {
      const det = m.levels && m.levels[0] && m.levels[0].details, frags = det && det.live ? det.fragments : [];
      const at = frags.length ? frags[Math.max(0, frags.length - (cfg.liveDelay === 'low' ? 2 : 3))].start : -1;
      hls.startLoad(at);
    });
    // ... and as soon as a second of it is there, not once it has all arrived
    const early = () => {
      if (direct !== d || generation !== gen) return;
      const b = video.buffered;
      if (!b.length || b.end(0) - b.start(0) < 1) return;
      hls.off(Hls.Events.BUFFER_APPENDED, early);
      if (video.currentTime < b.start(0)) video.currentTime = b.start(0) + 0.01;
      video.play().catch(() => {});
    };
    hls.on(Hls.Events.BUFFER_APPENDED, early);
    hls.on(Hls.Events.MANIFEST_PARSED, (e, m) => {
      const lv = (m.levels || []).map((l) => `${l.height || '?'}p ${Math.round((l.bitrate || 0) / 1000)} kbit/s ${l.videoCodec || ''}/${l.audioCodec || ''}`);
      Diag.log('live.direct.manifest', { key, levels: lv.slice(0, 4), ms: Math.round(performance.now() - t0) });
    });
    let firstFrag = true;
    // the rest whole, by hls.js's usual way
    hls.once(Hls.Events.FRAG_LOADED, () => { hls.config.progressive = false; hls.config.loader = Hls.DefaultConfig.loader; });
    hls.on(Hls.Events.FRAG_BUFFERED, (e, f) => {
      if (!firstFrag) return;
      firstFrag = false;
      const l = hls.levels && hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : 0];
      Diag.log('live.firstbyte', { key, ms: Math.round(performance.now() - t0), mode: 'direct', via: 'hls', height: l ? l.height : null, video: l ? l.videoCodec : '', audio: l ? l.audioCodec : '',
        kbps: l && l.bitrate ? Math.round(l.bitrate / 1000) : null, segS: f && f.frag ? Math.round(f.frag.duration) : null });
    });
    hls.on(Hls.Events.ERROR, (e, x) => {
      if (direct !== d || generation !== gen) return;
      Diag.log('live.direct.error', { key, kind: x.type, details: x.details, fatal: !!x.fatal, code: x.response && x.response.code ? x.response.code : undefined,
        error: x.error && x.type === Hls.ErrorTypes.MEDIA_ERROR ? `${x.error.name}: ${x.error.message}`.slice(0, 140) : undefined, track: x.sourceBufferName, mime: x.mimeType, quick: !d.played && quickStart });
      if (!x.fatal) return;
      // A channel whose pieces don't begin with a whole picture can't be played as its first piece arrives: only the sound is set up by
      // then, and the picture is refused when it comes. Started again at once with whole pieces (and remembered), before anything else is
      // blamed: one such failure sent a channel to the conversion for six hours.
      if (x.type === Hls.ErrorTypes.MEDIA_ERROR && !d.played && quickStart) {
        whole.set(mine.id, Date.now()); saveWhole();
        Diag.log('live.direct.whole', { key, details: x.details });
        return tune(true, mine);
      }
      const codec = /Codec|codec/.test(x.details || '') || x.details === 'manifestIncompatibleCodecsError';
      // (two in a minute, not two ever: three hiccups over a whole game sent the channel to the conversion for good)
      if (Date.now() - (d.mediaAt || 0) > 60000) d.media = 0;
      d.mediaAt = Date.now();
      if (x.type === Hls.ErrorTypes.MEDIA_ERROR && !codec && d.media < 2) {
        // (the usual cure for a decoding hiccup: once as it is, then with the sound's format swapped)
        if (d.media++ === 1) hls.swapAudioCodec();
        hls.recoverMediaError();
        return;
      }
      if (codec || x.type === Hls.ErrorTypes.MEDIA_ERROR) return toConversion('this window can’t decode it', codec ? 6 * 3600000 : 30 * 60000, x.details);
      directFailed(x);
    });
    hls.loadSource(`/api/live/direct/ch/${mine.id}.m3u8?sid=${sid}`);
    hls.attachMedia(video);
    hls.once(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    // frozen: playing stopped and nothing is left to play for 20 s (a provider quiet that long rarely comes back soon; shorter
    // silences, 19-25 s on the worst night, mostly did): the next copy, at most once every 3 minutes for this reason
    // while the picture has stopped: every 3 s, is the provider answering at all (the server sees each failed request; the player
    // retries them without a word)? Unreachable after 6 s, or simply nothing for 20 s: the next copy
    const arm = () => {
      clearTimeout(d.frozen);
      d.frozen = setTimeout(async () => {
        if (direct !== d || generation !== gen || !d.waitingSince) return;
        if (video.paused) return arm();   // (paused by the viewer: nothing to rescue)
        const ahead = video.buffered.length ? video.buffered.end(video.buffered.length - 1) - video.currentTime : 0;
        const waited = Date.now() - d.waitingSince;
        if (!d.played || ahead > 1) return arm();
        let dead = false;
        if (waited >= DEAD_MS) { const st = await api(`/live/direct/state?sid=${d.sid}`).catch(() => null); dead = !!st && st.failStreak >= 2; }
        if (direct !== d || generation !== gen || !d.waitingSince) return;
        const frozen = waited >= FROZEN_MS && Date.now() - fo.softAt >= SOFT_GAP_MS;
        if ((dead || frozen) && await moveToBackup(mine, dead ? 'stopped' : 'frozen', Math.round((Date.now() - d.playedAt) / 1000))) return;
        arm();
      }, 3000);
    };
    // Before the first picture: a provider that fails twice in a row, or sends nothing for 9 s (6 when not even the
    // playlist came; starts take 3.4 s in the middle, 5.5 at the slow end), and another copy to try: that one now. (It used to be 35 s, and the player's own retries before that.)
    d.start = setInterval(async () => {
      if (direct !== d || generation !== gen || d.played) return clearInterval(d.start);
      if (d.asking || fo.moving || !copiesOf(fo.origin || mine).length) return;
      const waited = performance.now() - t0;
      d.asking = true;
      const st = await api(`/live/direct/state?sid=${d.sid}`).catch(() => null);
      d.asking = false;
      if (direct !== d || generation !== gen || d.played || !st) return;
      if (st.failStreak >= 2 && !st.refused) { clearInterval(d.start); if (!(await moveToBackup(mine, 'failed'))) d.start = 0; }
      else if (waited > (st.answered ? 9000 : 6000) && !d.slowTried) { d.slowTried = true; await moveToBackup(mine, 'failed', 0, true); }
    }, 1500);
    // While it plays: the provider failing request after request, and only a few seconds left to show: the next copy now, not once the
    // picture has stopped and been stopped for 6 s (the server knows: the player here retries without a word).
    d.watch = setInterval(async () => {
      if (direct !== d || generation !== gen) return clearInterval(d.watch);
      if (!d.played || d.asking || fo.moving || video.paused || !video.buffered.length) return;
      if (video.buffered.end(video.buffered.length - 1) - video.currentTime > 4 || !copiesOf(fo.origin || mine).length) return;
      d.asking = true;
      const st = await api(`/live/direct/state?sid=${d.sid}`).catch(() => null);
      d.asking = false;
      if (direct !== d || generation !== gen || !st || st.failStreak < 2 || st.sinceOkMs < DEAD_MS) return;
      await moveToBackup(mine, st.refused ? 'refused' : 'stopped', Math.round((Date.now() - d.playedAt) / 1000), !!st.refused);
    }, 1000);
    d.onPlaying = () => {
      const first = !d.played;
      if (first) d.playedAt = Date.now();
      d.played = true; d.waitingSince = 0; clearTimeout(d.frozen); fo.ended = false;
      // Fewer than 1080 lines: remembered, so with the AI on it starts in the conversion next time (not a size the card has shown it
      // can't keep up with). It isn't restarted into it now: the picture arriving, going, and coming back 4 s later was the first thing
      // seen on such a channel. (Mostly the size is known before tuning: bestCopy.)
      const h = video.videoHeight;
      if (first && vsrWanted() && h >= 1000) { vsrNow = 'no'; paintVsr(); }
      if (first && h > 0 && h < 1000 && !Object.keys(vsrSkip).some((k) => k.startsWith(`${h}p`) || k.startsWith(`${h}i`))) { small.set(mine.id, Date.now()); saveSmall(); }
      if (first) measureSoon(d, mine);
    };
    // The provider finished the playlist: the broadcast is over, or the provider closed this feed. The last picture used to stay up for
    // good, with nothing said. Asked for once more (some finish one by mistake and carry on), then the next copy, then it says so.
    d.onEnded = () => {
      if (direct !== d || generation !== gen) return;
      const playedS = d.playedAt ? Math.round((Date.now() - d.playedAt) / 1000) : 0, again = Date.now() - fo.endedAt > 60000;
      Diag.log('live.direct.ended', { key, playedS, again });
      fo.ended = true;
      if (again) { fo.endedAt = Date.now(); return tune(true, mine); }
      status('spin', 'Reconnecting…');
      moveToBackup(mine, 'stopped', playedS).then((ok) => { if (!ok && current === mine) { stopFeed(); status('err', ENDED, () => tune(false, mine)); } });
    };
    d.onWaiting = () => { if (!d.waitingSince) { d.waitingSince = Date.now(); arm(); } };
    video.addEventListener('playing', d.onPlaying);
    video.addEventListener('waiting', d.onWaiting);
    video.addEventListener('ended', d.onEnded);
  }
  const ENDED = 'This broadcast has ended.';
  /** What the channel really sends (size, frame rate), once it has played for a few seconds: said beside it, and told to the server,
   *  which ranks the copies by it (nothing else can measure an account that allows one connection). */
  function measureSoon(d, mine) {
    const q0 = video.getVideoPlaybackQuality(), t0 = video.currentTime;
    d.measure = setTimeout(() => {
      if (direct !== d || current !== mine) return;
      const span = video.currentTime - t0, got = video.getVideoPlaybackQuality().totalVideoFrames - q0.totalVideoFrames;
      if (span < 4 || video.playbackRate !== 1) return;
      const fps = [24, 25, 30, 50, 60].reduce((a, b) => (Math.abs(b - got / span) < Math.abs(a - got / span) ? b : a));
      format = { height: video.videoHeight, fps }; health();
      api('/live/direct/seen', { id: mine.id, height: video.videoHeight, fps: got / span }).catch(() => {});
    }, 8000);
  }
  /** The copies of a channel as they stand right now, best first (by what each sends, and by how each provider has been doing lately:
   *  lib/livedirect.js rank()), each with its known format. The order they came in if the server doesn't say within 0.6 s. */
  async function ranked(copies) {
    const r = await Promise.race([api(`/live/rank?ids=${copies.slice(0, 24).map((c) => c.id).join(',')}`).catch(() => null), new Promise((ok) => setTimeout(() => ok(null), 600))]);
    if (!r || !r.copies || !r.copies.length) return copies;
    for (const c of r.copies) {   // (known sizes decide whether the AI has anything to do before the channel starts, not after)
      if (c.height >= 1000) small.delete(c.id); else if (c.height) small.set(c.id, Date.now());
    }
    const at = new Map(r.copies.map((c, i) => [c.id, i]));
    if (copies.length > 1) Diag.log('live.rank', { first: r.copies[0].id, was: copies[0].id, provider: r.copies[0].provider + 1, scores: r.copies.slice(0, 6).map((c) => `${c.provider + 1}:${c.score}`).join(' ') });
    return [...copies].sort((a, b) => (at.get(a.id) ?? 99) - (at.get(b.id) ?? 99));
  }
  /** The other copies of what the viewer chose (best first), as channels: a game's feeds, or the network's copies in the Lineup. */
  function copiesOf(ch) {
    const list = gameList && gameList.some((c) => c.id === ch.id) ? gameList : ((lineupRows || []).find((r) => r.copies && r.copies.some((c) => c.id === ch.id)) || {}).copies || [];
    return list.filter((c) => c.id !== ch.id);
  }
  /** Move to the next copy after the one playing died. true: moving (the caller says nothing more). */
  async function moveToBackup(mine, why, playedS = 0, other = false) {
    if (!simple() || !mine || current !== mine || !isOn() || fo.moving) return false;
    // (one rescue at a time: the frozen check and the player's own error can both see the same dead stream)
    fo.moving = true;
    try { return await moveNow(mine, why, playedS, other); } finally { fo.moving = false; }
  }
  /** @param other  only a copy on the other provider will do (this one is refusing) */
  async function moveNow(mine, why, playedS, other) {
    const now = Date.now();
    if (!fo.origin) fo.origin = mine;
    fo.tried.set(mine.id, now);
    if (gameList) gameTried.add(mine.id);   // (and a game's own fall-through doesn't come back to it either)
    fo.moves = fo.moves.filter((t) => now - t < 10 * 60000);
    const passed = (id) => now - (fo.tried.get(id) || 0) < TRIED_MS;
    const others = [fo.origin, ...copiesOf(fo.origin), ...copiesOf(mine)].filter((c, i, a) => c.id !== mine.id && !passed(c.id) && a.findIndex((x) => x.id === c.id) === i
      && (!other || providerIdx(c.id) !== providerIdx(mine.id)));
    if (!others.length || fo.moves.length >= 4) { if (fo.none !== mine.id) { fo.none = mine.id; Diag.log('live.failover', { from: `live:${mine.id}`, why, to: null, reason: others.length ? 'moved 4 times in 10 minutes' : 'no other copy to try' }); } return false; }
    const r = await api('/live/direct/backup', { id: mine.id, origin: fo.origin.id, alts: others.map((c) => c.id), other, why }).catch(() => null);
    if (current !== mine || !isOn() || !r || r.id == null) return false;
    const next = others.find((c) => c.id === r.id);
    if (!next) return false;
    fo.moves.push(now);
    if (why === 'frozen') fo.softAt = Date.now();
    const what = { frozen: 'froze', stopped: 'stopped sending', refused: 'refused the stream', failed: 'stopped' }[why] || 'stopped';
    const fromP = provLabel(providerIdx(mine.id)), toP = provLabel(providerIdx(next.id));
    Diag.log('live.failover', { from: `live:${mine.id}`, to: `live:${next.id}`, why, playedS, otherProvider: providerIdx(mine.id) !== providerIdx(next.id) });
    tune(true, next);
    // (said only when a picture was lost: a copy that never started is nobody's business)
    if (playedS || why === 'frozen') {
      const cross = fromP && toP && fromP !== toP, same = disp(mine) === disp(next);
      moved(`${cross ? fromP : disp(mine)} ${what}.`, `Now on ${cross ? toP : same ? 'another copy of it' : disp(next)}.`, `Go back${cross ? ` to ${fromP}` : ''}`, () => { fo.tried.delete(mine.id); Diag.log('live.moved', { from: `live:${next.id}`, to: `live:${mine.id}`, by: 'viewer' }); tune(true, mine); });
    }
    return true;
  }
  /** Simple mode can't play this channel here: the conversion plays it instead (alone: no backup copy in simple mode). */
  function toConversion(why, ms = 15 * 60000, detail = '') {
    if (!current) return;
    directOff.set(current.id, { until: Date.now() + ms, why });
    Diag.log('live.direct.fallback', { key: `live:${current.id}`, why: String(why).slice(0, 120), detail: String(detail).slice(0, 80) || undefined, min: Math.round(ms / 60000) });
    tune(true, current);
  }
  /** The provider wouldn't give the stream (or stopped): why, from the server; a full account waits for a free connection, as the
   *  phone does, and starts the moment there is one (it counts a connection just closed for up to a minute). */
  async function directFailed(x) {
    if (fo.moving) return;   // (already moving to another copy)
    const mine = current, gen = generation;
    const code = x.response && x.response.code;
    // no HLS for this channel (a 404 for its playlist, or something else sent instead): its continuous stream, through the conversion
    if (code === 415 || code === 404) {
      if (direct && direct.played) { const d = direct; stopFeed(); if (await moveToBackup(mine, 'stopped', Math.round((Date.now() - d.playedAt) / 1000))) return; return giveUp('The provider dropped this channel.'); }
      // (a dead copy, mostly: the next one. Two in a row and it's the provider that has no HLS)
      if ((fo.missing = (fo.missing || 0) + 1) <= 2 && await moveToBackup(mine, 'failed')) return;
      if (current !== mine) return;
      return toConversion('no HLS from the provider', 15 * 60000, String(code));
    }
    const played = !!(direct && direct.played), playedS = played ? Math.round((Date.now() - direct.playedAt) / 1000) : 0;
    stopFeed(); const myGen = generation;
    const r = await api(`/live/direct/why?id=${mine.id}`).catch(() => null);
    if (generation !== myGen || current !== mine) return;
    Diag.log('live.direct.why', { key: `live:${mine.id}`, kind: r && r.kind, code, active: r && r.active, max: r && r.max });
    if (r && r.kind === 'refused') {
      // (a provider that refuses with connections to spare, or never frees one: three waits, then it says so)
      const w = directWaits.get(mine.id) || { n: 0, since: Date.now() };
      directWaits.set(mine.id, w);
      // Another device took the connection while this played, or it was refused again after a wait: the other provider's copy has a
      // connection of its own. (The first refusal is mostly this app's own last channel, which clears in seconds.)
      if ((played || w.n) && await moveToBackup(mine, 'refused', playedS, true)) return;
      if (current !== mine) return;
      if (w.n++ < 3 && Date.now() - w.since < 120000) return waitForConnection(mine, r, Date.now(), copiesOf(fo.origin || mine).some((c) => providerIdx(c.id) !== providerIdx(mine.id)));
    }
    // the player's own retries are used up: straight to the next copy (trying this one again took 10-20 s more with the same answer)
    if (r && r.kind !== 'refused' && await moveToBackup(mine, !played || r.kind === 'placeholder' ? 'failed' : 'stopped', playedS)) return;
    giveUp((r && r.reason) || 'The provider stopped sending this channel.');
  }
  /** @param elsewhere  the other provider has a copy: after 8 s it plays that instead of waiting on */
  function waitForConnection(mine, r, since, elsewhere = false) {
    const waited = Math.round((Date.now() - since) / 1000);
    if (elsewhere && waited >= 8) { moveToBackup(mine, 'refused', 0, true).then((ok) => { if (!ok && current === mine && isOn()) waitForConnection(mine, r, since); }); return; }
    if (Date.now() - since > 90000) { Diag.log('live.direct.wait', { key: `live:${mine.id}`, freed: false, waitedS: waited }); return giveUp(r.reason); }
    status('card', `${provName(mine)} counts ${r.max ? `${r.active} of its ${r.max} connection${r.max === 1 ? '' : 's'}` : 'all its connections'} as in use: another device, StreamSnap on your phone, or the last channel, which it keeps counting for up to a minute. ${disp(station)} starts as soon as one is free.`,
      { id: `conn:${mine.id}`, title: 'Waiting for a free connection', since });
    const myGen = generation;
    waitTimer = setTimeout(async () => {
      if (generation !== myGen || current !== mine || !isOn()) return;
      const n = await api(`/live/direct/why?id=${mine.id}`).catch(() => null);
      if (generation !== myGen || current !== mine) return;
      if (n && n.max > 0 && n.active != null && n.active < n.max) { Diag.log('live.direct.wait', { key: `live:${mine.id}`, freed: true, waitedS: Math.round((Date.now() - since) / 1000) }); return tune(true, mine); }
      waitForConnection(mine, n && n.kind === 'refused' ? n : r, since, elsewhere);
    }, 3000);
    watchdog(120000);
  }
  /** Neither the provider nor any copy could be reached: the internet, or the provider, is down. It used to end on an error after 45 s
   *  and stay there, though the line was back seconds later. Now it asks every few seconds whether the provider answers (a call that
   *  takes no connection) and starts the channel the viewer chose again when it does, for up to 15 minutes. */
  function waitForNetwork(msg, retry) {
    const to = fo.origin || current, mine = current;
    if (!outage) { outage = { since: Date.now(), n: 0 }; Diag.log('live.outage', { key: `live:${to.id}` }); }
    const secs = Math.round((Date.now() - outage.since) / 1000);
    if (secs > 15 * 60) { Diag.log('live.outage.end', { key: `live:${to.id}`, secs, back: false }); outage = null; return status('err', msg, retry); }
    clearTimeout(startTimer);
    // (one copy on each provider that has this channel: whichever answers first plays it)
    const gen = generation, sides = [to, ...copiesOf(to)].filter((c, i, a) => a.findIndex((x) => providerIdx(x.id) === providerIdx(c.id)) === i);
    const check = async () => {
      const on = () => generation === gen && current === mine && isOn();
      if (!on()) return;
      const up = await Promise.all(sides.map((c) => api(`/live/direct/reachable?id=${c.id}`).then((r) => !!r.reachable, () => false)));
      if (!on()) return;
      const back = sides[up.indexOf(true)];
      if (!back) return waitForNetwork(msg, retry);
      outage.n++;   // (it answers, but the stream may still not come: each try after that waits longer)
      Diag.log('live.outage.back', { key: `live:${back.id}`, secs, attempt: outage.n });
      autoTunes.length = 0; autoRetries = 0; retryFor = null; gameTried = new Set();
      tune(false, back);
    };
    status('card', `${disp(station)} starts again by itself as soon as ${sides.length > 1 ? 'one' : 'it'} does. StreamSnap checks every few seconds, and that takes no connection.`,
      { id: 'outage', kind: 'out', title: navigator.onLine === false ? 'This computer is offline' : sides.length > 1 ? 'Neither provider is answering' : `${provName(to)} isn’t answering`, since: outage.since,
        go: ['Try now', () => { clearTimeout(waitTimer); check(); }] });
    waitTimer = setTimeout(check, Math.min(30000, 3000 * (outage.n + 1)));
  }
  /** Start the current channel: through the buffered feed, or (if this browser can't) by handing the video element the URL. */
  function startFeed() {
    stopFeed();
    vsrNow = ''; vsrSource = '';
    if (!vsrInfo || !vsrInfo.checked) refreshVsrInfo();
    paintVsr();
    const why = notDirect();
    Diag.log('live.path', { key: `live:${current.id}`, path: why ? 'converted' : 'direct', why: why || undefined, ai: vsrWanted() ? vsrMode() : 'off', fps: cfg.liveFps, fpsCut: !!cfg.liveFpsCut });
    if (!why) return startDirect();
    pathWhy = why;
    if (mseOff || !window.MediaSource || typeof LiveFeed === 'undefined') { video.src = streamUrl(); return; }
    const mine = current;
    srcInfo = { fps: 0, capped: false };
    sid = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); sess = null;   // a new tune: a new session at the server
    let playedAt = 0;
    const alts = simple() ? [] : altsOf(current);   // (simple mode: no copy kept ready, nothing to switch to)
    health();
    feed = LiveFeed(video, {
      cushion: cushion(),
      url: (x = {}) => streamUrl() + `&mse=1&sid=${sid}` + (alts.length ? `&alts=${alts.join(',')}` : '') + (x.ahead ? `&ahead=${x.ahead.toFixed(1)}` : ''),
      alone: () => !alts.length && !copiesOf(fo.origin || mine).length,
      onPlay: () => { playedAt = playedAt || Date.now(); },
      onReconnect: (n) => { watch.reset(false); Diag.log('live.reconnected', { key: `live:${mine.id}`, attempt: n }); },
      onInfo: (i) => {
        if (current !== mine) return;
        if (i.switched || i.channel !== (sess && sess.channel)) { sess = null; setTimeout(pollSession, 1500); }   // what stood by has changed
        srcInfo = i; showSource(i);
        // "off": the server stopped it for the rest of this tune, the graphics card having fallen far behind (the picture comes first)
        if (i.vsr === 'off' && vsrNow !== 'off') toast('RTX Video Super Resolution paused for this channel: the graphics card fell behind. Tune in again to retry it.');
        vsrNow = i.vsr || ''; vsrSource = i.source || ''; paintVsr();
        if (vsrNow === 'no' && small.delete(mine.id)) saveSmall();   // (1080 lines after all: played directly next time)
        if (i.switched) {
          const why = { silent: 'stopped sending', ended: 'dropped the channel', failed: 'dropped the channel', stalls: 'kept stalling', better: 'has a better picture', placeholder: 'was only showing a placeholder', slow: 'was falling behind', rescue: 'stopped on both providers' }[i.switched];
          if (i.switched === 'manual') toast(`Now on ${i.provider}`);
          else moved(i.switched === 'recording' ? 'The other provider’s connection is recording.' : i.switched === 'better' ? 'The other provider has a better picture.' : `The other stream ${why || 'stopped'}.`, `Now on ${i.provider}.`);
        }
      },
      // ran dry: if the other provider is ready, move to it rather than wait for this one (once in a while, not back and forth)
      // the order when a stream falters (see msefeed.js for the steps before these): low with the provider quiet -> the other
      // provider's copy, if it's ready (no stall at all); ran dry -> the same; otherwise hold and refill, then reconnect (server);
      // a restart of the channel only for stalls that keep coming with no copy to move to (onBehind below)
      // (`slow`: still arriving, but slower than it plays. Moved only if it's the provider that is slow, as the server measures it: with
      // this computer behind, the other copy would come in no faster)
      onLow: async ({ slow } = {}) => {
        if (slow) await pollSession();
        const behind = (sess && sess.lag) || 0, ready = !!(sess && sess.standby && sess.standby.state === 'ready');
        if (slow) Diag.log('live.trickle', { key: `live:${mine.id}`, lag: behind, standby: ready });
        if (current !== mine || !ready || Date.now() - switchedAt <= 30000 || (slow && behind < 3)) return;
        Diag.log('live.ladder', { step: slow ? 'backup-slow' : 'backup-early' }); switchSource('stalls');
      },
      onDry: () => { if (current === mine && sess && sess.standby && sess.standby.state === 'ready' && Date.now() - switchedAt > 30000) { Diag.log('live.ladder', { step: 'backup-dry' }); switchSource('stalls'); } },
      onFatal: (err) => {
        if (current !== mine || !isOn()) return;
        feed = null;
        if (err.mse) { mseOff = true; Diag.log('live.mse.fallback', { error: String(err.message || err).slice(0, 120) }); video.src = streamUrl(); video.play().catch(() => {}); return; }
        if (err.body && err.body.retry) { toast(err.message); return tune(true, current); }   // the server asks for another try
        // it had been playing: the next copy at once in simple mode too (it tried this one again first, for 45 s once)
        if (simple() && playedAt) { const s = Math.round((Date.now() - playedAt) / 1000); moveToBackup(mine, 'stopped', s).then((ok) => { if (!ok && current === mine) giveUp(err.message); }); return; }
        giveUp(err.message || 'Couldn’t play this channel.');
      },
    });
  }

  /** A lineup row plays its best copy; the others stand behind it in case that one is dead. */
  function expand(row) {
    gameList = row.copies.map((c, i) => ({ ...c, num: row.num, logo: c.logo || row.logo, name: row.name }));
    gameTried = new Set();
    return gameList[0];
  }
  function play(ch, list) {
    if (!gameList || !gameList.some((c) => c.id === ch.id)) gameList = null;   // picked from the channel list: no game to fall back within
    if (!(window.APPINFO || {}).players?.ffmpeg) return toast('Live TV needs ffmpeg installed (sudo dnf install ffmpeg, or apt install ffmpeg).');
    playlist = list.length ? list : [ch];
    idx = Math.max(0, playlist.findIndex((c) => c.id === ch.id));
    gFilter = state.q.trim() || state.sel.type === 'games' ? { type: every || !lineupCount() ? 'all' : 'lineup' } : { ...state.sel }; // the guide starts from the list you came from
    if (lpPip) { lpPip = false; document.exitPictureInPicture().catch(() => {}); }
    store('ss.live.last', ch.id);   // (the guide opens on it next time)
    $('#livePlayer').hidden = false; document.body.style.overflow = 'hidden';
    tune();
  }

  // ---------- what's in the middle of the picture ----------
  // The last picture of the channel stays while its stream is started again or another copy takes over: a second of a still picture
  // reads as a hitch, a second of black as a fault.
  let stillOf = null, shownOf = null;   // the station in that picture; the one in the video
  function keepStill() {
    if (!shownOf || !video.videoWidth || video.readyState < 2) return;
    try {
      const c = $('#lpStill'), k = Math.min(1, 1280 / video.videoWidth);
      c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height); stillOf = shownOf;
    } catch { stillOf = null; }
  }
  const provName = (ch) => (twoProviders() ? provLabel(providerIdx(ch.id)) : '') || 'Your provider';
  const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  let cardId = '', cardTick = null;
  /** kind: null (playing), 'tune' (a channel starting: what it is), 'spin' (a word under a spinner), 'card' (something to wait for, with
   *  what's being done about it) or 'err'. `x`: for a card { id, title, kind, since, go: [label, fn] }, for an error what Try again does. */
  function status(kind, msg, x) {
    const el = $('#lpStatus'), root = $('#livePlayer');
    phase = !kind ? '' : kind === 'err' ? 'err' : kind === 'card' ? (x.kind || 'wait') : kind === 'wait' ? 'wait' : 'spin';
    if (kind === 'err' && lpPip) toast(`${disp(station || current)}: ${msg}`);   // (the player with the message in it is hidden then)
    root.classList.toggle('still', !!kind && stillOf === station); root.classList.toggle('dim', kind === 'card' || kind === 'err');
    health();
    if (kind !== 'card' || cardId !== x.id) { clearInterval(cardTick); cardId = ''; }
    if (!kind) { el.hidden = true; el.replaceChildren(); return; }
    if (kind === 'card' && cardId === x.id && !el.hidden) { el.querySelector('p').textContent = msg; el.querySelector('h2').textContent = x.title; el._go = x.go && x.go[1]; return; }   // (the same wait: its buttons stay under the pointer)
    el.hidden = false; el.className = kind === 'err' || kind === 'card' ? 'err2' : kind;
    root.classList.remove('idle'); // never hide the controls while something is wrong or loading
    const other = h('button', { class: 'btn big ghost', onclick: () => openGuide() }, 'Other channels');
    if (kind === 'card') {
      cardId = x.id; el._go = x.go && x.go[1];
      const timer = h('span', { class: 'timer', 'aria-hidden': 'true' }); const tick = () => { timer.textContent = mmss(Date.now() - x.since); }; tick(); cardTick = setInterval(tick, 1000);
      el.replaceChildren(h('div', { class: 'lp-card' }, h('h2', {}, x.title), h('p', {}, msg), h('div', { class: 'btns' }, x.go && h('button', { class: 'btn big', onclick: () => el._go && el._go() }, x.go[0]), other, timer)));
    } else if (kind === 'err') {
      const over = msg === ENDED;
      el.replaceChildren(h('div', { class: 'lp-card' }, h('h2', {}, over ? msg : `${disp(station || current)} isn’t playing`), !over && h('p', {}, msg), h('div', { class: 'btns' },
        x && h('button', { class: 'btn big', onclick: () => x() }, 'Try again'), playlist.length > 1 && h('button', { class: 'btn big ghost', onclick: () => zap(1, 'error screen') }, 'Next channel'), other)));
    } else if (kind === 'tune' && stillOf !== station) {
      const now = nowOf((epg.get(station.id) || {}).list), game = now && SportsView.gameFor(`${now.title} ${now.desc || ''}`, now.start, now.end);
      el.replaceChildren(h('div', { class: 'lp-tune' }, picture({ num: rowOf(station) || !gameList ? station.num : '', name: disp(station), game }), h('b', {}, now ? now.title : ''), h('i', { class: 'lp-load' })));
    } else el.replaceChildren(h('div', { class: 'lp-spin' }, h('div', { class: 'spinner' }), h('div', { class: 'lp-msg' }, kind === 'tune' ? 'Starting…' : msg)));
  }
  /** At the top, for ten seconds: the stream moved, from what to what, and the way back. */
  function moved(was, now, backLabel, back) {
    const el = $('#lpMoved'); clearTimeout(moved.t);
    el.replaceChildren(h('span', {}, h('b', {}, was), ` ${now}`), back && h('button', { class: 'btn ghost', onclick: () => { el.hidden = true; back(); } }, backLabel));
    el.hidden = false; moved.t = setTimeout(() => { el.hidden = true; }, 10000);
  }

  /** @param keep  true when restarting the same channel automatically, so the health counters carry over */
  // A channel that doesn't start is tried again twice by itself (providers refuse or stay silent for a moment while a previous
  // connection is still counted against the plan) before the error shows. Picking a channel, or Try again, starts the count afresh.
  let autoRetries = 0, retryFor = null, gameList = null, gameTried = new Set();
  // Automatic re-tunes (retries, moving to a game's next feed): at most 3 in 30 s at once, then a growing pause, and none after 6
  // in 2 minutes. In the Dec 13 report the app started a live stream 20 times in a minute, each dying after a second, until it crashed.
  const autoTunes = [];
  function autoTune(why, fn, delay = 0) {
    const now = Date.now();
    while (autoTunes.length && now - autoTunes[0] > 120000) autoTunes.shift();
    if (autoTunes.length >= 6) { Diag.log('live.storm', { why, tunes: autoTunes.length, stopped: true }); return false; }
    const recent = autoTunes.filter((t) => now - t < 30000).length;
    const wait = Math.max(delay, recent >= 3 ? Math.min(20000, 5000 * 2 ** (recent - 3)) : 0);
    if (recent >= 3) { Diag.log('live.storm', { why, tunes: autoTunes.length, waitMs: wait }); status('spin', 'Reconnecting…'); }
    autoTunes.push(now + wait);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(fn, wait);
    return true;
  }
  /** The Lineup network a channel is a copy of. */
  const rowOf = (ch) => (ch && ch.copies ? ch : lineupRows.find((r) => r.copies && r.copies.some((c) => c.id === ch.id)) || null);
  // What the viewer picked (a network, or a channel): its name, number, listings and star, whichever copy of it is playing
  let station = null;
  let surfed = 0;
  function tune(keep, ch) {
    let next = ch || playlist[idx];
    // a pick by the viewer (not a restart of what's on): which copy first is asked as it starts
    const pick = !ch && next ? next : null;
    if (next && next.copies) next = expand(next);
    else if (!ch && gameList && !gameList.some((c) => c.id === (next && next.id))) gameList = null;   // stepped to another channel
    if (!keep) { liveMaxH = 1080; mseOff = false; localStrikes = 0; fo = freshFo(); }
    if (!keep && !ch) outage = null;   // (another channel picked)
    if (!retryFor || !next || retryFor !== next.id) { autoRetries = 0; retryFor = next && next.id; }
    current = next;
    if (!current) return;
    keepStill();
    station = (pick && pick.copies ? pick : rowOf(current)) || current;
    $('#lpWarn').hidden = true; watch.reset(!keep); if (!keep) $('#lpMoved').hidden = true;
    setFavIcon(); info();
    status('tune');
    Diag.log('tune', { key: `live:${current.id}`, name: String(disp(current)).slice(0, 80), q: liveMaxH, refresh: !!ch });
    warnIfRecording();
    format = null;
    const mine = current;
    const at = station;
    fetchEpg([station.id]).then(() => { if (station !== at) return; info(); const b = $('#lpStatus.tune .lp-tune > b'); if (b) b.textContent = nowTitle(); });
    wake();
    if (!pick) return begin();
    // going through the channels quickly: each one shows at once, and only the one stopped at is opened
    const now = performance.now(), quick = now - surfed < 900; surfed = now;
    stopFeed(); video.removeAttribute('src'); video.load();
    const gen = generation;
    Promise.all([ranked(pick.copies || [pick]), quick && new Promise((ok) => setTimeout(ok, 350))]).then(([copies]) => {
      if (generation !== gen || current !== mine || !isOn()) return;
      if (pick.copies) { current = expand({ ...pick, copies }); retryFor = current.id; setFavIcon(); }
      begin();
    });
  }
  function begin() {
    startFeed();   // a fresh connection every time, so a refresh really restarts it; dropping the old one stops the old ffmpeg
    video.play().catch(() => {});
    watchdog(35000);
  }

  // a recording uses its own connection to the provider: on a one-connection plan, watching while recording will buffer or fail
  let recWarned = 0;
  function warnIfRecording() {
    if (Date.now() - recWarned < 10 * 60 * 1000) return;
    api('/dvr/active').then((r) => {
      if (!r.recording || (r.providers > 1 && !r.clash)) return;   // two providers: the recording and this channel are kept apart
      recWarned = Date.now();
      Diag.log('live.whileRecording', { recordings: r.recording });
      toast(`A recording is running and uses its own connection to your provider${r.maxConnections === 1 ? ', and your plan allows only one' : ''}. Live TV may buffer until it ends.`);
    }).catch(() => {});
  }
  function info() {
    const list = (epg.get(station.id) || {}).list, now = nowOf(list), next = nextOf(list), name = disp(station), game = gameList && !rowOf(station);   // (a game's own feed: its slot number says nothing)
    $('#lpName').replaceChildren(...[!game && h('b', { class: String(station.num).length > 3 ? 'long' : '' }, String(station.num)), h('span', {}, name)].filter(Boolean));
    $('#lpInfo').replaceChildren(h('span', { class: 'lp-what' }, h('b', {}, now ? now.title : game ? 'Live' : 'No programme details'), next && h('span', {}, `then ${next.title} at ${clock(next.start)}`)),
      now ? h('span', { class: 'lp-when' }, h('span', {}, clock(now.start)), h('i', { class: 'bar' }, h('u', { style: `width:${Math.min(100, ((Date.now() - now.start) / (now.end - now.start)) * 100)}%` })), h('span', {}, clock(now.end))) : h('span', { class: 'lp-when none' }, 'Open the guide'));
  }
  const nowTitle = () => (nowOf((epg.get(station && station.id) || {}).list || []) || {}).title || '';

  // ---------- channel guide overlay (click the channel info, or press G) ----------
  const guideEl = $('#lpGuide');
  let gSel = 0, gObs, gTimer, gStart = 0;
  const sched = new Map(); // channel id -> { at, list } with a longer schedule than the list rows need
  const guideOpen = () => !guideEl.hidden;
  let gFilter = { type: 'all' }, gQ = '';

  /** Region / category pickers, search and "Manage categories" for the guide (same data as the main page). */
  function drawGuideBar() {
    const rs = regions(), f = gFilter;
    const regionOf = f.type === 'region' ? f.id : f.type === 'cat' ? (catById.get(f.id) || {}).region : null;
    const total = shownCats().reduce((a, c) => a + c.count, 0);
    const regSel = h('select', { onchange: () => { const v = regSel.value; setGuideList(v === 'fav' || v === 'all' || v === 'lineup' ? { type: v } : v.startsWith('group:') ? { type: 'group', id: v.slice(6) } : { type: 'region', id: v }); } },
      h('option', { value: 'lineup' }, `Lineup (${n(lineupCount())})`), h('option', { value: 'fav' }, `Favorites (${n(favRows().length)})`), ...groups().map((g) => h('option', { value: `group:${g}` }, GROUP_NAME[g] || g)), h('option', { value: 'all' }, `${every ? 'All channels' : 'All TV channels'} (${n(total)})`), ...rs.map((r) => h('option', { value: r.name }, `${r.name} (${n(r.count)})`)));
    regSel.value = f.type === 'fav' || f.type === 'lineup' || f.type === 'all' ? f.type : f.type === 'group' ? `group:${f.id}` : regionOf || 'all';
    const catSel = regionOf ? h('select', { onchange: () => setGuideList(catSel.value === '*' ? { type: 'region', id: regionOf } : { type: 'cat', id: catSel.value }) },
      h('option', { value: '*' }, `All ${regionOf}`), ...((rs.find((r) => r.name === regionOf) || {}).cats || []).map((c) => h('option', { value: c.id }, `${c.label} (${n(c.count)})`))) : null;
    if (catSel) catSel.value = f.type === 'cat' ? f.id : '*';
    let t; const search = h('input', { type: 'search', placeholder: 'Find a channel', 'aria-label': 'Find a channel', value: gQ, autocomplete: 'off', oninput: () => { clearTimeout(t); t = setTimeout(() => { gQ = search.value; applyGuideList(); }, 160); } });
    const manage = h('button', { class: 'btn ghost sm', onclick: () => manageCategories(() => {
      if (gFilter.type === 'cat' && hidden.has(gFilter.id)) gFilter = { type: 'all' };
      if (gFilter.type === 'region' && !rs.some((r) => r.name === gFilter.id)) gFilter = { type: 'all' };
      drawGuideBar(); applyGuideList();
    }) }, 'Manage categories');
    $('#lgBar').replaceChildren(...[regSel, catSel, search, manage].filter(Boolean));   // (no category picker: it said "null" there)
  }
  function setGuideList(f) { gFilter = f; drawGuideBar(); applyGuideList(); }
  /** Swap the guide's channel list (and what ↑/↓ steps through) for the chosen category or search. */
  function applyGuideList() {
    playlist = pool(gFilter, gQ).filter((c) => !isSep(c.name));
    idx = station ? playlist.findIndex((c) => c.id === station.id) : -1;
    gSel = idx >= 0 ? idx : 0; gStart = Math.max(0, gSel - 8);
    drawGuide();
    if (playlist.length) selectGuide(gSel, true);
    else $('#lgSched').replaceChildren(h('div', { class: 'subtle' }, gQ.trim() ? 'No channels match your search.' : 'No channels here.'));
  }

  function openGuide() {
    if (!current) return;
    gQ = ''; drawGuideBar();
    guideEl.hidden = false; $('#livePlayer').classList.remove('idle');
    gSel = idx; gStart = Math.max(0, idx - 8);
    drawGuide(); selectGuide(gSel, true);
  }
  function closeGuide() { guideEl.hidden = true; gObs && gObs.disconnect(); wake(); }

  function guideRow(i) {
    const ch = playlist[i], name = disp(ch);
    const el = h('div', { class: 'lg-row' + (i === idx ? ' live-now' : ''), 'data-i': i, onclick: () => tuneTo(i), onmousemove: () => { if (gSel !== i) selectGuide(i); } },
      h('span', { class: 'num' + (String(ch.num).length > 3 ? ' long' : '') }, ch.num), h('b', { class: 'who' }, name), h('span', { class: 'what' }, h('span', { class: 'now' }), h('i', { class: 'bar' }, h('u'))), h('span', { class: 'nx' }));
    paintGuideRow(el, ch.id);
    return el;
  }
  function paintGuideRow(el, id) {
    const list = (epg.get(id) || {}).list, p = nowOf(list), nx = nextOf(list);
    el.querySelector('.now').textContent = p ? p.title : '';
    el.querySelector('.bar u').style.width = p ? `${Math.min(100, ((Date.now() - p.start) / (p.end - p.start)) * 100)}%` : '0';
    el.querySelector('.bar').style.visibility = p ? 'visible' : 'hidden';
    el.querySelector('.nx').textContent = nx ? `${clock(nx.start)}  ${nx.title}` : '';
  }
  function drawGuide() {
    gObs && gObs.disconnect();
    const box = $('#lgList'); box.replaceChildren();
    const pending = new Set(); let timer, end = gStart;
    gObs = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        if (e.target.classList.contains('lg-more-bottom')) { addRows(); continue; }
        pending.add(Number(playlist[Number(e.target.dataset.i)].id)); gObs.unobserve(e.target);
      }
      clearTimeout(timer);
      timer = setTimeout(async () => { const ids = [...pending]; pending.clear(); if (!ids.length) return; await fetchEpg(ids); ids.forEach((id) => { const r = box.querySelector(`.lg-row[data-i="${playlist.findIndex((c) => c.id === id)}"]`); if (r) paintGuideRow(r, id); }); }, 120);
    }, { root: box, rootMargin: '200px' });
    const bottom = h('div', { class: 'lg-more-bottom' });
    function addRows() {
      bottom.remove();
      for (let i = end; i < Math.min(playlist.length, end + 40); i++) { const r = guideRow(i); box.append(r); gObs.observe(r); }
      end = Math.min(playlist.length, end + 40);
      if (end < playlist.length) { box.append(bottom); gObs.observe(bottom); }
    }
    if (gStart > 0) box.append(h('button', { class: 'btn ghost sm lg-earlier', onclick: () => { const keep = gSel; gStart = Math.max(0, gStart - 40); drawGuide(); selectGuide(keep, true); } }, 'Earlier channels'));
    addRows();
    // make sure the highlighted row exists even if it is far down
    while (end <= gSel && end < playlist.length) addRows();
  }

  function selectGuide(i, scroll) {
    gSel = i;
    $('#lgList').querySelectorAll('.lg-row.sel').forEach((r) => r.classList.remove('sel'));
    const row = $('#lgList').querySelector(`.lg-row[data-i="${i}"]`);
    if (row) { row.classList.add('sel'); if (scroll) row.scrollIntoView({ block: 'center' }); }
    clearTimeout(gTimer); gTimer = setTimeout(() => showSchedule(playlist[i]), scroll ? 0 : 140);
  }

  async function showSchedule(ch) {
    if (!ch) return;
    const box = $('#lgSched'), name = disp(ch);
    box.replaceChildren(h('div', { class: 'sc-title' }, h('b', {}, String(ch.num)), h('span', {}, name)), h('div', { class: 'subtle' }, 'Loading the listings…'));
    let list = (sched.get(ch.id) || {}).list;
    if (!list || Date.now() - sched.get(ch.id).at > 3 * 60 * 1000) {
      try { list = (await api(`/live/epg?ids=${(epgAlts.get(ch.id) || [ch.id]).join('~')}&limit=12`))[ch.id] || []; sched.set(ch.id, { at: Date.now(), list }); } catch { list = []; }
    }
    if (playlist[gSel] !== ch) return; // the highlight moved on
    const now = Date.now();
    const items = list.filter((p) => p.end > now);
    box.replaceChildren(
      h('div', { class: 'sc-title' }, h('b', {}, String(ch.num)), h('span', {}, name)),
      h('button', { class: 'btn', onclick: () => tuneTo(gSel) }, watching(ch) ? 'Keep watching' : 'Watch this channel'),
      ...(items.length ? items.map((p, i) => h('div', { class: 'sc-item' + (p.start <= now ? ' now' : '') },
        h('div', { class: 'sc-time' }, p.start <= now ? `On now, until ${clock(p.end)}` : `${clock(p.start)} to ${clock(p.end)}`),
        h('div', { class: 'sc-name' }, p.title, h('button', { class: 'sc-rec', title: 'Record this programme', 'aria-label': 'Record this programme', onclick: () => record(ch, { start: p.start, end: p.end, padded: true }, `${name} - ${p.title}`.slice(0, 120)) }, (() => { const sp = h('span'); setIcon(sp, 'rec'); return sp; })())), i < 3 && p.desc && h('div', { class: 'sc-desc' }, p.desc)))
        : [h('div', { class: 'subtle', style: 'margin-top:1em' }, 'The provider sends no programme details for this channel.')]));
  }
  const watching = (ch) => !!station && ch.id === station.id;
  function tuneTo(i) { if (i === idx) { closeGuide(); return; } idx = i; closeGuide(); tune(); }

  // ---------- DVR ----------
  async function record(ch, body, label) {
    // (with the other copies of the channel or game: the recording takes one on the provider that isn't being watched)
    try { await api('/dvr/record', { channelId: ch.id, name: label || disp(ch), alts: altsOf(ch), ...body }); toast(body.start && body.start > Date.now() ? 'Scheduled — see Downloads' : 'Recording started — see Downloads'); }
    catch (e) { toast(e.message); }
  }
  function buildRecMenu() {
    const menu = $('#lpRecMenu');
    if (!current) return;
    const now = Date.now(), cur = nowOf((epg.get(station.id) || {}).list, now);
    const item = (label, fn, small) => h('button', { onclick: () => { menu.hidden = true; fn(); } }, h('span', {}, label), small && h('small', {}, small));
    menu.replaceChildren(h('div', { class: 'mh' }, 'Record this channel'),
      cur && item(cur.title.slice(0, 40), () => record(current, { start: cur.start, end: cur.end, padded: true }, `${disp(current)} - ${cur.title}`.slice(0, 120)), `until ${clock(cur.end)}`),
      item('Next 30 minutes', () => record(current, { minutes: 30 })), item('Next hour', () => record(current, { minutes: 60 })), item('Next 2 hours', () => record(current, { minutes: 120 })),
      item('Recordings…', () => { location.hash = '#/downloads'; close(); }),
      h('div', { class: 'subtle', style: 'padding:6px 12px;font-size:12px;max-width:260px' }, 'Recording uses its own connection to your provider; some plans allow only one at a time.'));
  }
  $('#lpRec').onclick = openMenu('#lpRecMenu', buildRecMenu);

  // Refresh: drop the connection and start the channel again. A fresh start re-aligns picture and sound.
  function refresh() { if (!current) return; toast('Refreshing stream…'); tune(false, current); }
  $('#lgClose').onclick = closeGuide;
  $('#lpInfo').addEventListener('click', openGuide);
  $('#lpName').addEventListener('click', openGuide);

  const setFavIcon = () => { const b = $('#lpFav'), on = isFav(station); b.classList.toggle('on', on); setIcon(b.firstElementChild, on ? 'starFill' : 'star'); };
  // (how: what asked for the next channel, for the report: a channel change by hand looks the same as the app's own otherwise)
  const zap = (d, how = 'key') => {
    if (!playlist.length || (playlist.length === 1 && idx === 0)) return;
    const from = current ? current.id : null;
    idx = idx < 0 ? (d > 0 ? 0 : playlist.length - 1) : (idx + d + playlist.length) % playlist.length; // idx is -1 when the watched channel isn't in the guide's current list
    Diag.log('live.zap', { how, from: from != null ? `live:${from}` : '', to: playlist[idx] ? `live:${playlist[idx].id}` : '' });
    tune();
  };

  /** Give up on a channel that never starts or stalls for too long, and free the provider connection. */
  function watchdog(ms) {
    clearTimeout(startTimer);
    startTimer = setTimeout(() => giveUp('This channel isn’t responding. The provider may be busy, or you may be at your connection limit.'), ms);
  }
  function giveUp(msg) {
    if (fo.moving && simple()) return;   // (already moving to another copy)
    clearTimeout(startTimer);
    stopFeed(); video.removeAttribute('src'); video.load();
    if (!current) return;
    // a placeholder, or a feed that's off air, while the game has other feeds: try those first (trying this one again took ~10 s and
    // failed the same way); a refusal (a provider still counting the last connection) is still tried again here
    const moveOn = /placeholder|isn.t broadcasting|isn.t on yet|closed this stream/i.test(String(msg)) && gameList && gameList.some((c) => c.id !== current.id && !gameTried.has(c.id));
    // (an event that isn't on yet, or a channel that isn't broadcasting, answers the same a second later: never retried, which cost
    // 4.5 s before the message or the next feed)
    // (a stream the provider closed under us, often by mistake, is back within a minute: asked for a little longer)
    const tries = /closed this stream/i.test(String(msg)) ? 5 : 2;
    if (autoRetries < tries && !moveOn && !/placeholder|isn.t broadcasting|isn.t on yet/i.test(String(msg))) {
      autoRetries++;
      Diag.log('live.autoretry', { key: `live:${current.id}`, attempt: autoRetries, reason: String(msg).slice(0, 100) });
      status('spin', `${tries > 2 ? 'The provider closed this stream.' : 'The channel didn’t start.'} Trying again (${autoRetries} of ${tries})…`);
      const mine = current;
      if (autoTune('retry', () => { if (current === mine && isOn()) tune(true, mine); }, 1500 * autoRetries)) return;
      return status('err', 'The channel keeps failing to start. The provider may be having trouble.', () => { autoTunes.length = 0; autoRetries = 0; retryFor = null; tune(false, current); });
    }
    // opened from a game card: move on to that game's next channel instead of stopping here
    if (gameList) {
      gameTried.add(current.id);
      const i = gameList.findIndex((c) => !gameTried.has(c.id));
      if (i >= 0) {
        const next = gameList[i];
        const go = () => {
          if (disp(current) !== disp(next)) toast(`${disp(current)} didn’t play. Trying ${disp(next)}…`);
          Diag.log('live.fallthrough', { from: `live:${current.id}`, to: `live:${next.id}` });
          const j = playlist.findIndex((c) => c.id === next.id);
          if (j >= 0) idx = j;   // a lineup copy isn't in the list itself: ↑/↓ carry on from its row
          const was = fo; was.origin = was.origin || current; was.tried.set(current.id, Date.now());
          tune(false, next);
          fo = was;   // (still the same wish of the viewer's: what was chosen, and which copies failed)
        };
        if (autoTune('fallthrough', go)) return;
      }
    }
    const again = () => { autoTunes.length = 0; autoRetries = 0; retryFor = null; outage = null; tune(false, current); };
    const shown = () => (/reach your provider/i.test(msg) ? waitForNetwork(msg, again) : status('err', fo.ended && /placeholder|isn.t on yet/i.test(msg) ? ENDED : msg, again));
    // simple mode: the next copy before the error (a channel picked from the list has its Lineup copies too)
    if (simple() && !gameList) { const mine = current; status('spin', 'Trying another copy of this channel…'); moveToBackup(mine, /refus/i.test(msg) ? 'refused' : 'failed').then((ok) => { if (!ok && current === mine) shown(); }); return; }
    shown();
  }
  // playback health: restart the channel once on its own, then explain and offer the options
  const warn = $('#lpWarn');
  // (minStallMs: only stalls of 1.5 s or more count towards "keeps stalling"; the feed steps over shorter hitches itself, msefeed.js)
  const watch = PlaybackWatch(video, { minStallMs: 1500, diag: () => ({ key: current ? `live:${current.id}` : '', kind: 'live' }), onBehind: (reason, n) => {
    if (!isOn()) return;
    if (reason === 'dropped') {
      // Restarting never helped here: the same channel dropped as many frames after every restart, and each one cost a few seconds
      // of black. What does help is fewer frames: a 60 fps channel converted to an even 30 plays smoothly on a computer that can't.
      // (simple mode plays the channel as it is: nothing to convert to 30, so only the warning below)
      // Only for a computer that keeps dropping them, not one bad moment: a single burst of 39 frames, an hour into a game that had
      // played perfectly at 60, once set every such channel to 30 for good.
      if (n < 3) return;
      if (!direct && srcInfo.fps > 31 && !srcInfo.capped && cfg.liveFps === 'auto' && !cfg.liveFpsCut) {
        cfg.liveFpsCut = true; api('/config', { liveFpsCut: true }).catch(() => {});
        Diag.log('live.fps30', { key: `live:${current.id}`, fps: srcInfo.fps });
        warn.replaceChildren(h('span', {}, `This computer was dropping frames at ${srcInfo.fps} fps, so ${srcInfo.fps} fps channels now play at 30 for a smoother picture.`),
          h('button', { class: 'btn ghost sm', onclick: () => { warn.hidden = true; cfg.liveFps = 'original'; api('/config', { liveFps: 'original' }).catch(() => {}); tune(true, current); } }, `Keep ${srcInfo.fps} fps`),
          h('button', { class: 'btn ghost sm', onclick: () => (warn.hidden = true) }, 'OK'));
        tune(true, current);
        warn.hidden = false;   // (after the retune, which clears the bar)
        return;
      }
    } else if (sess && sess.standby && sess.standby.state === 'ready' && Date.now() - switchedAt > 30000) {
      // real stalls, again and again, with the other provider's copy ready: move to it (seamless) before restarting anything
      Diag.log('live.ladder', { step: 'backup', strike: n }); switchSource('stalls'); return;
    } else if (direct && n === 1) {
      // (its player already plays a segment further back after each stall: a restart would only throw away what's loaded, and on a
      // one-connection plan risk being refused)
      Diag.log('live.ladder', { step: 'none (simple mode)', strike: n }); return;
    } else if (n === 1) { Diag.log('live.ladder', { step: 'restart', strike: n }); toast('Picture kept stalling, so the channel was restarted.'); tune(true, current); return; }
    warn.replaceChildren(h('span', {}, `This channel keeps ${reason === 'dropped' ? 'dropping frames' : 'stalling'}; your computer may be struggling with it.`),
      // (simple mode plays 60 fps channels at 60: the conversion can halve that for a computer that can't show them)
      reason === 'dropped' && direct ? h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; cfg.liveFps = '30'; api('/config', { liveFps: '30' }).catch(() => {}); toast('Channels now play at 30 fps (Settings > Live TV > Frame rate)'); tune(true, current); } }, 'Play at 30 fps')
        : h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; refresh(); } }, 'Refresh'),
      playlist.length > 1 && h('button', { class: 'btn ghost sm', onclick: () => { warn.hidden = true; zap(1, 'stalling warning'); } }, 'Next channel'),
      h('button', { class: 'btn ghost sm', onclick: () => (warn.hidden = true) }, 'Dismiss'));
    warn.hidden = false;
  }, onDrift: (ms, n) => {
    if ($('#livePlayer').hidden || !current || video.paused) return;
    // live: never restart a channel on its own for this (a restart is a re-buffer); say so once it's confirmed, and offer Refresh
    if (n < 2) return;
    warn.replaceChildren(h('span', {}, `The picture keeps falling ${Math.round(ms)} ms behind the sound; your computer may be struggling with it.`),
      h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; refresh(); } }, 'Refresh'),
      h('button', { class: 'btn ghost sm', onclick: () => (warn.hidden = true) }, 'Dismiss'));
    warn.hidden = false;
  } });
  /** Say who is holding the stream up, and lower the quality ourselves if the cause is this computer. */
  function bufferNote(text) {
    const el = $('#lpStatus');
    if (el.hidden || el.classList.contains('err2')) return;
    let n = el.querySelector('.lp-note');
    if (!n) { n = h('div', { class: 'lp-note' }); el.firstElementChild.append(n); }
    n.textContent = text;
  }
  // The computer slept: what's loaded is long past and the connection is gone, so start the channel afresh. (A hidden, silent window's
  // timers can run a minute late by themselves: only a longer gap is sleep.)
  let beat = Date.now();
  setInterval(() => {
    const gap = Date.now() - beat; beat = Date.now();
    if (gap < 100000 || !isOn() || video.paused) return;
    Diag.log('live.woke', { key: `live:${current.id}`, asleepS: Math.round(gap / 1000) });
    status('spin', 'Reconnecting…'); setTimeout(() => { if (isOn()) tune(true, current); }, 1500);
  }, 5000);
  let localStrikes = 0;
  const watchBuffering = () => BufferInfo.start(() => current && `live:${current.id}`, (r) => {
    if (r.verdict === 'provider') bufferNote(r.text);
    else if (r.verdict === 'local' && localStrikes + 1 >= 2 && vsrActive() && vsrSource) {
      // the card couldn't keep up with RTX Video Super Resolution even after the server stepped its model down: this kind of
      // channel plays as it is from now on (before any lowering of the quality), other channels keep it
      localStrikes = 0;
      vsrSkip[vsrSource] = Date.now(); saveVsrSkip();
      if (small.delete(current.id)) saveSmall();
      Diag.log('vsr.tooSlow', { key: current && `live:${current.id}`, was: vsrNow, source: vsrSource, mode: vsrMode() });
      toast(`Stopped RTX Video Super Resolution for ${vsrSource} channels: your graphics card couldn’t keep up. Other channels still use it.`);
      tune(true, current);
    } else if (r.verdict === 'local' && ++localStrikes >= 2 && liveMaxH > 480) {
      liveMaxH = liveMaxH > 720 ? 720 : 480; localStrikes = 0;
      toast(`Lowered the quality to ${liveMaxH}p because this computer couldn’t keep up.`);
      tune(true, current);
    } else if (r.verdict === 'local') bufferNote(r.text);
  });
  const playingAgain = () => { if (current) directWaits.delete(current.id); if (outage) { Diag.log('live.outage.end', { secs: Math.round((Date.now() - outage.since) / 1000), back: true }); outage = null; } autoRetries = 0; clearTimeout(startTimer); BufferInfo.stop(); localStrikes = 0; resume.stop(); stillOf = null; shownOf = station; status(null); };
  const resume = ResumeWatch(video, playingAgain);   // (when 'playing' never comes: watch.js)
  video.addEventListener('playing', playingAgain);
  // (a channel still starting keeps its card: it hasn't stopped, it hasn't begun)
  video.addEventListener('waiting', () => { if (!phase) status('wait', 'Buffering…'); watchdog(25000); watchBuffering(); resume.start(); });
  video.addEventListener('error', async () => {
    if (!video.getAttribute('src') || !current || direct) return;   // (simple mode: its player reports its own errors)
    const id = current.id, tuneId = generation;
    const r = await api('/live/why?id=' + id).catch(() => null);
    if (generation === tuneId && current && current.id === id) giveUp((r && r.reason) || 'Couldn’t play this channel.');
  });
  video.addEventListener('click', () => wake());
  video.addEventListener('dblclick', () => fullscreen());

  function wake() {
    const root = $('#livePlayer');
    root.classList.remove('idle');
    clearTimeout(idle); idle = setTimeout(() => { if ($('#lpStatus').hidden && guideEl.hidden && menus.every((m) => $(m).hidden)) root.classList.add('idle'); }, 4000);
  }
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : $('#livePlayer').requestFullscreen().catch(() => {}));

  // ---- picture in picture: the channel in a small always-on-top window while browsing (see player.js) ----
  let lpPip = false;
  async function pip() {
    if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(() => {}); return; }
    if (!document.pictureInPictureEnabled || !video.requestPictureInPicture) return toast('Picture in picture isn’t available here');
    try {
      await video.requestPictureInPicture();
      lpPip = true; $('#livePlayer').hidden = true; document.body.style.overflow = ''; guideEl.hidden = true;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    } catch (e) { toast('Couldn’t open picture in picture: ' + e.message); }
  }
  video.addEventListener('leavepictureinpicture', () => {
    if (!lpPip) return;
    lpPip = false;
    $('#livePlayer').hidden = false;
    if (video.paused) close(); else { document.body.style.overflow = 'hidden'; wake(); }
  });
  $('#lpPip').onclick = pip;

  function close() {
    if (lpPip) { lpPip = false; document.exitPictureInPicture().catch(() => {}); $('#livePlayer').hidden = false; }
    if ($('#livePlayer').hidden) return;
    clearTimeout(startTimer); stopFeed(); video.pause(); video.removeAttribute('src'); video.load(); guideEl.hidden = true; warn.hidden = true; $('#lpMoved').hidden = true; stillOf = null; clearInterval(cardTick); cardId = '';
    $('#livePlayer').hidden = true; document.body.style.overflow = '';
    if (document.fullscreenElement) document.exitFullscreen();
  }

  $('#lpBack').onclick = close;
  $('#lpPrev').onclick = () => zap(-1, 'button');
  $('#lpNext').onclick = () => zap(1, 'button');
  $('#lpFull').onclick = fullscreen;
  // volume: a slider beside mute (← / → and the controller's d-pad left / right too), remembered between channels and sessions
  const recallVol = () => { try { const v = parseFloat(localStorage.getItem('ss.live.volume')); return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1; } catch { return 1; } };
  video.volume = recallVol();
  const setVol = (v) => { video.volume = Math.min(1, Math.max(0, Math.round(v * 20) / 20)); video.muted = video.volume === 0; };
  $('#lpMute').onclick = () => { if (video.muted && video.volume === 0) video.volume = 0.5; video.muted = !video.muted; };
  $('#lpVol').oninput = (e) => setVol(+e.target.value);
  $('#lpVol').addEventListener('wheel', (e) => { e.preventDefault(); setVol(video.volume + (e.deltaY < 0 ? 0.05 : -0.05)); }, { passive: false });
  video.addEventListener('volumechange', () => {
    setIcon($('#lpMute span'), video.muted || !video.volume ? 'mute' : video.volume < 0.5 ? 'volumeLow' : 'volume');
    $('#lpVol').value = video.muted ? 0 : video.volume; $('#lpVol').style.setProperty('--v', `${(video.muted ? 0 : video.volume) * 100}%`);
    $('.lp-vol').classList.add('show'); clearTimeout(setVol.t); setVol.t = setTimeout(() => $('.lp-vol').classList.remove('show'), 2500);   // (on a narrow window the slider shows while it's used)
    try { localStorage.setItem('ss.live.volume', String(video.volume)); } catch { /* fine */ }
  });
  $('#lpFav').onclick = () => current && toggleFav(station.id).then(setFavIcon);
  $('#livePlayer').addEventListener('mousemove', () => wake());
  setInterval(() => { if (!$('#livePlayer').hidden && current) info(); }, 30000); // progress bar and "now" roll over
  addEventListener('keydown', (e) => {
    if ($('#livePlayer').hidden || document.querySelector('.modal')) return;
    if (e.target.matches && e.target.matches('input, textarea')) { // typing in the guide's search box
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (e.target.value) { e.target.value = ''; e.target.dispatchEvent(new Event('input')); } else e.target.blur(); }
      return;
    }
    if (guideOpen()) {
      const k = e.key;
      if (k === 'Escape' || k.toLowerCase() === 'g') { e.preventDefault(); e.stopPropagation(); closeGuide(); }
      else if (k === 'ArrowDown') { e.preventDefault(); selectGuide(Math.min(playlist.length - 1, gSel + 1), true); }
      else if (k === 'ArrowUp') { e.preventDefault(); selectGuide(Math.max(0, gSel - 1), true); }
      else if (k === 'Enter') { e.preventDefault(); tuneTo(gSel); }
      return;
    }
    if (e.key === 'Escape' && menus.some((x) => !$(x).hidden)) { e.preventDefault(); menus.forEach((x) => { $(x).hidden = true; }); return; }   // (an open menu closes first, not the channel)
    wake();
    if (e.key.toLowerCase() === 'g') openGuide();
    else if (e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); zap(-1); }
    else if (e.key === 'ArrowDown' || e.key === 'PageDown') { e.preventDefault(); zap(1); }
    else if (e.key.toLowerCase() === 'f') fullscreen();
    else if (e.key.toLowerCase() === 'm') $('#lpMute').click();
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); setVol((video.muted ? 0 : video.volume) + (e.key === 'ArrowRight' ? 0.05 : -0.05)); }   // the controls show while keys are pressed, slider included
    else if (e.key.toLowerCase() === 'r') refresh();
    else if (e.key.toLowerCase() === 'b') moveByHand();
    else if (e.key === '[' || e.key === ']' || e.key === '\\') nudgeAudio(e.key === '\\' ? null : e.key === ']' ? 50 : -50);
    else if (e.key.toLowerCase() === 'p') pip();
    else if (e.key.toLowerCase() === 'u' && vsrAvailable()) setVsr(!vsrWanted());
    else if (e.key === 'Escape' && !document.fullscreenElement) close();
  });
  addEventListener('hashchange', () => { if (!lpPip) close(); });   // browsing with the channel in picture in picture keeps it playing

  /** Tune straight to a channel from elsewhere in the app (e.g. the NBA calendar). */
  /** Watch a channel from elsewhere (the NBA game card). `alternates`: the game's other channels, best first: ↑/↓ step through
   *  them, and if this one won't play the next is tried by itself. */
  async function ensureData() {
    // (the settings are read again each time: one changed in Settings didn't count for a game opened from a sports page)
    if (data) { cfg = await api('/config').catch(() => cfg); return true; }
    try { [data, cfg] = await Promise.all([api('/live/browse'), api('/config')]); fav = new Set(data.favorites); prepare(); return true; }
    catch (e) { toast(e.message); return false; }
  }
  async function watchChannel(ch, alternates = []) {
    if (current && current.id === ch.id && !$('#livePlayer').hidden) return;   // already on: don't restart it
    if (!(await ensureData())) return;
    const row = !alternates.length && rowOf(ch);
    if (row) { state.sel = { type: 'lineup' }; state.q = ''; return play(row, lineupRows.filter((r) => !isSep(r.name))); }   // a lineup row: its copies behind it, ↑/↓ walk the lineup
    state.sel = { type: 'all' }; state.q = '';
    const list = [ch, ...alternates.filter((c) => c.id !== ch.id)];
    gameList = list.length > 1 ? list : null; gameTried = new Set();
    play(ch, list);
  }

  /** Home: what's on now on the viewer's channels: the favorites, then the ones watched lately, then the top of the Lineup. Quiet when
   *  Live TV isn't set up or can't be reached. */
  async function nowOn(count = 8) {
    try { if (!data) { const [d, c] = await Promise.all([api('/live/browse'), api('/config')]); if (!data) { data = d; cfg = c; fav = new Set(data.favorites); prepare(); } } } catch { return []; }
    if (!data.configured) return [];
    const recent = recall('ss.live.recent', []), known = (id) => lineupRows.find((r) => r.id === id) || chById.get(id);
    const rows = [...favRows(), ...recent.map(known).filter(Boolean), ...lineupRows, ...(lineupCount() ? [] : pool({ type: 'all' }, ''))].filter((r) => !isSep(r.name));
    const list = [...new Map(rows.map((r) => [r.id, r])).values()].slice(0, count);
    await fetchEpg(list.map((r) => r.id));
    return list.map((r) => ({ id: r.id, num: r.num, name: disp(r), fav: isFav(r), p: nowOf((epg.get(r.id) || {}).list), watch() { state.sel = { type: lineupRows.includes(r) ? 'lineup' : 'fav' }; state.q = ''; play(r, lineupRows.includes(r) ? lineupRows.filter((x) => !isSep(x.name)) : list); } }));
  }
  // (watched for a minute: one of the viewer's channels)
  setInterval(() => {
    if (!station || $('#livePlayer').hidden || phase || (gameList && !rowOf(station))) { nowOn.since = 0; return; }
    if (nowOn.at !== station.id) { nowOn.at = station.id; nowOn.since = Date.now(); return; }
    if (nowOn.since && Date.now() - nowOn.since > 60000) { nowOn.since = 0; store('ss.live.recent', [station.id, ...recall('ss.live.recent', []).filter((x) => x !== station.id)].slice(0, 12)); }
  }, 10000);

  // what the phone remote (remotectl.js) sees and can do while a channel plays
  const remote = {
    active: isOn,
    status: () => ({ kind: 'live', title: station ? disp(station) : '', sub: nowTitle(), poster: (current && current.logo) || '',
      paused: video.paused, volume: Math.round(video.volume * 100) / 100, muted: video.muted, fullscreen: !!document.fullscreenElement }),
    ctl(action, v) {
      if (action === 'toggle') video.paused ? video.play().catch(() => {}) : video.pause();
      else if (action === 'channel') zap(v > 0 ? 1 : -1, 'remote');
      else if (action === 'volume') setVol(v);
      else if (action === 'mute') $('#lpMute').click();
      else if (action === 'fullscreen') fullscreen();
      else if (action === 'stop') close();
      wake();
    },
  };

  /** From the phone: an event, by its slots. */
  async function watchEvent(title, ids) { if (await ensureData()) playFeeds(String(title || 'Event'), ids); }

  return { view, toggleFav, watchChannel, watchEvent, nowOn, remote };
})();
