import './polyfill';
import 'react-native-url-polyfill/auto';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Appearance, ScrollView, StatusBar, Text, useColorScheme, useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as SecureStore from 'expo-secure-store';
import * as SystemUI from 'expo-system-ui';
import Storage from '@react-native-async-storage/async-storage';
import { sameBroadcastFirst, titleOf } from '../public/gamelook';
import { onMobile } from './net';
import { canStream, settings } from './catalog';
import { changeProvider, feedsFor, library, networks, progress } from './model';
import { cleanPartials, localSource, useDownloads } from './downloads';
import { remembered } from './memory';
import { league } from './sportsdata';
import { useSync } from './sync';
import { useUpdateChecks } from './updates';
import { UpdateBar } from './Connect';
import { Live, useChannels } from './Live';
import { Discover, Details, Library, Sources } from './Discover';
import Home from './Home';
import { Sports } from './Sports';
import Settings, { showPage } from './Settings';
import LivePlayer from './LivePlayer';
import FilmPlayer from './FilmPlayer';
import './diag'; // the phone's diagnostics log: starts recording with the app
import { s, C, F, Button, Header, Icon, Notice, Progress, Tap, applyTheme, useBack } from './ui';

const configKey = 'streamsnap.config';
const libraryKey = 'streamsnap.library';
const HOME = ['home', 'Home', 'home'], LIVE = ['live', 'Live TV', 'tv'], SPORTS = ['sports', 'Sports', 'trophy'];
const REST = [['discover', 'Discover', 'compass'], ['library', 'Library', 'albums']];

/** Along the bottom of a phone, down the side when there's width for it: there every league has its own place, as on the desktop. */
function Navigation({ tab, sport, choose, rail, sports, insets }) {
  const item = ([id, name, icon], key = '') => {
    const on = tab === id && (!key || sport === key), color = on ? C.onF : C.dim;
    return <Tap key={id + key} role="tab" label={name} selected={on} onPress={() => choose(id, key)} style={{ flex: rail ? 0 : 1, alignItems: 'center', justifyContent: 'center',
      minHeight: rail ? 56 : 54, gap: 2, borderRadius: 14, backgroundColor: on ? C.f2 : 'transparent' }}>
      {key ? <Text maxFontSizeMultiplier={1.2} style={{ fontFamily: F.c, fontSize: name.length > 6 ? 15 : 20, color, textAlign: 'center' }}>{name}</Text> : <>
        <Icon name={on ? icon : icon + '-outline'} color={color} size={23} />
        <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={{ color, fontSize: 12, lineHeight: 15, fontFamily: F.sb }}>{name}</Text></>}
    </Tap>;
  };
  if (rail) return <View style={{ backgroundColor: C.rail, width: 92 }}>
    <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1, padding: 6, gap: 4, paddingBottom: 6 + insets.bottom }}>
      {item(HOME)}{item(LIVE)}{sports.map(k => item(['sports', league(k).label], k))}{REST.map(t => item(t))}
      <View style={s.flex} />{item(['settings', 'Settings', 'settings'])}
    </ScrollView></View>;
  return <View style={{ backgroundColor: C.rail, flexDirection: 'row', gap: 2, padding: 6, paddingBottom: 6 + insets.bottom }}>
    {[HOME, LIVE, ...(sports.length ? [SPORTS] : []), ...REST].map(t => item(t))}
  </View>;
}

