// The Live TV guide: the Lineup by its numbers, tonight's games on the providers' event slots, favorites and every other channel, each
// row with what's on. Held upright it's a list; with room for it, the desktop's timeline: channels down the side, time across the top.
import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, FlatList, ScrollView, Text, View } from 'react-native';
import { chanName } from '../public/gamelook';
import { providerList, providerName } from './catalog';
import { listings, nextOn, nowOn, peek, useListings } from './epg';
import { channels as plain, find, groups as groupsOf, indexChannels, isSaved, networks, rowsOf, schedule } from './model';
import { schedules } from './sportsdata';
import { Button, C, Choices, F, Header, Icon, Notice, Progress, Search, Segments, Sheet, Tap, Toggle, clock, s, useMinute, useRequest } from './ui';

export function useChannels(cfg, enabled) {
  const [lists, set] = useState([]);
  const [version, refresh] = useState(0);
  // Only a login change reloads the lists, not other settings saved alongside.
  const logins = JSON.stringify([cfg.base, cfg.user, cfg.pass, cfg.backup.base, cfg.backup.user, cfg.backup.pass]);
  const providers = useMemo(() => [cfg, cfg.backup].filter(p => p.base), [logins]);
  useEffect(() => {
    set([]);
    if (!enabled) return;
    let gone = false;
    const stop = providers.map((p, i) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      function finish(value) {
        if (!gone) set(prev => Object.assign([...prev], { [i]: value }));
      }
      providerList(p, i, ctrl.signal).then(rows => finish({ rows }))
        .catch(e => finish({ error: providerName(cfg, i) + ': ' + (ctrl.signal.aborted ? 'it took too long to answer.' : e.message) }))
        .finally(() => clearTimeout(timer));
      return () => { clearTimeout(timer); ctrl.abort(); };
    });
    return () => { gone = true; stop.forEach(fn => fn()); };
  }, [providers, version, enabled]);
  const index = useMemo(() => indexChannels(lists.flatMap(l => l?.rows || [])), [lists]);
  return { index, busy: enabled && providers.some((_, i) => !lists[i]), error: lists.map(l => l?.error).filter(Boolean).join('\n'),
    refresh: () => refresh(v => v + 1) };
}

/** A channel's programs: what's on now first. */
export function Schedule({ cfg, channel, close, watch, saved, favorite }) {
  const now = useMinute();
  const { data, busy, error, retry } = useRequest(() => listings(cfg, channel), [channel.id, Math.floor(now / 300000)], true, 25000, true);
  const shows = (data || []).filter(v => v.end > now);
  let day = new Date(now).toDateString();
  return <Sheet title={channel.label || chanName(channel)} close={close}>
    <ScrollView contentContainerStyle={[s.box, { paddingTop: 0, gap: 4 }]}>
      {(watch || favorite) && <View style={[s.wrap, { marginBottom: 12 }]}>
        {watch && <Button icon="play" text="Watch live" primary onPress={watch} />}
        {favorite && <Button icon={saved ? 'star' : 'star-outline'} text={saved ? 'Remove from favorites' : 'Add to favorites'} onPress={favorite} />}
      </View>}
      {busy || error || !shows.length ? <Notice busy={busy} text={busy ? '' : error || 'The provider sends no program details for this channel.'} retry={error && retry} /> :
        shows.map((v, i) => {
          const on = v.start <= now, d = new Date(v.start).toDateString(), first = !on && d !== day;
          if (first) day = d;
          return <React.Fragment key={i}>
            {first && <Text style={[s.h, { marginTop: 14, marginBottom: 4 }]}>{new Date(v.start).toLocaleDateString(undefined, { weekday: 'long' })}</Text>}
            <View style={{ backgroundColor: on ? C.s2 : C.light ? C.s0 : C.s1, borderRadius: 14, padding: 13, gap: 5 }}>
              <Text style={s.small}>{on ? `On until ${clock(v.end)}` : `${clock(v.start)} to ${clock(v.end)}`}</Text>
              <Text style={s.name}>{v.title}</Text>
              {on && <Progress value={(now - v.start) / (v.end - v.start)} color={C.live} style={{ marginVertical: 3 }} />}
              {!!v.description && <Text style={s.text}>{v.description}</Text>}
            </View>
          </React.Fragment>;
        })}
    </ScrollView>
  </Sheet>;
}

