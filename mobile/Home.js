import React, { useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, Image, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { browse, canStream } from './catalog';
import { ChannelRow } from './Live';
import { compact, mediaId, tag } from './model';
import { home as plan } from './home-model';
import { Art, Button, C, Icon, Notice, Search, Tap, elapsed, s, useRequest } from './ui';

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

function Card({ item, onPress, onLongPress, badge, width = 116 }) {
  return <Tap style={{ width, marginRight: 10 }} label={item.name} onPress={onPress} onLongPress={onLongPress}>
    <Art poster uri={item.logo} style={{ width: '100%' }} />
    {!!badge && <View style={{ position: 'absolute', top: 6, left: 6, backgroundColor: C.action, borderRadius: 8, paddingHorizontal: 7, paddingVertical: 2 }}>
      <Text style={[s.small, { color: '#fff', fontWeight: '800' }]}>{badge}</Text></View>}
    {!!item.duration && !item.done && <View style={{ height: 3, backgroundColor: C.line }}>
      <View style={{ height: 3, backgroundColor: C.mint, width: Math.min(100, 100 * item.position / item.duration) + '%' }} /></View>}
    <Text style={[s.name, { marginTop: 6, fontSize: 14 }]} numberOfLines={2}>{item.name}</Text>
    <Text style={s.small} numberOfLines={1}>{item.note || tag(item.episode) || item.subtitle}</Text>
  </Tap>;
}
function Row({ title, items, render, more, children }) {
  if (!items?.length && !children) return null;
  return <View style={{ gap: 10 }}>
    <View style={[s.spaced, { paddingHorizontal: 16 }]}>
      <Text style={s.h}>{title}</Text>
      {more && <Button plain text="See all" color={C.accent} onPress={more} />}
    </View>
    {children || <FlatList horizontal data={items} keyExtractor={(v, i) => (v.key || v.id) + ':' + i}
      showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16 }}
      initialNumToRender={5} windowSize={3} renderItem={({ item }) => render(item)} />}
  </View>;
}
function Popular({ kind, title, open, more }) {
  const { data, busy, error, retry } = useRequest(signal => browse({}, kind === 'anime' ? { kind } : { kind }, signal), [kind]);
  if (busy || error) return <Row title={title}><Notice busy={busy} text={error} retry={error && retry} /></Row>;
  return <Row title={title} items={data} more={more} render={item => <Card item={item} onPress={() => open(item)} />} />;
}

function Hero({ item, info, action, open }) {
  const { width } = useWindowDimensions();
  const d = info.get(item.id);
  const background = d?.background || item.background;
  if (!background) return null;
  return <Tap onPress={() => open(item)} style={{ marginHorizontal: 16, borderRadius: 18, overflow: 'hidden', backgroundColor: C.panel }}>
    <Image source={{ uri: background }} resizeMode="cover" style={{ width: '100%', height: Math.min(260, width * 0.5) }} />
    <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: 14, gap: 6, backgroundColor: '#0c0e17cc' }}>
      <Text style={s.kicker}>{item.label}</Text>
      <Text style={s.title} numberOfLines={1}>{item.name}</Text>
      {!!item.line && <Text style={s.text} numberOfLines={1}>{item.line}</Text>}
      {action && <View style={s.row}><Button primary icon="play" text={action.text} onPress={action.run} /></View>}
    </View>
  </Tap>;
}

