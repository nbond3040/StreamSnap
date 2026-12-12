import React, { useEffect, useRef, useState } from 'react';
import { AppState, FlatList, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { VideoView, useVideoPlayer } from 'expo-video';
import { tagMatches } from '../src/lib/language';
import { observe } from '../src/lib/feed-score.native';
import { guide, liveSource } from './catalog';
import { account, ChannelRow, Guide } from './Live';
import { bufferOptions, liveRoute, tag } from './model';
import { monitor, retryDelay } from './recovery';
import { Button, C, Header, Notice, Search, Sheet, Tap, clock, elapsed, s } from './ui';

function useProgramme(cfg, channel) {
  const [programme, set] = useState(null);
  useEffect(() => {
    set(null);
    if (!channel) return;
    let timer, request, gone = false;
    async function refresh() {
      request = new AbortController();
      const timeout = setTimeout(() => request.abort(), 12000);
      let wait = 300000;
      try {
        const shows = await guide(account(cfg, channel), channel.stream, request.signal);
        if (gone) return;
        const now = Date.now();
        const current = shows.find(v => v.start <= now && now < v.end);
        const next = shows.find(v => v.start > now);
        set([current?.title, next && clock(next.start) + '  ' + next.title].filter(Boolean).join('   /   '));
        if (current) wait = Math.max(30000, Math.min(wait, current.end - now + 1000));
      } catch { if (!gone) set(null); }
      finally { clearTimeout(timeout); }
      if (!gone) timer = setTimeout(refresh, wait);
    }
    timer = setTimeout(refresh, 1500);
    return () => { gone = true; clearTimeout(timer); request?.abort(); };
  }, [cfg, channel]);
  return programme;
}

function Channels({ list, select, close }) {
  const [q, search] = useState('');
  return <Sheet title="Switch channel" close={close}>
    <View style={{ paddingHorizontal: 16 }}><Search placeholder="Search this list" value={q} change={search} /></View>
    <FlatList data={list.filter(c => (c.label || c.name).toLowerCase().includes(q.trim().toLowerCase()))}
      keyboardShouldPersistTaps="handled" contentContainerStyle={s.box} keyExtractor={c => c.id}
      renderItem={({ item }) => <ChannelRow channel={item} play={() => select(item)} />} />
  </Sheet>;
}

function Tracks({ player, close }) {
  const [audio, sound] = useState(player.audioTrack);
  const [sub, captions] = useState(player.subtitleTrack);
  const name = t => t.label || t.language || 'Unknown';
  return <Sheet title="Audio & captions" close={close}>
    <ScrollView contentContainerStyle={s.box}>
      <Text style={s.kicker}>AUDIO</Text>
      {!player.availableAudioTracks.length && <Text style={s.text}>Default audio</Text>}
      {player.availableAudioTracks.map(t => <Button key={t.id} text={name(t)} primary={audio?.id === t.id}
        onPress={() => { player.audioTrack = t; sound(t); }} />)}
      <Text style={s.kicker}>CAPTIONS</Text>
      <Button text="Off" primary={!sub} onPress={() => { player.subtitleTrack = null; captions(null); }} />
      {player.availableSubtitleTracks.map(t => <Button key={t.id} text={name(t)} primary={sub?.id === t.id}
        onPress={() => { player.subtitleTrack = t; captions(t); }} />)}
    </ScrollView>
  </Sheet>;
}
function Seek({ player, time, duration }) {
  const [width, measure] = useState(0);
  function seek(value) { if (duration) player.currentTime = Math.min(duration, Math.max(0, value)); }
  return <View style={s.row}>
    <Text style={s.small}>{elapsed(time)}</Text>
    <Pressable style={{ flex: 1, height: 44, justifyContent: 'center' }}
      accessibilityRole="adjustable" accessibilityLabel="Playback position"
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e => seek(time + (e.nativeEvent.actionName === 'increment' ? 15 : -15))}
      onLayout={e => measure(e.nativeEvent.layout.width)}
      onPress={e => width && seek(duration * e.nativeEvent.locationX / width)}>
      <View pointerEvents="none" style={{ height: 5, borderRadius: 5, backgroundColor: '#ffffff55' }}>
        <View style={{ width: Math.min(100, 100 * time / (duration || 1)) + '%', height: 5, backgroundColor: C.accent }} />
      </View>
    </Pressable>
    <Text style={s.small}>{elapsed(duration)}</Text>
  </View>;
}

