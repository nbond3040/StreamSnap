import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, FlatList, PanResponder, Platform, ScrollView, StatusBar, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import * as NavigationBar from 'expo-navigation-bar';
import * as ScreenOrientation from 'expo-screen-orientation';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { tagMatches } from '../src/lib/language';
import { observe } from '../src/lib/feed-score.native';
import { connections, diagnoseLive, guide, liveProblem, liveSource } from './catalog';
import { log } from './diag';
import { account, ChannelRow, Guide, listings } from './Live';
import Storage from '@react-native-async-storage/async-storage';
import { bufferOptions, liveRoute, mediaId, tag } from './model';
import * as subtitles from './subtitles';
import { buffering, fallback, monitor, retryDelay } from './recovery';
import { Button, C, CD, Header, Icon, Notice, Search, Sheet, Tap, clock, ds, elapsed, s, useRequest } from './ui';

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
        const shows = await listings(cfg, channel, request.signal);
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

const SIZES = { s: 16, m: 20, l: 26 };
function Tracks({ player, close, session, cfg, live, captions, setCaptions, delay, setDelay, size, setSize, duration }) {
  const [audio, sound] = useState(player.audioTrack);
  const [sub, setSub] = useState(player.subtitleTrack);
  const [loading, setLoading] = useState(null);
  const [problem, setProblem] = useState('');
  const name = t => t.label || t.language || 'Unknown';
  const search = useRequest(signal => subtitles.search({ type: session.title.type, id: mediaId(session.title, session.episode),
    lang: cfg.nativeLanguage, source: session.row.source, filename: session.row.subtitle }, signal), [], !live, 30000);
  function embedded(t) {
    player.subtitleTrack = t;
    setSub(t);
    if (t) setCaptions(null);
  }
  async function download(item) {
    setLoading(item.id);
    setProblem('');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const { cues, adjusted } = await subtitles.load(item.url, duration, ctrl.signal);
      embedded(null);
      setCaptions({ id: item.id, label: item.label, cues, adjusted });
    } catch (e) { setProblem(ctrl.signal.aborted ? 'The subtitle download timed out.' : e.message); }
    finally { clearTimeout(timer); setLoading(null); }
  }
  const nudge = d => setDelay(v => Math.round(clamp(v + d, -60, 60) * 10) / 10);
  return <Sheet title="Audio & captions" close={close}>
    <ScrollView contentContainerStyle={s.box}>
      <Text style={s.kicker}>AUDIO</Text>
      {!player.availableAudioTracks.length && <Text style={s.text}>Default audio</Text>}
      {player.availableAudioTracks.map(t => <Button key={t.id} text={name(t)} primary={audio?.id === t.id}
        onPress={() => { player.audioTrack = t; sound(t); }} />)}
      <Text style={s.kicker}>CAPTIONS</Text>
      <Button text="Off" primary={!sub && !captions} onPress={() => { embedded(null); setCaptions(null); }} />
      {player.availableSubtitleTracks.map(t => <Button key={t.id} text={name(t) + ' · in the file'} primary={!captions && sub?.id === t.id}
        onPress={() => embedded(t)} />)}
      {!live && <>
        {search.busy && <Notice busy text="Looking for subtitles…" />}
        {!!search.error && <Notice text={search.error} retry={search.retry} />}
        {search.data && !search.data.length && <Text style={s.text}>No downloadable subtitles in your language.</Text>}
        {search.data?.map(item => <Button key={item.id} text={item.label} primary={captions?.id === item.id}
          icon={loading === item.id ? 'hourglass-outline' : item.match === 'file' ? 'checkmark-circle-outline' : 'download-outline'}
          disabled={!!loading} onPress={() => download(item)} />)}
        {!!problem && <Text style={[s.text, { color: C.warn }]}>{problem}</Text>}
      </>}
      {!!captions && <>
        <Text style={s.kicker}>TIMING</Text>
        {captions.adjusted && <Text style={s.small}>Speed corrected: this file was made for a release at a different frame rate.</Text>}
        <View style={[s.row, { justifyContent: 'center' }]}>
          <Button icon="remove" label="Captions earlier" onPress={() => nudge(-0.5)} />
          <Text style={[s.h, { minWidth: 110, textAlign: 'center' }]}>{delay === 0 ? 'In sync' : (delay > 0 ? '+' : '−') + Math.abs(delay).toFixed(1) + ' s'}</Text>
          <Button icon="add" label="Captions later" onPress={() => nudge(0.5)} />
        </View>
        <Text style={[s.small, { textAlign: 'center' }]}>Lines too early? Press +. Too late? Press −.</Text>
        {delay !== 0 && <Button text="Reset timing" onPress={() => setDelay(0)} />}
      </>}
      {(!!captions || !!sub) && <>
        <Text style={s.kicker}>SIZE</Text>
        <View style={s.row}>{Object.keys(SIZES).map(k => <Button key={k} style={s.flex} primary={size === k}
          text={{ s: 'Small', m: 'Medium', l: 'Large' }[k]} onPress={() => setSize(k)} />)}</View>
      </>}
    </ScrollView>
  </Sheet>;
}

