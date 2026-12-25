// Sports, one page for every league chosen in Settings: the day's games (a football league goes by the week), the teams by conference
// and division, a team's season, a game's channels best picture first, and box scores. The words, team colors and layouts are the
// desktop's own (public/gamelook.js), and so is the way a game's channels are found (sportsdata.js).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Image, ScrollView, Text, View } from 'react-native';
import * as look from '../public/gamelook';
import { providerName } from './catalog';
import { listings } from './epg';
import * as sports from './sportsdata';
import { Button, C, CD, Choices, F, Header, LiveChip, Notice, Section, Segments, Sheet, Slant, Tap, clock, s, useBack, useMinute, useRequest } from './ui';

const league = key => sports.league(key);
const dayName = ms => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
const monthDay = ms => new Date(ms).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
const letters = t => (t && t.abbr) || '?';

/** A team's logo: the one drawn for dark backgrounds there, else its letters. `field`: on a team's own color, dark in either mode. */
export function Logo({ team, size = 40, field }) {
  const plain = /^https?:/.test(team?.logo || '') ? team.logo.replace(/^http:\/\/(?!10\.|127\.|localhost)/, 'https://') : '';
  const [tries, miss] = useState(0), dark = field || !C.light, uri = tries === 0 && dark ? look.darkLogo(plain) : plain;
  if (!plain || tries > 1) return <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
    <Text style={{ fontFamily: F.c, fontSize: size * 0.5, color: field ? '#fff' : C.ink }}>{letters(team)}</Text></View>;
  return <Image source={{ uri }} style={{ width: size, height: size }} resizeMode="contain" onError={() => miss(n => n + (dark ? 1 : 2))} />;
}