function Native({ cfg, session, channel, ts, position, callbacks, paused, fit, setFit }) {
  const live = !!channel;
  const [sheet, open] = useState(null);
  const [show, controls] = useState(true);
  const [stopped, stop] = useState(paused.current);
  const [info, set] = useState({});
  const [touch, reset] = useState(0);
  const { width, height } = useWindowDimensions();
  const portrait = live && height > width * 1.2 && height >= 540 && fit === 'contain';
  const programme = useProgramme(cfg, channel);
  const source = live ? liveSource(account(cfg, channel), channel.stream, ts) : session.row.source;
  const player = useVideoPlayer(source, p => {
    if (live) p.bufferOptions = bufferOptions(cfg.buffer);
    p.keepScreenOnWhilePlaying = true;
    if (!paused.current) p.play();
  });
  const check = useRef(monitor(Date.now()));
  useEffect(() => {
    let ended = false, ready = false, lastSave = Date.now(), stable = false;
    function init() {
      if (ready || player.status !== 'readyToPlay') return;
      ready = true;
      if (!live && position.current.time) player.currentTime = position.current.time;
      const lang = session.title?.anime && session.audio === 'sub' ? 'ja' : cfg.nativeLanguage;
      const matches = (track, code) => tagMatches(code, (track.language || '').split('-')[0]);
      const track = player.availableAudioTracks.find(t => matches(t, lang));
      if (track) player.audioTrack = track;
      if (lang === 'ja' && session.title?.anime) {
        const sub = player.availableSubtitleTracks.find(t => matches(t, cfg.nativeLanguage));
        if (sub) player.subtitleTrack = sub;
      }
    }
    const status = player.addListener('statusChange', e => {
      if (e.status === 'error') callbacks.current.fail('Player error');
      else init();
    });
    const end = player.addListener('playToEnd', () => {
      if (live) return callbacks.current.fail('Live feed ended');
      ended = true;
      callbacks.current.ended();
    });
    function tick() {
      if (ended) return;
      if (player.status === 'error') return callbacks.current.fail('Player error');
      init();
      const time = player.currentTime, duration = player.duration;
      const height = player.videoTrack?.size?.height;
      const now = Date.now();
      const loading = player.status === 'loading';
      // A live clock changes every tick, but the controls don't display it.
      // Avoid rebuilding the portrait channel list once a second.
      set(old => live && old.height === height && old.loading === loading ? old :
        { time: Number.isFinite(time) ? time : 0, duration: Number.isFinite(duration) ? duration : 0, height, loading });
      if (!live && ready && Number.isFinite(time) && time > 0) {
        position.current = { time, duration };
        if (now - lastSave >= 15000) { callbacks.current.save(); lastSave = now; }
      }
      if (live && !paused.current) {
        const result = check.current(now, time);
        if (result === 'retry') callbacks.current.fail('No progress for 30 seconds');
        if (!stable && result === 'stable') {
          stable = true;
          observe(channel.id, { height });
          callbacks.current.stable();
        }
      }
    }
    tick();
    const timer = setInterval(tick, 1000);
    return () => { clearInterval(timer); status.remove(); end.remove(); };
  }, [player]);
  useEffect(() => {
    if (!show || sheet || stopped) return;
    const timer = setTimeout(() => controls(false), 5500);
    return () => clearTimeout(timer);
  }, [show, sheet, stopped, touch]);
  function toggle() {
    paused.current = !paused.current;
    stop(paused.current);
    check.current = monitor(Date.now());
    if (paused.current) { player.pause(); callbacks.current.save(); }
    else player.play();
  }
  const actions = callbacks.current;
  const button = (icon, label, onPress) => <Button plain icon={icon} label={label} onPress={onPress} />;
  const title = live ? channel.label || channel.name : session.title.name;
  const line = live ? ['P' + (channel.slot + 1), ts ? 'TS' : 'HLS', programme] : [tag(session.episode), session.row.name];
  const close = () => open(null);
  return <View style={s.flex}>
    <View style={portrait ? { height: Math.max(200, width * 9 / 16) } : s.flex}>
      <VideoView style={StyleSheet.absoluteFill} player={player} nativeControls={false} contentFit={fit} />
      <Pressable accessibilityRole="button" accessibilityLabel={show ? 'Hide controls' : 'Show controls'}
        style={StyleSheet.absoluteFill} onPress={() => controls(!show)} />
      {info.loading && !stopped && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}>
        <Notice busy /></View>}
      {show && <View style={[StyleSheet.absoluteFill, { justifyContent: 'space-between' }]} pointerEvents="box-none"
        onTouchStart={() => reset(n => n + 1)}>
        <View style={[s.row, { backgroundColor: '#090b14dc', paddingVertical: 6 }]}>
          {button('chevron-back', 'Back', actions.close)}
          <View style={s.flex}><Text style={s.name} numberOfLines={1}>{title}</Text>
            <Text style={s.small} numberOfLines={1}>{[info.height && info.height + 'p', ...line].filter(Boolean).join(' · ')}</Text>
          </View>
          {button(fit === 'contain' ? 'expand' : 'contract', fit === 'contain' ? 'Fill screen' : 'Fit screen',
            () => setFit(fit === 'contain' ? 'cover' : 'contain'))}
        </View>
        <View pointerEvents="box-none" style={[s.row, { justifyContent: 'center', gap: 24 }]}>
          <Button icon={live ? 'play-skip-back' : 'play-back'} text={live ? '' : '15'} label={live ? 'Previous channel' : 'Back 15 seconds'}
            onPress={() => live ? actions.step(-1) : player.seekBy(-15)} />
          <Button primary style={{ minWidth: 60, minHeight: 60, borderRadius: 30 }} icon={stopped ? 'play' : 'pause'}
            label={stopped ? 'Play' : 'Pause'} onPress={toggle} />
          <Button icon={live ? 'play-skip-forward' : 'play-forward'} text={live ? '' : '15'} label={live ? 'Next channel' : 'Forward 15 seconds'}
            onPress={() => live ? actions.step(1) : player.seekBy(15)} />
        </View>
        <View style={{ backgroundColor: '#090b14dc', paddingHorizontal: 10, paddingVertical: 4 }}>
          {!live && <Seek player={player} time={info.time || 0} duration={info.duration || 0} />}
          <View style={s.spaced}>
            {live && button('list', 'Channels', () => open('channels'))}
            {live && button('calendar-outline', 'Programme guide', () => open('guide'))}
            {live && !portrait && button(actions.saved ? 'star' : 'star-outline', 'Favorite channel', actions.favorite)}
            {button('chatbox-ellipses-outline', 'Audio and captions', () => open('tracks'))}
            {button('refresh', live ? 'Return to live' : 'Resync', actions.restart)}
            {(live ? session.feeds.length > 1 : session.rows.length > 1) &&
              button('swap-horizontal', live ? 'Change feed' : 'Change quality', () => open('feeds'))}
            {!live && actions.next && button('play-skip-forward', 'Next episode', actions.next)}
          </View>
        </View>
      </View>}
    </View>
    {portrait && <View style={[s.root, { paddingHorizontal: 14, paddingTop: 12 }]}>
      <View style={s.row}>
        <View style={s.flex}>
          <Text style={s.kicker}>LIVE  ·  PROVIDER {channel.slot + 1}{info.height ? '  ·  ' + info.height + 'p' : ''}</Text>
          <Text numberOfLines={2} style={s.h}>{title}</Text>
        </View>
        {button('calendar-outline', 'View schedule', () => open('guide'))}
        <Button plain label="Favorite channel" icon={actions.saved ? 'star' : 'star-outline'}
          color={actions.saved ? '#ffd477' : C.dim} selected={actions.saved} onPress={actions.favorite} />
      </View>
      {!!programme && <Text style={s.text} numberOfLines={2}>{programme}</Text>}
      <FlatList style={{ marginTop: 10 }} data={session.list} keyExtractor={c => c.id}
        windowSize={4} initialNumToRender={7} renderItem={({ item }) =>
          <View style={item.id === session.item.id && { backgroundColor: C.panel }}>
            <ChannelRow channel={item} play={() => actions.select(item)} />
          </View>} />
    </View>}
    {sheet === 'tracks' && <Tracks player={player} close={close} />}
    {sheet === 'guide' && <Guide channel={channel} cfg={cfg} close={close} />}
    {sheet === 'channels' && <Channels list={session.list} close={close} select={c => { close(); actions.select(c); }} />}
    {sheet === 'feeds' && <Sheet title={live ? 'Choose feed' : 'Change quality'} close={close}>
      <ScrollView contentContainerStyle={s.box}>
        {live ? session.feeds.map(c => <ChannelRow key={c.id} channel={c} play={() => actions.feed(c)} />) :
          session.rows.map(row => <Tap style={s.item} key={row.id} onPress={() => actions.quality(row)}>
            <Text style={[s.name, row === session.row && { color: C.mint }]}>{row.name}</Text>
            <Text style={s.small}>{row.subtitle}</Text>
          </Tap>)}
      </ScrollView>
    </Sheet>}
  </View>;
}