// Downloaded captions drawn over the video, following the player's clock.
function Captions({ player, captions, delay, size, raised }) {
  const [line, setLine] = useState('');
  useEffect(() => {
    const show = time => setLine(subtitles.at(captions.cues, time, delay));
    try { show(player.currentTime); } catch {}
    const sub = player.addListener('timeUpdate', e => show(e.currentTime));
    return () => sub.remove();
  }, [player, captions, delay]);
  if (!line) return null;
  return <View pointerEvents="none" style={{ position: 'absolute', left: 24, right: 24, bottom: raised ? 150 : 26, alignItems: 'center' }}>
    <Text style={{ color: '#fff', fontSize: SIZES[size], lineHeight: SIZES[size] * 1.3, fontWeight: '600', textAlign: 'center',
      backgroundColor: '#000a', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, overflow: 'hidden' }}>{line}</Text>
  </View>;
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const JUMP = 10;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const android = Platform.OS === 'android';

// Full-screen video hides the status and navigation bars. A swipe from the
// edge brings them back briefly, which is the Android immersive convention.
function useImmersive(on) {
  useEffect(() => {
    StatusBar.setHidden(on, 'fade');
    if (android) NavigationBar.setVisibilityAsync(on ? 'hidden' : 'visible').catch(() => {});
  }, [on]);
  useEffect(() => () => {
    StatusBar.setHidden(false, 'fade');
    if (android) NavigationBar.setVisibilityAsync('visible').catch(() => {});
  }, []);
}
function useOrientation(landscape) {
  useEffect(() => {
    const lock = ScreenOrientation.OrientationLock;
    (landscape ? ScreenOrientation.lockAsync(lock.LANDSCAPE) : ScreenOrientation.unlockAsync()).catch(() => {});
  }, [landscape]);
  useEffect(() => () => { ScreenOrientation.unlockAsync().catch(() => {}); }, []);
}

// Position updates come from the player as events while something on screen
// shows them, instead of re-rendering the whole player once a second.
function useClock(player, on) {
  const read = () => {
    try { return { time: player.currentTime, buffered: player.bufferedPosition, offset: player.currentOffsetFromLive }; }
    catch { return {}; }
  };
  const [now, set] = useState(read);
  useEffect(() => {
    if (!on) return;
    set(read());
    const sub = player.addListener('timeUpdate', e =>
      set({ time: e.currentTime, buffered: e.bufferedPosition, offset: e.currentOffsetFromLive }));
    return () => sub.remove();
  }, [player, on]);
  return now;
}

function Seek({ time, buffered, duration, seek, hold }) {
  const [width, measure] = useState(0);
  const [drag, setDrag] = useState(null);
  const ref = useRef({});
  ref.current = { ...ref.current, width, duration, seek, hold };
  useEffect(() => () => clearTimeout(ref.current.timer), []);
  const pan = useMemo(() => {
    const at = x => { const r = ref.current; return r.width ? clamp(r.duration * x / r.width, 0, r.duration) : 0; };
    const end = commit => {
      const r = ref.current;
      if (r.value === undefined) return;
      if (commit) r.seek(r.value);
      r.hold(false);
      r.value = undefined;
      // Keep the thumb where it was dropped until the player reports the new position.
      clearTimeout(r.timer);
      r.timer = setTimeout(() => setDrag(null), commit ? 700 : 0);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: e => {
        const r = ref.current;
        clearTimeout(r.timer);
        r.x = e.nativeEvent.locationX;
        r.value = at(r.x);
        r.hold(true);
        setDrag(r.value);
      },
      onPanResponderMove: (e, g) => { const r = ref.current; r.value = at(r.x + g.dx); setDrag(r.value); },
      onPanResponderRelease: () => end(true),
      onPanResponderTerminate: () => end(false),
    });
  }, []);
  const shown = drag ?? time ?? 0;
  const fraction = duration ? clamp(shown / duration, 0, 1) : 0;
  const bubble = clamp(width * fraction - 38, 0, Math.max(0, width - 76));
  return <View style={s.row}>
    <Text style={[ds.small, { minWidth: 46, color: CD.ink }]}>{elapsed(shown)}</Text>
    <View style={{ flex: 1, height: 44, justifyContent: 'center' }} onLayout={e => measure(e.nativeEvent.layout.width)}
      accessible accessibilityRole="adjustable" accessibilityLabel="Playback position"
      accessibilityValue={{ text: elapsed(shown) + ' of ' + elapsed(duration) }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e => seek(shown + (e.nativeEvent.actionName === 'increment' ? 15 : -15))}
      {...pan.panHandlers}>
      <View pointerEvents="none" style={{ height: drag === null ? 4 : 7, borderRadius: 4, backgroundColor: '#ffffff33', overflow: 'hidden' }}>
        <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#ffffff55',
          width: (duration ? clamp(buffered / duration, 0, 1) * 100 : 0) + '%' }} />
        <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: fraction * 100 + '%', backgroundColor: C.accent }} />
      </View>
      <View pointerEvents="none" style={{ position: 'absolute', left: width * fraction - (drag === null ? 7 : 10),
        width: drag === null ? 14 : 20, height: drag === null ? 14 : 20, borderRadius: 10, backgroundColor: C.accent }} />
      {drag !== null && <View pointerEvents="none" style={{ position: 'absolute', bottom: 42, left: bubble, width: 76,
        paddingVertical: 5, borderRadius: 10, backgroundColor: '#000c', alignItems: 'center' }}>
        <Text style={[ds.name, { fontVariant: ['tabular-nums'] }]}>{elapsed(drag)}</Text>
      </View>}
    </View>
    <Text style={[ds.small, { minWidth: 46, textAlign: 'right' }]}>{elapsed(duration)}</Text>
  </View>;
}

