'use strict';
/* A sports tab, one per league on the home bar (NBA, NFL, college football and basketball, NHL, MLB, WNBA; Settings > General).
   The day's games down the left (a football league goes by the week), the one picked on the right: its score by period, and every
   channel that carries it, best picture first. The teams have a tab of their own, laid out by conference and division. A team's page
   has its record and every game this season, and a played game opens its box score. College leagues show the Top 25 first, with each
   ranked team's number. The same page for every league.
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
  // ESPN draws each logo twice, and the usual one can vanish on a dark background (the Jets, the Giants): there, the one made for it.
  // The team-color cards and banners (onField) are dark in light mode too. A small college without one keeps the usual logo.
  const darkLogo = (url) => url.replace(/(\/teamlogos\/\w+)\/500\//, '$1/500-dark/');
  const logoImg = (t, cls = '', onField = false) => {
    if (!t || !t.logo) return h('span', { class: cls + ' nba-abbr' }, (t && t.abbr) || '?');
    const dark = onField || document.documentElement.dataset.mode !== 'light';
    const img = h('img', { class: cls, src: dark ? darkLogo(t.logo) : t.logo, alt: '', loading: 'lazy', draggable: 'false' });
    img.addEventListener('error', () => { img.src = t.logo; }, { once: true });
    return img;
  };
  const ranked = (t) => (t.rank ? `#${t.rank} ` : '');
  const record = (t) => (t.wins == null ? '' : `${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ''}${t.otl ? `-${t.otl}` : ''}`);

  // ---------- a game in words and colours ----------
  const isOn = (g) => g.state === 'live' && !g.postponed;
  const TH = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th' };
  const PART = { quarters: 'quarter', halves: 'half', periods: 'period' };
  /** The scoreboard's own shorthand ("4:12 - 3rd", "Q3 4:12", "End of 3rd", "Bot 7th") as { long, short }. */
  function clockOf(g, l = L) {
    const d = String(g.detail || '').trim(), part = PART[l.periods] || 'quarter';
    let m = d.match(/^(\d{0,2}:\d{2}(?:\.\d)?|\d{1,2}\.\d)\s*-\s*(.+)$/);
    if (!m && (m = d.match(/^[QPH](\d)\s+(\d{1,2}:\d{2})$/))) m = [0, m[2], TH[m[1]]];
    if (!m && (m = d.match(/^(\d(?:st|nd|rd|th))\s+(\d{1,2}:\d{2})$/))) m = [0, m[2], m[1]];
    if (m) return { long: /^\d(st|nd|rd|th)$/.test(m[2]) ? `${m[2]} ${part}, ${m[1]} left` : `${m[2].replace(/^OT$/, 'Overtime')}, ${m[1]} left`, short: `${m[2]} ${m[1]}` };
    m = d.match(/^End (?:of )?(\d\w\w)$/i); if (m) return { long: `End of the ${m[1]} ${part}`, short: `End ${m[1]}` };
    m = d.match(/^(Top|Bot|Mid|End)\w* (\d+\w\w)$/i); if (m) return { long: `${{ top: 'Top', bot: 'Bottom', mid: 'Middle', end: 'End' }[m[1].toLowerCase()]} of the ${m[2]}`, short: d };
    return { long: d || 'Under way', short: d || 'Live' };
  }
  const leadLine = (g) => {
    const a = g.away, b = g.home, na = a.short || a.nick || a.name, nb = b.short || b.nick || b.name, x = a.score ?? 0, y = b.score ?? 0;
    if (g.state === 'final') return x === y ? `Final: ${na} ${x}, ${nb} ${y}.` : `Final: ${x > y ? na : nb} won ${Math.max(x, y)} to ${Math.min(x, y)}.`;
    return x === y ? `Level at ${x}` : `${x > y ? na : nb} lead ${Math.max(x, y)} to ${Math.min(x, y)}`;
  };
  // Team colours with white on them: a pale one is deepened until white reads on it (3.2:1), and two alike are told apart
  const rgb = (c) => { const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const lum = (v) => { const [r, g, b] = v.map((x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const shade = (v, k) => v.map((x) => Math.round(k < 1 ? x * k : x + (255 - x) * (k - 1)));
  const css = (v) => `rgb(${v.join(' ')})`;
  function deep(c, other = 'rgb(58 63 85)') { let v = rgb(c); if (!v) return other; for (let i = 0; i < 12 && 1.05 / (lum(v) + 0.05) < 3.2; i++) v = shade(v, 0.88); if (lum(v) < 0.004) v = shade(v, 1.12); return css(v); }
  /** [away, home] */
  function colours(g) {
    const a = deep(g.away.color), b0 = deep(g.home.color, 'rgb(43 48 70)'), n = (x) => x.match(/\d+/g).map(Number), far = (x, y) => Math.hypot(...n(x).map((v, i) => v - n(y)[i]));
    return [a, far(a, b0) < 46 ? css(shade(n(b0), lum(n(b0)) > 0.05 ? 0.58 : 1.2)) : b0];
  }
  /** With what the teams list knows of each side (colour, logo, short name). */
  const dress = (g, byId, l = L) => {
    const side = (t) => { const k = byId.get(t.id) || {}; return { ...t, color: t.color || k.color, logo: t.logo || k.logo, short: k.short || t.nick || t.name }; };
    return { ...g, league: g.league || l.key, lg: l, away: side(g.away), home: side(g.home) };
  };
  const titleOf = (g) => `${g.away.short || g.away.nick || g.away.name} ${g.neutral ? 'vs' : 'at'} ${g.home.short || g.home.nick || g.home.name}`;

  /** A game on its two colours, cut on a slant: away left, home right, the score in scoreboard figures (or the logos, before it starts). */
  function gameCard(g, on, pick) {
    const played = g.state !== 'scheduled' && !g.postponed, [a, b] = colours(g);
    const lead = (t, o) => (g.state === 'final' ? t.winner || (t.score ?? 0) >= (o.score ?? 0) : true);
    const side = (t, o, cls) => h('span', { class: `gc-side ${cls}${played && !lead(t, o) ? ' lost' : ''}` }, played ? h('b', {}, String(t.score ?? 0)) : logoImg(t, 'gc-logo', true), h('span', {}, ranked(t) + (t.short || t.abbr)));
    return h('button', { class: `gc st-${g.state}${on ? ' picked' : ''}`, 'data-id': g.id, 'aria-pressed': String(!!on), style: `--a:${a};--b:${b}`, title: titleOf(g), onclick: () => pick(g) },
      side(g.away, g.home, 'away'), h('span', { class: 'gc-mid' }, h('span', { class: 'gc-when' + (isOn(g) ? ' live' : '') }, g.postponed ? 'Postponed' : isOn(g) ? clockOf(g, g.lg).short : g.state === 'final' ? (/OT|SO|F\//.test(g.detail) ? g.detail : 'Final') : timeOf(g.start)),
        g.note && h('small', {}, g.note)), side(g.home, g.away, 'home'));
  }

  /** The teams as the league is laid out. The NBA: East and West side by side, three divisions of five each. Other leagues: their
   *  conferences (and divisions, where the standings have them). College: a conference a box. In order of record where it's known. */
  const NBA_CONFS = [['East', 'Eastern Conference', ['Atlantic', 'Central', 'Southeast']], ['West', 'Western Conference', ['Northwest', 'Pacific', 'Southwest']]];
  function teamGrid(ts) {
    const hasRec = ts.some((t) => t.wins != null);
    const pct = (t) => (t.wins + t.losses ? (t.wins + (t.ties || 0) / 2) / (t.wins + t.losses + (t.ties || 0) + (t.otl || 0)) : 0);
    const order = (a, b) => (hasRec ? pct(b) - pct(a) || b.wins - a.wins : 0) || a.name.localeCompare(b.name);
    // (where a column has no room for the name, style.css shows the logo with the record under it; the name is on hover and read aloud)
    const tile = (t) => {
      const rec = t.wins != null ? record(t) : '', streak = /^[WLT]\d/.test(t.streak || '') ? t.streak : '';
      return h('a', { class: 'nba-team', href: `${home()}/team/${t.id}`, title: [t.name, rec, streak].filter(Boolean).join(', '), style: `--c:${t.color || '#555'}` },
        logoImg(t, 'nba-tlogo'),
        h('span', { class: 'nba-tname' }, h('b', {}, t.short || t.name), rec ? h('small', {}, rec, streak && h('i', { class: /^W/.test(streak) ? 'w' : 'l' }, ' ' + streak)) : h('small', { class: 'nba-tabbr' }, t.abbr)));
    };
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

  // college: a full day is a hundred games or more; the ones with a ranked team (or a note: a bowl, a tournament) first
  let showAll = false, tab = 0, panel = null;   // tab: how many days (weeks) from today, or 'teams'; panel: what's open on the right
  const notable = (g) => !!(g.home.rank || g.away.rank || g.note);
  const monthDay = (d) => d.toLocaleDateString([], { month: 'long', day: 'numeric' });
  /** Live first, then what's still to come, then what's over (a day gone by: as it was played). */
  const ORDER = { live: 0, scheduled: 1, final: 2 };

  async function leagueHome() {
    const my = ++token, root = view(), days = L.weekly ? 7 : 1;
    clearInterval(pageTimer); if (panel) panel.stop(); panel = null;
    const d0 = startOfDay(); if (tab !== 'teams') d0.setDate(d0.getDate() + tab * days);
    const d1 = new Date(d0); d1.setDate(d0.getDate() + days); const last = new Date(d1); last.setDate(last.getDate() - 1);
    const tabs = [[-1, L.weekly ? 'Last week' : 'Yesterday'], [0, L.weekly ? 'This week' : 'Today'], [1, L.weekly ? 'Next week' : 'Tomorrow'], ['teams', 'Teams']];
    setPage(tab === 'teams' ? `${L.name} teams` : L.weekly ? `${L.label}, ${monthDay(d0)} to ${last.getMonth() === d0.getMonth() ? last.getDate() : monthDay(last)}` : dayName(d0),
      h('div', { class: 'tabs gd-tabs', role: 'group', 'aria-label': 'Day' }, tabs.map(([k, label]) => h('button', { type: 'button', class: 'tab' + (tab === k ? ' on' : ''), 'aria-pressed': String(tab === k), onclick: () => { tab = k; leagueHome(); } }, label))));
    if (tab === 'teams') return teamsTab(my, root);

    const list = h('section', { class: 'gd-list', 'aria-label': 'Games' }, [0, 1, 2, 3].map(() => h('div', { class: 'skel gc-skel' })));
    const side = h('section', { class: 'gd-panel' }), page = h('div', { class: 'gd' }, list, side);
    root.replaceChildren(page);
    const wide = () => page.clientWidth >= 960;   // (no room for both: a game opens over the list instead)
    let picked = null, seen = '', first = null;
    side.hidden = !wide();
    const fit = new ResizeObserver(() => {   // the window got wider or narrower: the panel comes or goes with the room for it
      if (!page.isConnected || my !== token) return fit.disconnect();
      side.hidden = !first || !wide(); if (first && !side.hidden && !panel) open(picked || first);
    });
    const open = (g, byHand) => {
      if (!wide()) { if (byHand) openGame(g); return; }
      if (panel && picked && picked.id === g.id) return;
      picked = g; list.querySelectorAll('.gc').forEach((c) => { const on = c.dataset.id === String(g.id); c.classList.toggle('picked', on); c.setAttribute('aria-pressed', String(on)); });
      if (panel) panel.stop();
      panel = gamePanel(side, g, L); side.scrollTop = 0;
    };
    const paint = async () => {
      let r; const [ts] = await Promise.all([teams().catch(() => []), api(`/sports/today?${q()}&from=${+d0}&to=${+d1}`).then((x) => { r = x; }, (e) => { r = e; })]);
      if (my !== token) return;
      if (r instanceof Error) { if (!seen) list.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the games: ' + r.message)); return; }
      const byId = new Map(ts.map((t) => [t.id, t])), later = !r.games.length && r.next && tab === 0;
      const all = (r.games.length ? r.games : later ? r.next.games : []).map((g) => dress(g, byId));
      const span = L.weekly ? ['last week', 'this week', 'next week'][tab + 1] : ['yesterday', 'today', 'tomorrow'][tab + 1];
      const many = L.college && all.length > 12 && all.some(notable), show = many && !showAll ? all.filter(notable) : all;
      const sig = JSON.stringify([all, showAll]);
      if (sig !== seen) {   // (nothing new: the cards stay as they are, focus and all)
        seen = sig;
        const focused = document.activeElement && list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
        const byDay = new Map();
        for (const g of show) { const k = startOfDay(new Date(g.start)).getTime(); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(g); }
        const cards = (gs) => [...gs].sort((x, y) => ORDER[x.state] - ORDER[y.state] || x.start - y.start).map((g) => gameCard(g, picked && picked.id === g.id, (x) => open(x, true)));
        list.replaceChildren(...[
          !r.games.length && h('p', { class: 'gd-none' }, later ? `No games ${span}. The next ones are on ${dayName(r.next.from)}.` : `No games ${span}${tab === 0 ? ' or in the next week' : ''}.`),
          many && h('div', { class: 'seg gd-seg', role: 'group' }, [[false, `Top 25 and featured (${all.filter(notable).length})`], [true, `All games (${all.length})`]].map(([v, label]) => h('button', { type: 'button', class: showAll === v ? 'on' : '', 'aria-pressed': String(showAll === v), onclick: () => { showAll = v; paint(); } }, label))),
          ...(L.weekly && byDay.size > 1 ? [...byDay].flatMap(([k, gs]) => [h('h2', { class: 'gd-day' }, dayName(k)), ...cards(gs)]) : cards(show))].filter(Boolean));
        side.hidden = !show.length || !wide();
        if (focused) { const c = list.querySelector(`[data-id="${CSS.escape(focused)}"]`); if (c) c.focus({ preventScroll: true }); }
      }
      first = [...show].sort((x, y) => ORDER[x.state] - ORDER[y.state] || (x.state === 'final' ? 0 : x.start - y.start))[0];
      if (first && !picked) open(first);
      clearInterval(pageTimer);
      if (all.some(isOn)) pageTimer = setInterval(() => { if (my === token && page.isConnected) { if (!document.hidden) paint(); } else clearInterval(pageTimer); }, 30000);
    };
    await paint(); fit.observe(page);
  }
  async function teamsTab(my, root) {
    const box = h('section', { class: 'nba-teams' }, h('div', { class: 'nba-confs' }, [0, 1].map(() => h('div', { class: 'skel nba-skel-conf' }))));
    root.replaceChildren(box);
    try { const ts = await teams(); if (my === token) box.replaceChildren(ts.length ? teamGrid(ts) : h('p', { class: 'subtle' }, 'No teams listed.')); }
    catch (e) { if (my === token) box.replaceChildren(h('div', { class: 'notice warn' }, 'Couldn’t load the teams: ' + e.message)); }
  }

  // ---------- a team's season ----------
  async function teamPage(id) {
    const my = ++token, root = view();
    clearInterval(pageTimer); if (panel) panel.stop(); panel = null;
    const back = h('a', { class: 'btn ghost', href: home() }, `All ${L.label} games`);
    setPage(L.name, back);
    root.replaceChildren(h('div', { class: 'skel nba-skel-banner' }), h('div', { class: 'nba-list' }, [0, 1, 2, 3, 4, 5].map(() => h('div', { class: 'skel nba-skel-row' }))));
    let r;
    try { r = await api(`/sports/team?${q()}&id=${encodeURIComponent(id)}`); } catch (e) { if (my === token) root.replaceChildren(h('div', { class: 'notice warn' }, e.message)); return; }
    if (my !== token) return;
    const t = r.team;
    const played = r.games.filter((g) => g.state !== 'scheduled'), upcoming = r.games.filter((g) => g.state === 'scheduled');
    const row = (g) => {
      const isHome = g.home.id === String(t.id), us = isHome ? g.home : g.away, them = isHome ? g.away : g.home;
      const tie = g.state === 'final' && !us.winner && !them.winner && us.score != null && us.score === them.score;
      const result = g.postponed ? h('span', { class: 'subtle' }, 'Postponed')
        : g.state === 'scheduled' ? h('span', { class: 'subtle' }, timeOf(g.start))
          : h('span', { class: 'nba-res ' + (g.state === 'live' ? 'st-live' : us.winner ? 'w' : tie ? '' : 'l') }, h('b', {}, g.state === 'live' ? 'Live' : us.winner ? 'W' : tie ? 'T' : 'L'), ` ${us.score ?? ''}–${them.score ?? ''}`);
      return h('button', { class: 'nba-row', onclick: () => (g.state === 'scheduled' ? openGame(g) : openBox(g)), title: g.state === 'scheduled' ? 'Where to watch' : 'Box score' },
        h('span', { class: 'nba-date' }, new Date(g.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })),
        h('span', { class: 'nba-opp' }, h('small', {}, isHome ? 'vs' : g.neutral ? 'vs' : '@'), logoImg(them, 'nba-mini'), h('span', {}, ranked(them) + them.name, g.note && h('small', { class: 'subtle' }, ` (${g.note})`))),
        result);
    };
    root.replaceChildren(...[
      h('div', { class: 'nba-banner', style: `--c:${deep(t.color)}` }, logoImg(t, 'nba-blogo', true),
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
    const card = h('div', { class: 'gm-card bx-card', role: 'dialog', 'aria-label': 'Box score' }, h('button', { class: 'gm-close pbtn', 'aria-label': 'Close', onclick: closeModal }, closeIcon()), body);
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
          ...(a.dnp && basketball ? [h('td', { colspan: cols.length, class: 'subtle' }, (a.reason || 'Did not play').replace(/^DNP-?\s*(.*)$/i, (m, why) => 'Did not play' + (why ? ': ' + why.toLowerCase() : '')))] : cols.map((i) => h('td', { class: key(i) }, a.stats[i] ?? ''))));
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
        h('div', { class: 'gm-status' }, b.state === 'live' && h('span', { class: 'livetag' }, 'Live'), b.state === 'live' ? clockOf(b, l).long : (b.detail || 'Final'),
          b.start && h('small', {}, new Date(b.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))),
        h('div', { class: 'bx-scroll' }, h('table', { class: 'bx-lines' }, h('thead', {}, h('tr', {}, h('th', {}), ...names.map((x) => h('th', {}, x)), h('th', {}, 'T'))),
          h('tbody', {}, lineRow(A), lineRow(H)))),
        ...[A, H].map((t) => h('section', { class: 'bx-team' }, h('h3', {}, logoImg(t, 'nba-mini'), t.name), players(t))));
      if (b.state === 'live' && !refreshTimer) refreshTimer = setInterval(() => (modal ? paint() : closeModal()), 30000);
    };
    await paint();
  }

  // ---------- the game card ----------
  let modal = null;
  const closeIcon = () => { const x = h('span'); setIcon(x, 'close'); return x; };
  let modalPanel = null;
  function closeModal() { if (modalPanel) { modalPanel.stop(); modalPanel = null; } clearInterval(refreshTimer); refreshTimer = null; if (modal) { modal.remove(); modal = null; } document.removeEventListener('keydown', onKey, true); }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeModal(); } }

  const until = (ms) => {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'any moment now';
    if (m < 60) return `in ${m} min`;
    if (m < 48 * 60) return `in ${Math.floor(m / 60)} h ${m % 60} min`;
    return `in ${Math.round(m / 1440)} days`;
  };

  const play1 = () => { const x = h('span', { style: 'display:contents' }); setIcon(x, 'play'); return x; };
  const chanName = (c) => c.name.replace(/^\s*(?:[A-Za-z0-9+]{1,5}\s*\||[A-Z]{2,3}:\s)\s*/, '');
  /** What a feed's picture is, measured ("1080p60 · 5.2 Mbit/s") or going by its name ("HD"). */
  const sharpness = (c) => {
    if (c.failed) return ['Not on'];
    if (c.placeholder) return ['Not on yet'];
    const [pic, rate] = String(c.quality || '').split(' · '), m = /^(\d+[pi])(\d+)$/.exec(pic);
    return [m ? `${m[1]} at ${m[2]}` : pic || 'Not measured yet', rate && h('small', {}, rate)].filter(Boolean);
  };
  const pickOf = (c) => ({ id: c.id, num: c.num, name: c.name, logo: c.logo });
  // the rest of the game's channels go along, best first: ↑/↓ step through them, and a channel that won't play falls through to the next
  const watchFeed = (c, streams) => { closeModal(); Live.watchChannel(pickOf(c), sameBroadcastFirst(c, streams.filter((x) => x.id !== c.id && !x.failed)).map(pickOf)); };
  /** Straight to the best channel for a game (Home's Watch live); its page when there's none. */
  async function watchBest(g) {
    const l = g.lg || (await leagueInfo(g.league || 'nba')) || L;
    let info; try { info = await api(`/sports/game?${q(l)}&id=${g.id}&start=${g.start}`); } catch (e) { toast(e.message); return; }
    const c = (info.streams || []).find((x) => !x.failed);
    if (c) watchFeed(c, info.streams); else openGame(g);
  }

  /** One game, kept up to date in `box`: its name and clock, the best feed, the score by period, and every channel that carries it.
   *  On a league's page it's the right-hand side; from anywhere else it opens over the page (openGame). Returns { stop }. */
  function gamePanel(box, g0, l) {
    let info = null, lines = null, alive = true, timer = null, sig = '', more = false;
    const here = () => alive && box.isConnected;
    const part = { quarters: 'Score by quarter', halves: 'Score by half', periods: 'Score by period', innings: 'Score by inning' }[l.periods] || 'Score';
    function linesTable(g) {
      const [A, H] = (lines && lines.teams) || [];
      if (!A || !H) return null;
      const n = Math.max(A.lines.length, H.lines.length); if (!n) return null;
      const names = lines.periods && lines.periods.length === n ? lines.periods : fallbackPeriods(l.periods, n), short = (x) => { const m = /^[QP](\d)$|^(\d)H$/.exec(x); return m ? TH[m[1] || m[2]] : x; };
      const row = (t, mine) => h('tr', {}, h('th', { scope: 'row' }, mine.short || mine.name), ...Array.from({ length: n }, (_, i) => h('td', {}, t.lines[i] ?? '')), h('td', { class: 'tot' }, String(t.score ?? '')));
      return h('div', { class: 'bx-scroll' }, h('table', { class: 'gd-lines' }, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, part), ...names.map((x) => h('th', { scope: 'col' }, short(x))), h('th', { scope: 'col' }, 'Total'))),
        h('tbody', {}, row(A, g.away), row(H, g.home))));
    }
    const record = (c, g) => async () => {
      // the game's other channels go along: when it starts, the recording takes one on the provider that isn't being watched
      const alts = sameBroadcastFirst(c, info.streams.filter((x) => x.id !== c.id && !x.failed)).map((x) => x.id);
      try { await api('/dvr/record', { channelId: c.id, name: `${g.away.abbr} @ ${g.home.abbr}`, start: g.start, end: info.ends, padded: true, alts }); toast('Recording scheduled. It’s in Downloads.'); }
      catch (e) { toast(e.message); }
    };
    function feeds(g) {
      if (g.state === 'final' || g.postponed) return [];
      const say = (text, ...x) => [h('div', { class: 'gd-feeds' }, h('h3', {}, 'Feeds for this game'), h('p', {}, text), ...x)];
      if (!info) return say('Finding the channels that carry it…');
      if (info.error) return say(`Couldn’t look for channels: ${info.error}`);
      if (!info.hasLive) return say('Add your Live TV provider and the channels carrying this game show up here.', h('a', { class: 'btn ghost', href: '#/settings/live/providers', onclick: closeModal }, 'Open Settings'));
      if (!info.streams.length) return say(`No channel in your Live TV list looks like it carries this game${g.broadcasts.length ? ` (${g.broadcasts.join(', ')})` : ''}.${g.state === 'scheduled' ? ' Providers often add theirs shortly before the start.' : ''}`);
      const two = (info.providers || []).length > 1, prov = (c) => ((info.providers || []).find((p) => p.idx === (c.p || 0)) || {}).label || '';
      const list = more ? info.streams : info.streams.slice(0, 7);
      const row = (c) => h('tr', { class: c.failed || c.placeholder ? 'off' : '' }, h('td', {}, h('b', {}, chanName(c)), (c.guide || c.why) && h('small', {}, c.guide || c.why)), two && h('td', {}, prov(c)), h('td', {}, ...sharpness(c)),
        h('td', { class: 'do' }, h('button', { class: 'btn ghost ico-only', title: `Record this game from ${chanName(c)}`, 'aria-label': `Record this game from ${chanName(c)}`, onclick: record(c, g) }, (() => { const x = h('span'); setIcon(x, 'rec'); return x; })()), h('button', { class: 'btn ghost', 'data-feed': c.id, onclick: () => watchFeed(c, info.streams) }, isOn(g) ? 'Watch' : 'Open')));
      return say(info.measuring > 0 ? `Best picture first. ${info.measuring} more being checked; you can start watching now.` : 'Best picture first. If the one you’re watching dies, StreamSnap moves to the next.',
        h('table', { class: 'gd-table' }, h('thead', {}, h('tr', {}, ['Channel', two && 'Provider', 'Picture', ''].filter((x) => x !== false).map((x) => h('th', { scope: 'col' }, x)))), h('tbody', {}, list.map(row))),
        info.streams.length > list.length && h('button', { class: 'btn ghost', onclick: () => { more = true; render(); } }, `Show ${info.streams.length - list.length} more`));
    }
    function render() {
      if (!alive) return;
      const g = info && info.game ? { ...g0, ...info.game, away: { ...g0.away, ...info.game.away, short: g0.away.short, color: g0.away.color }, home: { ...g0.home, ...info.game.home, short: g0.home.short, color: g0.home.color } } : g0;
      const now = JSON.stringify([g, info && [info.streams, info.measuring, info.error], lines && lines.teams.map((t) => [t.lines, t.score]), more, g.state === 'scheduled' ? Math.floor(Date.now() / 60000) : 0]);
      if (now === sig) return; sig = now;
      const best = info && info.streams && info.streams.find((c) => !c.failed);
      const on = g.broadcasts && g.broadcasts.length ? ` On ${g.broadcasts.join(', ')}.` : '', day = new Date(g.start), today = startOfDay(day).getTime() === startOfDay().getTime();
      const when = g.postponed ? 'Postponed.' : isOn(g) ? `${clockOf(g, l).long}.${on}` : g.state === 'final' ? leadLine(g) : `${today ? (day.getHours() >= 17 ? 'Tonight' : 'Today') : day.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })} at ${timeOf(g.start)}, ${START[l.sport] || 'starts'} ${until(g.start - Date.now())}.${on}`;
      const cta = g.state === 'final' ? h('button', { class: 'btn big', onclick: () => openBox(g) }, 'Box score')
        : best ? h('button', { class: 'btn big', onclick: () => watchFeed(best, info.streams) }, play1(), isOn(g) ? 'Watch the best feed' : 'Open the best feed') : null;
      const focus = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.feed : null;
      box.setAttribute('aria-label', titleOf(g));
      box.replaceChildren(...[
        h('div', { class: 'gd-head' }, h('div', {}, h('h2', {}, titleOf(g)), h('p', {}, when), h('p', { class: 'more' }, [g.note, g.venue, ...[g.away, g.home].map((t) => t.record && `${t.short || t.nick || t.name} ${t.record}`)].filter(Boolean).join(', '))),
          h('div', { class: 'row' }, cta, isOn(g) && lines && h('button', { class: 'btn big ghost', onclick: () => openBox(g) }, 'Box score'))),
        g.state !== 'scheduled' && linesTable(g), ...feeds(g)].filter(Boolean));
      if (focus) { const b = box.querySelector(`[data-feed="${focus}"]`); if (b) b.focus({ preventScroll: true }); }
    }
    async function update() {
      const g = (info && info.game) || g0;
      await Promise.allSettled([
        api(`/sports/game?${q(l)}&id=${g0.id}&start=${g0.start}`).then((x) => { info = x; render(); }, (e) => { if (!info) { info = { error: e.message, streams: [] }; render(); } }),
        g.state !== 'scheduled' && !g.postponed && api(`/sports/boxscore?${q(l)}&id=${g0.id}`).then((x) => { lines = x; render(); }, () => {})]);
      // (it started, or ended, since the list was made: its score by period comes along now)
      if (here() && !lines && g.state === 'scheduled' && info && info.game && info.game.state !== 'scheduled') await api(`/sports/boxscore?${q(l)}&id=${g0.id}`).then((x) => { lines = x; render(); }, () => {});
    }
    async function run() {
      render(); await update();
      // channels being checked: look again every couple of seconds until the ranking settles (most checks take one to three seconds)
      for (let i = 0; i < 20 && here() && info && info.measuring > 0; i++) { await new Promise((r) => setTimeout(r, 2000)); if (here() && !document.hidden) await update(); }
      const tick = () => { timer = setTimeout(async () => { if (!here()) return; if (!document.hidden && !document.body.classList.contains('playing')) await update(); if (here() && !(info && info.game && info.game.state === 'final')) tick(); }, 30000); };
      if (here() && !(info && info.game && info.game.state === 'final')) tick();
    }
    run();
    return { stop() { alive = false; clearTimeout(timer); } };
  }

  async function openGame(g0) {
    closeModal();
    const l = (g0.league && (await leagueInfo(g0.league))) || L, ts = await Promise.race([teams(l).catch(() => []), new Promise((r) => setTimeout(() => r([]), 400))]);
    const g = g0.lg ? g0 : dress(g0, new Map(ts.map((t) => [t.id, t])), l);
    const body = h('div', { class: 'gm-body gd-panel' });
    modal = h('div', { class: 'gm-back', onclick: (e) => { if (e.target === modal) closeModal(); } }, h('div', { class: 'gm-card wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': titleOf(g) },
      h('button', { class: 'gm-close pbtn', 'aria-label': 'Close', onclick: closeModal }, closeIcon()), body));
    document.body.append(modal);
    document.addEventListener('keydown', onKey, true);
    modalPanel = gamePanel(body, g, l);
  }

  addEventListener('hashchange', () => { closeModal(); clearInterval(pageTimer); if (panel) panel.stop(); panel = null; });

  /** #/sports/<league>, or #/sports/<league>/team/<id> */
  async function open(key, sub, id) {
    const l = await leagueInfo(key || 'nba');
    if (!l) { view().replaceChildren(h('div', { class: 'notice warn' }, 'There’s no such sport here.')); return; }
    if (l.key !== L.key) { showAll = false; tab = 0; }
    L = l;
    return sub === 'team' && id ? teamPage(id) : leagueHome();
  }

  // ---------- today's games of the leagues on the rail (Home's live game, and the teams on a game's programme in the guide) ----------
  let gamesC = { at: 0, list: [], p: null }, gotChosen; const chosenYet = new Promise((r) => { gotChosen = r; });   // (Home can ask before the rail knows its sports)
  /** Every chosen league's games today, in order of start; kept for `maxAge`. */
  function tonight(maxAge = 60000) {
    if (gamesC.p) return gamesC.p;
    if (Date.now() - gamesC.at < maxAge) return Promise.resolve(gamesC.list);
    const d0 = startOfDay(), d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
    gamesC.p = Promise.race([chosenYet, new Promise((r) => setTimeout(r, 5000))]).then(() => Promise.allSettled(chosen.map(async (l) => {
      const [r, ts] = await Promise.all([api(`/sports/today?${q(l)}&from=${+d0}&to=${+d1}`), teams(l).catch(() => [])]);
      const byId = new Map(ts.map((t) => [t.id, t]));
      return r.games.map((g) => dress(g, byId, l));
    }))).then((rs) => { gamesC = { at: Date.now(), list: rs.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).sort((x, y) => x.start - y.start), p: null }; return gamesC.list; });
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
    chosen = (tabs || ['nba']).map((key) => all.find((x) => x.key === key)).filter(Boolean); gamesC.at = 0; gotChosen();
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

  return { view: open, openGame, openBox, renderNav, leagues: leagueList, teams, tonight, gameFor, isOn, timeOf, clockOf, leadLine, colours, watchBest, notable, logoImg };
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