function UpNext({ next, episode, close, autoplay }) {
  const [seconds, set] = useState(8);
  useEffect(() => {
    if (!autoplay) return;
    if (!seconds) { next(); return; }
    const id = setTimeout(() => set(n => n - 1), 1000);
    return () => clearTimeout(id);
  }, [seconds, autoplay]);
  return <View style={[s.center, s.flex]}>
    <Text style={s.kicker}>UP NEXT{autoplay ? '  ·  ' + seconds + 's' : ''}</Text>
    <Text style={s.h}>{tag(episode)} · {episode.name}</Text>
    <Button primary icon="play" text="Play now" onPress={next} />
    <Button text="Cancel" onPress={close} />
  </View>;
}

export default function Playback({ cfg, session, close, select, watch, record, next, diagnostics, favorite, favorites }) {
  const live = !!session.feeds;
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [waiting, wait] = useState(false);
  const [done, finish] = useState(false);
  const [revision, remount] = useState(0);
  const [route, routeTo] = useState({ index: 0, ts: false });
  const [feeds, reorder] = useState(session.feeds);
  const channel = feeds?.[route.index];
  const position = useRef({ time: session.start || 0, duration: 0 });
  const paused = useRef(false);
  const failures = useRef(0);
  const callbacks = useRef({});
  const [fit, setFit] = useState('contain');
  const delay = live ? retryDelay(failures.current) : null;
  const save = () => {
    if (!live && !done && position.current.duration) record(session, position.current);
  };
  function restart() {
    paused.current = false;
    failures.current = 0;
    wait(false);
    remount(n => n + 1);
  }
  callbacks.current = {
    save, close, next, restart, select: c => {
      if (session.item?.id === c.id) restart(); else select(c);
    },
    saved: live && favorites.includes(session.item.id),
    favorite: () => favorite(session.item.id),
    stable: () => {
      failures.current = 0;
      if (route.index) {
        // A healthy backup is now the preferred feed for subsequent retries.
        reorder([channel, ...feeds.filter(c => c.id !== channel.id)]);
        routeTo({ ...route, index: 0 });
      }
    },
    fail: reason => wait(reason),
    ended: () => {
      position.current = { time: 0, duration: 0 };
      record(session, position.current, true);
      if (next) finish(true); else close();
    },
    quality: row => {
      save();
      watch({ ...session, row, start: position.current.time });
      restart();
    },
    feed: c => {
      reorder([c, ...feeds.filter(v => v.slot !== c.slot), ...feeds.filter(v => v.slot === c.slot && v.id !== c.id)]);
      routeTo({ index: 0, ts: false });
      restart();
    },
    step: d => {
      const { list, item } = session;
      const i = list.findIndex(c => c.id === item.id);
      callbacks.current.select(list[(i + d + list.length) % list.length]);
    },
  };
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state === 'inactive') return;
      if (state !== 'active') callbacks.current.save();
      setActive(state === 'active');
    });
    return () => { sub.remove(); callbacks.current.save(); };
  }, []);
  // Release the player before backing off. No warm second decoder or
  // overlapping connection on providers that allow only one stream.
  useEffect(() => {
    if (!waiting || !live) return;
    observe(channel.id, { failed: true });
    diagnostics.stalls++;
    diagnostics.log.unshift({ time: Date.now(), reason: waiting, slot: channel.slot + 1,
      format: route.ts ? 'TS' : 'HLS', attempt: failures.current + 1 });
    diagnostics.log.length = Math.min(diagnostics.log.length, 48);
  }, [waiting]);
  useEffect(() => {
    if (!active || !waiting || delay === null) return;
    const timer = setTimeout(() => {
      const target = liveRoute(++failures.current, feeds.length, Platform.OS === 'android', cfg.failover);
      if (target.index !== route.index) diagnostics.switches++;
      routeTo(target);
      wait(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [active, waiting, delay]);
  return <View style={[s.page, { backgroundColor: '#000' }]}>
    {!active ? null : done ? <UpNext episode={session.next} next={next} close={close} autoplay={cfg.autoplay} /> :
      waiting ? <ScrollView contentContainerStyle={{ flexGrow: 1 }}>
        <Header title={live ? channel.name : session.title.name} back={close} />
        <Notice busy={delay !== null} title={delay === null ? 'Playback interrupted' : 'Reconnecting…'}
          text={delay === null ? 'Try again or choose a different source.' : 'Attempt ' + (failures.current + 1) + ' of 4'}
          retry={delay === null && restart}>
          {live && <Button text="Next channel" onPress={() => callbacks.current.step(1)} />}
        </Notice>
      </ScrollView> :
      <Native key={revision} cfg={cfg} session={session} channel={channel} ts={route.ts}
        position={position} callbacks={callbacks} paused={paused} fit={fit} setFit={setFit} />}
  </View>;
}