function Shell({ initial, remember, look }) {
  const { width, height } = useWindowDimensions(), insets = useSafeAreaInsets();
  const rail = width >= 760 || (width > height && height < 520);
  const [cfg, configure] = useState(initial.cfg);
  const [data, edit] = useState(initial.data);
  const [tab, choose] = useState(initial.tab || (cfg.base || canStream(cfg) ? 'home' : 'settings'));
  const [sport, setSport] = useState(initial.sport || cfg.sports[0] || '');
  const [kind, setKind] = useState('movie');
  const [item, open] = useState(null);
  const [sourceSettings, showSettings] = useState(false);
  const [request, find] = useState(null);
  const [session, watch] = useState(null);
  const channels = useChannels(cfg, !!cfg.base);
  const downloads = useDownloads(edit, !!session);
  // A theme change remounts the screens; this is what they come back to.
  useEffect(() => { remember({ cfg, data, tab, sport, playing: !!session || !!downloads.job, watching: !!session }); }, [cfg, data, tab, sport, session, downloads.job]);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    writes.current = writes.current.then(() => Storage.setItem(libraryKey, JSON.stringify(data)))
      .catch(() => Alert.alert('Could not save your library'));
  }, [data]);
  useSync({ cfg, data, edit, watching: !!session });
  useUpdateChecks();
  function navigate(id, key) { choose(id); if (key) (id === 'sports' ? setSport : setKind)(key); open(null); find(null); }
  async function save(next, stay = false) {
    await SecureStore.setItemAsync(configKey, JSON.stringify(next));
    edit(d => changeProvider(d, cfg, next));
    configure(next);
    if (stay) return;
    if (sourceSettings) {
      showSettings(false);
      find({ ...request, auto: false, audio: next.animeAudio });
    } else navigate(next.base ? 'live' : 'home');
  }
  // (a Lineup row stands for all its copies: whichever of them was saved goes)
  function favorite(c) {
    const ids = [c.id, ...(c.feeds || [])];
    edit(d => ({ ...d, favorites: d.favorites.some(k => ids.includes(k)) ? d.favorites.filter(k => !ids.includes(k)) : [c.id, ...d.favorites] }));
  }
  function back() {
    if (sourceSettings) showSettings(false);
    else if (session) watch(null);
    else if (request) find(null);
    else if (item) open(null);
    else if (tab !== 'home') choose('home');
    else return false;
    return true;
  }
  useBack(back);
  function play(c, list) {
    const id = c.title ? c.feeds[0] : c.id;
    edit(d => ({ ...d, recent: [id, ...d.recent.filter(k => k !== id)].slice(0, 40) }));
    watch({ item: c, list, feeds: feedsFor(channels.index, c), ordered: !!c.title });
  }
  /** A game on one of its channels: the others that carry it stand by, those with the same commentary first. */
  function watchGame(g, c, feeds, best) {   // best: not a feed the viewer chose from the list
    const others = feeds.filter(f => f.id !== c.id && !f.failed && !f.placeholder);
    edit(d => ({ ...d, recent: [c.id, ...d.recent.filter(k => k !== c.id)].slice(0, 40) }));
    watch({ item: { ...c, id: `game:${g.league}:${g.id}`, title: titleOf(g), label: titleOf(g), group: [league(g.league).label, g.note].filter(Boolean).join(', '), feeds: feeds.map(f => f.id) },
      list: networks(channels.index), feeds: [c, ...sameBroadcastFirst(c, others)], ordered: true, first: best && cfg.light && onMobile() ? null : c, stay: !best });
  }
  function record(v, position, done) {
    edit(d => ({ ...d, history: progress(d.history, v.title, v.episode, position.time, position.duration, done, v.row?.subtitle) }));
  }
  // auto: play the best source straight away (Settings, On demand), false: show the list.
  function sources(title, episode, auto, audio) {
    watch(null);
    find({ title, episode, auto, audio });
  }
  function onDemand(v) {
    const episodes = v.title.episodes || [];
    const i = episodes.findIndex(e => e.id === v.episode?.id);
    const next = i >= 0 && episodes[i + 1];
    watch({ ...v, next: next && !next.upcoming ? next : null });
  }
  function offline(v) {
    const row = { id: 'offline', name: 'Offline', source: localSource(v.file) };
    watch({ title: v, episode: v.episode, rows: [row], row,
      start: data.history.find(r => r.key === v.key)?.position || 0 });
  }
  const live = !!session?.item, page = !!(item || request);
  const gear = rail ? null : <Button plain icon="settings-outline" label="Settings" onPress={() => navigate('settings')} />;
  const shared = { cfg, edit, data, open, channels, play, watchGame, sources, downloads, visible: !session && !page, gear, favorite, navigate,
    settings: () => navigate('settings') };
  const saved = live && [session.item.id, ...(session.item.feeds || [])].some(id => data.favorites.includes(id));
  return <View style={s.root}>
    <View style={[s.flex, { flexDirection: rail ? 'row' : 'column-reverse', display: session ? 'none' : 'flex' }]}>
      {!page && <Navigation tab={tab} sport={sport} choose={navigate} rail={rail} sports={cfg.sports} insets={insets} />}
      <View style={[s.flex, (rail || page) && { paddingBottom: insets.bottom }]}>
        <View style={[s.flex, page && { display: 'none' }]}>
          {tab === 'home' && <Home {...shared} />}
          {tab === 'live' && <Live {...shared} />}
          {tab === 'sports' && !!cfg.sports.length && <Sports {...shared} rail={rail} sport={cfg.sports.includes(sport) ? sport : cfg.sports[0]} setSport={setSport} />}
          {tab === 'discover' && <Discover {...shared} kind={kind} select={setKind} />}
          {tab === 'library' && <Library {...shared} offline={offline} />}
          {(tab === 'settings' || (tab === 'sports' && !cfg.sports.length)) && <><Header title="Settings" back={rail ? null : () => navigate('home')} /><Settings {...shared} save={save} look={look} /></>}
        </View>
        <View style={{ flex: page ? 1 : 0 }}>
          {item && <Details key={item.id} {...shared} item={item} close={back} />}
          {request && !sourceSettings && <Sources key={request.episode?.id || request.title.id} {...shared}
            settings={() => showSettings(true)} request={request} close={back} watch={onDemand} done={() => find(null)} />}
          {sourceSettings && <View style={s.page}>
            <Header title="Settings" back={back} />
            <Settings {...shared} page="demand" save={save} look={look} />
          </View>}
        </View>
        {tab === 'home' && !page && !session && <UpdateBar open={() => { showPage('phone'); navigate('settings'); }} />}
        {downloads.job && <View style={[s.row, { marginHorizontal: 12, marginVertical: 6, paddingLeft: 16, paddingRight: 4, borderRadius: 14, backgroundColor: C.s2 }]}>
          <View style={[s.flex, { gap: 6, paddingVertical: 10 }]}><View style={s.spaced}><Text style={[s.name, s.flex]} numberOfLines={1}>{downloads.job.name}</Text>
            <Text style={s.text}>{downloads.job.progress}</Text></View>
            {/^\d+%/.test(downloads.job.progress) && <Progress value={parseInt(downloads.job.progress, 10) / 100} />}</View>
          <Button plain icon="close" label="Cancel download" onPress={downloads.cancel} />
        </View>}
      </View>
    </View>
    {live && <LivePlayer session={session} cfg={cfg} saved={saved} close={() => watch(null)} select={c => play(c, session.list)}
      favorite={() => favorite(session.item.title ? session.feeds[0] : session.item)} />}
    {session && !live && <FilmPlayer key={session.episode?.id || session.title.id} session={session} cfg={cfg} close={() => watch(null)} record={record} watch={onDemand}
      next={session.next ? () => sources(session.title, session.next, true, session.audio) : null} />}
  </View>;
}