const eventTime = (c, now) => !c.timed || c.start <= now ? 'Live' : clock(c.start);
const day2 = (ms, now) => new Date(ms).toDateString() === new Date(now).toDateString() ? '' : new Date(ms).toLocaleDateString(undefined, { weekday: 'short' }) + ' ';
/** One channel (or game): its number and name on the left, what's on to the right. */
export function ChannelRow({ channel: c, play, info, now, on, saved }) {
  const event = !!c.title, shows = event ? null : peek(c.id), show = nowOn(shows, now), next = nextOn(shows, now), name = c.label || chanName(c);
  const num = event ? eventTime(c, now) : c.num, live = event && num === 'Live';
  return <Tap label={event ? name : `Watch ${name}`} selected={on} onPress={play} onLongPress={info}
    style={{ flexDirection: 'row', minHeight: 64, borderRadius: 14, overflow: 'hidden', backgroundColor: on ? C.s2 : C.s0 }}>
    <View style={{ width: event ? 84 : 118, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 8, backgroundColor: on ? C.f2 : C.s1 }}>
      <Text numberOfLines={1} style={{ fontFamily: F.c, fontSize: event ? 18 : 24, lineHeight: event ? 22 : 27, color: on ? C.onF : live ? C.live : C.ink }}>{num}</Text>
      {!event && <Text numberOfLines={2} style={{ fontFamily: F.sb, fontSize: 13, lineHeight: 16, color: on ? C.onF : C.fg2 }}>{name}</Text>}
    </View>
    <View style={[s.flex, { justifyContent: 'center', paddingHorizontal: 13, paddingVertical: 9, gap: 4 }]}>
      <Text numberOfLines={event ? 2 : 1} style={[s.name, !event && !show && { color: C.dim, fontFamily: F.r }]}>{event ? name : show?.title || (shows ? 'No program details' : ' ')}</Text>
      {event ? <Text style={s.small} numberOfLines={1}>{`${c.timed && c.start > now && day2(c.start, now) ? day2(c.start, now).trim() + ', ' : ''}${c.group}, ${c.feeds.length} feed${c.feeds.length === 1 ? '' : 's'}`}</Text> : <>
        {show && <Progress value={(now - show.start) / (show.end - show.start)} color={on ? C.live : C.accent} style={{ height: 3 }} />}
        {next && <Text style={s.small} numberOfLines={1}>{clock(next.start)}  {next.title}</Text>}
      </>}
    </View>
    {(saved || info) && <View style={{ justifyContent: 'center', paddingRight: info ? 0 : 12 }}>
      {info ? <Button plain small icon={saved ? 'star' : 'ellipsis-vertical'} color={saved ? C.accent : C.dim} label={`Schedule and favorite for ${name}`} onPress={info} />
        : <Icon name="star" size={16} color={C.accent} />}</View>}
  </Tap>;
}

