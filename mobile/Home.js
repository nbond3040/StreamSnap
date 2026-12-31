// Home: tonight's game on top, else what you're in the middle of; your channels as they are right now, and what to watch next.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, FlatList, Image, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import * as look from '../public/gamelook';
import { browse, canStream, learn, showOf } from './catalog';
import { nowOn, peek, useListings } from './epg';
import { ChannelRow } from './Live';
import { channels as plain, find, networks, rowsOf, tag } from './model';
import { home as plan } from './home-model';
import { GameSheet, BoxScore, Logo, useWatchBest } from './Sports';
import { Pick } from './player-parts';
import * as sports from './sportsdata';
import { Art, Button, C, F, Header, LiveChip, Notice, Progress, Search, Section, Sheet, Slant, Tap, clock, s, useMinute, useRequest } from './ui';

// Title details, shared by every row that needs them and kept for six hours.
const cache = new Map();
export function details(title) {
  const hit = cache.get(title.id);
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.value;
  const value = browse({}, { ...title, kind: 'details' });
  value.catch(() => cache.delete(title.id));
  cache.set(title.id, { at: Date.now(), value });
  return value;
}
function useDetails(titles) {
  const [info, set] = useState(() => new Map());
  const ids = titles.map(t => t.id).join(',');
  useEffect(() => {
    let gone = false;
    for (const t of titles) {
      details(t).then(d => { if (!gone) set(m => new Map(m).set(t.id, d)); }).catch(() => {});
    }
    return () => { gone = true; };
  }, [ids]);
  return info;
}

/** Finds out which shows the anime in the library belong to (a season each, as it's kept); changes once more is known. */
export function useShows(data) {
  const [known, set] = useState(0);
  const ids = [...new Set([...data.history, ...data.saved].filter(r => r.anime).map(r => r.id))].join(',');
  useEffect(() => {
    let gone = false;
    if (ids) learn(ids.split(',')).then(() => { if (!gone) set(n => n + 1); }).catch(() => {});
    return () => { gone = true; };
  }, [ids]);
  return known;
}

const EDGE = 16;
export function Poster({ item, onPress, onLongPress, badge, width = 122 }) {
  return <Tap style={{ width }} label={item.name} onPress={onPress} onLongPress={onLongPress}>
    <Art poster uri={item.logo} style={{ width: '100%' }} />
    {!!badge && <View style={{ position: 'absolute', top: 7, left: 7, backgroundColor: C.f2, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 2 }}>
      <Text style={{ fontFamily: F.b, fontSize: 13, lineHeight: 17, color: C.onF }}>{badge}</Text></View>}
    <Text style={[s.name, { marginTop: 7, fontSize: 14, lineHeight: 18 }]} numberOfLines={2}>{item.name}</Text>
    <Text style={s.small} numberOfLines={1}>{item.note || tag(item.episode) || item.subtitle}</Text>
  </Tap>;
}
function Row({ title, items, render, more, go, children }) {
  if (!items?.length && !children) return null;
  return <Section title={title} more={more} go={go} style={{ paddingHorizontal: EDGE }}>
    {children || <FlatList horizontal data={items} keyExtractor={(v, i) => (v.key || v.id) + ':' + i} style={{ marginHorizontal: -EDGE }}
      showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: EDGE, gap: 10 }}
      initialNumToRender={5} windowSize={3} renderItem={({ item }) => render(item)} />}
  </Section>;
}
function Popular({ kind, title, open, more }) {
  const { data, busy, error, retry } = useRequest(signal => browse({}, { kind }, signal), [kind]);
  if (busy || error) return <Row title={title}><Notice busy={busy} text={error} retry={error && retry} /></Row>;
  return <Row title={title} items={data} more="See all" go={more} render={item => <Poster item={item} onPress={() => open(item)} />} />;
}