// One touch surface over the video: tap shows or hides the controls,
// double-tap on either side jumps (further taps keep adding), a sideways drag
// scrubs, a vertical swipe changes channel (live), and a pinch switches
// between fitting and filling the screen.
function Surface({ handlers }) {
  const h = useRef(handlers);
  h.current = handlers;
  const g = useRef({ last: 0, side: 0, combo: false }).current;
  useEffect(() => () => clearTimeout(g.timer), []);
  const pan = useMemo(() => {
    function tap(x) {
      const now = Date.now(), w = h.current.width || 1;
      const side = x < w * 0.38 ? -1 : x > w * 0.62 ? 1 : 0;
      const jump = side !== 0 && h.current.jump;
      const repeat = jump && side === g.side && now - g.last < (g.combo ? 700 : 280);
      clearTimeout(g.timer);
      g.last = now;
      g.side = side;
      if (repeat) { g.combo = true; h.current.jump(side); return; }
      g.combo = false;
      if (!jump) return h.current.tap();
      g.timer = setTimeout(() => h.current.tap(), 280);
    }
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: e => { g.mode = null; g.x = e.nativeEvent.locationX; },
      onPanResponderMove: (e, st) => {
        const t = e.nativeEvent.touches;
        if (t.length >= 2 && h.current.pinch) {
          const d = Math.hypot(t[0].pageX - t[1].pageX, t[0].pageY - t[1].pageY);
          if (g.mode === 'scrub') h.current.scrubEnd(false);
          if (g.mode !== 'pinch') { g.mode = 'pinch'; g.distance = d; g.scale = 1; }
          g.scale = d / (g.distance || 1);
          return;
        }
        if (g.mode === null && h.current.scrub && Math.abs(st.dx) > 22 && Math.abs(st.dx) > 2 * Math.abs(st.dy)) {
          g.mode = 'scrub';
          h.current.scrubStart();
        }
        if (g.mode === 'scrub') h.current.scrub(st.dx);
        if (g.mode === null && h.current.swipe && Math.abs(st.dy) > 50 && Math.abs(st.dy) > 2 * Math.abs(st.dx)) g.mode = 'swipe';
      },
      onPanResponderRelease: (e, st) => {
        if (g.mode === 'scrub') return h.current.scrubEnd(true);
        if (g.mode === 'swipe') return h.current.swipe(st.dy < 0 ? 1 : -1);
        if (g.mode === 'pinch') {
          if (g.scale > 1.15) h.current.pinch('cover');
          else if (g.scale < 0.87) h.current.pinch('contain');
          return;
        }
        if (Math.abs(st.dx) < 12 && Math.abs(st.dy) < 12) tap(g.x);
      },
      onPanResponderTerminate: () => { if (g.mode === 'scrub') h.current.scrubEnd(false); },
    });
  }, []);
  return <View style={StyleSheet.absoluteFill} {...pan.panHandlers} />;
}

function Speed({ rate, choose, close }) {
  return <Sheet title="Playback speed" close={close}>
    <ScrollView contentContainerStyle={[s.box, { flexDirection: 'row', flexWrap: 'wrap' }]}>
      {RATES.map(r => <Button key={r} text={r === 1 ? 'Normal' : r + '×'} primary={r === rate}
        style={{ minWidth: 92 }} onPress={() => { choose(r); close(); }} />)}
    </ScrollView>
  </Sheet>;
}

// An error message without addresses or logins in it (the stream address carries the account's username and password).
const clean = (m) => String(m).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>').replace(/\/live\/[^/\s]+\/[^/\s]+\//gi, '/live/<login>/').slice(0, 140);
// The feeds of a game already moved past automatically (a list's "coming up" cards), so moving on never loops.
const passedOver = new WeakMap();

