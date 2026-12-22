'use strict';
/* A game in words and colors, and how a league's teams and box scores are laid out: shared by the desktop's sports pages (sports.js) and
   the phone's (mobile/Sports.js). Nothing here touches a page. */
const GameLook = (() => {
  const START = { basketball: 'tip-off', football: 'kickoff', hockey: 'puck drop', baseball: 'first pitch' };
  const isOn = (g) => g.state === 'live' && !g.postponed;
  /** Live first, then what's still to come, then what's over. */
  const ORDER = { live: 0, scheduled: 1, final: 2 };
  // college: a full day is a hundred games or more; the ones with a ranked team (or a note: a bowl, a tournament) first
  const notable = (g) => !!(g.home.rank || g.away.rank || g.note);
  const TH = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th' };
  const PART = { quarters: 'quarter', halves: 'half', periods: 'period' };
  /** The scoreboard's own shorthand ("4:12 - 3rd", "Q3 4:12", "End of 3rd", "Bot 7th") as { long, short }. @param periods  the league's (quarters, halves…) */
  function clockOf(g, periods) {
    const d = String(g.detail || '').trim(), part = PART[periods] || 'quarter';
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
  const until = (ms) => {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'any moment now';
    if (m < 60) return `in ${m} min`;
    if (m < 48 * 60) return `in ${Math.floor(m / 60)} h ${m % 60} min`;
    return `in ${Math.round(m / 1440)} days`;
  };
  const titleOf = (g) => `${g.away.short || g.away.nick || g.away.name} ${g.neutral ? 'vs' : 'at'} ${g.home.short || g.home.nick || g.home.name}`;
  const ranked = (t) => (t.rank ? `#${t.rank} ` : '');
  const record = (t) => (t.wins == null ? '' : `${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ''}${t.otl ? `-${t.otl}` : ''}`);
  const streak = (t) => (/^[WLT]\d/.test(t.streak || '') ? t.streak : '');
  // ESPN draws each logo twice, and the usual one can vanish on a dark background (the Jets, the Giants): there, the one made for it.
  const darkLogo = (url) => url.replace(/(\/teamlogos\/\w+)\/500\//, '$1/500-dark/');

  // Team colours with white on them: a pale one is deepened until white reads on it (3.2:1), and two alike are told apart
  const rgb = (c) => { const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const lum = (v) => { const [r, g, b] = v.map((x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const shade = (v, k) => v.map((x) => Math.round(k < 1 ? x * k : x + (255 - x) * (k - 1)));
  const css = (v) => `rgb(${v.join(', ')})`;
  function deep(c, other = 'rgb(58, 63, 85)') { let v = rgb(c); if (!v) return other; for (let i = 0; i < 12 && 1.05 / (lum(v) + 0.05) < 3.2; i++) v = shade(v, 0.88); if (lum(v) < 0.004) v = shade(v, 1.12); return css(v); }
  /** [away, home] */
  function colours(g) {
    const a = deep(g.away.color), b0 = deep(g.home.color, 'rgb(43, 48, 70)'), n = (x) => x.match(/\d+/g).map(Number), far = (x, y) => Math.hypot(...n(x).map((v, i) => v - n(y)[i]));
    return [a, far(a, b0) < 46 ? css(shade(n(b0), lum(n(b0)) > 0.05 ? 0.58 : 1.2)) : b0];
  }
  /** With what the teams list knows of each side (colour, logo, short name). @param l  the league: { key, periods, sport, … } */
  const dress = (g, byId, l) => {
    const side = (t) => { const k = byId.get(t.id) || {}; return { ...t, color: t.color || k.color, logo: t.logo || k.logo, short: k.short || t.nick || t.name }; };
    return { ...g, league: g.league || l.key, lg: l, away: side(g.away), home: side(g.home) };
  };

  /** The teams as the league is laid out: [{ title, divs: [{ title, teams }] }]. The NBA: East and West, three divisions of five each.
   *  Other leagues: their conferences (and divisions, where the standings have them). Nothing known: one untitled group. In order of
   *  record where it's known. */
  const NBA_CONFS = [['Eastern Conference', ['Atlantic', 'Central', 'Southeast']], ['Western Conference', ['Northwest', 'Pacific', 'Southwest']]];
  function layout(ts, key) {
    const hasRec = ts.some((t) => t.wins != null);
    const pct = (t) => (t.wins + t.losses ? (t.wins + (t.ties || 0) / 2) / (t.wins + t.losses + (t.ties || 0) + (t.otl || 0)) : 0);
    const order = (a, b) => (hasRec ? pct(b) - pct(a) || b.wins - a.wins : 0) || a.name.localeCompare(b.name);
    if (key === 'nba' && ts.every((t) => t.conf && t.div)) return NBA_CONFS.map(([title, divs]) => ({ title, divs: divs.map((d) => ({ title: d, teams: ts.filter((t) => t.div === d).sort(order) })) }));
    if (key === 'nba' || !ts.some((t) => t.conf)) return [{ title: '', divs: [{ title: '', teams: key === 'nba' ? ts : [...ts].sort(order) }] }];   // (a team ESPN renamed or added: just the grid)
    const confs = [...new Set(ts.map((t) => t.conf || 'Other'))].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
    return confs.map((conf) => {
      const mine = ts.filter((t) => (t.conf || 'Other') === conf), divs = [...new Set(mine.map((t) => t.div).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      return { title: conf, divs: divs.length > 1 ? divs.map((d) => ({ title: d.replace(conf, '').trim() || d, teams: mine.filter((t) => t.div === d).sort(order) })) : [{ title: '', teams: mine.sort(order) }] };
    });
  }

  // ---- box scores ----
  const KEEP = ['MIN', 'PTS', 'REB', 'AST', 'FG', '3PT', 'FT', 'STL', 'BLK', 'TO', 'PF', '+/-', 'OREB', 'DREB'];   // basketball: most useful first
  const HOCKEY_SKATER = ['G', 'A', '+/-', 'SOG', 'HT', 'BS', 'TK', 'GV', 'PIM', 'FO%', 'TOI', 'SHFT'];
  const HOCKEY_GOALIE = ['GA', 'SA', 'SV', 'SV%', 'TOI', 'PIM'];
  const isBasketball = (grp) => grp.labels.includes('PTS') && grp.labels.includes('REB');
  /** Which of a table's columns to show, as indexes, in order. (hockey lists 21 a skater, most of them time splits) */
  function columns(grp) {
    const keep = isBasketball(grp) ? KEEP : grp.labels.includes('SOG') && grp.labels.includes('TOI') ? HOCKEY_SKATER : grp.labels.includes('SV%') ? HOCKEY_GOALIE : null;
    const idx = keep ? keep.map((k) => grp.labels.indexOf(k)).filter((i) => i >= 0) : [];
    return idx.length ? idx : grp.labels.map((_, i) => i);
  }
  const fallbackPeriods = (kind, n) => Array.from({ length: n }, (_, i) => (kind === 'innings' ? String(i + 1) : kind === 'halves' ? (i < 2 ? `${i + 1}H` : 'OT')
    : kind === 'periods' ? (i < 3 ? `P${i + 1}` : 'OT') : i < 4 ? `Q${i + 1}` : i === 4 ? 'OT' : `${i - 3}OT`));
  /** The headings over a score by period: "1st, 2nd, …". */
  const periodNames = (kind, n, given) => (given && given.length === n ? given : fallbackPeriods(kind, n)).map((x) => { const m = /^[QP](\d)$|^(\d)H$/.exec(x); return m ? TH[m[1] || m[2]] : x; });

  const plain = (x) => ` ${String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  /** The game a programme shows, when its text names both teams and the times fit. */
  function gameFor(games, text, start, end) {
    const t = plain(text);
    const names = (x) => [x.nick, x.short, x.name, x.nick && x.name ? x.name.replace(x.nick, '') : ''].map(plain).filter((n) => n.trim().length > 2);
    return games.find((g) => g.start > start - 90 * 60000 && g.start < end && [g.away, g.home].every((x) => names(x).some((n) => t.includes(n)))) || null;
  }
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
  /** The game for the top of Home: one that's on (`keep`, the one shown so far, while it is; else the closest), or one starting within three hours. */
  function heroGame(all, keep, now = Date.now()) {
    const main = (gs) => { const top = gs.filter((g) => !(g.lg && g.lg.college) || notable(g)); return top.length ? top : gs; };
    const live = main(all.filter(isOn)), gap = (g) => Math.abs((g.home.score || 0) - (g.away.score || 0));
    return live.find((g) => g.id === keep) || [...live].sort((a, b) => gap(a) - gap(b))[0]
      || main(all.filter((g) => g.state === 'scheduled' && !g.postponed && g.start - now < 3 * 3600000 && g.start > now - 1800000))[0] || null;
  }
  const PROVIDER_PREFIX = /^\s*(?:[A-Za-z0-9+]{1,5}\s*\||[A-Z]{2,3}:\s)\s*/;
  const chanName = (c) => c.name.replace(PROVIDER_PREFIX, '');

  return { START, ORDER, TH, isOn, notable, clockOf, leadLine, until, titleOf, ranked, record, streak, darkLogo, deep, colours, dress, layout, columns, isBasketball, fallbackPeriods, periodNames, gameFor, chanName, sameBroadcastFirst, heroGame };
})();
if (typeof module !== 'undefined') module.exports = GameLook;