const SLOT = 30 * 60000;
/** The timeline. Every row shows the same stretch of time; the arrows move it on. */
function Timeline({ rows, now, from, width, play, info, saved, listProps, step, back }) {
  const side = 200, track = width - side - 6, slots = Math.max(2, Math.floor(track / 170)), span = slots * SLOT, w = track / span;
  const t0 = from, t1 = from + span, x = t => (Math.min(Math.max(t, t0), t1) - t0) * w;
  const line = now >= t0 && now < t1 ? x(now) : null;
  return <View style={s.flex}>
    <View style={{ flexDirection: 'row', height: 40 }}>
      <View style={[s.row, { width: side + 6, gap: 0 }]}>
        <Button plain small icon="chevron-back" label="Earlier" disabled={!back} onPress={() => step(-1)} />
        <Button plain small text="Now" onPress={() => step(0)} />
        <Button plain small icon="chevron-forward" label="Later" onPress={() => step(1)} />
      </View>
      <View style={s.flex}>
        {Array.from({ length: slots }, (_, i) => t0 + i * SLOT).map(t => line !== null && Math.abs(x(t) - line) < 58 && x(t) <= line + 50 ? null :
          <Text key={t} style={{ position: 'absolute', left: x(t) + 2, top: 11, fontFamily: F.n, fontSize: 14, color: C.fg2 }}>{day2(t, now)}{clock(t)}</Text>)}
        {line !== null && <View style={{ position: 'absolute', left: Math.min(line, track - 56), top: 8, backgroundColor: C.live, borderRadius: 7, paddingHorizontal: 8, height: 25, justifyContent: 'center' }}>
          <Text style={{ fontFamily: F.c, fontSize: 16, color: C.liveInk }}>{clock(now).replace(/\s?[AP]M$/i, '')}</Text></View>}
      </View>
    </View>
    <FlatList data={rows} {...listProps} renderItem={({ item: c }) => {
      const event = !!c.title, shows = event ? [{ title: `${c.group}, ${c.feeds.length} feed${c.feeds.length === 1 ? '' : 's'}`, start: c.timed ? c.start : t0, end: c.end || t1 }] : peek(c.id);
      const inside = (shows || []).filter(p => p.end > t0 && p.start < t1), name = c.label || chanName(c), num = event ? eventTime(c, now).replace(/\s?[AP]M$/i, '') : String(c.num);
      return <View style={{ flexDirection: 'row', height: 54, marginBottom: 4 }}>
        <Tap label={`Watch ${name}`} onPress={() => play(c)} onLongPress={() => info(c)} style={[s.row, { width: side, marginRight: 6, borderRadius: 12, backgroundColor: C.s0, paddingHorizontal: 12, gap: 10 }]}>
          <Text style={{ minWidth: 34, fontFamily: F.c, fontSize: num.length > 3 ? 19 : 25, color: num === 'Live' ? C.live : C.ink }}>{num}</Text>
          <Text numberOfLines={2} style={[s.name, s.flex, { fontSize: 14, lineHeight: 17 }]}>{name}</Text>
          {saved(c) && <Icon name="star" size={13} color={C.accent} />}
        </Tap>
        <View style={s.flex}>
          {!inside.length && <Tap label={`Watch ${name}`} onPress={() => play(c)} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: 12, backgroundColor: C.s0, justifyContent: 'center', paddingHorizontal: 13 }}>
            <Text style={s.text}>{shows ? 'No program details' : ''}</Text></Tap>}
          {inside.map(p => { const on = p.start <= now && p.end > now, l = x(p.start), r = x(p.end); return <Tap key={p.start} label={`${p.title}, ${clock(p.start)} to ${clock(p.end)}`}
            onPress={() => (on || event ? play(c) : info(c))} onLongPress={() => info(c)}
            style={{ position: 'absolute', left: l, width: Math.max(4, r - l - 4), top: 0, bottom: 0, borderRadius: 12, backgroundColor: on ? C.s2 : C.s0, justifyContent: 'center', paddingHorizontal: r - l > 40 ? 13 : 0, overflow: 'hidden' }}>
            <Text numberOfLines={1} style={[s.name, { fontSize: 14, color: on ? C.ink : C.fg2, fontFamily: on ? F.sb : F.m }]}>{r - l > 40 ? p.title : ''}</Text></Tap>; })}
          {line !== null && <View pointerEvents="none" style={{ position: 'absolute', left: line - 1, top: -4, bottom: 0, width: 2, backgroundColor: C.live }} />}
        </View>
      </View>;
    }} />
  </View>;
}

/** The provider's own groups, by country; the ones you never watch can be hidden. */
function Groups({ index, every, setEvery, choose, close, hidden, hide }) {
  const [query, set] = useState('');
  const data = useMemo(() => {
    const q = query.trim().toLowerCase(), by = new Map();
    for (const g of groupsOf(index)) {
      if (!every && g.kind !== 'standard') continue;
      if (q && !g.name.toLowerCase().includes(q)) continue;
      if (!by.has(g.region)) by.set(g.region, []);
      const same = by.get(g.region).find(x => x.name === g.name);   // (both providers may call a group the same)
      if (same) same.count += g.count; else by.get(g.region).push({ ...g });
    }
    const size = list => list.reduce((n, g) => n + g.count, 0);
    return [...by].sort((a, b) => (a[0] === 'Other') - (b[0] === 'Other') || size(b[1]) - size(a[1]))
      .flatMap(([region, list]) => [{ head: region }, ...list.sort((a, b) => a.label.localeCompare(b.label))]);
  }, [index, every, query]);
  return <Sheet title="Groups" close={close}>
    <View style={{ paddingHorizontal: 16, gap: 8, paddingBottom: 8 }}>
      <Search value={query} change={set} placeholder="Find a group" />
      <View style={s.spaced}><View style={s.flex}><Text style={s.name}>Show every channel</Text>
        <Text style={s.small}>Local stations, 24/7 channels, event slots and other countries too</Text></View>
        <Toggle label="Show every channel" value={every} change={setEvery} /></View>
    </View>
    <FlatList keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 20 }} data={data} keyExtractor={(g, i) => i + ':' + (g.head || g.name)}
      ListHeaderComponent={<Tap style={[s.item, { justifyContent: 'center' }]} onPress={() => choose(null)}><Text style={s.name}>All TV channels</Text></Tap>}
      ListFooterComponent={hidden.size ? <Button text="Show every group again" style={{ marginTop: 14 }} onPress={() => hide(null, false)} /> : null}
      renderItem={({ item: g }) => {
        if (g.head) return <Text style={[s.h, { marginTop: 18 }]}>{g.head}</Text>;
        const off = hidden.has(g.name);
        return <View style={[s.row, { minHeight: 48 }]}>
          <Tap style={[s.flex, s.row, { minHeight: 48 }]} onPress={() => choose(g.name)}>
            <Text style={[s.name, { fontFamily: F.m }, off && { color: C.dim, textDecorationLine: 'line-through' }]}>{g.label}</Text><Text style={s.small}>{g.count}</Text>
          </Tap>
          <Button plain icon={off ? 'eye-off-outline' : 'eye-outline'} color={C.dim} label={(off ? 'Show ' : 'Hide ') + g.label} onPress={() => hide(g.name, !off)} />
        </View>;
      }} />
  </Sheet>;
}