/** The lines of each sport's field, faint behind the score. */
function Field({ sport, height }) {
  const line = { position: 'absolute', borderColor: '#ffffff21', borderWidth: 2 }, ring = d => <View key={d} style={[line, { width: d, height: d, borderRadius: d / 2, top: (height - d) / 2, left: '50%', marginLeft: -d / 2 }]} />;
  return <View pointerEvents="none" style={StyleSheet.absoluteFill}>
    {sport === 'basketball' ? <>{ring(150)}{ring(54)}<View style={[line, { width: 120, height: 150, borderRadius: 75, top: (height - 150) / 2, left: -70 }]} /><View style={[line, { width: 120, height: 150, borderRadius: 75, top: (height - 150) / 2, right: -70 }]} /></>
      : sport === 'hockey' ? <>{ring(120)}<View style={[line, { width: 0, borderRightWidth: 0, top: 0, bottom: 0, left: '30%' }]} /><View style={[line, { width: 0, borderRightWidth: 0, top: 0, bottom: 0, left: '70%' }]} /></>
        : sport === 'football' ? Array.from({ length: 11 }, (_, i) => <View key={i} style={[line, { width: 0, borderRightWidth: 0, top: 0, bottom: 0, left: `${i * 10}%` }]} />)
          : sport === 'baseball' ? <View style={[line, { width: 170, height: 170, top: height / 2 - 60, left: '50%', marginLeft: -85, transform: [{ rotate: '45deg' }] }]} /> : null}
  </View>;
}
function GameHero({ game: g, count, watch, page, open }) {
  const [busy, set] = useState(false), alive = useRef(true), { width } = useWindowDimensions();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const on = look.isOn(g), [a, b] = look.colours(g), big = width >= 700;
  const team = (t, home) => <View style={[s.flex, { alignItems: home ? 'flex-end' : 'flex-start', gap: 4 }]}>
    {on ? <Text style={{ fontFamily: F.c, fontSize: big ? 96 : 74, lineHeight: big ? 98 : 76, color: '#fff', fontVariant: ['tabular-nums'] }}>{t.score ?? 0}</Text> : <Logo team={t} size={big ? 92 : 72} field />}
    <Text numberOfLines={1} adjustsFontSizeToFit style={{ fontFamily: F.n, fontSize: big ? 30 : 24, lineHeight: big ? 36 : 30, color: '#fff' }}>{look.ranked(t) + (t.short || t.name)}</Text></View>;
  const height = big ? 190 : 148;
  return <View style={{ marginHorizontal: EDGE, borderRadius: 22, overflow: 'hidden', backgroundColor: C.s0 }}>
    <Tap label={`${look.titleOf(g)}, all about this game`} onPress={open}><Slant left={a} right={b} line style={{ height, justifyContent: 'center' }}>
      <Field sport={g.lg.sport} height={height} />
      <View style={{ flexDirection: 'row', paddingHorizontal: big ? 34 : 20, gap: 20 }}>{team(g.away)}{team(g.home, true)}</View>
    </Slant></Tap>
    <View style={{ padding: 16, gap: 14 }}>
      <View style={s.row}>{on && <LiveChip />}<Text style={[s.name, { fontFamily: F.m }]} numberOfLines={2}>{on ? look.clockOf(g, g.lg.periods).long
        : `${g.lg.label}, ${new Date(g.start).getHours() >= 17 ? 'tonight' : 'today'} at ${clock(g.start)}${g.broadcasts?.length ? `, on ${g.broadcasts.join(', ')}` : ''}`}</Text></View>
      <View style={s.wrap}>
        <Button primary icon="play" disabled={busy} text={busy ? 'Finding the channel…' : on ? 'Watch live' : 'Open the channel'}
          onPress={async () => { set(true); try { if (!await watch(g)) open(); } finally { if (alive.current) set(false); } }} />
        <Button text={count > 1 ? `All ${count} ${g.lg.label} games` : `${g.lg.label} page`} onPress={page} />
      </View>
    </View>
  </View>;
}
function TitleHero({ item, info, action, open }) {
  const { width } = useWindowDimensions();
  const background = info.get(item.id)?.background || item.background;
  if (!background) return null;
  return <Tap onPress={() => open(item)} label={item.name} style={{ marginHorizontal: EDGE, borderRadius: 22, overflow: 'hidden', backgroundColor: C.s0 }}>
    <Image source={{ uri: background }} resizeMode="cover" style={{ width: '100%', height: Math.min(320, width * 0.5) }} />
    <View style={{ padding: 16, gap: 6 }}>
      <Text style={s.text}>{item.label}</Text>
      <Text style={s.big} numberOfLines={2}>{item.name}</Text>
      {!!item.line && <Text style={s.text} numberOfLines={2}>{item.line}</Text>}
      {action && <View style={[s.row, { marginTop: 8 }]}><Button primary icon="play" text={action.text} onPress={action.run} /><Button text="Details" onPress={() => open(item)} /></View>}
    </View>
  </Tap>;
}
/** One of your channels: its number on the field color, and what's on. */
function NowCard({ channel: c, now, width, play }) {
  const p = nowOn(peek(c.id), now), name = c.label || look.chanName(c);
  return <Tap label={`Watch ${name}${p ? ', ' + p.title : ''}`} onPress={play} style={{ width, borderRadius: 16, backgroundColor: C.s0, padding: 13, gap: 3 }}>
    <View style={[s.spaced, { alignItems: 'flex-end' }]}><Text style={[s.score, { fontSize: String(c.num).length > 3 ? 24 : 34, lineHeight: 37 }]}>{c.num}</Text>
      {p && <Text style={s.small}>until {clock(p.end)}</Text>}</View>
    <Text style={[s.small, { color: C.fg2 }]} numberOfLines={1}>{name}</Text>
    <Text style={s.name} numberOfLines={1}>{p ? p.title : 'No program details'}</Text>
    <Progress value={p ? (now - p.start) / (p.end - p.start) : 0} color={C.live} style={{ marginTop: 6 }} />
  </Tap>;
}
/** Something you're in the middle of: its picture, where you are in it, one tap to carry on. */
function KeepTile({ item, resume, more }) {
  const [art, set] = useState('');
  useEffect(() => { let gone = false; details({ id: item.id, type: item.type, anime: item.anime, name: item.name }).then(d => { if (!gone) set(d.background || ''); }).catch(() => {}); return () => { gone = true; }; }, [item.id]);
  return <Tap onPress={resume} onLongPress={more} label={`${item.next ? 'Play' : 'Resume'} ${item.name}, ${item.note}`} style={{ width: 252, borderRadius: 16, overflow: 'hidden', backgroundColor: C.s0 }}>
    <Art uri={art || item.logo} poster style={{ width: 252, height: 142, aspectRatio: undefined, borderRadius: 0 }} />
    <Progress value={item.duration && !item.next ? item.position / item.duration : 0} color={C.live} style={{ borderRadius: 0 }} />
    <View style={[s.row, { paddingLeft: 13, paddingVertical: 7, gap: 0 }]}><View style={s.flex}><Text style={s.name} numberOfLines={1}>{item.name}</Text><Text style={s.small} numberOfLines={1}>{item.note}</Text></View>
      <Button plain small icon="ellipsis-vertical" color={C.dim} label={`More about ${item.name}`} onPress={more} /></View>
  </Tap>;
}

