import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, FlatList, ScrollView, Text, View } from 'react-native';
import { browse, guide, providerList } from './catalog';
import { indexChannels, networks, schedule, gameChannels } from './model';
import { s, C, Art, Button, Choices, Header, Icon, Notice, Search, Sheet, Tap, clock, useRequest } from './ui';

export const account = (cfg, channel) => channel.slot ? cfg.backup : cfg;
const provider = c => c.slot ? 'P2' : 'P1';
/** What's on: the channel's own listings, else (a Lineup row) the first of its other copies that has some. strict: a failure of
 *  the channel itself is reported (the guide sheet shows it), not taken as "no listings". */
export async function listings(cfg, c, signal, strict = false) {
  for (const [i, x] of [c, ...(c.alts || [])].entries()) {
    let shows = [];
    try { shows = await guide(account(cfg, x), x.stream, signal); } catch (e) { if (strict && i === 0 && !(c.alts || []).length) throw e; }
    if (shows.length || (signal && signal.aborted)) return shows;
  }
  return [];
}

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
        .catch(e => finish({ error: 'P' + (i + 1) + ' · ' + (ctrl.signal.aborted ? 'Timed out' : e.message) }))
        .finally(() => clearTimeout(timer));
      return () => { clearTimeout(timer); ctrl.abort(); };
    });
    return () => { gone = true; stop.forEach(fn => fn()); };
  }, [providers, version, enabled]);
  const index = useMemo(() => indexChannels(lists.flatMap(l => l?.rows || [])), [lists]);
  return { index, busy: providers.some((_, i) => !lists[i]), error: lists.map(l => l?.error).filter(Boolean).join('\n'),
    refresh: () => refresh(v => v + 1) };
}