const GROUP_NAME = { 'Movies & premium': 'Movies' };
export function Live({ cfg, channels, data, edit, favorite, play, settings, visible, gear }) {
  const { index, busy, error, refresh } = channels;
  const [room, setRoom] = useState(0);
  const timeline = room >= 640;
  const nets = useMemo(() => networks(index), [index]);
  const kinds = useMemo(() => new Set(groupsOf(index).map(g => g.kind)), [index]);
  const [picked, change] = useState(null);
  const [group, setGroup] = useState(null);
  const [finding, setFinding] = useState(false), [query, search] = useState('');
  const [sheet, open] = useState(null);
  const [scope, setScope] = useState('major'), [sport, setSport] = useState('');
  const [items, view] = useState([]), [shift, move] = useState(0);
  const [foreground, active] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const sub = AppState.addEventListener('change', v => active(v === 'active'));
    return () => sub.remove();
  }, []);
  const now = useMinute();
  const mode = picked || (nets.length || busy ? 'lineup' : 'all');
  const term = useDeferredValue(query.trim());
  const saved = useMemo(() => new Set(data.favorites), [data.favorites]);
  const hidden = useMemo(() => new Set(data.hiddenGroups || []), [data.hiddenGroups]);
  const every = !!data.everyChannel;
  function hide(name, on) {
    edit(d => ({ ...d, hiddenGroups: name === null ? [] :
      on ? [...new Set([...(d.hiddenGroups || []), name])] : (d.hiddenGroups || []).filter(g => g !== name) }));
  }
  // tonight's games: the providers' slots against the leagues' own schedules (without those when they can't be had in 8 seconds)
  const games = useRequest(async () => {
    const list = await Promise.race([schedules(Date.now()).catch(() => ({})), new Promise(r => setTimeout(() => r({}), 8000))]);
    return schedule(index, Date.now(), { schedules: list, hidden: index.categories.filter(c => hidden.has(c.name)).map(c => c.id), all: every });
  }, [index, every, hidden, Math.floor(now / 300000)], mode === 'games' && visible && !!index.rows.length, 60000, true);
  const major = useMemo(() => (games.data || []).filter(e => (scope === 'all' || e.major) && (!e.end || e.end > now)), [games.data, scope, now]);
  const kindsOfSport = useMemo(() => [...new Map(major.map(e => [e.sport, e.group]))], [major]);
  const rows = useMemo(() => {
    if (mode === 'games') return major.filter(e => (!kindsOfSport.some(k => k[0] === sport) || e.sport === sport) && (!term || `${e.title} ${e.group}`.toLowerCase().includes(term.toLowerCase())))
      .sort((a, b) => (b.timed && b.start <= now) - (a.timed && a.start <= now) || (a.start || 0) - (b.start || 0));
    if (term) return find(index, term, { hidden, every });
    if (mode === 'lineup') return nets;
    if (mode === 'saved') return rowsOf(index, data.favorites);
    if (mode === 'recent') return rowsOf(index, data.recent);
    if (mode.startsWith('group:')) return nets.filter(r => r.group === mode.slice(6));
    return group ? index.rows.filter(c => c.category === group) : plain(index, { hidden, every });
  }, [index, nets, mode, group, term, data.favorites, data.recent, hidden, every, major, sport, mode === 'games' && now]);
  useListings(cfg, items, visible && foreground && !sheet && mode !== 'games', now);
  const onChange = useRef(({ viewableItems }) => view(viewableItems.map(v => v.item))).current;
  const watch = c => { open(null); play(c, rows); };
  const fav = c => isSaved(c, saved);
  function choose(v) { change(v); setGroup(null); search(''); setFinding(false); move(0); }
  if (!cfg.base) return <><Header title="Live TV">{gear}</Header><Notice title="Live TV isn’t set up yet" text="Add your provider’s server, username and password in Settings to watch live channels.">
    <Button primary text="Open Settings" onPress={settings} /></Notice></>;
  const tabs = [nets.length && ['lineup', 'Lineup'], kinds.has('events') && ['games', 'Games tonight'], ['saved', 'Favorites'], ['recent', 'Recent'],
    ...[...new Set(nets.map(r => r.group))].map(g => ['group:' + g, GROUP_NAME[g] || g]), ['all', 'All channels']].filter(Boolean);
  const loading = mode === 'games' ? games.busy || (busy && !index.rows.length) : busy;
  const none = term ? `Nothing here matches “${term}”.` : mode === 'saved' ? 'Press and hold a channel, or open its menu, to add it to your favorites.' : mode === 'recent' ? 'Channels you watch show up here.'
    : mode === 'games' ? games.error || (scope === 'major' && games.data?.length ? 'No major games left today. Try Everything.' : 'No games right now.') : error ? 'Check your provider in Settings.' : 'No channels here.';
  const listProps = { keyExtractor: c => c.id, windowSize: 5, onViewableItemsChanged: onChange, initialNumToRender: 10, keyboardShouldPersistTaps: 'handled', keyboardDismissMode: 'on-drag',
    refreshing: false, onRefresh: () => { refresh(); games.retry(); }, contentContainerStyle: { paddingBottom: 16 },
    ListEmptyComponent: <Notice busy={loading} title={loading ? '' : term || mode === 'games' ? '' : mode === 'saved' ? 'No favorites yet' : mode === 'recent' ? 'Nothing yet' : 'No channels'}
      text={loading ? (mode === 'games' ? 'Finding tonight’s games…' : 'Loading your channels…') : none} /> };
  const base = Math.floor(now / SLOT) * SLOT;
  return <View style={s.flex}>
    {finding ? <View style={[s.row, { paddingLeft: 16, paddingRight: 10, minHeight: 60 }]}><Search autoFocus style={s.flex} value={query} change={search} placeholder={mode === 'games' ? 'Find a game' : 'Find a channel or number'} />
      <Button plain text="Done" onPress={() => { setFinding(false); search(''); }} /></View> :
      <Header title="Live TV"><Button plain icon="search" label="Find a channel" onPress={() => setFinding(true)} />{gear}</Header>}
    <View style={[s.flex, { paddingHorizontal: 12, gap: 8 }]} onLayout={e => setRoom(e.nativeEvent.layout.width - 24)}>
      <Choices value={term && mode !== 'games' ? '' : mode} choose={choose} items={tabs} />
      {mode === 'all' && !term && <View style={s.row}><Button small icon="options-outline" text={group ? groupsOf(index).find(g => g.name === group)?.label || group : every ? 'Everything' : 'All TV channels'} style={{ flexShrink: 1 }} onPress={() => open('groups')} />
        <Text style={s.small}>{rows.length.toLocaleString()} channels</Text></View>}
      {mode === 'games' && <View style={[s.wrap, { gap: 10 }]}><Segments label="Games" value={scope} choose={setScope} items={[['major', 'Major'], ['all', 'Everything']]} />
        {kindsOfSport.length > 1 && <Choices style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180 }} value={kindsOfSport.some(k => k[0] === sport) ? sport : ''} choose={setSport} items={[['', 'All sports'], ...kindsOfSport]} />}</View>}
      {!!error && !!index.rows.length && <Text style={[s.small, { color: C.warn }]}>{error}</Text>}
      {timeline && rows.length ? <Timeline key={mode + group} rows={rows} now={now} from={base + shift * 2 * SLOT} back={shift > 0} step={d => move(n => (d ? Math.max(0, n + d) : 0))} width={room} play={watch} info={open} saved={fav} listProps={listProps} /> :
        <FlatList data={rows} key={mode + group} {...listProps} contentContainerStyle={{ gap: 4, paddingBottom: 16 }}
          renderItem={({ item }) => <ChannelRow channel={item} now={now} play={() => watch(item)} info={() => open(item)} saved={fav(item)} />} />}
    </View>
    {sheet === 'groups' ? <Groups index={index} every={every} setEvery={v => edit(d => ({ ...d, everyChannel: v }))} hidden={hidden} hide={hide} choose={v => { setGroup(v); open(null); }} close={() => open(null)} />
      : sheet && <Schedule cfg={cfg} channel={sheet} saved={fav(sheet)} favorite={sheet.title ? null : () => favorite(sheet)} close={() => open(null)} watch={() => watch(sheet)} />}
  </View>;
}