const lookKey = 'streamsnap.appearance';
export default function App() {
  const [initial, set] = useState(null);
  const [error, failed] = useState(false);
  const [appearance, setAppearance] = useState(null);
  const [version, remount] = useState(0);
  const scheme = useColorScheme();
  const latest = useRef(null);
  const applied = useRef('');
  async function load() {
    failed(false);
    try {
      // (what was measured of the channels goes in first: the first channel opened is already picked by it)
      const [config, data, favorites, look] = await Promise.all([SecureStore.getItemAsync(configKey),
        Storage.getItem(libraryKey), Storage.getItem('streamsnap.favorites'), Storage.getItem(lookKey).catch(() => null), remembered]);
      await cleanPartials().catch(() => {});
      const a = look ? JSON.parse(look) : {};
      applyTheme(a, Appearance.getColorScheme());
      SystemUI.setBackgroundColorAsync(C.bg).catch(() => {});
      applied.current = JSON.stringify([a, Appearance.getColorScheme()]);
      setAppearance(a);
      set({ cfg: settings(JSON.parse(config) || {}), data: library(JSON.parse(data) || {}, JSON.parse(favorites) || []) });
    } catch { failed(true); }
  }
  useEffect(() => { load(); }, []);
  // Re-theme when the appearance or (in System mode) the phone's light/dark
  // setting changes, but never in the middle of playback.
  const [playing, setPlaying] = useState(false);
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    if (!appearance || playing) return;
    const key = JSON.stringify([appearance, scheme]);
    if (key === applied.current) return;
    applied.current = key;
    applyTheme(appearance, scheme);
    SystemUI.setBackgroundColorAsync(C.bg).catch(() => {});
    if (latest.current) set({ ...latest.current });
    remount(n => n + 1);
  }, [appearance, scheme, playing]);
  const look = appearance && { value: appearance, set: next => {
    const a = { ...appearance, ...next };
    setAppearance(a);
    Storage.setItem(lookKey, JSON.stringify(a)).catch(() => {});
  } };
  function remember(state) {
    latest.current = state;
    if (state.playing !== playing) setPlaying(state.playing);
    if (state.watching !== watching) setWatching(state.watching);
  }
  // (the players draw under the system bars and the camera cutout themselves: the picture fills the screen, its controls keep clear.
  // The bottom edge is the navigation's own, so its color runs down behind the system's bar.)
  return <SafeAreaProvider><SafeAreaView key={version} style={s.root} edges={watching ? [] : ['top', 'right', 'left']}>
    <StatusBar barStyle={C.light && !watching ? 'dark-content' : 'light-content'} />
    {initial ? <Shell initial={initial} remember={remember} look={look} /> :
      <Notice busy={!error} title={error && 'Cannot open device storage'} retry={error && load} />}
  </SafeAreaView></SafeAreaProvider>;
}