/** A game on its two colors, cut on a slant: away left, home right, the score in scoreboard figures (or the logos, before it starts). */
export function GameCard({ game: g, onPress, picked, tall }) {
  const played = g.state !== 'scheduled' && !g.postponed, on = look.isOn(g), [a, b] = look.colours(g);
  const lead = (t, o) => g.state !== 'final' || t.winner || (t.score ?? 0) >= (o.score ?? 0);
  const side = (t, o, home) => <View style={[s.flex, { gap: 3, alignItems: home ? 'flex-end' : 'flex-start', opacity: played && !lead(t, o) ? 0.72 : 1 }]}>
    {played ? <Text style={{ fontFamily: F.c, fontSize: 40, lineHeight: 42, color: '#fff', fontVariant: ['tabular-nums'] }}>{t.score ?? 0}</Text> : <Logo team={t} size={40} field />}
    <Text numberOfLines={1} style={{ fontFamily: F.sb, fontSize: 15, lineHeight: 19, color: '#fff' }}>{look.ranked(t) + (t.short || t.abbr)}</Text>
  </View>;
  const when = g.postponed ? 'Postponed' : on ? look.clockOf(g, g.lg.periods).short : g.state === 'final' ? (/OT|SO|F\//.test(g.detail) ? g.detail : 'Final') : clock(g.start);
  return <Tap label={`${look.titleOf(g)}, ${when}`} selected={picked} onPress={onPress} style={{ borderRadius: 16, borderWidth: picked ? 2 : 0, borderColor: C.ink }}>
    <Slant left={a} right={b} style={{ borderRadius: picked ? 14 : 16, minHeight: tall ? 116 : 92, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 18, paddingVertical: 10, gap: 8 }}>
      {side(g.away, g.home)}
      <View style={{ alignItems: 'center', gap: 4, maxWidth: '40%' }}>
        <View style={{ backgroundColor: on ? CD.live : CD.bg, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 }}>
          <Text style={{ fontFamily: F.n, fontSize: 15, lineHeight: 19, color: on ? CD.liveInk : '#fff' }}>{when}</Text></View>
        {!!g.note && <Text numberOfLines={2} style={{ fontFamily: F.m, fontSize: 11, lineHeight: 14, color: '#fff', textAlign: 'center' }}>{g.note}</Text>}
      </View>
      {side(g.home, g.away, true)}
    </Slant>
  </Tap>;
}

/** A table of figures that scrolls sideways, its first column staying put. */
function Table({ head, rows, first = 110, cell = 44, strong }) {
  const line = i => i > 0 ? { borderTopWidth: 1, borderColor: C.line } : null;
  return <View style={{ flexDirection: 'row' }}>
    <View style={{ width: first }}>{[head, ...rows].map((r, i) => <View key={i} style={[{ height: r.section ? 34 : 40, justifyContent: 'center' }, line(i)]}>
      <Text numberOfLines={1} style={i && !r.section ? [s.name, { fontSize: 14 }] : s.small}>{r.name}{!!r.sub && <Text style={s.small}> {r.sub}</Text>}</Text></View>)}</View>
    <ScrollView horizontal showsHorizontalScrollIndicator={false}><View>{[head, ...rows].map((r, i) => <View key={i} style={[{ flexDirection: 'row', height: r.section ? 34 : 40, alignItems: 'center' }, line(i)]}>
      {r.text ? <Text style={s.text}>{r.text}</Text> : (r.cells || head.cells.map(() => '')).map((v, j) => <Text key={j} style={[{ width: j === strong ? cell + 10 : cell, textAlign: 'right', fontVariant: ['tabular-nums'], fontFamily: i === 0 ? F.r : j === strong ? F.b : F.m,
        fontSize: i === 0 ? 13 : 14, color: i === 0 ? C.dim : j === strong ? C.ink : C.fg2 }]}>{v}</Text>)}
    </View>)}</View></ScrollView>
  </View>;
}
function LineScore({ box, game, lg }) {
  const [A, H] = box?.teams || [];
  const n = A && H ? Math.max(A.lines.length, H.lines.length) : 0;
  if (!n) return null;
  const row = (t, mine) => ({ name: mine?.short || t.abbr || t.name, cells: [...Array.from({ length: n }, (_, i) => String(t.lines[i] ?? '')), String(t.score ?? '')] });
  return <Table strong={n} cell={lg.periods === 'innings' ? 30 : 42} head={{ name: '', cells: [...look.periodNames(lg.periods, n, box.periods), 'Total'] }} rows={[row(A, game?.away), row(H, game?.home)]} />;
}

/** A game's players, both teams. */
export function BoxScore({ game, close }) {
  const lg = game.lg || league(game.league);
  const [tick, again] = useState(0), [side, choose] = useState(null);
  const { data: box, busy, error, retry } = useRequest(() => sports.boxScore(lg.key, game.id), [game.id, tick], true, 20000, true);
  useEffect(() => { if (box?.state !== 'live') return; const t = setInterval(() => again(n => n + 1), 30000); return () => clearInterval(t); }, [box?.state]);
  const teams = box?.teams || [], team = teams[side ?? 0];
  const groups = team ? (team.groups?.length ? team.groups : [{ name: '', labels: team.labels, athletes: team.athletes, totals: team.totals }]).filter(g => g.athletes?.length) : [];
  const table = (g, i) => {
    const cols = look.columns(g), ball = look.isBasketball(g), key = cols.findIndex(c => ['PTS', 'YDS', 'G', 'H', 'R'].includes(g.labels[c]));
    const row = a => a.dnp && ball ? { name: a.short || a.name, text: (a.reason || 'Did not play').replace(/^DNP-?\s*(.*)$/i, (m, why) => 'Did not play' + (why ? ': ' + why.toLowerCase() : '')) }
      : { name: a.short || a.name, sub: a.pos, cells: cols.map(c => String(a.stats[c] ?? '')) };
    const starters = g.athletes.filter(a => a.starter), bench = g.athletes.filter(a => !a.starter);
    const rows = starters.length ? [...starters.map(row), ...(bench.length ? [{ name: 'Bench', section: true }] : []), ...bench.map(row)] : g.athletes.filter(a => ball || !a.dnp).map(row);
    if (g.totals?.length) rows.push({ name: 'Team', cells: cols.map(c => String(g.totals[c] ?? '')) });
    return <View key={i} style={{ gap: 4 }}>{!!g.name && !ball && <Text style={s.h}>{g.name.replace(team.name, '').trim() || g.name}</Text>}
      <Table first={136} cell={cols.some(c => String(g.athletes[0].stats[c] ?? '').length > 5) ? 62 : 46} strong={key} head={{ name: starters.length ? 'Starters' : 'Player', cells: cols.map(c => g.labels[c]) }} rows={rows} /></View>;
  };
  return <Sheet title={game.away.short ? look.titleOf(game) : 'Box score'} close={close}><ScrollView contentContainerStyle={[s.box, { paddingTop: 0 }]}>
    {!teams.length ? <Notice busy={busy} text={busy ? '' : error || 'No box score for this game yet.'} retry={error && retry} /> : <>
      <View style={s.row}>{box.state === 'live' && <LiveChip />}<Text style={s.name}>{box.state === 'live' ? look.clockOf(box, lg.periods).long : box.detail || 'Final'}</Text></View>
      <LineScore box={box} game={game} lg={lg} />
      <Segments label="Team" value={side ?? 0} choose={choose} items={teams.map((t, i) => [i, t.short || t.nick || t.abbr || t.name])} />
      {groups.length ? groups.map(table) : <Text style={s.text}>No player stats yet.</Text>}
    </>}
  </ScrollView></Sheet>;
}

/** The game's channels, kept up to date while it's on screen. */
function useGame(game, { cfg, index, visible = true }) {
  const [state, set] = useState({ game, busy: true }), latest = useRef(game);
  useEffect(() => {
    let gone = false, timer;
    latest.current = game; set({ game, busy: true });
    async function update() {
      const g = latest.current;
      const [now, box] = await Promise.allSettled([sports.refresh(g), g.state === 'scheduled' ? null : sports.boxScore(g.league, g.id)]);
      if (gone) return;
      if (now.status === 'fulfilled') latest.current = now.value;
      set(old => ({ ...old, game: latest.current, box: box.value || old.box }));
      let feeds = null, error = '';
      if (index.rows.length) try { feeds = await sports.feeds(latest.current, index, c => (c ? listings(cfg, c) : [])); } catch (e) { error = e.message; }
      if (gone) return;
      set(old => ({ ...old, busy: false, error: feeds ? '' : error, feeds: feeds || old.feeds }));
      if (latest.current.state !== 'final') timer = setTimeout(() => (AppState.currentState === 'active' ? update() : null), 30000);
    }
    if (visible) update();
    return () => { gone = true; clearTimeout(timer); };
  }, [game.id, index, visible]);
  return state;
}
/** Straight to a game's best channel; false when there's none. */
export function useWatchBest({ cfg, channels, watchGame }) {
  return async g => {
    const list = await sports.feeds(g, channels.index, c => (c ? listings(cfg, c) : [])).catch(() => []);
    const best = list.find(c => !c.failed);
    if (best) watchGame(g, best, list, true);
    return !!best;
  };
}

/** One game: its clock, the best feed, the score by period, and every channel that carries it. */
function GamePanel({ game: g0, cfg, channels, watchGame, openBox, settings, visible }) {
  const { game: g, box, feeds, error, busy } = useGame(g0, { cfg, index: channels.index, visible });
  const [more, all] = useState(false), now = useMinute(), lg = g.lg, on = look.isOn(g);
  const tv = g.broadcasts?.length ? ` On ${g.broadcasts.join(', ')}.` : '', d = new Date(g.start), today = sports.startOfDay(g.start) === sports.startOfDay(now);
  const when = g.postponed ? 'Postponed.' : on ? `${look.clockOf(g, lg.periods).long}.${tv}` : g.state === 'final' ? look.leadLine(g)
    : `${today ? (d.getHours() >= 17 ? 'Tonight' : 'Today') : dayName(g.start)} at ${clock(g.start)}, ${look.START[lg.sport] || 'starts'} ${look.until(g.start - now)}.${tv}`;
  const best = (feeds || []).find(c => !c.failed), two = !!cfg.backup.base, over = g.state === 'final' || g.postponed;
  const shown = (feeds || []).slice(0, more ? 10 : 6);
  return <View style={{ gap: 18 }}>
    <View style={{ gap: 6 }}>
      <Text accessibilityRole="header" style={s.big}>{look.titleOf(g)}</Text>
      <Text style={[s.text, { color: C.fg2, fontSize: 15 }]}>{when}</Text>
      <Text style={s.small}>{[g.note, g.venue, ...[g.away, g.home].map(t => t.record && `${t.short || t.nick || t.name} ${t.record}`)].filter(Boolean).join(', ')}</Text>
    </View>
    {(best || g.state !== 'scheduled') && !g.postponed && <View style={s.wrap}>
      {!over && best && <Button primary icon="play" text={on ? 'Watch the best feed' : 'Open the best feed'} onPress={() => watchGame(g, best, feeds, true)} />}
      {g.state !== 'scheduled' && <Button primary={over} text="Box score" onPress={() => openBox(g)} />}
    </View>}
    {box && <LineScore box={box} game={g} lg={lg} />}
    {!over && <Section title="Feeds for this game">
      {!cfg.base ? <><Text style={s.text}>Add your Live TV provider and the channels carrying this game show up here.</Text><Button text="Open Settings" style={{ alignSelf: 'flex-start' }} onPress={settings} /></>
        : !feeds ? <Text style={s.text}>{error ? `Couldn’t look for channels: ${error}` : busy || channels.busy ? 'Finding the channels that carry it…' : channels.error || 'No channels loaded.'}</Text>
          : !feeds.length ? <Text style={s.text}>{`No channel in your Live TV list looks like it carries this game${g.broadcasts?.length ? ` (${g.broadcasts.join(', ')})` : ''}.${g.state === 'scheduled' ? ' Providers often add theirs shortly before the start.' : ''}`}</Text> : <>
            <Text style={s.text}>Best picture first. If the one you’re watching dies, StreamSnap moves to the next.</Text>
            <View>{shown.map((c, i) => { const [pic, rate] = sports.sharpness(c), off = c.failed || c.placeholder; return <Tap key={c.id} label={`Watch on ${look.chanName(c)}`} onPress={() => watchGame(g, c, feeds)}
              style={[s.row, { minHeight: 62, paddingVertical: 10, borderTopWidth: i ? 1 : 0, borderColor: C.line, opacity: off ? 0.6 : 1 }]}>
              <View style={[s.flex, { gap: 2 }]}><Text style={s.name} numberOfLines={1}>{look.chanName(c)}</Text><Text style={s.small} numberOfLines={1}>{c.program || c.why}</Text></View>
              <View style={{ alignItems: 'flex-end', gap: 2, maxWidth: '42%' }}><Text style={[s.name, { fontSize: 14, fontFamily: F.m }]} numberOfLines={1}>{pic}</Text>
                <Text style={s.small} numberOfLines={1}>{[two && providerName(cfg, c.slot), rate].filter(Boolean).join(', ')}</Text></View>
            </Tap>; })}</View>
            {feeds.length > shown.length && <Button small style={{ alignSelf: 'flex-start' }} text={`Show ${feeds.length - shown.length} more`} onPress={() => all(true)} />}
          </>}
    </Section>}
  </View>;
}
export function GameSheet({ game, close, ...shared }) {
  return <Sheet title={league(game.league).label} close={close}><ScrollView contentContainerStyle={[s.box, { paddingTop: 0 }]}>
    <GameCard game={game} tall onPress={() => {}} />
    <GamePanel game={game} {...shared} watchGame={(...a) => { close(); shared.watchGame(...a); }} settings={() => { close(); shared.settings(); }} /></ScrollView></Sheet>;
}

/** The teams as the league is laid out. Four to a row and more: the logo with the record under it; the name is read aloud. */
function Teams({ lg, width, choose }) {
  const { data, busy, error, retry } = useRequest(() => sports.teams(lg.key), [lg.key]);
  const groups = useMemo(() => (data?.length ? look.layout(data, lg.key) : []), [data]);
  if (!data?.length) return <Notice busy={busy} text={busy ? '' : error || 'No teams listed.'} retry={error && retry} />;
  const wide = width >= 720, half = wide && groups.length > 1 && !lg.college, inner = (half ? (width - 12) / 2 : width) - 28;
  const divs = Math.max(...groups.map(g => g.divs.length)), columns = divs > 1 && inner / divs >= 74 ? divs : 1;
  const tile = (t, w) => {
    const rec = look.record(t), run = look.streak(t), named = w >= 150;
    return <Tap key={t.id} label={[t.name, rec, run].filter(Boolean).join(', ')} onPress={() => choose(t)}
      style={{ width: w, minHeight: named ? 56 : 78, borderRadius: 12, backgroundColor: C.light ? C.bg : C.s1, flexDirection: named ? 'row' : 'column', alignItems: 'center', justifyContent: named ? 'flex-start' : 'center', gap: named ? 10 : 4, padding: named ? 10 : 6, overflow: 'hidden' }}>
      <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 4, backgroundColor: t.color || C.s3 }} />
      <Logo team={t} size={named ? 34 : 38} />
      <View style={named ? s.flex : { alignItems: 'center' }}>
        {named && <Text numberOfLines={1} style={[s.name, { fontSize: 14 }]}>{t.short || t.name}</Text>}
        <Text numberOfLines={1} style={{ fontFamily: F.n, fontSize: 13, lineHeight: 17, color: C.fg2 }}>{rec || t.abbr}{named && !!run && <Text style={{ color: /^W/.test(run) ? C.good : C.dim }}>  {run}</Text>}</Text>
      </View>
    </Tap>;
  };
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>{groups.map(g => <View key={g.title} style={[{ width: half ? (width - 12) / 2 : width, backgroundColor: C.s0, borderRadius: 18, padding: 14, gap: 12 }]}>
    {!!g.title && <Text style={s.h}>{g.title}</Text>}
    <View style={{ flexDirection: columns > 1 ? 'row' : 'column', gap: columns > 1 ? 8 : 14 }}>{g.divs.map(d => {
      const room = columns > 1 ? (inner - 8 * (columns - 1)) / columns : inner, per = columns > 1 ? 1 : Math.max(1, Math.floor((room + 8) / (d.teams.length > 6 ? 158 : 74))), w = Math.floor((room - 8 * (per - 1)) / per);
      return <View key={d.title} style={{ width: room, gap: 8 }}>{!!d.title && <Text numberOfLines={1} style={[s.small, { fontFamily: F.sb }]}>{d.title}</Text>}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{d.teams.map(t => tile(t, w))}</View></View>;
    })}</View>
  </View>)}</View>;
}