function useMinute() {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => set(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
export function Guide({ cfg, channel, close, watch }) {
  const now = useMinute();
  const { data, busy, error, retry } = useRequest(signal =>
    listings(cfg, channel, signal, true), [cfg, channel, Math.floor(now / 300000)]);
  return <Sheet title={channel.label || channel.name} close={close}>
    <ScrollView contentContainerStyle={s.box}>
      {watch && <Button icon="play" text="Watch live" primary onPress={watch} />}
      <Text style={s.kicker}>{provider(channel)} · {channel.category}</Text>
      {busy || error || !data.length ? <Notice busy={busy} text={busy ? '' : error || 'No listings available.'} retry={retry} /> :
        data.filter(v => v.end > now).map((v, i) => <View key={i} style={{ gap: 5 }}>
          <Text style={[s.text, v.start <= now && { color: C.mint }]}>
            {v.start <= now ? 'ON NOW' : new Date(v.start).toLocaleDateString(undefined, { weekday: 'short' })}
            {'  '}{clock(v.start)} – {clock(v.end)}
          </Text>
          <Text style={s.h}>{v.title}</Text>
          {v.start <= now && <View style={{ backgroundColor: C.high, height: 4 }}>
            <View style={{ width: (now - v.start) * 100 / (v.end - v.start) + '%', backgroundColor: C.mint, height: 4 }} />
          </View>}
          {!!v.description && <Text style={s.text}>{v.description}</Text>}
        </View>)}
    </ScrollView>
  </Sheet>;
}

// Give scrolling time to settle. Fetch at most two listings at a time and
// drop work on tab changes, backgrounding, or entry to the player.
function useOnAir(cfg, visible, enabled, now) {
  const [cache, set] = useState(new Map());
  useEffect(() => set(new Map()), [cfg.base, cfg.user, cfg.backup.base, cfg.backup.user]);
  useEffect(() => {
    if (!enabled || !visible.length) return;
    let gone = false;
    const active = new Set();
    const queue = visible.filter(c => !(cache.get(c.id)?.expires > now)).slice(0, 10);
    async function worker() {
      while (queue.length && !gone) {
        const c = queue.shift();
        const ctrl = new AbortController();
        active.add(ctrl);
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const shows = await listings(cfg, c, ctrl.signal);
        clearTimeout(timer);
        active.delete(ctrl);
        if (!gone) set(prev => {
          const next = new Map(prev);
          next.delete(c.id);
          next.set(c.id, { shows: shows.slice(0, 2), expires: Date.now() + 300000 });
          if (next.size > 60) next.delete(next.keys().next().value);
          return next;
        });
      }
    }
    const timer = setTimeout(() => { worker(); worker(); }, 650);
    return () => { gone = true; clearTimeout(timer); active.forEach(c => c.abort()); };
  }, [cfg, visible, enabled, now]);
  return cache;
}

export function ChannelRow({ channel: c, play, info, favorite, saved, programme, progress, next, number }) {
  const title = c.label || c.name;
  const meta = [number && c.num && '#' + c.num, provider(c), c.group || c.category, c.start && clock(c.start),
    c.feeds?.length > 1 && c.feeds.length + ' feeds'].filter(Boolean).join('  ·  ');
  return <View style={[s.row, s.item, { gap: 0 }]}>
    <Tap style={[s.row, s.flex, { minHeight: 50 }]} label={'Play ' + title} onPress={play} onLongPress={info}>
      <Art uri={c.logo} style={c.netLogo && { backgroundColor: '#f1f2f6', padding: 4 }} />
      <View style={s.flex}>
        <Text style={s.name} numberOfLines={2}>{title}</Text>
        {!!programme && <Text style={[s.text, { color: C.mint }]} numberOfLines={1}>{programme}</Text>}
        {progress > 0 && <View style={{ height: 3, borderRadius: 2, backgroundColor: C.line, marginVertical: 2 }}>
          <View style={{ height: 3, borderRadius: 2, backgroundColor: C.mint, width: Math.min(100, progress * 100) + '%' }} /></View>}
        {!!next && <Text style={s.small} numberOfLines={1}>Next  {next}</Text>}
        <Text style={s.small} numberOfLines={1}>{meta}</Text>
      </View>
    </Tap>
    {info && <Button plain label={'Guide for ' + title} icon="calendar-outline" onPress={info} />}
    {favorite && <Button plain selected={saved} label={(saved ? 'Unfavorite ' : 'Favorite ') + title}
      icon={saved ? 'star' : 'star-outline'} color={saved ? '#ffd477' : C.dim} onPress={favorite} />}
  </View>;
}
function Categories({ items, choose, close, hidden, hide }) {
  const [query, set] = useState('');
  const shown = items.filter(c => c.toLowerCase().includes(query.toLowerCase()));
  return <Sheet title="Channel groups" close={close}>
    <View style={{ paddingHorizontal: 16, gap: 6 }}>
      <Search value={query} change={set} placeholder="Find a group" />
      {hide && <Text style={s.small}>Tap the eye to hide groups you never watch from All and from search.{hidden.size ? ' ' + hidden.size + ' hidden.' : ''}</Text>}
    </View>
    <FlatList keyboardShouldPersistTaps="handled" contentContainerStyle={s.box}
      data={['', ...shown]} keyExtractor={(item, i) => i + ':' + item} renderItem={({ item }) => {
        const off = hidden?.has(item);
        return <View style={[s.row, { minHeight: 44 }]}>
          <Tap style={[s.flex, { minHeight: 44, justifyContent: 'center' }]} onPress={() => choose(item)}>
            <Text style={[s.name, off && { color: C.dim, textDecorationLine: 'line-through' }]}>{item || 'All groups'}</Text>
          </Tap>
          {hide && !!item && <Button plain icon={off ? 'eye-off-outline' : 'eye-outline'} color={off ? C.dim : C.ink}
            label={(off ? 'Show ' : 'Hide ') + item} onPress={() => hide(item, !off)} />}
        </View>;
      }} />
    {hide && hidden.size > 0 && <View style={{ padding: 16 }}>
      <Button text="Show every group again" onPress={() => hide(null, false)} /></View>}
  </Sheet>;
}

export function Live({ cfg, channels, data, edit, favorite, play, settings, visible }) {
  const { index, busy, error, refresh } = channels;
  const [mode, change] = useState('all');
  const [group, setGroup] = useState('');
  const [query, search] = useState('');
  const [sheet, open] = useState(null);
  const [items, view] = useState([]);
  const [foreground, active] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const sub = AppState.addEventListener('change', v => active(v === 'active'));
    return () => sub.remove();
  }, []);
  const now = useMinute();
  const cache = useOnAir(cfg, items, visible && foreground && !sheet, now);
  const onChange = useRef(({ viewableItems }) => view(viewableItems.map(v => v.item))).current;
  const term = useDeferredValue(query.trim().toLowerCase());
  const saved = useMemo(() => new Set(data.favorites), [data.favorites]);
  const hidden = useMemo(() => new Set(data.hiddenGroups || []), [data.hiddenGroups]);
  function hide(name, on) {
    edit(d => ({ ...d, hiddenGroups: name === null ? [] :
      on ? [...new Set([...(d.hiddenGroups || []), name])] : (d.hiddenGroups || []).filter(g => g !== name) }));
  }
  const bucket = mode === 'events' ? Math.floor(now / 300000) : 0;
  const rows = useMemo(() => {
    if (mode === 'lineup') return networks(index);
    if (mode === 'events') return schedule(index, Date.now());
    if (mode === 'recent' || mode === 'saved') return (mode === 'saved' ? data.favorites : data.recent)
      .map(id => index.byId.get(id)).filter(Boolean);
    return index.rows;
  }, [index, mode, data.favorites, data.recent, bucket, visible]);
  const groups = useMemo(() => [...new Set(rows.map(c => c.group || c.category))].sort(), [rows]);
  // Hidden groups leave All and search; picking one from the list still shows it.
  const filtered = useMemo(() => rows.filter(c => (group ? (c.group || c.category) === group : mode !== 'all' || !hidden.has(c.group || c.category)) &&
    (!term || (c.name + ' ' + (c.label || '') + ' ' + c.category).toLowerCase().includes(term) || String(c.num) === term)),
  [rows, group, term, hidden, mode]);
  function watch(c) { open(null); play(c, filtered); }
  if (!cfg.base) return <Notice title="Connect your TV service" text="Add an Xtream login to see live channels, events and programme listings.">
    <Button primary icon="add" text="Add provider" onPress={settings} /></Notice>;
  return <View style={[s.flex, { paddingHorizontal: 14, gap: 5 }]}>
    <Search value={query} change={search} placeholder="Find a channel, number or event" />
    <Choices value={mode} choose={v => { change(v); setGroup(''); }} items={[
      ['all', 'All'], ['lineup', 'Lineup'], ['events', 'Events'], ['saved', 'Favorites'], ['recent', 'Recent']]} />
    <View style={s.spaced}>
      <Button icon="options-outline" text={group || 'All groups'} style={{ flexShrink: 1 }} onPress={() => open('groups')} />
      <Text style={s.text}>{filtered.length} results</Text>
      <Button plain label="Refresh channels" icon="refresh" onPress={refresh} />
    </View>
    {!!error && <Text style={[s.small, { color: C.warn }]}>{error}</Text>}
    <FlatList data={filtered} key={mode + group} keyExtractor={c => c.id} windowSize={5}
      onViewableItemsChanged={onChange} initialNumToRender={9} keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag" refreshing={busy} onRefresh={refresh}
      ListEmptyComponent={<Notice busy={busy} title={busy ? 'Loading channels' : 'No channels here'}
        text={busy ? '' : error ? 'Check your login in Settings.' : mode === 'saved' ? 'Tap a star to save a channel.' :
          mode === 'lineup' || mode === 'events' ? 'These groups use US network and event names. Try All for every channel.' : 'Try a different group or search.'} />}
      renderItem={({ item }) => {
        const shows = cache.get(item.id)?.shows || [];
        const on = shows.find(v => v.start <= now && v.end > now);
        const next = shows.find(v => v.start >= (on?.end || now));
        return <ChannelRow channel={item} play={() => watch(item)} info={() => open(item)} number={mode === 'all'}
          saved={saved.has(item.id)} favorite={() => favorite(item.id)} programme={on?.title}
          progress={on && (now - on.start) / (on.end - on.start)} next={next && clock(next.start) + '  ' + next.title} />;
      }} />
    {sheet === 'groups' ? <Categories items={groups} hidden={hidden} hide={mode === 'all' ? hide : null}
      choose={v => { setGroup(v); open(null); }} close={() => open(null)} />
      : sheet && <Guide cfg={cfg} channel={sheet} close={() => open(null)} watch={() => watch(sheet)} />}
  </View>;
}