function Results({ query, open, channels, play }) {
  const q = query.toLowerCase();
  const found = useMemo(() => (channels?.index?.rows || [])
    .filter(c => (c.label || c.name).toLowerCase().includes(q)).slice(0, 8), [channels, q]);
  const movie = useRequest(signal => browse({}, { kind: 'movie', query }, signal), [query]);
  const series = useRequest(signal => browse({}, { kind: 'series', query }, signal), [query]);
  const anime = useRequest(signal => browse({}, { kind: 'anime', query }, signal), [query]);
  const sets = [['Movies', movie], ['Series', series], ['Anime', anime]];
  const nothing = !found.length && sets.every(([, r]) => !r.busy && !r.data?.length);
  return <ScrollView contentContainerStyle={{ gap: 18, paddingBottom: 24 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
    {!!found.length && <View style={{ paddingHorizontal: 16 }}>
      <Text style={s.h}>Live channels</Text>
      {found.map(c => <ChannelRow key={c.id} channel={c} play={() => play(c, found)} />)}
    </View>}
    {sets.map(([name, r]) => r.busy || r.error ? <Row key={name} title={name}><Notice busy={r.busy} text={r.error} retry={r.error && r.retry} /></Row> :
      <Row key={name} title={name} items={r.data} render={item => <Card item={item} onPress={() => open(item)} />} />)}
    {nothing && <Notice title="No results" text={'Nothing matched “' + query + '”.'} />}
  </ScrollView>;
}

export default function Home({ cfg, data, edit, open, sources, channels, play, browseKind }) {
  const [term, type] = useState('');
  const [query, search] = useState('');
  const series = useMemo(() => plan.seriesToCheck(data), [data.history, data.saved]);
  const info = useDetails(series);
  const { cont, saved, hero } = useMemo(() => plan.rows(data, info, Date.now()), [data, info]);
  const popular = useRequest(signal => browse({}, { kind: 'movie' }, signal), []);
  const favourites = useMemo(() => data.favorites.map(id => channels?.index?.byId.get(id)).filter(Boolean), [channels, data.favorites]);
  function resume(item) {
    sources(item.next ? item.title : item, item.episode);
  }
  function remove(item) {
    Alert.alert(item.name, item.next ? 'Hide this from Continue watching?' : 'Remove from Continue watching? Your place is forgotten.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => edit(d => item.next
        ? { ...d, dismissed: [item.key, ...(d.dismissed || [])].slice(0, 200) }
        : { ...d, history: d.history.filter(r => r.key !== item.key) }) },
    ]);
  }
  const top = hero || (popular.data || []).find(m => m.background);
  const heroAction = hero ? { text: hero.next ? 'Play ' + tag(hero.episode) : 'Resume', run: () => resume(hero) } : null;
  return <View style={s.flex}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
      <Search placeholder="Search movies, series, anime and channels" value={term} change={v => { type(v); if (!v) search(''); }} submit={search} />
    </View>
    {query ? <Results query={query} open={open} channels={channels} play={play} /> :
      <ScrollView contentContainerStyle={{ gap: 22, paddingBottom: 28 }}>
        {top && <Hero item={hero || { ...top, label: 'POPULAR NOW', line: [top.subtitle, top.description].filter(Boolean).join(' · ') }}
          info={info} action={heroAction} open={open} />}
        <Row title="Continue watching" items={cont} render={item => <Card item={item} badge={item.next ? 'NEXT' : ''}
          onPress={() => resume(item)} onLongPress={() => remove(item)} />} />
        {!!favourites.length && <Row title="Favourite channels"><View style={{ paddingHorizontal: 16 }}>
          {favourites.slice(0, 6).map(c => <ChannelRow key={c.id} channel={c} play={() => play(c, favourites)} />)}
        </View></Row>}
        <Row title="My list" items={saved} render={item => <Card item={item} badge={item.fresh ? 'NEW' : ''} onPress={() => open(item)} />} />
        {popular.busy || popular.error ? <Row title="Popular movies"><Notice busy={popular.busy} text={popular.error} retry={popular.error && popular.retry} /></Row> :
          <Row title="Popular movies" items={popular.data} more={() => browseKind('movie')}
            render={item => <Card item={item} onPress={() => open(item)} />} />}
        <Popular kind="series" title="Popular series" open={open} more={() => browseKind('series')} />
        <Popular kind="anime" title="Trending anime" open={open} more={() => browseKind('anime')} />
        {!canStream(cfg) && <Text style={[s.small, { paddingHorizontal: 16 }]}>Add your Real-Debrid key or a Torrentio config URL in Settings to play movies and shows.</Text>}
      </ScrollView>}
  </View>;
}
