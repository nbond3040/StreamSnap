'use strict';
/* A sports tab, one per league on the home bar (NBA, NFL, college football and basketball, NHL, MLB, WNBA; Settings > General).
   Today's games as matchup cards (a football league shows the week), click one for the best channel to watch it on, with the others
   in a collapsed list; the teams below, laid out by conference and division. A team's page has its record and every game this
   season, and a played game opens its box score. College leagues show the Top 25 first, with each ranked team's number.
   Grew out of the NBA tab: the game card and the schedule/score plumbing are the same for every league.
   Uses h()/api()/toast()/setIcon() from app.js and Live.watchChannel at call time. */
const SportsView = (() => {
  const view = () => document.querySelector('#view');
  const timeOf = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  let refreshTimer = null, pageTimer = null, token = 0;
  const startOfDay = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dayName = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });

  // ---------- leagues ----------
  let leaguesP = null;
  const leagueList = () => (leaguesP = leaguesP || api('/sports/leagues').catch((e) => { leaguesP = null; throw e; }));
  const FALLBACK = { key: 'nba', name: 'NBA', label: 'NBA', sport: 'basketball' };
  let L = FALLBACK;   // the league on screen
  const leagueInfo = async (key) => ((await leagueList().catch(() => ({ leagues: [] }))).leagues.find((l) => l.key === key)) || (key === 'nba' ? FALLBACK : null);
  const q = (l = L) => `league=${encodeURIComponent(l.key)}`;
  const home = (l = L) => `#/sports/${l.key}`;
  const START = { basketball: 'tip-off', football: 'kickoff', hockey: 'puck drop', baseball: 'first pitch' };

  // ---------- teams (colours and logos for the matchup cards, the grid) ----------
  const teamsP = new Map();
  const teams = (l = L) => { if (!teamsP.has(l.key)) teamsP.set(l.key, api(`/sports/teams?${q(l)}`).catch((e) => { teamsP.delete(l.key); throw e; })); return teamsP.get(l.key); };
  const logoImg = (t, cls = '') => (t && t.logo ? h('img', { class: cls, src: t.logo, alt: '', loading: 'lazy', draggable: 'false' }) : h('span', { class: cls + ' nba-abbr' }, (t && t.abbr) || '?'));
  const ranked = (t) => (t.rank ? `#${t.rank} ` : '');
  const record = (t) => (t.wins == null ? '' : `${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ''}${t.otl ? `-${t.otl}` : ''}`);

  // ---------- today ----------
  /** A matchup card: away team on the left, home on the right, each on its own colour, split by a slanted edge. */
  function matchup(g, byId) {
    const side = (t) => ({ ...(byId.get(t.id) || {}), ...t, color: t.color || (byId.get(t.id) || {}).color, logo: t.logo || (byId.get(t.id) || {}).logo, short: (byId.get(t.id) || {}).short || t.nick });
    const away = side(g.away), home = side(g.home);
    // the score is on the card itself; underneath: the start time, the game clock, or Final
    const below = g.postponed ? 'Postponed' : g.state === 'scheduled' ? timeOf(g.start) : g.state === 'live' ? (g.detail || 'Live') : 'Final';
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
        h('b', {}, `${ranked(away)}${away.short || away.abbr} @ ${ranked(home)}${home.short || home.abbr}`),
        g.note && h('small', { class: 'nba-note' }, g.note),
        h('span', { class: 'st-' + g.state }, below)));
  }

  /** The teams as the league is laid out. The NBA: East and West side by side, three divisions of five each. Other leagues: their
   *  conferences (and divisions, where the standings have them). College: a conference a box. In order of record where it's known. */
  const NBA_CONFS = [['East', 'Eastern Conference', ['Atlantic', 'Central', 'Southeast']], ['West', 'Western Conference', ['Northwest', 'Pacific', 'Southwest']]];
  function teamGrid(ts) {
    const hasRec = ts.some((t) => t.wins != null);
    const pct = (t) => (t.wins + t.losses ? (t.wins + (t.ties || 0) / 2) / (t.wins + t.losses + (t.ties || 0) + (t.otl || 0)) : 0);
    const order = (a, b) => (hasRec ? pct(b) - pct(a) || b.wins - a.wins : 0) || a.name.localeCompare(b.name);
    const tile = (t) => h('a', { class: 'nba-team', href: `${home()}/team/${t.id}`, title: t.name, style: `--c:${t.color || '#555'}` },
      logoImg(t, 'nba-tlogo'),
      h('span', { class: 'nba-tname' }, h('b', {}, t.short || t.name), t.wins != null && h('small', {}, record(t), t.streak && h('i', { class: /^W/.test(t.streak) ? 'w' : 'l' }, ' ' + t.streak))));
    if (L.key === 'nba') {
      if (!ts.every((t) => t.conf && t.div)) return h('div', { class: 'nba-teamgrid' }, ts.map(tile));   // a team ESPN renamed or added: just the grid
      return h('div', { class: 'nba-confs' }, NBA_CONFS.map(([conf, title, divs]) => h('div', { class: 'nba-conf' },
        h('h3', {}, title),
        h('div', { class: 'nba-divs' }, divs.map((d) => h('div', { class: 'nba-div' }, h('h4', {}, d), ts.filter((t) => t.div === d).sort(order).map(tile)))))));
    }
    if (!ts.some((t) => t.conf)) return h('div', { class: 'nba-teamgrid' }, [...ts].sort(order).map(tile));
    const confs = [...new Set(ts.map((t) => t.conf || 'Other'))].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
    return h('div', { class: 'nba-confs' + (L.college ? ' college' : '') }, confs.map((conf) => {
      const mine = ts.filter((t) => (t.conf || 'Other') === conf);
      const divs = [...new Set(mine.map((t) => t.div).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      return h('div', { class: 'nba-conf' }, h('h3', {}, conf),
        divs.length > 1
          ? h('div', { class: 'nba-divs', style: `grid-template-columns:repeat(${Math.min(4, divs.length)}, minmax(0, 1fr))` }, divs.map((d) => h('div', { class: 'nba-div' }, h('h4', {}, d.replace(conf, '').trim() || d), mine.filter((t) => t.div === d).sort(order).map(tile))))
          : h('div', { class: 'nba-div wide' }, mine.sort(order).map(tile)));
    }));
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

  // college: a full day is a hundred games or more; the ones with a ranked team (or a note: a bowl, a tournament) first
  let showAll = false;
  const notable = (g) => !!(g.home.rank || g.away.rank || g.note);

  async function leagueHome() {
    const my = ++token, root = view();
    clearInterval(pageTimer);
    const d0 = startOfDay(), d1 = new Date(d0); d1.setDate(d0.getDate() + (L.weekly ? 7 : 1));
    // card-shaped placeholders while the schedule and the teams load
    const todayBox = h('section', { class: 'nba-today' }, h('div', { class: 'nba-grid nba-skel' }, [0, 1, 2, 3].map(() => h('div', { class: 'skel nba-skel-card' }))));
    const teamsBox = h('section', { class: 'nba-teams' }, h('div', { class: 'nba-confs' }, [0, 1].map(() => h('div', { class: 'skel nba-skel-conf' }))));
    const head = h('div', { class: 'nba-head' }, h('h2', {}, L.weekly ? 'This week' : 'Today'), h('span', { class: 'subtle' }, L.weekly ? `${L.name} · from ${dayName(d0)}` : `${L.name} · ${dayName(d0)}`));
    root.replaceChildren(head, todayBox, h('h2', { class: 'nba-h2' }, 'Teams'), teamsBox);

    let byId = new Map();
    const paintToday = async () => {
      let r;
      try { r = await api(`/sports/today?${q()}&from=${+d0}&to=${+d1}`); } catch (e) { if (my === token) todayBox.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the games: ' + e.message)); return; }
      if (my !== token) return;
      const all = r.games.length ? r.games : (r.next ? r.next.games : []);
      const none = !r.games.length && h('p', { class: 'subtle' }, r.next ? `No games ${L.weekly ? 'this week' : 'today'}. Next games: ${dayName(r.next.from)}.` : `No games ${L.weekly ? 'this week or the next' : 'today or in the next week'}.`);
      // college, a busy day: the notable games, and a switch for the rest
      const many = L.college && all.length > 12 && all.some(notable);
      const list = many && !showAll ? all.filter(notable) : all;
      const filter = many && h('div', { class: 'seg2 sp-filter', role: 'group' },
        h('button', { type: 'button', class: showAll ? '' : 'on', 'aria-pressed': String(!showAll), onclick: () => { showAll = false; paintToday(); } }, `Top 25 & featured (${all.filter(notable).length})`),
        h('button', { type: 'button', class: showAll ? 'on' : '', 'aria-pressed': String(showAll), onclick: () => { showAll = true; paintToday(); } }, `All games (${all.length})`));
      // a week (football): a row of cards per day
      const byDay = new Map();
      for (const g of list) { const k = startOfDay(new Date(g.start)).getTime(); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(g); }
      const grids = L.weekly && byDay.size > 1
        ? [...byDay].map(([k, gs]) => h('div', { class: 'sp-day' }, h('h3', { class: 'nba-h3' }, dayName(k)), balanced(h('div', { class: 'nba-grid' }, gs.map((g) => matchup(g, byId))), gs.length)))
        : [list.length > 0 && balanced(h('div', { class: 'nba-grid' }, list.map((g) => matchup(g, byId))), list.length)];
      todayBox.replaceChildren(...[none, filter, ...grids].filter(Boolean));
      // live games: keep the scores moving while the page is open
      clearInterval(pageTimer);
      if (all.some((g) => g.state === 'live')) pageTimer = setInterval(() => { if (my === token && document.body.contains(todayBox)) paintToday(); else clearInterval(pageTimer); }, 30000);
    };
    try {
      const ts = await teams();
      if (my !== token) return;
      byId = new Map(ts.map((t) => [t.id, t]));
      teamsBox.replaceChildren(ts.length ? teamGrid(ts) : h('p', { class: 'subtle' }, 'No teams listed.'));
    } catch (e) { teamsBox.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the teams: ' + e.message)); }
    await paintToday();
  }

  // ---------- a team's season ----------
  async function teamPage(id) {
    const my = ++token, root = view();
    clearInterval(pageTimer);
    const back = h('a', { class: 'btn ghost sm', href: home() }, `‹ ${L.label}`);
    root.replaceChildren(h('div', { class: 'skel nba-skel-banner' }), h('div', { class: 'nba-list' }, [0, 1, 2, 3, 4, 5].map(() => h('div', { class: 'skel nba-skel-row' }))));
    let r;
    try { r = await api(`/sports/team?${q()}&id=${encodeURIComponent(id)}`); } catch (e) { if (my === token) root.replaceChildren(back, h('div', { class: 'notice warn', style: 'margin-top:14px' }, e.message)); return; }
    if (my !== token) return;
    const t = r.team;
    const played = r.games.filter((g) => g.state !== 'scheduled'), upcoming = r.games.filter((g) => g.state === 'scheduled');
    const row = (g) => {
      const isHome = g.home.id === String(t.id), us = isHome ? g.home : g.away, them = isHome ? g.away : g.home;
      const tie = g.state === 'final' && !us.winner && !them.winner && us.score != null && us.score === them.score;
      const result = g.postponed ? h('span', { class: 'subtle' }, 'Postponed')
        : g.state === 'scheduled' ? h('span', { class: 'subtle' }, timeOf(g.start))
          : h('span', { class: 'nba-res ' + (g.state === 'live' ? 'st-live' : us.winner ? 'w' : tie ? '' : 'l') }, h('b', {}, g.state === 'live' ? 'LIVE' : us.winner ? 'W' : tie ? 'T' : 'L'), ` ${us.score ?? ''}–${them.score ?? ''}`);
      return h('button', { class: 'nba-row', onclick: () => (g.state === 'scheduled' ? openGame(g) : openBox(g)), title: g.state === 'scheduled' ? 'Where to watch' : 'Box score' },
        h('span', { class: 'nba-date' }, new Date(g.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })),
        h('span', { class: 'nba-opp' }, h('small', {}, isHome ? 'vs' : g.neutral ? 'vs' : '@'), logoImg(them, 'nba-mini'), h('span', {}, ranked(them) + them.name, g.note && h('small', { class: 'subtle' }, ` · ${g.note}`))),
        result);
    };
    root.replaceChildren(...[
      back,
      h('div', { class: 'nba-banner', style: `--c:${t.color || '#334'}` }, logoImg(t, 'nba-blogo'),
        h('div', {}, h('h1', {}, t.name), h('div', { class: 'nba-record' }, t.record ? h('b', {}, t.record) : null, t.standing && h('span', {}, t.standing)), t.season && h('small', { class: 'subtle' }, `${t.season} season`))),
      upcoming.length > 0 && h('h3', { class: 'nba-h3' }, 'Coming up'), upcoming.length > 0 && h('div', { class: 'nba-list' }, upcoming.slice(0, 5).map(row)),
      h('h3', { class: 'nba-h3' }, `This season (${played.length} played)`),
      played.length ? h('div', { class: 'nba-list' }, [...played].reverse().map(row)) : h('p', { class: 'subtle' }, 'No games played yet this season.'),
      upcoming.length > 5 && h('details', { class: 'alts' }, h('summary', {}, `${upcoming.length - 5} more upcoming`), h('div', { class: 'nba-list' }, upcoming.slice(5).map(row)))].filter(Boolean));
  }

  // ---------- box score ----------
  const KEEP = ['MIN', 'PTS', 'REB', 'AST', 'FG', '3PT', 'FT', 'STL', 'BLK', 'TO', 'PF', '+/-', 'OREB', 'DREB'];   // basketball: most useful first
  const HOCKEY_SKATER = ['G', 'A', '+/-', 'SOG', 'HT', 'BS', 'TK', 'GV', 'PIM', 'FO%', 'TOI', 'SHFT'];
  const HOCKEY_GOALIE = ['GA', 'SA', 'SV', 'SV%', 'TOI', 'PIM'];
  const fallbackPeriods = (kind, n) => Array.from({ length: n }, (_, i) => (kind === 'innings' ? String(i + 1) : kind === 'halves' ? (i < 2 ? `${i + 1}H` : 'OT')
    : kind === 'periods' ? (i < 3 ? `P${i + 1}` : 'OT') : i < 4 ? `Q${i + 1}` : i === 4 ? 'OT' : `${i - 3}OT`));
  async function openBox(g) {
    closeModal();
    const l = (g.league && (await leagueInfo(g.league))) || L;
    const body = h('div', { class: 'bx-body' }, h('div', { class: 'subtle' }, 'Loading box score…'));
    const card = h('div', { class: 'gm-card bx-card', role: 'dialog', 'aria-label': 'Box score' }, h('button', { class: 'gm-close pbtn', 'aria-label': 'Close', onclick: closeModal }, '✕'), body);
    modal = h('div', { class: 'gm-back', onclick: (e) => { if (e.target === modal) closeModal(); } }, card);
    document.body.append(modal);
    document.addEventListener('keydown', onKey, true);
    const paint = async () => {
      let b;
      try { b = await api(`/sports/boxscore?${q(l)}&id=${g.id}`); } catch (e) { body.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the box score: ' + e.message)); return; }
      if (!modal) return;
      const [A, H] = b.teams;
      if (!A || !H) { body.replaceChildren(h('div', { class: 'subtle' }, 'No box score for this game yet.')); return; }
      const n = Math.max(A.lines.length, H.lines.length);
      const names = b.periods && b.periods.length === n ? b.periods : fallbackPeriods(l.periods, n);
      const lineRow = (t) => h('tr', { class: t.winner ? 'win' : '' }, h('th', {}, logoImg(t, 'nba-mini'), t.abbr), ...Array.from({ length: n }, (_, i) => h('td', {}, t.lines[i] ?? '')), h('td', { class: 'tot' }, String(t.score ?? '')));
      const table = (grp, t) => {
        const basketball = grp.labels.includes('PTS') && grp.labels.includes('REB');
        // (hockey lists 21 columns a skater, most of them time splits: the ones people look at, in that order)
        const keep = basketball ? KEEP : grp.labels.includes('SOG') && grp.labels.includes('TOI') ? HOCKEY_SKATER : grp.labels.includes('SV%') ? HOCKEY_GOALIE : null;
        const idx = keep ? keep.map((k) => grp.labels.indexOf(k)).filter((i) => i >= 0) : [];
        const cols = idx.length ? idx : grp.labels.map((_, i) => i);
        const key = (i) => (['PTS', 'YDS', 'G', 'H', 'R'].includes(grp.labels[i]) ? 'pts' : '');
        const head = h('tr', {}, h('th', { class: 'pl' }, grp.name && !basketball ? grp.name.replace(t.name, '').trim() || grp.name : 'Player'), ...cols.map((i) => h('th', { class: key(i) }, grp.labels[i])));
        const prow = (a) => h('tr', { class: a.dnp && basketball ? 'dnp' : '' }, h('td', { class: 'pl' }, h('b', {}, a.short || a.name), a.pos && h('small', {}, ' ' + a.pos)),
          ...(a.dnp && basketball ? [h('td', { colspan: cols.length, class: 'subtle' }, (a.reason || 'Did not play').replace(/^DNP-?/i, 'DNP · '))] : cols.map((i) => h('td', { class: key(i) }, a.stats[i] ?? ''))));
        const starters = grp.athletes.filter((a) => a.starter), bench = grp.athletes.filter((a) => !a.starter);
        const sect = (label) => h('tr', { class: 'sect' }, h('td', { colspan: cols.length + 1 }, label));
        const rows = starters.length ? [sect('Starters'), ...starters.map(prow), bench.length > 0 && sect('Bench'), ...bench.map(prow)] : grp.athletes.filter((a) => basketball || !a.dnp).map(prow);
        return h('div', { class: 'bx-scroll' }, h('table', { class: 'bx-table' }, h('thead', {}, head),
          h('tbody', {}, ...rows.filter(Boolean), grp.totals.length > 0 && h('tr', { class: 'totals' }, h('td', { class: 'pl' }, 'Team'), ...cols.map((i) => h('td', { class: key(i) }, grp.totals[i] ?? ''))))));
      };
      const players = (t) => {
        const groups = (t.groups && t.groups.length ? t.groups : [{ name: '', labels: t.labels, athletes: t.athletes, totals: t.totals }]).filter((x) => x.athletes.length);
        if (!groups.length) return h('p', { class: 'subtle' }, 'No player stats yet.');
        return groups.map((grp) => table(grp, t));
      };
      body.replaceChildren(
        h('div', { class: 'gm-status' }, b.state === 'live' ? h('span', { class: 'gm-live' }, h('i', { class: 'livedot' }), b.detail || 'Live') : (b.detail || 'Final'),
          b.start && h('small', {}, ' · ' + new Date(b.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))),
        h('div', { class: 'bx-scroll' }, h('table', { class: 'bx-lines' }, h('thead', {}, h('tr', {}, h('th', {}), ...names.map((x) => h('th', {}, x)), h('th', {}, 'T'))),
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
      h('div', { class: 'gm-name' }, h('b', {}, ranked(t) + t.name), t.record && h('small', {}, t.record)),
      lead && h('div', { class: 'gm-score' }, String(t.score)));
  }

  async function openGame(g0) {
    closeModal();
    const l = (g0.league && (await leagueInfo(g0.league))) || L;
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
      const out = [h('div', { class: 'gm-status' }, status, g.state === 'scheduled' && !g.postponed && h('small', {}, ` · ${START[l.sport] || 'starts'} ` + until(g.start - Date.now())),
          g.state === 'live' && h('button', { class: 'btn ghost sm', onclick: () => openBox(g) }, 'Box score')),
        h('div', { class: 'gm-teams' }, teamRow(g.away, g), teamRow(g.home, g)),
        h('div', { class: 'subtle gm-meta' }, [g.note, g.venue, g.broadcasts.length && 'On ' + g.broadcasts.join(', ')].filter(Boolean).join(' · '))];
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
      try { info = await api(`/sports/game?${q(l)}&id=${g0.id}&start=${g0.start}`); render(); }
      catch (e) { if (!info) { info = { game: g0, streams: [], hasLive: true }; body.replaceChildren(h('div', { class: 'subtle' }, e.message)); } }
    };
    await fetchInfo();
    // channels being checked: look again every couple of seconds until the ranking settles (most checks take one to three seconds)
    for (let i = 0; i < 20 && modal && info && info.measuring > 0; i++) { await new Promise((r) => setTimeout(r, 2000)); if (modal && document.body.contains(modal)) await fetchInfo(); }
    if (modal && info && info.game.state !== 'final') refreshTimer = setInterval(() => { if (modal && document.body.contains(modal)) fetchInfo(); else closeModal(); }, 30000);
  }

  addEventListener('hashchange', () => { closeModal(); clearInterval(pageTimer); });

  /** #/sports/<league>, or #/sports/<league>/team/<id> */
  async function open(key, sub, id) {
    const l = await leagueInfo(key || 'nba');
    if (!l) { view().replaceChildren(h('div', { class: 'notice warn' }, 'There’s no such sport here.')); return; }
    if (l.key !== L.key) showAll = false;
    L = l;
    return sub === 'team' && id ? teamPage(id) : leagueHome();
  }

  // ---------- today's games of the leagues on the rail (Home's live game, and the teams on a game's programme in the guide) ----------
  let gamesC = { at: 0, list: [], p: null };
  const isOn = (g) => g.state === 'live' && !g.postponed;
  /** Every chosen league's games today, in order of start; kept for `maxAge`. */
  function tonight(maxAge = 60000) {
    if (gamesC.p) return gamesC.p;
    if (Date.now() - gamesC.at < maxAge) return Promise.resolve(gamesC.list);
    const d0 = startOfDay(), d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
    gamesC.p = Promise.allSettled(chosen.map(async (l) => {
      const [r, ts] = await Promise.all([api(`/sports/today?${q(l)}&from=${+d0}&to=${+d1}`), teams(l).catch(() => [])]);
      const byId = new Map(ts.map((t) => [t.id, t]));
      const side = (t) => { const k = byId.get(t.id) || {}; return { ...t, color: t.color || k.color, logo: t.logo || k.logo, short: k.short || t.nick || t.name }; };
      return r.games.map((g) => ({ ...g, league: l.key, lg: l, away: side(g.away), home: side(g.home) }));
    })).then((rs) => { gamesC = { at: Date.now(), list: rs.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).sort((x, y) => x.start - y.start), p: null }; return gamesC.list; });
    return gamesC.p;
  }
  const plain = (x) => ` ${String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  /** The game a programme shows, when its text names both teams and the times fit (from what tonight() last fetched). */
  function gameFor(text, start, end) {
    const t = plain(text);
    const names = (x) => [x.nick, x.short, x.name, x.nick && x.name ? x.name.replace(x.nick, '') : ''].map(plain).filter((n) => n.trim().length > 2);
    return gamesC.list.find((g) => g.start > start - 90 * 60000 && g.start < end && [g.away, g.home].every((x) => names(x).some((n) => t.includes(n)))) || null;
  }

  // ---------- the rail: one item per chosen league, after Live TV ----------
  const ICON = { basketball: 'basketball', football: 'football', hockey: 'hockey', baseball: 'baseball' };
  async function renderNav(tabs) {
    const nav = document.querySelector('#top nav');
    if (!nav) return;
    const all = (await leagueList().catch(() => ({ leagues: [FALLBACK] }))).leagues;
    nav.querySelectorAll('[data-sport], .sp-menubtn').forEach((n) => n.remove());
    const before = nav.querySelector('[data-nav="live"]').nextElementSibling;
    chosen = (tabs || ['nba']).map((key) => all.find((x) => x.key === key)).filter(Boolean);
    for (const l of chosen) {
      const ic = h('span'); setIcon(ic, ICON[l.sport] || 'trophy');
      nav.insertBefore(h('a', { href: `#/sports/${l.key}`, 'data-nav': `sports-${l.key}`, 'data-sport': l.key, title: l.name }, ic, l.label), before);
    }
    // too many to fit even close together: one "Sports" item with a menu instead (fitNav)
    if (chosen.length > 1) {
      const ic = h('span'); setIcon(ic, 'trophy');
      nav.insertBefore(h('button', { type: 'button', class: 'sp-menubtn', 'aria-haspopup': 'menu', onclick: (e) => openMenu(e.currentTarget) }, ic, h('b', { class: 'sp-now' }, 'Sports')), before);
    }
    markNav();
    fitNav();
  }
  let chosen = [];
  const curSport = () => { const p = location.hash.split('/'); return p[1] === 'sports' ? p[2] || 'nba' : p[1] === 'nba' ? 'nba' : null; };
  function markNav() {
    const cur = curSport(), btn = document.querySelector('#top .sp-menubtn');
    document.querySelectorAll('#top [data-sport]').forEach((n) => n.classList.toggle('on', n.dataset.sport === cur));
    if (btn) { const l = chosen.find((x) => x.key === cur); btn.querySelector('.sp-now').textContent = l ? l.label : 'Sports'; btn.classList.toggle('on', !!l); }
  }
  addEventListener('hashchange', () => { markNav(); closeMenu(); });
  let menu = null;
  function closeMenu() { if (menu) { menu.remove(); menu = null; document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', menuKey, true); } }
  function menuKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); document.querySelector('#top .sp-menubtn')?.focus(); } }
  function outside(e) { if (menu && !menu.contains(e.target) && !e.target.closest('.sp-menubtn')) closeMenu(); }
  function openMenu(btn) {
    if (menu) return closeMenu();
    const r = btn.getBoundingClientRect(), cur = curSport();
    menu = h('div', { class: 'sp-menu', role: 'menu', style: `left:${Math.round(r.right + 12)}px;top:${Math.round(r.top)}px` },
      chosen.map((l) => h('a', { role: 'menuitem', href: `#/sports/${l.key}`, class: l.key === cur ? 'on' : '', onclick: closeMenu }, h('b', {}, l.label), l.name !== l.label && h('span', {}, l.name))));
    document.body.append(menu);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', menuKey, true);
    const first = menu.querySelector('a'); if (first) first.focus();
  }
  // With several sports the items can outgrow the rail: they close up first, then the sports share one item with a menu
  let navObs = null;
  function fitNav() {
    const top = document.querySelector('#top'), nav = top && top.querySelector('nav');
    if (!nav) return;
    const over = () => nav.scrollHeight > nav.clientHeight + 1;
    const check = () => {
      top.classList.add('nav-measure');   // (sizes without their transitions, so what's measured is where they end up)
      top.classList.remove('crowded', 'sports-menu');
      if (over()) top.classList.add('crowded');
      if (over() && chosen.length > 1) top.classList.add('sports-menu');
      requestAnimationFrame(() => top.classList.remove('nav-measure'));
    };
    check();
    if (!navObs && window.ResizeObserver) { navObs = new ResizeObserver(() => requestAnimationFrame(check)); navObs.observe(top); }
  }

  return { view: open, openGame, openBox, renderNav, leagues: leagueList, teams, tonight, gameFor, isOn, timeOf };
})();
// (the NBA tab's name, for anything that still calls it)
const NBAView = { view: (sub, id) => SportsView.view('nba', sub, id), openGame: (g) => SportsView.openGame({ league: 'nba', ...g }), openBox: (g) => SportsView.openBox({ league: 'nba', ...g }) };

/**
 * A game's other channels in the order to stand by for the one picked: the same broadcast first (the same network, or the same
 * team's regional network, so a switch mid-game keeps the same commentary), then the rest best first. The server keeps the first
 * one it can on the other provider ready (lib/livesession.js).
 */
function sameBroadcastFirst(c, others) {
  const generic = (w) => !w || /^(Channel for this game|Guide lists this game)$/i.test(w) || /^\S+ (channel|slot)$/i.test(w) || /^Mentions /.test(w) || /^Live: /.test(w);
  const same = (x) => !generic(c.why) && x.why === c.why;
  return [...others.filter(same), ...others.filter((x) => !same(x))];
}