function Game({ game, index, play, close }) {
  const rows = useMemo(() => game.state === 'final' ? [] : gameChannels(index, game), [index, game]);
  const { data, busy, error, retry } = useRequest(signal => browse({}, { kind: 'box', id: game.id }, signal),
    [game.id], game.state !== 'scheduled');
  return <Sheet title={game.away.abbr + ' at ' + game.home.abbr} close={close}>
    <ScrollView contentContainerStyle={s.box}>
      <Text style={s.text}>{game.detail} · {game.venue}</Text>
      {game.state !== 'final' && <>
        <Text style={s.h}>Suggested broadcasts</Text>
        {!rows.length && <Text style={s.text}>No matching channels in your lineup.</Text>}
        {rows.map(c => <ChannelRow key={c.id} channel={c} play={() => { close(); play(c, rows); }} />)}
      </>}
      {game.state !== 'scheduled' && (data?.length ? data.map(team => <View key={team.name} style={{ gap: 10 }}>
        <Text style={s.h}>{team.name}  ·  {team.score}</Text>
        {!!team.lines.length && <Text style={s.text}>{team.lines.map((v, i) =>
          (i < 4 ? 'Q' + (i + 1) : 'OT' + (i - 3)) + '  ' + v).join('    ')}</Text>}
        <ScrollView horizontal><View>
          {[{ name: 'Player', stats: team.labels }, ...team.athletes.filter(p => !p.dnp)].map((row, i) =>
            <View key={i} style={[s.row, { minHeight: 36 }]}>
              <Text style={[s.name, { width: 140 }]}>{row.name}</Text>
              {row.stats.map((n, j) => <Text style={[s.text, { width: 52 }]} key={j}>{n}</Text>)}
            </View>)}
        </View></ScrollView>
      </View>) : <Notice busy={busy} text={busy ? '' : error || 'No box score yet.'} retry={retry} />)}
    </ScrollView>
  </Sheet>;
}
function Teams({ choose }) {
  const { data, busy, error, retry } = useRequest(signal => browse({}, { kind: 'teams' }, signal), []);
  const [conf, filter] = useState('East');
  return <View style={s.flex}>
    <View style={{ paddingHorizontal: 16 }}>
      <Choices value={conf} choose={filter} items={[['East', 'Eastern'], ['West', 'Western']]} />
    </View>
    <FlatList contentContainerStyle={s.box} data={data?.filter(t => t.conf === conf) || []} keyExtractor={t => t.id}
      ListEmptyComponent={<Notice busy={busy} text={error} retry={!busy && retry} />}
      renderItem={({ item: team }) => <Tap style={[s.row, s.item]} onPress={() => choose(team)}>
        <Art uri={team.logo} />
        <View style={s.flex}>
          <Text style={s.name}>{team.name}</Text>
          <Text style={s.text}>{[team.div, team.streak].filter(Boolean).join(' · ')}</Text>
        </View>
        {team.wins != null && <Text style={s.name}>{team.wins}–{team.losses}</Text>}
        <Icon name="chevron-forward" color={C.dim} />
      </Tap>} />
  </View>;
}

