'use strict';
/* The NBA tab: today's games as matchup cards (click one for the best channel to watch it on, with the others in a collapsed list),
   all 30 teams below; a team's page has its record and every game this season, and a played game opens its box score.
   Grew out of the calendar: the game card and the schedule/score plumbing are the same.
   Uses h()/api()/toast()/setIcon() from app.js and Live.watchChannel at call time. */
const NBAView = (() => {
  const view = () => document.querySelector('#view');
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeOf = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  let refreshTimer = null, pageTimer = null, token = 0;
  const startOfDay = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dayName = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });

  // ---------- teams (colours and logos for the matchup cards, the grid of 30) ----------
  let teamsP = null;
  const teams = () => (teamsP = teamsP || api('/nba/teams').catch((e) => { teamsP = null; throw e; }));
  const logoImg = (t, cls = '') => (t && t.logo ? h('img', { class: cls, src: t.logo, alt: '', loading: 'lazy', draggable: 'false' }) : h('span', { class: cls + ' nba-abbr' }, (t && t.abbr) || '?'));

  // ---------- today ----------
  /** A matchup card: away team on the left, home on the right, each on its own colour, split by a slanted edge. */
  function matchup(g, byId) {
    const side = (t) => ({ ...t, ...(byId.get(t.id) || {}), score: t.score, winner: t.winner, logo: t.logo || (byId.get(t.id) || {}).logo });
    const away = side(g.away), home = side(g.home);
    // the score is on the card itself; underneath: tip-off time, the game clock, or Final
    const below = g.postponed ? 'Postponed' : g.state === 'scheduled' ? timeOf(g.start) : g.state === 'live' ? (g.detail || 'Live') : 'Final';
    // started or finished: the score sits under each team's logo, the leader (or winner) in full white
    const played = g.state !== 'scheduled' && !g.postponed;
    const lead = (t, o) => (g.state === 'final' ? t.winner : (t.score ?? 0) > (o.score ?? 0));
    const half = (t, o, cls) => h('div', { class: 'nba-half ' + cls }, h('div', { class: 'nba-side' }, logoImg(t, 'nba-logo'),
      played && h('div', { class: 'nba-score' + (lead(t, o) ? ' lead' : '') }, String(t.score ?? 0))));
    // a finished game opens its box score; one still to come or under way opens where to watch it
    return h('button', { class: 'nba-game st-' + g.state, onclick: () => (g.state === 'final' ? openBox(g) : openGame(g)), title: g.state === 'final' ? 'Box score' : `${g.away.name} at ${g.home.name}: where to watch` },
      h('div', { class: 'nba-match' + (played ? ' played' : ''), style: `--away:${away.color || '#3a3f55'};--home:${home.color || '#2b3046'}` },
        half(away, home, 'away'), half(home, away, 'home'),
        g.state === 'final' && h('span', { class: 'nba-livetag final' }, 'FINAL'),
        g.state === 'live' && h('span', { class: 'nba-livetag' }, h('i', { class: 'livedot' }), 'LIVE')),
      h('div', { class: 'nba-under' },
        h('b', {}, `${away.short || away.nick || away.abbr} @ ${home.short || home.nick || home.abbr}`),
        h('span', { class: 'st-' + g.state }, below)));
  }

  /** The 30 teams as the league is laid out: East and West side by side, each with its three divisions of five, each division in
   *  order of record (when the standings could be read; alphabetical otherwise). */
  const CONFS = [['East', 'Eastern Conference', ['Atlantic', 'Central', 'Southeast']], ['West', 'Western Conference', ['Northwest', 'Pacific', 'Southwest']]];
  function teamGrid(ts) {
    const hasRec = ts.some((t) => t.wins != null);
    const pct = (t) => (t.wins + t.losses ? t.wins / (t.wins + t.losses) : 0);
    const order = (a, b) => (hasRec ? pct(b) - pct(a) || b.wins - a.wins : 0) || a.name.localeCompare(b.name);
    const tile = (t) => h('a', { class: 'nba-team', href: `#/nba/team/${t.id}`, title: t.name, style: `--c:${t.color || '#555'}` },
      logoImg(t, 'nba-tlogo'),
      h('span', { class: 'nba-tname' }, h('b', {}, t.short || t.name), t.wins != null && h('small', {}, `${t.wins}-${t.losses}`, t.streak && h('i', { class: /^W/.test(t.streak) ? 'w' : 'l' }, ' ' + t.streak))));
    const grouped = ts.every((t) => t.conf && t.div);
    if (!grouped) return h('div', { class: 'nba-teamgrid' }, ts.map(tile));   // a team ESPN renamed or added: just the grid
    return h('div', { class: 'nba-confs' }, CONFS.map(([conf, title, divs]) => h('div', { class: 'nba-conf' },
      h('h3', {}, title),
      h('div', { class: 'nba-divs' }, divs.map((d) => h('div', { class: 'nba-div' }, h('h4', {}, d), ts.filter((t) => t.div === d).sort(order).map(tile)))))));
  }

  /** Spread `n` cards over as few rows as fit, evenly: 5 games in one row of 5; 15 on a busy night in 3 rows of 5 (never 6 + 6 + 3).
   *  Cards stay between MIN and MAX wide, so a two-game night doesn't produce giant ones. Re-done when the window changes size. */
  const MIN_CARD = 280, MAX_CARD = 540;
  function balanced(grid, n) {
    const fit = () => {
      const w = grid.clientWidth; if (!w) return;
      const gap = parseFloat(getComputedStyle(grid).columnGap) || 16;
      const most = Math.max(1, Math.floor((w + gap) / (MIN_CARD + gap)));
      const rows = Math.ceil(n / most), cols = Math.ceil(n / rows);
      grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, ${MAX_CARD}px))`;
    };
    if (window.ResizeObserver) new ResizeObserver(fit).observe(grid);
    requestAnimationFrame(fit);
    return grid;
  }

  async function home() {
    const my = ++token, root = view();
    clearInterval(pageTimer);
    const d0 = startOfDay(), d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
    // card-shaped placeholders while the schedule and the teams load
    const todayBox = h('section', { class: 'nba-today' }, h('div', { class: 'nba-grid nba-skel' }, [0, 1, 2, 3].map(() => h('div', { class: 'skel nba-skel-card' }))));
    const teamsBox = h('section', { class: 'nba-teams' }, h('div', { class: 'nba-confs' }, [0, 1].map(() => h('div', { class: 'skel nba-skel-conf' }))));
    root.replaceChildren(h('div', { class: 'nba-head' }, h('h2', {}, 'Today'), h('span', { class: 'subtle' }, dayName(d0))), todayBox,
      h('h2', { class: 'nba-h2' }, 'Teams'), teamsBox);

    let byId = new Map();
    const paintToday = async () => {
      let r;
      try { r = await api(`/nba/today?from=${+d0}&to=${+d1}`); } catch (e) { if (my === token) todayBox.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load today’s games: ' + e.message)); return; }
      if (my !== token) return;
      const list = r.games.length ? r.games : (r.next ? r.next.games : []);
      todayBox.replaceChildren(...[
        !r.games.length && h('p', { class: 'subtle' }, r.next ? `No games today. Next games: ${dayName(r.next.from)}.` : 'No games today or in the next week.'),
        list.length > 0 && balanced(h('div', { class: 'nba-grid' }, list.map((g) => matchup(g, byId))), list.length)].filter(Boolean));
      // live games: keep the scores moving while the page is open
      clearInterval(pageTimer);
      if (list.some((g) => g.state === 'live')) pageTimer = setInterval(() => { if (my === token && document.body.contains(todayBox)) paintToday(); else clearInterval(pageTimer); }, 30000);
    };
    try {
      const ts = await teams();
      if (my !== token) return;
      byId = new Map(ts.map((t) => [t.id, t]));
      teamsBox.replaceChildren(teamGrid(ts));
    } catch (e) { teamsBox.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the teams: ' + e.message)); }
    await paintToday();
  }

  // ---------- a team's season ----------
  async function teamPage(id) {
    const my = ++token, root = view();
    clearInterval(pageTimer);
    root.replaceChildren(h('div', { class: 'skel nba-skel-banner' }), h('div', { class: 'nba-list' }, [0, 1, 2, 3, 4, 5].map(() => h('div', { class: 'skel nba-skel-row' }))));
    let r;
    try { r = await api(`/nba/team?id=${encodeURIComponent(id)}`); } catch (e) { if (my === token) root.replaceChildren(h('a', { class: 'btn ghost sm', href: '#/nba' }, '‹ NBA'), h('div', { class: 'notice warn', style: 'margin-top:14px' }, e.message)); return; }
    if (my !== token) return;
    const t = r.team;
    const played = r.games.filter((g) => g.state !== 'scheduled'), upcoming = r.games.filter((g) => g.state === 'scheduled');
    const row = (g) => {
      const home = g.home.id === String(t.id), us = home ? g.home : g.away, them = home ? g.away : g.home;
      const result = g.postponed ? h('span', { class: 'subtle' }, 'Postponed')
        : g.state === 'scheduled' ? h('span', { class: 'subtle' }, timeOf(g.start))
          : h('span', { class: 'nba-res ' + (g.state === 'live' ? 'st-live' : us.winner ? 'w' : 'l') }, h('b', {}, g.state === 'live' ? 'LIVE' : us.winner ? 'W' : 'L'), ` ${us.score ?? ''}–${them.score ?? ''}`);
      return h('button', { class: 'nba-row', onclick: () => (g.state === 'scheduled' ? openGame(g) : openBox(g)), title: g.state === 'scheduled' ? 'Where to watch' : 'Box score' },
        h('span', { class: 'nba-date' }, new Date(g.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })),
        h('span', { class: 'nba-opp' }, h('small', {}, home ? 'vs' : '@'), logoImg(them, 'nba-mini'), h('span', {}, them.name)),
        result);
    };
    root.replaceChildren(...[
      h('a', { class: 'btn ghost sm', href: '#/nba' }, '‹ NBA'),
      h('div', { class: 'nba-banner', style: `--c:${t.color || '#334'}` }, logoImg(t, 'nba-blogo'),
        h('div', {}, h('h1', {}, t.name), h('div', { class: 'nba-record' }, t.record ? h('b', {}, t.record) : null, t.standing && h('span', {}, t.standing)), t.season && h('small', { class: 'subtle' }, `${t.season} season`))),
      upcoming.length > 0 && h('h3', { class: 'nba-h3' }, 'Coming up'), upcoming.length > 0 && h('div', { class: 'nba-list' }, upcoming.slice(0, 5).map(row)),
      h('h3', { class: 'nba-h3' }, `This season (${played.length} played)`),
      played.length ? h('div', { class: 'nba-list' }, [...played].reverse().map(row)) : h('p', { class: 'subtle' }, 'No games played yet this season.'),
      upcoming.length > 5 && h('details', { class: 'alts' }, h('summary', {}, `${upcoming.length - 5} more upcoming`), h('div', { class: 'nba-list' }, upcoming.slice(5).map(row)))].filter(Boolean));
  }

  // ---------- box score ----------
  async function openBox(g) {
    closeModal();
    const body = h('div', { class: 'bx-body' }, h('div', { class: 'subtle' }, 'Loading box score…'));
    const card = h('div', { class: 'gm-card bx-card', role: 'dialog', 'aria-label': 'Box score' }, h('button', { class: 'gm-close pbtn', 'aria-label': 'Close', onclick: closeModal }, '✕'), body);
    modal = h('div', { class: 'gm-back', onclick: (e) => { if (e.target === modal) closeModal(); } }, card);
    document.body.append(modal);
    document.addEventListener('keydown', onKey, true);
    const paint = async () => {
      let b;
      try { b = await api(`/nba/boxscore?id=${g.id}`); } catch (e) { body.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the box score: ' + e.message)); return; }
      if (!modal) return;
      const [A, H] = b.teams;
      if (!A || !H) { body.replaceChildren(h('div', { class: 'subtle' }, 'No box score for this game yet.')); return; }
      const quarters = Math.max(A.lines.length, H.lines.length);
      const qName = (i) => (i < 4 ? `Q${i + 1}` : i === 4 ? 'OT' : `${i - 3}OT`);
      const lineRow = (t) => h('tr', { class: t.winner ? 'win' : '' }, h('th', {}, logoImg(t, 'nba-mini'), t.abbr), ...Array.from({ length: quarters }, (_, i) => h('td', {}, t.lines[i] ?? '')), h('td', { class: 'tot' }, String(t.score ?? '')));
      const KEEP = ['MIN', 'PTS', 'REB', 'AST', 'FG', '3PT', 'FT', 'STL', 'BLK', 'TO', 'PF', '+/-', 'OREB', 'DREB'];   // most useful first
      const players = (t) => {
        if (!t.athletes.length) return h('p', { class: 'subtle' }, 'No player stats yet.');
        const idx = KEEP.map((k) => t.labels.indexOf(k)).filter((i) => i >= 0);
        const cols = idx.length ? idx : t.labels.map((_, i) => i);
        const head = h('tr', {}, h('th', { class: 'pl' }, 'Player'), ...cols.map((i) => h('th', { class: t.labels[i] === 'PTS' ? 'pts' : '' }, t.labels[i])));
        const prow = (a) => h('tr', { class: a.dnp ? 'dnp' : '' }, h('td', { class: 'pl' }, h('b', {}, a.short || a.name), a.pos && h('small', {}, ' ' + a.pos)),
          ...(a.dnp ? [h('td', { colspan: cols.length, class: 'subtle' }, (a.reason || 'Did not play').replace(/^DNP-?/i, 'DNP · '))] : cols.map((i) => h('td', { class: t.labels[i] === 'PTS' ? 'pts' : '' }, a.stats[i] ?? ''))));
        const starters = t.athletes.filter((a) => a.starter), bench = t.athletes.filter((a) => !a.starter);
        const sect = (label) => h('tr', { class: 'sect' }, h('td', { colspan: cols.length + 1 }, label));
        return h('div', { class: 'bx-scroll' }, h('table', { class: 'bx-table' }, h('thead', {}, head),
          h('tbody', {}, starters.length > 0 && sect('Starters'), starters.map(prow), bench.length > 0 && sect('Bench'), bench.map(prow),
            t.totals.length > 0 && h('tr', { class: 'totals' }, h('td', { class: 'pl' }, 'Team'), ...cols.map((i) => h('td', { class: t.labels[i] === 'PTS' ? 'pts' : '' }, t.totals[i] ?? ''))))));
      };
      body.replaceChildren(
        h('div', { class: 'gm-status' }, b.state === 'live' ? h('span', { class: 'gm-live' }, h('i', { class: 'livedot' }), b.detail || 'Live') : (b.detail || 'Final'),
          b.start && h('small', {}, ' · ' + new Date(b.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))),
        h('div', { class: 'bx-scroll' }, h('table', { class: 'bx-lines' }, h('thead', {}, h('tr', {}, h('th', {}), ...Array.from({ length: quarters }, (_, i) => h('th', {}, qName(i))), h('th', {}, 'T'))),
          h('tbody', {}, lineRow(A), lineRow(H)))),
        ...[A, H].map((t) => h('section', { class: 'bx-team' }, h('h3', {}, logoImg(t, 'nba-mini'), t.name), players(t))));
      if (b.state === 'live' && !refreshTimer) refreshTimer = setInterval(() => (modal ? paint() : closeModal()), 30000);
    };
    await paint();
  }

  // ---------- the game card ----------
  let modal = null;
  function closeModal() { clearInterval(refreshTimer); refreshTimer = null; if (modal) { modal.remove(); modal = null; } document.removeEventListener('keydown', onKey, true); }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeModal(); } }

  const until = (ms) => {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'any moment now';
    if (m < 60) return `in ${m} min`;
    if (m < 48 * 60) return `in ${Math.floor(m / 60)} h ${m % 60} min`;
    return `in ${Math.round(m / 1440)} days`;
  };

  function teamRow(t, g) {
    const lead = g.state !== 'scheduled' && t.score != null;
    return h('div', { class: 'gm-team' + (g.state === 'final' && t.winner ? ' win' : '') },
      t.logo ? h('img', { src: t.logo, alt: '', loading: 'lazy' }) : h('span', { class: 'gm-logo' }, t.abbr),
      h('div', { class: 'gm-name' }, h('b', {}, t.name), t.record && h('small', {}, t.record)),
      lead && h('div', { class: 'gm-score' }, String(t.score)));
  }

  async function openGame(g0) {
    closeModal();
    const body = h('div', { class: 'gm-body' });
    const card = h('div', { class: 'gm-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': `${g0.away.name} at ${g0.home.name}` },
      h('button', { class: 'gm-close pbtn', 'aria-label': 'Close', onclick: closeModal }, '✕'), body);
    modal = h('div', { class: 'gm-back', onclick: (e) => { if (e.target === modal) closeModal(); } }, card);
    document.body.append(modal);
    document.addEventListener('keydown', onKey, true);

    let info = null;
    const render = () => {
      const g = info ? info.game : g0;
      const status = g.postponed ? 'Postponed' : g.state === 'live' ? h('span', { class: 'gm-live' }, h('i', { class: 'livedot' }), g.detail || 'Live')
        : g.state === 'final' ? (g.detail || 'Final') : `${new Date(g.start).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} · ${timeOf(g.start)}`;
      const out = [h('div', { class: 'gm-status' }, status, g.state === 'scheduled' && !g.postponed && h('small', {}, ' · tip-off ' + until(g.start - Date.now())),
          g.state === 'live' && h('button', { class: 'btn ghost sm', onclick: () => openBox(g) }, 'Box score')),
        h('div', { class: 'gm-teams' }, teamRow(g.away, g), teamRow(g.home, g)),
        h('div', { class: 'subtle gm-meta' }, [g.venue, g.broadcasts.length && 'On ' + g.broadcasts.join(', ')].filter(Boolean).join(' · '))];
      out.push(streamsBlock(g));
      body.replaceChildren(...out);
    };
    function streamsBlock(g) {
      if (g.state === 'final') return h('div', { class: 'gm-streams' }, h('button', { class: 'btn', onclick: () => openBox(g) }, 'Box score'));
      if (g.postponed) return h('div', { class: 'gm-streams' });
      if (!info) return h('div', { class: 'gm-streams' }, h('div', { class: 'subtle' }, 'Finding the best channel…'));
      if (!info.hasLive) return h('div', { class: 'gm-streams' }, h('div', { class: 'subtle' }, 'Add your Live TV provider in '), h('a', { class: 'btn', href: '#/settings/live/providers', onclick: closeModal }, 'Settings'));
      if (!info.streams.length) return h('div', { class: 'gm-streams' }, h('div', { class: 'subtle' }, `No channel in your Live TV list looks like it carries this game${g.broadcasts.length ? ' (' + g.broadcasts.join(', ') + ')' : ''}.`));
      const [best, ...rest] = info.streams;
      const pick = (c) => ({ id: c.id, num: c.num, name: c.name, logo: c.logo });
      // the rest of the game's channels go along, best first: ↑/↓ step through them, and a channel that won't play falls through to the next
      const watch = (c) => () => { closeModal(); Live.watchChannel(pick(c), sameBroadcastFirst(c, info.streams.filter((x) => x.id !== c.id && !x.failed)).map(pick)); };
      const two = (info.providers || []).length > 1, provName = (c) => (two ? ((info.providers || []).find((p) => p.idx === (c.p || 0)) || {}).label : '');
      const rec = (c) => async () => {
        // the game's other channels go along: when it starts, the recording takes one on the provider that isn't being watched
        const alts = sameBroadcastFirst(c, info.streams.filter((x) => x.id !== c.id && !x.failed)).map((x) => x.id);
        try { await api('/dvr/record', { channelId: c.id, name: `${g.away.abbr} @ ${g.home.abbr}`, start: g.start, end: info.ends, padded: true, alts }); toast('Recording scheduled — see Downloads'); }
        catch (e) { toast(e.message); }
      };
      const row = (c, primary) => h('div', { class: 'gm-ch' + (primary ? ' best' : '') },
        c.logo ? h('img', { src: c.logo, alt: '', loading: 'lazy' }) : h('span', { class: 'gm-logo' }, 'TV'),
        h('div', { class: 'gm-chname' }, h('b', {}, c.name.replace(/^\s*[A-Za-z0-9+]{1,5}\s*\|\s*/, '')), h('small', {}, [c.quality, c.guide || c.why, provName(c)].filter(Boolean).join(' · '))),
        h('div', { class: 'row' }, h('button', { class: primary ? 'btn' : 'btn ghost sm', onclick: watch(c) }, g.state === 'live' ? '▶ Watch' : '▶ Open'),
          h('button', { class: 'btn ghost sm', title: 'Record this game', 'aria-label': 'Record this game', onclick: rec(c) }, (() => { const s = h('span'); setIcon(s, 'record'); return s; })())));
      return h('div', { class: 'gm-streams' }, h('div', { class: 'gm-h' }, g.state === 'live' ? 'Watch now' : 'Where to watch', best.quality && h('span', { class: 'chip' }, 'best: ' + best.quality)),
        info.measuring > 0 && h('div', { class: 'subtle gm-checking' }, `Checking the picture of ${info.measuring} more channel${info.measuring > 1 ? 's' : ''} — you can start watching now; the others go along as backups.`),
        row(best, true), rest.length > 0 && h('details', { class: 'alts' }, h('summary', {}, `${rest.length} other channel${rest.length > 1 ? 's' : ''}`), rest.map((c) => row(c, false))));
    }
    render();
    const fetchInfo = async () => {
      try { info = await api(`/nba/game?id=${g0.id}&start=${g0.start}`); render(); }
      catch (e) { if (!info) { info = { game: g0, streams: [], hasLive: true }; body.replaceChildren(h('div', { class: 'subtle' }, e.message)); } }
    };
    await fetchInfo();
    // channels being checked: look again every couple of seconds until the ranking settles (most checks take one to three seconds)
    for (let i = 0; i < 20 && modal && info && info.measuring > 0; i++) { await new Promise((r) => setTimeout(r, 2000)); if (modal && document.body.contains(modal)) await fetchInfo(); }
    if (modal && info && info.game.state !== 'final') refreshTimer = setInterval(() => { if (modal && document.body.contains(modal)) fetchInfo(); else closeModal(); }, 30000);
  }

  addEventListener('hashchange', () => { closeModal(); clearInterval(pageTimer); });

  /** #/nba, or #/nba/team/<id> */
  const open = (sub, id) => (sub === 'team' && id ? teamPage(id) : home());
  return { view: open, openGame, openBox };
})();

/**
 * A game's other channels in the order to stand by for the one picked: the same broadcast first (the same network, or the same
 * team's regional network, so a switch mid-game keeps the same commentary), then the rest best first. The server keeps the first
 * one it can on the other provider ready (lib/livesession.js).
 */
function sameBroadcastFirst(c, others) {
  const generic = (w) => !w || /^(Channel for this game|Guide lists this game|NBA channel)$/i.test(w) || /^Mentions /.test(w) || /^Live: /.test(w);
  const same = (x) => !generic(c.why) && x.why === c.why;
  return [...others.filter(same), ...others.filter((x) => !same(x))];
}
