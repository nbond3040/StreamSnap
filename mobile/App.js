import 'react-native-url-polyfill/auto';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Appearance, StatusBar, Text, useColorScheme, useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as SecureStore from 'expo-secure-store';
import * as SystemUI from 'expo-system-ui';
import Storage from '@react-native-async-storage/async-storage';
import { canStream, settings } from './catalog';
import { changeProvider, feedsFor, library, progress } from './model';
import { cleanPartials, localSource, useDownloads } from './downloads';
import { Live, NBA, useChannels } from './Live';
import { Discover, Details, Library, Sources } from './Discover';
import Settings from './Settings';
import Playback from './Playback';
import './diag'; // the phone's diagnostics log: starts recording with the app
import { s, C, Button, Header, Icon, Notice, Tap, applyTheme, useBack } from './ui';

const configKey = 'streamsnap.config';
const libraryKey = 'streamsnap.library';
const tabs = [
  ['live', 'Live TV', 'tv'], ['discover', 'Discover', 'compass'], ['nba', 'NBA', 'basketball'],
  ['library', 'Library', 'albums'], ['settings', 'Settings', 'settings'],
];
function Navigation({ tab, choose, rail }) {
  return <View style={{ backgroundColor: C.panel, flexDirection: rail ? 'column' : 'row',
    justifyContent: 'space-around', width: rail ? 84 : '100%' }}>
    {tabs.map(([id, name, icon]) => {
      const selected = tab === id;
      const color = selected ? C.accent : C.dim;
      return <Tap key={id} selected={selected} onPress={() => choose(id)} style={{
        flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 58, gap: 3 }}>
        <Icon name={selected ? icon : icon + '-outline'} color={color} size={23} />
        <Text maxFontSizeMultiplier={1.25} style={{ color, fontSize: 11, fontWeight: '700' }}>{name}</Text>
      </Tap>;
    })}
  </View>;
}