/** A team's record and every game this season. */
function Team({ lg, team, open, openBox }) {
  const { data, busy, error, retry } = useRequest(() => sports.season(lg.key, team.id), [team.id]);
  const [more, all] = useState(false);
  if (!data) return <Notice busy={busy} text={busy ? '' : error} retry={error && retry} />;
  const t = { ...team, ...data.team, color: data.team.color || team.color, logo: data.team.logo || team.logo };
  const played = data.games.filter(g => g.state !== 'scheduled'), coming = data.games.filter(g => g.state === 'scheduled');
  const row = (g, i) => {
    const home = g.home.id === String(team.id), us = home ? g.home : g.away, them = home ? g.away : g.home, live = g.state === 'live';
    const tie = g.state === 'final' && !us.winner && !them.winner && us.score != null && us.score === them.score;
    return <Tap key={g.id} onPress={() => (g.state === 'scheduled' ? open(g) : openBox(g))} style={[s.row, { minHeight: 54, borderTopWidth: i ? 1 : 0, borderColor: C.line }]}>
      <Text style={[s.small, { width: 52 }]}>{new Date(g.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</Text>
      <Logo team={them} size={28} />
      <View style={s.flex}><Text style={s.name} numberOfLines={1}><Text style={s.small}>{home || g.neutral ? 'vs ' : 'at '}</Text>{look.ranked(them)}{them.short || them.nick || them.name}</Text>{!!g.note && <Text numberOfLines={1} style={s.small}>{g.note}</Text>}</View>
      {g.postponed || g.state === 'scheduled' ? <Text style={s.text}>{g.postponed ? 'Postponed' : clock(g.start)}</Text> :
        <Text style={{ fontFamily: F.n, fontSize: 17, color: live ? C.live : C.ink, fontVariant: ['tabular-nums'] }}><Text style={{ color: live ? C.live : us.winner ? C.good : C.dim }}>{live ? 'Live' : us.winner ? 'W' : tie ? 'T' : 'L'}</Text>  {us.score ?? ''}–{them.score ?? ''}</Text>}
    </Tap>;
  };
  return <View style={{ gap: 22 }}>
    <View style={[s.row, { gap: 16, borderRadius: 18, padding: 18, backgroundColor: look.deep(t.color) }]}><Logo team={t} size={68} field />
      <View style={[s.flex, { gap: 2 }]}><Text accessibilityRole="header" style={[s.big, { fontSize: 28, lineHeight: 31, color: '#fff' }]}>{t.name}</Text>
        <Text style={{ fontFamily: F.m, fontSize: 15, color: '#fff' }}>{[t.record, t.standing].filter(Boolean).join(', ')}</Text></View></View>
    {!!coming.length && <Section title="Coming up"><View>{coming.slice(0, more ? 200 : 5).map(row)}</View>
      {coming.length > 5 && !more && <Button small style={{ alignSelf: 'flex-start' }} text={`${coming.length - 5} more upcoming`} onPress={() => all(true)} />}</Section>}
    <Section title={`This season (${played.length} played)`}>{played.length ? <View>{[...played].reverse().map(row)}</View> : <Text style={s.text}>No games played yet this season.</Text>}</Section>
  </View>;
}

/** @param rail  the leagues are down the side of the screen already */
export function Sports({ cfg, sport: key, setSport, rail, visible, gear, ...shared }) {
  const keys = cfg.sports, lg = league(key);
  const [tab, go] = useState(0), [team, setTeam] = useState(null), [box, openBox] = useState(null), [sheet, openGame] = useState(null), [picked, pick] = useState(null);
  const [all, showAll] = useState(false), [room, size] = useState(0), [tick, again] = useState(0);
  useEffect(() => { go(0); setTeam(null); showAll(false); pick(null); }, [key]);
  useBack(React.useCallback(() => { if (!team || !visible) return false; setTeam(null); return true; }, [team, visible]));
  const days = lg.weekly ? 7 : 1, n = tab === 'teams' ? 0 : tab, from = sports.startOfDay(Date.now(), n * days), to = sports.startOfDay(from, days);
  const { data, busy, error, retry } = useRequest(() => sports.games(key, from, to, n === 0), [key, from, to, tick], visible && tab !== 'teams', 30000, `${key}${from}`);
  const list = data ? (data.games.length ? data.games : data.next?.games || []) : [];
  const live = list.some(look.isOn);
  useEffect(() => { if (!visible || !live) return; const t = setInterval(() => { if (AppState.currentState === 'active') again(v => v + 1); }, 30000); return () => clearInterval(t); }, [visible, live]);
  const many = lg.college && list.length > 12 && list.some(look.notable), shown = [...(many && !all ? list.filter(look.notable) : list)].sort((a, b) => look.ORDER[a.state] - look.ORDER[b.state] || a.start - b.start);
  const byDay = lg.weekly ? [...new Set(shown.map(g => sports.startOfDay(g.start)))].sort((a, b) => a - b) : [];
  const wide = room >= 820, open = g => (wide ? pick(g.id) : openGame(g)), current = wide && tab !== 'teams' ? shown.find(g => g.id === picked) || shown[0] : null;
  const span = (lg.weekly ? ['last week', 'this week', 'next week'] : ['yesterday', 'today', 'tomorrow'])[n + 1];
  const tabs = lg.weekly ? [[-1, 'Last week'], [0, 'This week'], [1, 'Next week'], ['teams', 'Teams']] : [[-1, 'Yesterday'], [0, 'Today'], [1, 'Tomorrow'], ['teams', 'Teams']];
  const last = to - 86400000, title = tab === 'teams' ? `${lg.label} teams` : lg.weekly ? `${monthDay(from)} to ${new Date(from).getMonth() === new Date(last).getMonth() ? new Date(last).getDate() : monthDay(last)}` : dayName(from);
  const cards = gs => gs.map(g => <GameCard key={g.id} game={g} picked={wide && current?.id === g.id} onPress={() => open(g)} />);
  const panel = { ...shared, cfg, openBox, visible };
  return <View style={s.flex}>
    {team ? <Header title={lg.label} back={() => setTeam(null)}>{gear}</Header> : <Header title={rail ? title : 'Sports'}>{gear}</Header>}
    {!team && <View style={{ paddingHorizontal: 12, gap: 6, paddingBottom: 10 }}>
      {!rail && keys.length > 1 && <Choices value={key} choose={setSport} items={keys.map(k => [k, league(k).label])} />}
      <Segments label="Day" value={tab} choose={v => { go(v); pick(null); }} items={tabs} />
    </View>}
    <View style={[s.flex, { flexDirection: 'row' }]} onLayout={e => size(e.nativeEvent.layout.width)}>
      <ScrollView key={key + tab + (team?.id || '')} style={wide && current && !team ? { flexGrow: 0, flexShrink: 0, width: 380 } : s.flex} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 24, gap: 10 }}>
        {team ? <Team lg={lg} team={team} open={g => sports.dress(lg.key, g).then(openGame)} openBox={openBox} /> : tab === 'teams' ? room > 0 && <Teams lg={lg} width={room - 24} choose={setTeam} /> : <>
          {!rail && <Text style={[s.text, { paddingHorizontal: 4 }]}>{title}</Text>}
          {!data ? <Notice busy={busy} text={busy ? '' : `Couldn’t load the games: ${error}`} retry={error && retry} /> : <>
            {!data.games.length && <Text style={[s.text, { paddingHorizontal: 4 }]}>{data.next ? `No games ${span}. The next ones are on ${dayName(data.next.from)}.` : `No games ${span}${n === 0 ? ' or in the next week' : ''}.`}</Text>}
            {many && <Segments label="Games" value={all} choose={showAll} items={[[false, `Top 25 and featured (${list.filter(look.notable).length})`], [true, `All games (${list.length})`]]} />}
            {byDay.length > 1 ? byDay.map(d => <React.Fragment key={d}><Text style={[s.h, { marginTop: 8, paddingHorizontal: 4 }]}>{dayName(d)}</Text>{cards(shown.filter(g => sports.startOfDay(g.start) === d))}</React.Fragment>) : cards(shown)}
          </>}
        </>}
      </ScrollView>
      {wide && current && !team && <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingRight: 16, paddingBottom: 24 }}>
        <View style={{ backgroundColor: C.s0, borderRadius: 18, padding: 22 }}><GamePanel key={current.id} game={current} {...panel} /></View></ScrollView>}
    </View>
    {sheet && <GameSheet game={sheet} close={() => openGame(null)} {...panel} />}
    {box && <BoxScore game={box.lg ? box : { ...box, lg }} close={() => openBox(null)} />}
  </View>;
}