function Results({ query, open, channels, play, data }) {
  const now = useMinute(), hidden = useMemo(() => new Set(data.hiddenGroups || []), [data.hiddenGroups]);
  const found = useMemo(() => find(channels.index, query, { hidden, every: data.everyChannel }).slice(0, 8), [channels.index, query, hidden, data.everyChannel]);
  const kinds = [['Movies', 'movie'], ['Series', 'series'], ['Anime', 'anime']].map(([name, kind]) => [name, useRequest(signal => browse({}, { kind, query }, signal), [query])]);
  // an anime is found as a series too: shown once, as anime, unless it's the series that was saved
  const twice = new Set((kinds[2][1].data || []).filter(m => m.type !== 'movie' && m.imdb).map(m => m.imdb)), mine = new Set(data.saved.map(t => t.id));
  if (kinds[1][1].data) kinds[1][1] = { ...kinds[1][1], data: kinds[1][1].data.filter(m => !twice.has(m.id) || mine.has(m.id)) };
  const nothing = !found.length && kinds.every(([, r]) => !r.busy && !r.error && !r.data?.length);
  return <ScrollView contentContainerStyle={{ gap: 22, paddingVertical: 10, paddingBottom: 24 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
    {!!found.length && <Row title="Live channels"><View style={{ gap: 4 }}>{found.map(c => <ChannelRow key={c.id} channel={c} now={now} play={() => play(c, found)} />)}</View></Row>}
    {kinds.map(([name, r]) => r.busy || r.error ? <Row key={name} title={name}><Notice busy={r.busy} text={r.error} retry={r.error && r.retry} /></Row> :
      <Row key={name} title={name} items={r.data} render={item => <Poster item={item} onPress={() => open(item)} />} />)}
    {nothing && <Notice title="No results" text={`Nothing matched “${query}”.`} />}
  </ScrollView>;
}

/** The game for the top of the page: looked for again every half minute while the page is up; the one shown stays while it's on. */
let shownGame = null;
function useTonight(keys, visible) {
  const [top, set] = useState(null);
  useEffect(() => {
    if (!visible || !keys.length) { if (!keys.length) set(null); return; }
    let gone = false, timer;
    async function update() {
      if (AppState.currentState === 'active') {
        const all = await sports.tonight(keys).catch(() => []), g = look.heroGame(all, shownGame);
        if (gone) return;
        if (all.length || !g) { shownGame = g?.id || null; set(g && { game: g, count: all.filter(x => x.league === g.league && !x.postponed).length }); }
      }
      timer = setTimeout(update, 30000);
    }
    update();
    return () => { gone = true; clearTimeout(timer); };
  }, [keys.join(), visible]);
  return top;
}

export default function Home({ cfg, data, edit, open, sources, channels, play, watchGame, visible, gear, navigate, settings }) {
  const { width } = useWindowDimensions(), [room, setRoom] = useState(width), now = useMinute();
  const [finding, setFinding] = useState(false), [term, type] = useState(''), [query, search] = useState('');
  const [about, showAbout] = useState(null), [game, openGame] = useState(null), [box, openBox] = useState(null);
  const known = useShows(data);
  const series = useMemo(() => plan.seriesToCheck(data, showOf), [data.history, data.saved, known]);
  const info = useDetails(series);
  const { cont, saved, hero } = useMemo(() => plan.rows(data, info, Date.now(), showOf), [data, info, known]);
  const popular = useRequest(signal => browse({}, { kind: 'movie' }, signal), []);
  const tonight = useTonight(cfg.sports, visible), best = useWatchBest({ cfg, channels, watchGame });
  // your channels: the saved ones, then the last watched, then the Lineup, in whole rows
  const mine = useMemo(() => {
    const ix = channels.index, nets = networks(ix);
    return [...new Map([...rowsOf(ix, data.favorites), ...rowsOf(ix, data.recent), ...nets, ...(nets.length ? [] : plain(ix).slice(0, 8))].map(c => [c.id, c])).values()];
  }, [channels.index, data.favorites, data.recent]);
  const cols = Math.max(2, Math.floor((room - EDGE * 2 + 10) / 250)), card = Math.floor((room - EDGE * 2 - 10 * (cols - 1)) / cols);
  const list = useMemo(() => mine.slice(0, cols * (cols < 4 ? 2 : 1)), [mine, cols]);
  useListings(cfg, list, visible, now);
  const resume = item => sources(item.next ? item.title : item, item.episode);
  function remove(item) {
    showAbout(null);
    edit(d => item.next ? { ...d, dismissed: [item.key, ...(d.dismissed || [])].slice(0, 200) } : { ...d, history: d.history.filter(r => r.key !== item.key) });
  }
  const top = hero || (popular.data || []).find(m => m.background);
  const action = hero ? { text: hero.next ? 'Play ' + tag(hero.episode) : 'Resume', run: () => resume(hero) } : null;
  const done = () => { setFinding(false); type(''); search(''); };
  return <View style={s.flex} onLayout={e => setRoom(e.nativeEvent.layout.width)}>
    {finding ? <View style={[s.row, { paddingLeft: EDGE, paddingRight: 10, minHeight: 60 }]}>
      <Search autoFocus style={s.flex} placeholder="Movies, series, anime, channels" value={term} change={v => { type(v); if (!v) search(''); }} submit={search} /><Button plain text="Done" onPress={done} /></View> :
      <Header title={tonight ? 'On tonight' : 'Home'}><Button plain icon="search" label="Search" onPress={() => setFinding(true)} />{gear}</Header>}
    {finding && query ? <Results query={query} open={open} channels={channels} play={play} data={data} /> :
      <ScrollView contentContainerStyle={{ gap: 26, paddingBottom: 28 }} keyboardShouldPersistTaps="handled">
        {tonight ? <GameHero game={tonight.game} count={tonight.count} watch={best} open={() => openGame(tonight.game)} page={() => navigate('sports', tonight.game.league)} /> :
          top && <TitleHero item={hero || { ...top, label: 'Popular now', line: [top.subtitle, top.description].filter(Boolean).join(', ') }} info={info} action={action} open={open} />}
        {!!list.length && <Row title="Your channels right now" more="Open the guide" go={() => navigate('live')}><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
          {list.map(c => <NowCard key={c.id} channel={c} now={now} width={card} play={() => play(c, mine)} />)}</View></Row>}
        <Row title="Keep watching" items={cont} render={item => <KeepTile item={item} resume={() => resume(item)} more={() => showAbout(item)} />} />
        <Row title="My list" items={saved} render={item => <Poster item={item} badge={item.fresh ? 'New' : ''} onPress={() => open(item)} />} />
        {popular.busy || popular.error ? <Row title="Popular movies"><Notice busy={popular.busy} text={popular.error} retry={popular.error && popular.retry} /></Row> :
          <Row title="Popular movies" items={popular.data} more="See all" go={() => navigate('discover', 'movie')} render={item => <Poster item={item} onPress={() => open(item)} />} />}
        <Popular kind="series" title="Popular series" open={open} more={() => navigate('discover', 'series')} />
        <Popular kind="anime" title="Trending anime" open={open} more={() => navigate('discover', 'anime')} />
        {!canStream(cfg) && <View style={{ paddingHorizontal: EDGE, gap: 10, alignItems: 'flex-start' }}><Text style={s.text}>Add your Real-Debrid key or a Torrentio link in Settings to play movies and shows.</Text>
          <Button small text="Open Settings" onPress={settings} /></View>}
      </ScrollView>}
    {about && <Sheet title={about.name} close={() => showAbout(null)}><View style={{ paddingHorizontal: 4, paddingBottom: 16 }}>
      <Pick icon="play" title={about.next ? 'Play the next episode' : 'Resume'} text={about.note} onPress={() => { showAbout(null); resume(about); }} />
      <Pick icon="information-circle-outline" title="Details" onPress={() => { showAbout(null); open(about.title || about); }} />
      <Pick icon="close-circle-outline" title="Remove from Keep watching" text={about.next ? 'Until there is another episode' : 'Your place in it is forgotten'} onPress={() => remove(about)} />
    </View></Sheet>}
    {game && <GameSheet game={game} close={() => openGame(null)} cfg={cfg} channels={channels} watchGame={watchGame} openBox={openBox} settings={settings} visible={visible} />}
    {box && <BoxScore game={box} close={() => openBox(null)} />}
  </View>;
}