function Shell({ initial, remember, look }) {
  const { width, height } = useWindowDimensions();
  const rail = width >= 760 || (width > height && height < 520);
  const [cfg, configure] = useState(initial.cfg);
  const [data, edit] = useState(initial.data);
  const [tab, choose] = useState(initial.tab || (cfg.base ? 'live' : canStream(cfg) ? 'discover' : 'settings'));
  const [item, open] = useState(null);
  const [sourceSettings, showSettings] = useState(false);
  const [request, find] = useState(null);
  const [session, watch] = useState(null);
  const diagnostics = useRef({ stalls: 0, switches: 0, log: [] }).current;
  // Once loaded, the channel list stays: Home search and favourites use it too.
  const [wantChannels, want] = useState(false);
  useEffect(() => { if (tab === 'live' || tab === 'nba' || tab === 'discover') want(true); }, [tab]);
  const channels = useChannels(cfg, wantChannels);
  const downloads = useDownloads(edit, !!session);
  // A theme change remounts the screens; this is what they come back to.
  useEffect(() => { remember({ cfg, data, tab, playing: !!session || !!downloads.job, watching: !!session }); }, [cfg, data, tab, session, downloads.job]);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    writes.current = writes.current.then(() => Storage.setItem(libraryKey, JSON.stringify(data)))
      .catch(() => Alert.alert('Could not save your library'));
  }, [data]);
  function navigate(id) { choose(id); open(null); find(null); }
  async function save(next, stay = false) {
    await SecureStore.setItemAsync(configKey, JSON.stringify(next));
    edit(d => changeProvider(d, cfg, next));
    configure(next);
    if (stay) return;
    if (sourceSettings) {
      showSettings(false);
      find({ ...request, auto: false, audio: next.animeAudio });
    } else navigate(next.base ? 'live' : 'discover');
  }
  function favorite(id) {
    edit(d => ({ ...d, favorites: d.favorites.includes(id) ? d.favorites.filter(k => k !== id) : [id, ...d.favorites] }));
  }
  function back() {
    if (sourceSettings) showSettings(false);
    else if (session) watch(null);
    else if (request) find(null);
    else if (item) open(null);
    else if (tab !== 'live' && cfg.base) choose('live');
    else return false;
    return true;
  }
  useBack(back);
  function play(c, list) {
    edit(d => ({ ...d, recent: [c.id, ...d.recent.filter(k => k !== c.id)].slice(0, 40) }));
    watch({ item: c, list, feeds: feedsFor(channels.index, c) });
  }
  function record(v, position, done) {
    edit(d => ({ ...d, history: progress(d.history, v.title, v.episode, position.time, position.duration, done, v.row?.subtitle) }));
  }
  // auto: play the best source straight away (Settings → On demand), false: show the list.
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
    const row = { name: 'Offline', source: localSource(v.file) };
    watch({ title: v, episode: v.episode, rows: [row], row,
      start: data.history.find(r => r.key === v.key)?.position || 0 });
  }
  const shared = { cfg, edit, data, open, channels, play, sources, downloads, visible: !session,
    settings: () => navigate('settings') };
  return <View style={s.root}>
    <View style={[s.flex, { flexDirection: rail ? 'row' : 'column-reverse', display: session ? 'none' : 'flex' }]}>
      {!item && !request && <Navigation tab={tab} choose={navigate} rail={rail} />}
      <View style={s.flex}>
        <View style={[s.flex, (item || request) && { display: 'none' }]}>
          {tab !== 'nba' && !((height < 460) && (tab === 'live' || tab === 'discover')) &&
            <Header title={tabs.find(t => t[0] === tab)[1]}>
              <View style={s.row}><Icon name="play-circle" color={C.accent} />
                <Text style={{ color: C.accent, fontWeight: '700' }}>StreamSnap</Text></View>
            </Header>}
          {tab === 'live' && <Live {...shared} favorite={favorite} />}
          {tab === 'nba' && <NBA {...shared} />}
          {tab === 'discover' && <Discover {...shared} />}
          {tab === 'library' && <Library {...shared} offline={offline} />}
          {tab === 'settings' && <Settings {...shared} save={save} diagnostics={diagnostics} look={look} />}
        </View>
        <View style={{ flex: item || request ? 1 : 0 }}>
          {item && <Details key={item.id} {...shared} item={item} close={back} />}
          {request && !sourceSettings && <Sources key={request.episode?.id || request.title.id} {...shared}
            settings={() => showSettings(true)} request={request} close={back} watch={onDemand} done={() => find(null)} />}
          {sourceSettings && <View style={s.page}>
            <Header title="Settings" back={back} />
            <Settings {...shared} save={save} diagnostics={diagnostics} look={look} />
          </View>}
        </View>
        {downloads.job && <View style={[s.row, { paddingHorizontal: 14, backgroundColor: C.high }]}>
          <Icon name="download-outline" color={C.mint} /><Text style={[s.name, s.flex]} numberOfLines={1}>{downloads.job.name}</Text>
          <Text style={s.text}>{downloads.job.progress}</Text>
          <Button plain icon="close" label="Cancel download" onPress={downloads.cancel} />
        </View>}
      </View>
    </View>
    {session && <Playback key={session.item?.id || session.episode?.id || session.title.id} session={session}
      cfg={cfg} diagnostics={diagnostics} favorite={favorite} favorites={data.favorites} close={() => watch(null)} record={record} watch={onDemand}
      select={c => play(c, session.list)} next={session.next ?
        () => sources(session.title, session.next, true, session.audio) : null} />}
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
      const [config, data, favorites, look] = await Promise.all([SecureStore.getItemAsync(configKey),
        Storage.getItem(libraryKey), Storage.getItem('streamsnap.favorites'), Storage.getItem(lookKey).catch(() => null)]);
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
  // (the player draws under the system bars and the camera cutout itself: the picture fills the screen, its controls keep clear)
  return <SafeAreaProvider><SafeAreaView key={version} style={s.root} edges={watching ? [] : ['top', 'right', 'bottom', 'left']}>
    <StatusBar barStyle={C.light ? 'dark-content' : 'light-content'} />
    {initial ? <Shell initial={initial} remember={remember} look={look} /> :
      <Notice busy={!error} title={error && 'Cannot open device storage'} retry={error && load} />}
  </SafeAreaView></SafeAreaProvider>;
}