function Native({ cfg, session, channel, ts, position, callbacks, paused, fit, setFit, portrait, landscape, rotate,
  rate, pip, note, text, attempt = 0 }) {
  const live = !!channel;
  const [sheet, open] = useState(null);
  const [show, controls] = useState(true);
  const [stopped, stop] = useState(paused.current);
  const [info, set] = useState({});
  const [touch, reset] = useState(0);
  const [held, hold] = useState(false);
  const [scrub, setScrub] = useState(null);
  const [jump, setJump] = useState(null);
  const [inPip, setPip] = useState(false);
  const [speed, setSpeed] = useState(rate.current);
  const { width } = useWindowDimensions();
  const view = useRef(null);
  const programme = useProgramme(cfg, channel);
  const source = live ? liveSource(account(cfg, channel), channel.stream, ts) : session.row.source;
  const player = useVideoPlayer(source, p => {
    if (live) p.bufferOptions = bufferOptions(cfg.buffer);
    else p.playbackRate = rate.current;
    p.keepScreenOnWhilePlaying = true;
    if (!paused.current) p.play();
  });
  const clockOn = (show && !inPip) || scrub !== null;
  const insets = useSafeAreaInsets();
  const now = useClock(player, clockOn);
  const captionsOn = !!text.captions;
  useEffect(() => {
    try { player.timeUpdateEventInterval = clockOn || captionsOn ? 0.25 : 0; } catch {}
  }, [player, clockOn, captionsOn]);
  const check = useRef(monitor(Date.now()));
  const starved = useRef(buffering(live ? cfg.buffer : 'ondemand', Date.now(), live ? 20000 : 45000));
  const edge = useRef(null);
  useEffect(() => {
    let ended = false, ready = false, lastSave = Date.now(), stable = false, dead = false, played = false, last = null;
    // What this attempt did, for the phone's diagnostics (Settings > Playback diagnostics): one "tune" id ties its events together.
    const t0 = Date.now(), tune = t0.toString(36) + Math.random().toString(36).slice(2, 5), kind = live ? 'live' : 'vod';
    let lastError = '', errorTicks = 0, playedAt = 0, rebufferSince = 0, rebuffers = 0, lastStatus = '';
    const stats = () => { try { return { offset: live ? player.currentOffsetFromLive : undefined, buffered: player.bufferedPosition - player.currentTime }; } catch { return {}; } };
    if (live) log('live.tune', { tune, ch: channel.label || channel.name, slot: channel.slot + 1, fmt: ts ? 'TS' : 'HLS', attempt: attempt + 1,
      feeds: session.feeds?.length || 1, buffer: cfg.buffer, failover: !!cfg.failover });
    else log('vod.open', { tune, kind: session.title?.type, source: session.row?.name, resume: Math.round(position.current.time || 0) });
    const fail = reason => {
      if (dead) return;
      dead = true;
      log(kind + '.fail', { tune, ch: live ? channel.label || channel.name : undefined, reason, error: lastError || undefined, status: lastStatus, ms: Date.now() - t0,
        playedS: playedAt ? Math.round((Date.now() - playedAt) / 1000) : 0, rebuffers, ...stats() });
      callbacks.current.fail(reason);
    };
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
      if (e.status !== lastStatus) log(kind + '.status', { tune, status: e.status, ms: Date.now() - t0, error: e.error?.message ? clean(e.error.message) : undefined });
      lastStatus = e.status;
      if (e.status === 'error') {
        lastError = e.error && e.error.message ? clean(e.error.message) : lastError;
        fail('Player error' + (lastError ? ': ' + lastError : ''));
      } else init();
    });
    const end = player.addListener('playToEnd', () => {
      if (live) return fail('Live feed ended');
      ended = true;
      callbacks.current.ended();
    });
    function tick() {
      if (ended || dead) return;
      // (the status event carries the reason, and can arrive just after this: give it a second before failing without it)
      if (player.status === 'error') { if (++errorTicks >= 2) fail('Player error' + (lastError ? ': ' + lastError : '')); return; }
      init();
      const time = player.currentTime, duration = player.duration;
      const height = player.videoTrack?.size?.height;
      const t = Date.now();
      const loading = player.status === 'loading';
      const advancing = Number.isFinite(time) && last !== null && Math.abs(time - last) >= 0.1;
      if (Number.isFinite(time)) last = time;
      const d = Number.isFinite(duration) ? duration : 0;
      const nearEnd = !live && d > 0 && d - time < 90;
      // (live: the audio and captions button only for a channel that has a choice to make)
      let tracks = false;
      try { tracks = (player.availableAudioTracks?.length || 0) > 1 || (player.availableSubtitleTracks?.length || 0) > 0; } catch { /* not yet */ }
      set(old => old.height === height && old.loading === loading && old.duration === d && old.nearEnd === nearEnd && old.tracks === tracks ? old :
        { height, loading, duration: d, nearEnd, tracks });
      if (live && Number.isFinite(player.currentOffsetFromLive) && advancing) {
        // The smallest distance from live this feed reaches is its normal edge.
        edge.current = Math.min(edge.current ?? Infinity, player.currentOffsetFromLive);
      }
      if (live && advancing && !playedAt && player.status === 'readyToPlay') {
        playedAt = t;
        const v = player.videoTrack || {};
        log('live.playing', { tune, ms: t - t0, height, width: v.size?.width, mime: v.mimeType, kbps: v.bitrate ? Math.round(v.bitrate / 1000) : undefined,
          fps: v.frameRate, audio: player.availableAudioTracks?.length, ...stats() });
      }
      if (live && playedAt && !paused.current) {
        if (loading && !advancing && !rebufferSince) rebufferSince = t;
        else if (advancing && rebufferSince) { rebuffers++; log('live.rebuffer', { tune, ms: t - rebufferSince, ...stats() }); rebufferSince = 0; }
      }
      if (paused.current) return;
      const starve = starved.current(t, loading, advancing);
      if (starve) return fail(starve);
      if (!live && ready && Number.isFinite(time) && time > 0) {
        position.current = { time, duration: d };
        if (!played && advancing) { played = true; callbacks.current.playing(); log('vod.playing', { tune, ms: t - t0, height }); }
        if (t - lastSave >= 15000) { callbacks.current.save(); lastSave = t; }
      }
      if (live) {
        const result = check.current(t, time);
        if (result === 'retry') fail('No progress for 30 seconds');
        if (!stable && result === 'stable') {
          stable = true;
          log('live.stable', { tune, height, rebuffers });
          observe(channel.id, { height });
          callbacks.current.stable();
        }
      }
    }
    tick();
    const timer = setInterval(tick, 1000);
    return () => {
      clearInterval(timer); status.remove(); end.remove();
      if (!dead && !ended) log(kind + '.end', { tune, ms: Date.now() - t0, playedS: playedAt ? Math.round((Date.now() - playedAt) / 1000) : 0, rebuffers, status: lastStatus });
    };
  }, [player]);
  useEffect(() => {
    if (!show || sheet || stopped || held || scrub !== null) return;
    const timer = setTimeout(() => controls(false), 4500);
    return () => clearTimeout(timer);
  }, [show, sheet, stopped, touch, held, scrub]);
  useEffect(() => {
    if (!jump) return;
    const timer = setTimeout(() => setJump(null), 750);
    return () => clearTimeout(timer);
  }, [jump]);
  function toggle() {
    paused.current = !paused.current;
    stop(paused.current);
    check.current = monitor(Date.now());
    starved.current = buffering(live ? cfg.buffer : 'ondemand', Date.now(), live ? 20000 : 45000);
    if (paused.current) { player.pause(); callbacks.current.save(); }
    else player.play();
  }
  const actions = callbacks.current;
  const duration = info.duration || 0;
  const offset = live && Number.isFinite(now.offset) ? now.offset : null;
  const behind = offset !== null && edge.current !== null ? Math.max(0, offset - edge.current) : 0;
  function goLive() {
    if (behind > 2) player.seekBy(behind);
    else actions.restart();
  }
  function seekTo(target) {
    if (live) return;
    player.currentTime = clamp(target, 0, Math.max(0, duration - 1));
  }
  // Live feeds can only move inside the window the provider keeps.
  const canJump = !live || offset !== null;
  const gestures = {
    width,
    tap: () => { if (!inPip) { controls(v => !v); reset(n => n + 1); } },
    jump: canJump ? side => {
      if (live && side > 0 && behind <= JUMP) { goLive(); return; }
      player.seekBy(side * JUMP);
      setJump(j => ({ side, total: (j?.side === side ? j.total : 0) + JUMP }));
    } : null,
    scrub: !live && duration ? dx => {
      const span = clamp(duration * 0.25, 60, 300);
      setScrub(v => v && { ...v, to: clamp(v.from + dx / (width || 1) * span, 0, duration) });
    } : null,
    scrubStart: () => setScrub({ from: player.currentTime, to: player.currentTime }),
    scrubEnd: commit => setScrub(v => { if (commit && v) seekTo(v.to); return null; }),
    pinch: mode => setFit(mode),
    // Live: swipe up for the next channel, down for the previous one.
    swipe: live ? dir => actions.step(dir) : null,
  };
  function pictureInPicture() {
    controls(false);
    view.current?.startPictureInPicture?.().catch?.(() => note('Picture-in-picture is not available on this device'));
  }
  function chooseRate(r) { rate.current = r; player.playbackRate = r; setSpeed(r); }
  const button = (icon, label, onPress, extra) => <Button plain icon={icon} label={label} onPress={onPress} {...extra} />;
  const vbutton = (icon, label, onPress) => <Button plain color={CD.ink} icon={icon} label={label} onPress={onPress} />;
  const title = live ? channel.label || channel.name : session.title.name;
  // (the stream format is for the diagnostics, not the screen)
  const line = live ? ['Provider ' + (channel.slot + 1)] : [tag(session.episode), session.row.name, speed !== 1 && speed + '×'];
  const close = () => open(null);
  // The controls keep clear of the camera cutout and the system bars; the picture itself uses the whole screen.
  const edges = portrait ? { paddingLeft: 4, paddingRight: 4 } : { paddingLeft: Math.max(8, insets.left), paddingRight: Math.max(8, insets.right) };
  const bar = { backgroundColor: '#000000a0', ...edges };
  // The same buttons as the desktop player, in its order: channel up and down, then the stream, then the window
  const buttons = live ? [
    ['chevron-up', 'Previous channel', () => actions.step(-1)],
    ['chevron-down', 'Next channel', () => actions.step(1)],
    !portrait && ['list', 'Channels', () => open('channels')],
    session.feeds.length > 1 && ['swap-horizontal', 'Change feed', () => open('feeds')],
    info.tracks && ['chatbox-ellipses-outline', 'Audio and captions', () => open('tracks')],
    ['refresh', 'Reload live feed', actions.restart],
  ] : [
    ['chatbox-ellipses-outline', 'Audio and captions', () => open('tracks')],
    ['speedometer-outline', 'Playback speed', () => open('speed')],
    session.rows.length > 1 && ['swap-horizontal', 'Change source', () => open('feeds')],
    actions.next && ['play-skip-forward', 'Next episode', actions.next],
  ];
  const windowButtons = [
    cfg.pip && ['browsers-outline', 'Picture in picture', pictureInPicture],
    !portrait && [fit === 'contain' ? 'expand' : 'contract', fit === 'contain' ? 'Fill screen' : 'Fit screen', () => setFit(fit === 'contain' ? 'cover' : 'contain')],
    [landscape ? 'phone-portrait-outline' : 'phone-landscape-outline', landscape ? 'Allow portrait' : 'Rotate to landscape', rotate],
  ];
  const row = list => list.filter(Boolean).map(([icon, label, onPress]) => <React.Fragment key={label}>{vbutton(icon, label, onPress)}</React.Fragment>);
  return <View style={[s.flex, { backgroundColor: '#000' }]}>
    <View style={portrait ? { height: Math.max(200, width * 9 / 16), marginTop: insets.top } : s.flex}>
      <VideoView ref={view} style={StyleSheet.absoluteFill} player={player} nativeControls={false} contentFit={fit}
        allowsPictureInPicture={cfg.pip} startsPictureInPictureAutomatically={cfg.pip}
        onPictureInPictureStart={() => { pip.current = true; setPip(true); controls(false); }}
        onPictureInPictureStop={() => { pip.current = false; setPip(false); actions.pipStopped?.(); }} />
      {captionsOn && <Captions player={player} captions={text.captions} delay={text.delay} size={text.size}
        raised={show && !inPip} />}
      {!inPip && <Surface handlers={gestures} />}
      {info.loading && !stopped && !inPip && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}>
        <Notice busy /></View>}
      {!!jump && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { flexDirection: 'row',
        justifyContent: jump.side < 0 ? 'flex-start' : 'flex-end', alignItems: 'center', paddingHorizontal: '12%' }]}>
        <View style={[s.center, { backgroundColor: '#0008', borderRadius: 60, width: 110, height: 110, gap: 2 }]}>
          <Icon name={jump.side < 0 ? 'play-back' : 'play-forward'} size={28} color="#fff" />
          <Text style={ds.name}>{jump.side < 0 ? '−' : '+'}{jump.total}s</Text>
        </View>
      </View>}
      {scrub !== null && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}>
        <View style={{ backgroundColor: '#000b', borderRadius: 16, paddingHorizontal: 18, paddingVertical: 10, alignItems: 'center' }}>
          <Text style={[ds.title, { fontVariant: ['tabular-nums'] }]}>{elapsed(scrub.to)}</Text>
          <Text style={ds.text}>{scrub.to >= scrub.from ? '+' : '−'}{elapsed(Math.abs(scrub.to - scrub.from))}</Text>
        </View>
      </View>}
      {!!actions.note && !inPip && <View pointerEvents="none" style={{ position: 'absolute', top: 64, left: 0, right: 0, alignItems: 'center' }}>
        <Text style={[ds.name, { backgroundColor: '#000c', borderRadius: 12, overflow: 'hidden', paddingHorizontal: 14, paddingVertical: 8 }]}>
          {actions.note}</Text>
      </View>}
      {info.nearEnd && actions.next && !show && !inPip && <View style={{ position: 'absolute', right: 18, bottom: 22 }}>
        <Button primary color="#fff" icon="play-skip-forward" text="Next episode" onPress={actions.next} />
      </View>}
      {show && !inPip && <View style={[StyleSheet.absoluteFill, { justifyContent: 'space-between' }]} pointerEvents="box-none"
        onTouchStart={() => reset(n => n + 1)}>
        <View style={[s.row, bar, { paddingTop: portrait ? 2 : Math.max(4, insets.top), paddingBottom: 4 }]}>
          {vbutton('chevron-back', 'Back', actions.close)}
          <View style={s.flex}><Text style={ds.name} numberOfLines={1}>{title}</Text>
            <Text style={ds.small} numberOfLines={1}>{[...line, info.height && info.height + 'p'].filter(Boolean).join(' · ')}</Text>
          </View>
          {live && <Tap label={behind > 15 ? 'Jump to live' : 'Live'} onPress={goLive}
            style={[s.row, { gap: 6, paddingHorizontal: 10, minHeight: 40, borderRadius: 10, backgroundColor: behind > 15 ? CD.high : 'transparent' }]}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: behind > 15 ? CD.dim : '#ff5a5f' }} />
            <Text style={[ds.small, { color: CD.ink, fontWeight: '800' }]}>{behind > 15 ? '−' + elapsed(behind) + '  GO LIVE' : 'LIVE'}</Text>
          </Tap>}
          {live && !portrait && <Button plain label="Favorite channel" icon={actions.saved ? 'star' : 'star-outline'}
            color={actions.saved ? '#ffd477' : CD.ink} onPress={actions.favorite} />}
        </View>
        <View pointerEvents="box-none" style={[s.row, { justifyContent: 'center', gap: 28 }]}>
          {!live && <Button color={CD.ink} icon="play-back" text={String(JUMP)} label={'Back ' + JUMP + ' seconds'}
            style={{ backgroundColor: '#0007' }} onPress={() => player.seekBy(-JUMP)} />}
          <Button primary color="#fff" style={{ minWidth: 68, minHeight: 68, borderRadius: 34 }} icon={stopped ? 'play' : 'pause'}
            label={stopped ? 'Play' : 'Pause'} onPress={toggle} />
          {!live && <Button color={CD.ink} icon="play-forward" text={String(JUMP)} label={'Forward ' + JUMP + ' seconds'}
            style={{ backgroundColor: '#0007' }} onPress={() => player.seekBy(JUMP)} />}
        </View>
        <View style={[bar, { paddingTop: 2, paddingBottom: portrait ? 2 : Math.max(2, insets.bottom) }]}>
          {!live && <Seek time={now.time} buffered={now.buffered || 0} duration={duration} seek={seekTo} hold={hold} />}
          <View style={[s.row, { gap: 2 }]}>
            {/* what's on (the desktop's info line): tap for the channel's schedule */}
            {live && !portrait ? <Tap label="Programme guide" onPress={() => open('guide')} style={[s.flex, { justifyContent: 'center', minHeight: 44, paddingLeft: 6 }]}>
              <Text style={[ds.small, { color: CD.ink }]} numberOfLines={1}>{programme || 'Programme guide'}</Text>
            </Tap> : <View style={s.flex} />}
            {row(buttons)}
            <View style={{ width: 1, height: 22, backgroundColor: '#ffffff30', marginHorizontal: 4 }} />
            {row(windowButtons)}
          </View>
        </View>
      </View>}
    </View>
    {portrait && <View style={[s.root, { paddingHorizontal: 14, paddingTop: 12, paddingBottom: insets.bottom }]}>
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
    {sheet === 'tracks' && <Tracks player={player} close={close} session={session} cfg={cfg} live={live}
      duration={duration} {...text} />}
    {sheet === 'speed' && <Speed rate={speed} choose={chooseRate} close={close} />}
    {sheet === 'guide' && <Guide channel={channel} cfg={cfg} close={close} />}
    {sheet === 'channels' && <Channels list={session.list} close={close} select={c => { close(); actions.select(c); }} />}
    {sheet === 'feeds' && <Sheet title={live ? 'Choose feed' : 'Change source'} close={close}>
      <ScrollView contentContainerStyle={s.box}>
        {live ? session.feeds.map(c => <ChannelRow key={c.id} channel={c} play={() => actions.feed(c)} />) :
          session.rows.map(row => <SourceRow key={row.id} row={row} current={row === session.row}
            onPress={() => { close(); actions.quality(row); }} />)}
      </ScrollView>
    </Sheet>}
  </View>;
}