function Games({ team, show, visible, refresh }) {
  const { data, busy, error, retry } = useRequest(signal => browse({}, team ?
    { kind: 'season', id: team.id } : { kind: 'nba' }, signal), [team, refresh], visible);
  const [filter, choose] = useState('next');
  const games = !team ? data : filter === 'next' ? data?.games.filter(g => g.state !== 'final') :
    data?.games.filter(g => g.state === 'final').reverse();
  return <FlatList contentContainerStyle={s.box} data={games || []} keyExtractor={g => g.id}
    ListHeaderComponent={team && <View style={{ gap: 8 }}>
      <Text style={s.h}>{team.name}  {data?.team.record}</Text>
      <Choices value={filter} choose={choose} items={[['next', 'Upcoming'], ['past', 'Results']]} />
    </View>}
    ListEmptyComponent={<Notice busy={busy} text={busy ? '' : error || 'No games listed.'} retry={!busy && retry} />}
    ListFooterComponent={<Text style={s.small}>Scores from ESPN · Times shown in your time zone</Text>}
    renderItem={({ item: g }) => <Tap style={s.panel} onPress={() => show(g)}>
      <View style={s.spaced}>
        <Text style={s.kicker}>{g.state.toUpperCase()}</Text>
        <Text style={s.text}>{team && new Date(g.start).toLocaleDateString()}  {g.state === 'scheduled' ? clock(g.start) : g.detail}</Text>
      </View>
      {[g.away, g.home].map(t => <View style={s.row} key={t.id}>
        <Art uri={t.logo} /><Text style={[s.h, s.flex]}>{t.name}</Text>
        <Text style={s.h}>{g.state === 'scheduled' ? t.record : t.score}</Text>
      </View>)}
      <View style={s.spaced}><Text style={[s.small, s.flex]}>{g.broadcasts.join(' · ')}</Text>
        <Text style={[s.name, { color: C.accent }]}>{g.state === 'final' ? 'Box score' : 'Find channel'}</Text>
        <Icon name="chevron-forward" size={16} /></View>
    </Tap>} />;
}

export function NBA({ channels, play, visible }) {
  const [game, show] = useState(null);
  const [team, choose] = useState(null);
  const [teams, list] = useState(false);
  const [version, refresh] = useState(0);
  return <>
    <Header title={team ? 'Season' : teams ? 'NBA teams' : 'NBA today'}
      back={team ? () => choose(null) : undefined}>
      {!team && <Button text={teams ? 'Today' : 'Teams'} onPress={() => list(!teams)} />}
      {(!teams || team) && <Button plain icon="refresh" label="Refresh scoreboard" onPress={() => refresh(n => n + 1)} />}
    </Header>
    {teams && !team ? <Teams choose={choose} /> :
      <Games team={team} show={show} visible={visible} refresh={version} />}
    {game && <Game game={game} index={channels.index} close={() => show(null)} play={play} />}
  </>;
}
