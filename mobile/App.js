import 'react-native-url-polyfill/auto';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, StatusBar, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as SecureStore from 'expo-secure-store';
import Storage from '@react-native-async-storage/async-storage';
import { settings } from './catalog';
import { changeProvider, feedsFor, library, progress } from './model';
import { cleanPartials, localSource, useDownloads } from './downloads';
import { Live, NBA, useChannels } from './Live';
import { Discover, Details, Library, Sources } from './Discover';
import Settings from './Settings';
import Playback from './Playback';
import { s, C, Button, Header, Icon, Notice, Tap, useBack } from './ui';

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

function Shell({ initial }) {
  const { width, height } = useWindowDimensions();
  const rail = width >= 760 || (width > height && height < 520);
  const [cfg, configure] = useState(initial.cfg);
  const [data, edit] = useState(initial.data);
  const [tab, choose] = useState(cfg.base ? 'live' : cfg.realDebridKey ? 'discover' : 'settings');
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
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    writes.current = writes.current.then(() => Storage.setItem(libraryKey, JSON.stringify(data)))
      .catch(() => Alert.alert('Could not save your library'));
  }, [data]);
  function navigate(id) { choose(id); open(null); find(null); }
  async function save(next) {
    await SecureStore.setItemAsync(configKey, JSON.stringify(next));
    edit(d => changeProvider(d, cfg, next));
    configure(next);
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
    edit(d => ({ ...d, history: progress(d.history, v.title, v.episode, position.time, position.duration, done) }));
  }
  function sources(title, episode, auto = false, audio) {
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
          {tab === 'settings' && <Settings {...shared} save={save} diagnostics={diagnostics} />}
        </View>
        <View style={{ flex: item || request ? 1 : 0 }}>
          {item && <Details key={item.id} {...shared} item={item} close={back} />}
          {request && !sourceSettings && <Sources key={request.episode?.id || request.title.id} {...shared}
            settings={() => showSettings(true)} request={request} close={back} watch={onDemand} />}
          {sourceSettings && <View style={s.page}>
            <Header title="Settings" back={back} />
            <Settings {...shared} save={save} diagnostics={diagnostics} />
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

export default function App() {
  const [initial, set] = useState(null);
  const [error, failed] = useState(false);
  async function load() {
    failed(false);
    try {
      const [config, data, favorites] = await Promise.all([SecureStore.getItemAsync(configKey),
        Storage.getItem(libraryKey), Storage.getItem('streamsnap.favorites')]);
      await cleanPartials().catch(() => {});
      set({ cfg: settings(JSON.parse(config) || {}), data: library(JSON.parse(data) || {}, JSON.parse(favorites) || []) });
    } catch { failed(true); }
  }
  useEffect(() => { load(); }, []);
  return <SafeAreaProvider><SafeAreaView style={s.root}>
    <StatusBar barStyle="light-content" />
    {initial ? <Shell initial={initial} /> : <Notice busy={!error} title={error && 'Cannot open device storage'} retry={error && load} />}
  </SafeAreaView></SafeAreaProvider>;
}