function SourceRow({ row, current, onPress }) {
  return <Tap style={s.item} label={row.name} onPress={onPress}>
    <Text style={[s.name, current && { color: C.mint }]}>{row.name}</Text>
    <Text style={s.small}>{row.subtitle}</Text>
    {!!row.warn && <Text style={[s.small, { color: C.warn }]}>{row.warn}</Text>}
  </Tap>;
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

function useCaptionSize() {
  const [size, set] = useState('m');
  useEffect(() => { Storage.getItem('streamsnap.captionSize').then(v => v && SIZES[v] && set(v)).catch(() => {}); }, []);
  return [size, v => { set(v); Storage.setItem('streamsnap.captionSize', v).catch(() => {}); }];
}

export default function Playback({ cfg, session, close, select, watch, record, next, diagnostics, favorite, favorites }) {
  const live = !!session.feeds;
  const insets = useSafeAreaInsets();
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [waiting, wait] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState(null);
  const checked = useRef(new Set());
  const cooled = useRef(new Map());   // channel id -> times waited for a free connection
  const [held, setHeld] = useState(null);   // while waiting: { active, max, waited }
  const [done, finish] = useState(false);
  const [revision, remount] = useState(0);
  const [route, routeTo] = useState({ index: 0, ts: false });
  const [feeds, reorder] = useState(session.feeds);
  const [landscape, setLandscape] = useState(!live && cfg.rotate);
  const [note, setNote] = useState(session.notice || '');
  const [captions, setCaptions] = useState(null);
  const [offset, setOffset] = useState(0);
  const [size, setSize] = useCaptionSize();
  const text = { captions, setCaptions: c => { setCaptions(c); setOffset(0); }, delay: offset, setDelay: setOffset, size, setSize };
  const channel = feeds?.[route.index];
  const position = useRef({ time: session.start || 0, duration: 0 });
  const paused = useRef(false);
  const failures = useRef(0);
  const attempt = useRef({ tried: 0 });
  const rate = useRef(1);
  const pip = useRef(false);
  const callbacks = useRef({});
  const [fit, setFit] = useState('contain');
  const { width, height } = useWindowDimensions();
  const portrait = live && height > width * 1.2 && height >= 540 && fit === 'contain' && !landscape;
  useOrientation(landscape);
  useImmersive(active && !portrait);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(''), 4000);
    return () => clearTimeout(timer);
  }, [note]);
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
  function switchSource(row, message) {
    save();
    watch({ ...session, row, start: position.current.time });
    if (message) setNote(message);
    paused.current = false;
    wait(false);
    remount(n => n + 1);
  }
  callbacks.current = {
    save, close, next, restart, note, select: c => {
      if (session.item?.id === c.id) restart(); else select(c);
    },
    saved: live && favorites.includes(session.item.id),
    favorite: () => favorite(session.item.id),
    playing: () => { attempt.current.played = true; },
    pipStopped: () => { if (AppState.currentState !== 'active') setActive(false); },
    stable: () => {
      failures.current = 0;
      if (route.index) {
        // A healthy backup is now the preferred feed for subsequent retries.
        reorder([channel, ...feeds.filter(c => c.id !== channel.id)]);
        routeTo({ ...route, index: 0 });
      }
    },
    fail: reason => {
      if (live) return wait(reason);
      // On demand: try the next ranked source automatically instead of
      // stopping on an error screen, keeping the position.
      const step = fallback(session.rows || [], session.row, attempt.current);
      if (step.action === 'resume') {
        attempt.current.resumed = true;
        setNote('Connection dropped. Resuming…');
        remount(n => n + 1);
      } else if (step.action === 'next') {
        attempt.current = { tried: attempt.current.tried + 1 };
        switchSource(step.row, 'That source failed. Trying the next one…');
      } else wait(reason);
    },
    ended: () => {
      position.current = { time: 0, duration: 0 };
      record(session, position.current, true);
      if (next) finish(true); else close();
    },
    quality: row => {
      attempt.current = { tried: 0 };
      switchSource(row);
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
    let timer;
    const sub = AppState.addEventListener('change', state => {
      if (state === 'inactive') return;
      clearTimeout(timer);
      if (state === 'active') return setActive(true);
      callbacks.current.save();
      // Entering picture-in-picture also sends the app to the background.
      // The PiP start event can arrive just after, so wait for it before
      // releasing the player.
      timer = setTimeout(() => { if (!pip.current) setActive(false); }, 1500);
    });
    return () => { clearTimeout(timer); sub.remove(); callbacks.current.save(); };
  }, []);
  // Release the player before backing off. No warm second decoder or
  // overlapping connection on providers that allow only one stream.
  useEffect(() => {
    if (!waiting || !live) return;
    observe(channel.id, { failed: true });
    diagnostics.stalls++;
    const entry = { time: Date.now(), reason: waiting, slot: channel.slot + 1, format: route.ts ? 'TS' : 'HLS', attempt: failures.current + 1 };
    diagnostics.log.unshift(entry);
    diagnostics.log.length = Math.min(diagnostics.log.length, 48);
    // The first failure on a channel: ask the provider why before trying again (retrying a refusal or a "coming up" card only
    // repeats it: on Dec 15 every NBA game failed 7 times over with "Player error" and "Buffering" and nothing more said).
    if (checked.current.has(channel.id)) return;
    checked.current.add(channel.id);
    setChecking(true);
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 9000);
    diagnoseLive(account(cfg, channel), channel.stream, ctrl.signal).then((d) => {
      clearTimeout(timer);
      if (!d) return;
      entry.reason += ` · provider: ${d.kind}${d.status ? ' ' + d.status : ''}${d.max ? `, ${d.active}/${d.max} connections` : ''}`;
      log('live.probe', { ch: channel.label || channel.name, slot: channel.slot + 1, ...d });
      const p = liveProblem(d);
      if (!p || p.retry) return;
      // Refused, or every connection in use: another device's, the computer's background checks, or this phone's own last one,
      // which the provider goes on counting for up to a minute after the player let go. Watch the account's count and start the
      // moment it frees up (Dec 20: refused for 50 s after the phone had left a channel, then given up on after one 12 s wait).
      const waits = cooled.current.get(channel.id) || 0;
      if ((d.kind === 'refused' || (d.max > 0 && d.active >= d.max)) && waits < 3) {
        cooled.current.set(channel.id, waits + 1);
        log('live.cooldown', { ch: channel.label || channel.name, status: d.status, active: d.active, max: d.max, wait: waits + 1 });
        setHeld({ active: d.active, max: d.max, waited: 0 });
        setProblem({ ...p, cooling: true, since: Date.now() });
        return;
      }
      log('live.problem', { ch: channel.label || channel.name, text: p.text });
      setProblem(p);
      // a "coming up" card or a channel gone: on to the game's next feed, once each
      const { list, item } = session, seen = passedOver.get(list) || new Set();
      passedOver.set(list, seen.add(item.id));
      if (p.next && list && list.some((c) => !seen.has(c.id))) setTimeout(() => callbacks.current.select(list.find((c) => !seen.has(c.id))), 2500);
    }).catch(() => {}).finally(() => setChecking(false));
  }, [waiting]);
  useEffect(() => {
    if (!problem?.cooling || !active) return;
    let gone = false, timer;
    const ctrl = new AbortController(), since = problem.since || Date.now(), ch = channel.label || channel.name;
    const again = () => { setProblem(null); setHeld(null); checked.current.delete(channel.id); restart(); };
    async function poll() {
      if (gone) return;
      let c = null;
      try { c = await connections(account(cfg, channel), ctrl.signal); } catch { /* ask again */ }
      if (gone) return;
      const waited = Date.now() - since;
      if (c && c.max > 0 && c.active < c.max) { log('live.freed', { ch, waitedMs: waited, active: c.active, max: c.max }); return again(); }
      // (a provider that won't say: just try again after a while)
      if ((!c || !c.max) && waited >= 12000) { log('live.freed', { ch, waitedMs: waited, unknown: true }); return again(); }
      if (waited >= 90000) {
        log('live.problem', { ch, text: problem.text, waitedMs: waited, active: c?.active, max: c?.max });
        setHeld(null);
        return setProblem({ ...problem, cooling: false });
      }
      if (c) setHeld({ active: c.active, max: c.max, waited });
      timer = setTimeout(poll, 3000);
    }
    timer = setTimeout(poll, 2000);
    return () => { gone = true; clearTimeout(timer); ctrl.abort(); };
  }, [problem?.cooling, active]);
  useEffect(() => {
    if (!active || !waiting || delay === null || checking || problem) return;
    const timer = setTimeout(() => {
      const target = liveRoute(++failures.current, feeds.length, Platform.OS === 'android', cfg.failover);
      log('live.retry', { attempt: failures.current + 1, delay, slot: (feeds[target.index] || channel).slot + 1, fmt: target.ts ? 'TS' : 'HLS',
        switched: target.index !== route.index });
      if (target.index !== route.index) diagnostics.switches++;
      routeTo(target);
      wait(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [active, waiting, delay, checking, problem]);
  const others = !live && waiting ? (session.rows || []).filter(r => r !== session.row).slice(0, 4) : [];
  // (the player covers the whole screen, under the system bars: a message screen keeps clear of them)
  const clear = { paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right };
  return <View style={[s.page, !waiting && !done ? { backgroundColor: '#000' } : clear]}>
    {!active ? null : done ? <UpNext episode={session.next} next={next} close={close} autoplay={cfg.autoplay} /> :
      waiting ? <ScrollView contentContainerStyle={{ flexGrow: 1 }}>
        <Header title={live ? channel.name : session.title.name} back={close} />
        <Notice busy={problem ? !!problem.cooling : (delay !== null || checking)}
          title={problem?.cooling ? 'Waiting for a free connection…' : problem ? 'This channel won’t play' : delay === null ? 'Playback interrupted' : 'Reconnecting…'}
          text={problem?.cooling ? `Your provider counts ${held?.max ? `${held.active} of ${held.max}` : 'all'} connection${held?.max === 1 ? '' : 's'} in use: `
            + 'another device, StreamSnap on your computer, or this phone’s last stream, which the provider keeps counting for up to a minute. '
            + `It will start as soon as one is free${held?.waited ? ` (waiting ${Math.round(held.waited / 1000)} s)` : ''}.` :
            problem ? problem.text : delay === null ? (live ? 'Try again or choose a different channel.' : 'Try again or pick another source.') :
            checking ? 'Checking with your provider…' : 'Attempt ' + (failures.current + 1) + ' of 4'}
          retry={(delay === null || problem) && (() => { setProblem(null); setHeld(null); checked.current.delete(channel.id); restart(); })}>
          {live && <Button text="Next channel" onPress={() => callbacks.current.step(1)} />}
        </Notice>
        {!!others.length && <View style={s.box}>
          <Text style={s.kicker}>OTHER SOURCES</Text>
          {others.map(row => <SourceRow key={row.id} row={row} onPress={() => callbacks.current.quality(row)} />)}
        </View>}
      </ScrollView> :
      <Native key={revision} cfg={cfg} session={session} channel={channel} ts={route.ts}
        position={position} callbacks={callbacks} paused={paused} fit={fit} setFit={setFit}
        portrait={portrait} landscape={landscape} rotate={() => setLandscape(v => !v)}
        rate={rate} pip={pip} note={setNote} text={text} attempt={failures.current} />}
  </View>;
}
