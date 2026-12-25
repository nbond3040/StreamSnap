// The live player. liveengine.js decides what plays and what happens when it stops; this draws it, in the desktop player's design:
// the channel's number on its colors while it starts, the info bar under the picture, and a card when it waits, is out or gives up.
// Held upright the picture sits on top with the channels below; turned, it fills the screen.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Easing, FlatList, Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createEngine } from './liveengine';
import { connections, diagnoseLive, liveSource, providerName } from './catalog';
import { log } from './diag';
import { network, online, whenNetwork } from './net';
import { received, setLines } from './liveline';
import { fits, lines, mbit, meter, more, LINES } from './pace';
import { account, nextOn, nowOn, peek, useListings } from './epg';
import { ChannelRow, Schedule } from './Live';
import { behindLive, bufferOptions, startOptions } from './model';
import { get as measured, label as quality } from '../src/lib/chanmarks';
import { chanName } from '../public/gamelook';
import { Captions, JUMP, Jumped, Pick, PlayerButton, Surface, Tracks, clean, glass, useActive, useCaptionSize, useControls, useImmersive, useInterruptions, useJump, useOrientation } from './player-parts';
import { Button, C, CD, F, Icon, Progress, Search, Section, Segments, Sheet, Slant, Tap, clock, ds, elapsed, s, useMinute } from './ui';

const android = Platform.OS === 'android';
const nameOf = c => c.label || chanName(c);

/** A channel as its number and name on two colors, cut on a slant. */
export function ChannelPic({ num, name, style, compact }) {
  const long = String(num ?? '').length > 3;
  return <Slant left={CD.f3} right={CD.navy} style={[{ borderRadius: 16 }, style]}>
    {num != null && <Text style={{ position: 'absolute', left: compact ? 14 : 20, bottom: compact ? 6 : 10, color: '#fff', fontFamily: F.c,
      fontSize: (compact ? 60 : 92) * (long ? 0.62 : 1), lineHeight: (compact ? 66 : 98) * (long ? 0.7 : 1) }}>{num}</Text>}
    <Text numberOfLines={3} style={{ position: 'absolute', right: compact ? 14 : 20, bottom: compact ? 12 : 18, maxWidth: num != null ? '46%' : '80%', textAlign: 'right', color: '#fff',
      fontFamily: F.b, fontSize: compact ? 18 : 23, lineHeight: compact ? 22 : 28 }}>{name}</Text>
  </Slant>;
}
/** A bar that keeps moving: something is on its way. */
export function Moving({ style }) {
  const x = useRef(new Animated.Value(0)).current, [w, size] = useState(0);
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(x, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.ease), useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, []);
  return <View onLayout={e => size(e.nativeEvent.layout.width)} style={[{ height: 4, borderRadius: 2, backgroundColor: CD.track, overflow: 'hidden' }, style]}>
    <Animated.View style={{ width: '34%', height: 4, borderRadius: 2, backgroundColor: '#fff', transform: [{ translateX: x.interpolate({ inputRange: [0, 1], outputRange: [-0.34 * w, w] }) }] }} />
  </View>;
}

/** What the phone is on: as the player's own network check has it, else the system's word. */
const netNow = () => received()?.net || network();
/** More lines at once for this network, if it had one until now and the phone can. */
function moreLines() {
  const got = received(), net = netNow();
  if (!net || !got || got.lines >= LINES) return false;
  setLines(more(net));
  return true;
}

const NEAR = 40;   // seconds behind live at most on a slow way: most lists hold sixty, and what is further back leaves them before it is here
const whole = n => (n ? Math.round(n) : undefined);
/** Of the pieces fetched at once, for the diagnostics. */
const pieces = g => ({ cert: g?.cert || undefined, ahead: g?.ahead || undefined, wide: g?.wide > 1 ? g.wide : undefined, one: whole(g?.one), two: whole(g?.two), most: whole(g?.most), shared: g?.shared || undefined, refused: g?.refused || undefined });

/** The player itself, one per start: it tells the engine what it sees and is gone when the engine moves on. */
function Stream({ cfg, channel, ts, attempt, engine, run, paused, fit, view, pip, item, onPlayer, onPicture, onStall, onInfo, onPip }) {
  // (a slow way: from a place on the provider's list that isn't about to leave it, and with a little more in hand than usual)
  const way = useMemo(() => fits(channel, netNow()), []), far = way === 'tight' || (way !== 'wide' && netNow() === 'mobile') ? Math.min(NEAR, behindLive(cfg.buffer)) : behindLive(cfg.buffer);
  const source = useMemo(() => {
    setLines(lines(netNow()));
    const s = liveSource(account(cfg, channel), channel.stream, ts);
    // (how far behind live: the player on Android takes it from here, native/LiveLine.kt, and keeps it to itself)
    return android && s.contentType === 'hls' ? { ...s, headers: { ...s.headers, 'x-live-offset': String(far) } } : s;
  }, []);
  const player = useVideoPlayer(source, p => {
    p.bufferOptions = { ...startOptions(cfg.buffer), ...(way === 'tight' && { minBufferForPlayback: 6 }) };
    if (!android && !ts) p.targetOffsetFromLive = far;
    p.keepScreenOnWhilePlaying = true;
    p.play();
  });
  const first = useRef(null);
  useEffect(() => {
    // One "tune" id ties this start's events together in the phone's diagnostics.
    const t0 = Date.now(), tune = t0.toString(36) + Math.random().toString(36).slice(2, 5);
    const mine = engine.of(run);
    let dead = false, lastError = '', errorTicks = 0, lastStatus = '', playedAt = 0, still = t0, last = null, rebuffers = 0, calm = false, seen = false, counted = 0, stalled = false, loaded = 0;
    let speed = null, deep = false, noted = 0;
    const pace = meter(), net = () => { const g = received(); return { net: netNow() || undefined, vpn: g?.vpn || undefined, secure: g?.secure, lines: g?.lines, split: g?.split, single: g?.single || undefined, ...pieces(g), kbps: speed?.kbps, need: speed?.need }; };
    const stats = () => { try { return { offset: player.currentOffsetFromLive, buffered: player.bufferedPosition - player.currentTime }; } catch { return {}; } };
    const played = () => (playedAt ? Math.max(1, Math.round((Date.now() - playedAt) / 1000)) : 0);
    onPlayer(player);
    log('live.tune', { tune, ch: nameOf(channel), slot: channel.slot + 1, fmt: ts ? 'TS' : 'HLS', attempt, feeds: engine.copies.length, buffer: cfg.buffer, failover: !!cfg.failover, net: netNow() || undefined });
    function fail(reason, extra) {
      if (dead) return;
      dead = true;
      log('live.fail', { tune, ch: nameOf(channel), reason, error: lastError || undefined, status: lastStatus, ms: Date.now() - t0, playedS: played(), rebuffers, ...stats(), ...net() });
      mine.failed({ reason, error: lastError, playedS: played(), ...extra });
    }
    function picture() {
      if (playedAt || dead) return;
      playedAt = still = counted = Date.now();
      onPicture();
      mine.playing(playedAt - t0);
      const v = player.videoTrack || {};
      log('live.playing', { tune, ms: playedAt - t0, height: v.size?.height, width: v.size?.width, mime: v.mimeType, kbps: v.bitrate ? Math.round(v.bitrate / 1000) : undefined,
        fps: v.frameRate, audio: player.availableAudioTracks?.length, ...stats() });
    }
    first.current = picture;
    const status = player.addListener('statusChange', e => {
      if (e.status !== lastStatus) log('live.status', { tune, status: e.status, ms: Date.now() - t0, error: e.error?.message ? clean(e.error.message) : undefined });
      lastStatus = e.status;
      if (e.status === 'error') {
        lastError = e.error?.message ? clean(e.error.message) : lastError;
        fail('Player error');
      }
    });
    const end = player.addListener('playToEnd', () => fail('Live feed ended', { ended: true }));
    const timer = setInterval(() => {
      if (dead) return;
      // (the status event carries the reason, and can arrive just after this: give it a second before failing without it)
      if (player.status === 'error') { if (++errorTicks >= 2) fail('Player error'); return; }
      const t = Date.now(), time = player.currentTime, moving = Number.isFinite(time) && last !== null && Math.abs(time - last) >= 0.1;
      if (Number.isFinite(time)) last = time;
      // (paused by the phone, for a call or another app's sound, is no buffering either: useInterruptions says so on the button)
      if (paused.current || (playedAt && player.status === 'readyToPlay' && !player.playing)) { still = counted = t; return; }
      // how fast it comes in against how fast it plays
      const got = received(), hand = stats().buffered;
      if (got) {
        speed = pace.sample({ at: t, bytes: got.bytes, ms: got.ms, need: got.need, hand }) || speed;
        if (mine.pace(speed && { ...speed, trying: !!got.trying })) { pace.again(); speed = null; }
        if (dead) return;
        if (playedAt && t - noted >= (noted ? 120000 : 0) && t - playedAt >= 15000) { noted = t; log('live.pace', { tune, hand: Math.round(hand), ...net() }); }
        // a connection that only just doesn't keep up: fewer, longer waits rather than one every few seconds
        const want = !!speed && speed.ratio < 0.95 && calm;
        if (want !== deep && (want || speed?.ratio >= 1.05)) { deep = want; player.bufferOptions = { ...bufferOptions(cfg.buffer), ...(deep && { minBufferForPlayback: 12 }) }; }
      }
      const v = player.videoTrack, fps = Math.round(v?.frameRate || 0), kbps = Math.round((v?.bitrate || 0) / 1000);
      let tracks = false;
      try { tracks = (player.availableAudioTracks?.length || 0) > 1 || (player.availableSubtitleTracks?.length || 0) > 0; } catch { /* not yet */ }
      onInfo({ height: v?.size?.height, fps, tracks });
      if (moving && player.status === 'readyToPlay') {
        picture();   // (a channel without a picture, a radio station, plays too)
        const gap = t - still;
        if (gap >= 2500) { rebuffers++; log('live.rebuffer', { tune, ms: gap, ...stats(), ...net() }); mine.hiccup(gap); }
        still = t; loaded = 0;
        if (stalled) { stalled = false; onStall(false); }
        // it started on the first second and a half: from here on the setting's own cushion counts
        if (!calm && t - playedAt > 4000) { calm = true; player.bufferOptions = bufferOptions(cfg.buffer); }
        if (!seen && t - playedAt > 6000 && v?.size?.height) { seen = true; mine.seen({ height: v.size.height, fps, kbps: kbps || Math.round(got?.need || 0) }); }
        if (t - counted >= 30000) { mine.watched(t - counted); counted = t; }
      } else {
        if (playedAt && !stalled && t - still >= 1500) { stalled = true; onStall(true); }
        if (!(player.status === 'readyToPlay' && player.playing && hand >= 3)) loaded = 0; else loaded = loaded || t;
        mine.waiting(t - still, !!playedAt, !!loaded && t - loaded >= 4000);
      }
    }, 1000);
    return () => {
      clearInterval(timer); status.remove(); end.remove(); onPlayer(null); setLines(0);
      if (!dead) log('live.end', { tune, ms: Date.now() - t0, playedS: played(), rebuffers, status: lastStatus, ...net() });
      dead = true;
    };
  }, [player]);
  return <VideoView ref={view} style={StyleSheet.absoluteFill} player={player} nativeControls={false} contentFit={fit} useExoShutter={false}
    allowsPictureInPicture={cfg.pip} startsPictureInPictureAutomatically={cfg.pip} onFirstFrameRender={() => first.current?.()}
    onPictureInPictureStart={() => { pip.current = true; onPip(true); }} onPictureInPictureStop={() => { pip.current = false; onPip(false); }} />;
}

function Channels({ cfg, list, select, close, item }) {
  const [q, search] = useState(''), [rows, view] = useState([]), now = useMinute();
  useListings(cfg, rows, true, now);
  const change = useRef(({ viewableItems }) => view(viewableItems.map(v => v.item))).current;
  const shown = list.filter(c => nameOf(c).toLowerCase().includes(q.trim().toLowerCase()));
  return <Sheet title="Channels" close={close}>
    <Search placeholder="Find a channel" value={q} change={search} style={{ marginHorizontal: 16, marginBottom: 10 }} />
    <FlatList data={shown} keyExtractor={c => c.id} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingTop: 0, gap: 4 }} windowSize={5}
      onViewableItemsChanged={change} renderItem={({ item: c }) => <ChannelRow channel={c} now={now} on={c.id === item.id} play={() => select(c)} />} />
  </Sheet>;
}

/** What the engine has to say: waiting for a connection, an outage, a channel that won't play. */
function StateCard({ st, name, cfg, act, others, upright }) {
  const [, tick] = useState(0), c = upright ? C : CD, who = providerName(cfg, st.channel.slot);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, []);
  const wait = st.view === 'wait', out = st.view === 'outage';
  const title = wait ? 'Waiting for a free connection' : out ? (st.home ? 'Your internet is down' : st.both ? 'Neither provider is answering' : `${who} isn’t answering`) : `${name} isn’t playing`;
  const text = wait ? `${who} counts ${st.max ? `${st.active} of its ${st.max}` : 'all its'} connection${st.max === 1 ? '' : 's'} as in use: another device, StreamSnap on your computer, or the last channel, `
    + `which it keeps counting for up to a minute. ${name} starts as soon as one is free.`
    : out && st.home ? `${name} goes on by itself as soon as this phone is back online. Check its Wi-Fi or mobile data.`
    : out ? `${name} starts again by itself as soon as ${st.both ? 'one' : 'it'} does. Check this phone’s own connection too. StreamSnap asks every few seconds, and that takes no connection.` : st.text;
  return <View style={{ backgroundColor: upright ? c.s0 : CD.s1, borderRadius: 20, padding: upright ? 18 : 24, gap: 10, width: '100%', maxWidth: 560 }}>
    <View style={[s.spaced, { alignItems: 'flex-start' }]}>
      <Text accessibilityRole="header" style={[s.title, s.flex, { color: c.ink, fontSize: 23, lineHeight: 28 }]}>{title}</Text>
      {(wait || out) && <Text style={[s.score, { color: c.ink, fontSize: 26 }]}>{elapsed((Date.now() - st.since) / 1000)}</Text>}
    </View>
    <Text style={[s.text, { color: c.fg2, fontSize: 15, lineHeight: 21 }]}>{text}</Text>
    <View style={[s.wrap, { marginTop: 6 }]}>
      <Button primary dark={!upright} text={wait || out ? 'Try now' : 'Try again'} onPress={act.again} />
      {act.elsewhere && wait && <Button dark={!upright} text={`Use ${act.elsewhere.name}`} onPress={act.elsewhere.go} />}
      {act.next && <Button dark={!upright} text="Next channel" onPress={act.next} />}
      {!upright && others && <Button dark text="Other channels" onPress={others} />}
    </View>
  </View>;
}

export default function LivePlayer({ cfg, session, close, select, favorite, saved }) {
  const { item, list } = session;
  const insets = useSafeAreaInsets(), { width, height } = useWindowDimensions();
  const setup = useRef(cfg); setup.current = cfg;
  const [st, change] = useState({ view: 'tune', channel: session.feeds[0] || item, run: 0, attempt: 1, moved: null });
  const [engine] = useState(() => createEngine({ change, log, android, label: nameOf, provider: c => providerName(setup.current, c.slot), failover: () => setup.current.failover,
    ask: (c, signal) => diagnoseLive(account(setup.current, c), c.stream, signal), connections: (c, signal) => connections(account(setup.current, c), signal), online,
    way: () => { const net = netNow(); return { net, light: setup.current.light && net === 'mobile' }; }, more: moreLines }));
  // (a phone between Wi-Fi and mobile data goes back and forth: five seconds on one before it counts)
  useEffect(() => { let t; const off = whenNetwork(n => { clearTimeout(t); if (n === 'mobile') t = setTimeout(() => engine.roamed(), 5000); }); return () => { clearTimeout(t); off(); }; }, []);
  useEffect(() => { online().catch(() => {}); }, []);   // (do those answer here at all? See net.js)
  useEffect(() => { engine.start(session.first || item, session.feeds, { ordered: session.ordered, first: session.first, stay: session.stay }); }, [session]);
  useEffect(() => () => engine.stop(), []);
  const pip = useRef(false), [inPip, setPip] = useState(false);
  const [active, pipOver] = useActive(pip);
  useEffect(() => { if (active) engine.wake(); else engine.sleep(); }, [active]);

  const [landscape, turn] = useState(false), [fit, setFit] = useState('contain');
  const upright = height > width * 1.2 && height >= 540 && !landscape;
  useOrientation(landscape);
  useImmersive(active && !upright);
  const [player, setPlayer] = useState(null), view = useRef(null);
  const [shownRun, picture] = useState(-1), [stall, setStall] = useState(false), [info, setInfo] = useState({});
  const playing = st.view === 'play' && shownRun === st.run && active;
  const paused = useRef(false), [stopped, stop] = useState(false);
  const [sheet, open] = useState(null), shut = () => open(null);
  const [shown, controls, touched] = useControls(!!sheet || stopped || !playing), show = shown || !playing;   // (nothing to look at yet: the way out stays in sight)
  const [jump, jumped] = useJump();
  const [captions, setCaptions] = useState(null), [size, setSize] = useCaptionSize(), [delay, setDelay] = useState(0);
  useEffect(() => { paused.current = false; stop(false); setStall(false); setInfo({}); }, [st.run]);

  // how far behind live, from the nearest this feed gets to it (each has its own distance)
  const edge = useRef(null), [behind, setBehind] = useState(null);
  useEffect(() => {
    edge.current = null; setBehind(null);
    if (!player) return;
    const t = setInterval(() => {
      let off; try { off = player.currentOffsetFromLive; } catch { return; }
      if (!Number.isFinite(off) || off <= 0) return;
      if (!paused.current) edge.current = Math.min(edge.current ?? Infinity, off);
      setBehind(Math.max(0, Math.round(off - (edge.current ?? off))));
    }, 1000);
    return () => clearInterval(t);
  }, [player]);

  useInterruptions(player, paused, stop, playing, (on, sound) => log(on ? 'live.resumed' : 'live.paused', { ch: st.channel && nameOf(st.channel), sound }));

  const now = useMinute(), [rows, seeRows] = useState([]), wanted = useMemo(() => [item, ...rows.filter(c => c.id !== item.id)], [item, rows]);
  useListings(cfg, wanted, active, now);
  const viewable = useRef(({ viewableItems }) => seeRows(viewableItems.map(v => v.item))).current;
  const program = item.title ? null : nowOn(peek(item.id), now), next = item.title ? null : nextOn(peek(item.id), now);
  const name = item.title || nameOf(item), who = st.channel ? providerName(cfg, st.channel.slot) : '';
  // (the feed under a game's name; for a plain channel, only a copy that's named differently)
  const feed = st.channel && (item.title || st.channel.label !== name) ? nameOf(st.channel) : '';
  const several = list.length > 1;
  const step = d => { const i = list.findIndex(c => c.id === item.id); select(list[(i + d + list.length) % list.length]); };
  function toggle() {
    paused.current = !paused.current; stop(paused.current);
    if (paused.current) player?.pause(); else player?.play();
  }
  function goLive() { if (behind > 2 && player) player.seekBy(behind); if (paused.current) toggle(); }
  const elsewhere = engine.elsewhere;
  const act = {
    again: () => engine.tryNow(), next: several ? () => step(1) : null,
    elsewhere: elsewhere && { name: providerName(cfg, elsewhere.slot), go: () => { shut(); engine.pick(elsewhere); } },
  };
  function pictureInPicture() { shut(); controls(false); view.current?.startPictureInPicture?.()?.catch?.(() => {}); }
  const tone = upright ? C : CD;
  const health = st.view === 'play' && playing ? stopped ? ['Paused', tone.dim] : stall ? ['Buffering', tone.warn] : ['Playing', tone.good]
    : st.view === 'error' || st.view === 'outage' ? ['No picture', tone.live] : [st.view === 'wait' ? 'Waiting' : 'Starting', tone.warn];
  const sharp = playing && info.height ? `${info.height}p${info.fps ? ` at ${info.fps}` : ''}` : '';

  const gestures = {
    width, tap: () => { if (!inPip) { controls(v => !v); touched(); } },
    jump: playing && behind !== null ? side => { if (side > 0 && behind <= JUMP) return goLive(); player.seekBy(side * JUMP); jumped(side); } : null,
    pinch: upright ? null : setFit, swipe: several ? step : null,
  };
  const card = ['wait', 'outage', 'error'].includes(st.view);
  const starting = !playing && !card, over = { paddingTop: Math.max(8, insets.top), paddingBottom: Math.max(12, insets.bottom) + 80 };   // (clear of the bar)
  const line = program ? `until ${clock(program.end)}` : item.title ? item.group || '' : '';

  const video = <View style={upright ? { height: width * 9 / 16, backgroundColor: '#000' } : [StyleSheet.absoluteFill, { backgroundColor: '#000' }]}>
    {st.view === 'play' && active && <Stream key={st.run} cfg={cfg} channel={st.channel} ts={st.ts} attempt={st.attempt} engine={engine} run={st.run} paused={paused} fit={fit} view={view} pip={pip} item={item}
      onPlayer={setPlayer} onPicture={() => picture(st.run)} onStall={setStall} onInfo={v => setInfo(old => (old.height === v.height && old.fps === v.fps && old.tracks === v.tracks ? old : v))}
      onPip={on => { setPip(on); if (on) controls(false); else pipOver(); }} />}
    {captions && player && <Captions player={player} captions={captions} delay={delay} size={size} raised={show && !inPip} />}
    {!inPip && (starting || card) && <View style={[StyleSheet.absoluteFill, { backgroundColor: CD.rail }, upright ? null : [s.center, over]]}>
      {upright ? <ChannelPic num={item.title ? null : item.num} name={name} style={{ flex: 1, borderRadius: 0 }} />
        : starting ? <View style={{ width: Math.min(400, width * 0.5), gap: 12 }}>
          <ChannelPic num={item.title ? null : item.num} name={name} compact={height < 420} style={{ width: '100%', height: Math.min(height * 0.42, 225) }} />
          <Text style={[ds.h, { fontSize: 20 }]} numberOfLines={1}>{program?.title || item.group || ' '}</Text><Moving />
        </View> : null}
      {upright && starting && <Moving style={{ position: 'absolute', left: 0, right: 0, bottom: 0, borderRadius: 0 }} />}
    </View>}
    {!inPip && !(card && !upright) && <Surface handlers={gestures} />}
    {!upright && card && !inPip && <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, s.center, over, { paddingLeft: insets.left + 70, paddingRight: insets.right + 70 }]}>
      <StateCard st={st} name={name} cfg={cfg} act={act} others={several ? () => open('channels') : null} /></View>}
    {stall && playing && !inPip && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}>
      <View style={[s.row, { backgroundColor: glass(), borderRadius: 16, paddingHorizontal: 18, paddingVertical: 12 }]}><ActivityIndicator color="#fff" /><View><Text style={ds.name}>Buffering</Text>
        {!!st.lag && <Text style={ds.small}>{`${mbit(st.lag.kbps)} of the ${mbit(st.lag.need)} Mbit/s this needs is coming in${received()?.shared ? '. This connection gives live TV no more' : ''}`}</Text>}</View></View></View>}
    {!inPip && <Jumped jump={jump} />}
    {show && !inPip && <View pointerEvents="box-none" onTouchStart={touched} style={StyleSheet.absoluteFill}>
      <View pointerEvents="box-none" style={[s.row, { position: 'absolute', top: upright ? 8 : Math.max(12, insets.top), left: upright ? 8 : Math.max(14, insets.left), right: upright ? 8 : Math.max(14, insets.right) }]}>
        <PlayerButton boxed icon="chevron-back" label="Back" onPress={close} />
        <View style={s.flex} pointerEvents="none" />
        {playing && behind > 15 && <Tap label="Go to live" onPress={goLive} style={[s.row, { backgroundColor: glass(), borderRadius: 13, height: 46, paddingHorizontal: 14 }]}>
          <Text style={ds.name}>{elapsed(behind)} behind</Text><Text style={[ds.name, { color: CD.live }]}>Go live</Text></Tap>}
        {upright && cfg.pip && playing && <PlayerButton boxed icon="browsers-outline" label="Picture in picture" onPress={pictureInPicture} />}
        {upright && <PlayerButton boxed icon="expand" label="Full screen" onPress={() => turn(true)} />}
      </View>
      {playing && <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
        <PlayerButton boxed size={64} icon={stopped ? 'play' : 'pause'} label={stopped ? 'Play' : 'Pause'} onPress={toggle} /></View>}
      {!upright && <View style={{ position: 'absolute', left: Math.max(14, insets.left), right: Math.max(14, insets.right), bottom: Math.max(12, insets.bottom), height: 72,
        flexDirection: 'row', borderRadius: 16, backgroundColor: CD.bg, overflow: 'hidden' }}>
        <Tap label={several ? 'Channels' : name} disabled={!several} style={{ width: Math.min(230, width * 0.25), opacity: 1 }} onPress={() => open('channels')}>
          <Slant left={CD.f2} right={CD.bg} at={0.88} style={[s.flex, s.row, { paddingLeft: 16, paddingRight: 40, gap: 12 }]}>
            {!item.title && item.num != null && <Text style={{ color: CD.onF, fontFamily: F.c, fontSize: String(item.num).length > 3 ? 26 : 42, lineHeight: 48 }}>{item.num}</Text>}
            <Text numberOfLines={2} style={{ color: CD.onF, fontFamily: F.b, fontSize: 15, lineHeight: 18, flexShrink: 1 }}>{name}</Text>
          </Slant></Tap>
        <Tap label="Schedule" onPress={() => open('schedule')} style={[s.flex, { justifyContent: 'center', gap: 6, paddingRight: 14, paddingLeft: 4 }]}>
          <View style={s.row}><Text numberOfLines={1} style={[ds.name, { fontSize: 16 }]}>{program?.title || feed || 'What’s on'}</Text>
            <Text numberOfLines={1} style={[ds.small, { flex: 1 }]}>{line}</Text></View>
          {program && <Progress value={(now - program.start) / (program.end - program.start)} color={CD.live} track={CD.track} />}
        </Tap>
        {width > 700 && <View style={{ justifyContent: 'center', paddingHorizontal: 10 }}>
          <View style={[s.row, { gap: 7 }]}><View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: health[1] }} /><Text style={[ds.name, { fontSize: 14 }]}>{health[0]}</Text></View>
          <Text style={ds.small}>{[who, sharp].filter(Boolean).join(', ')}</Text>
        </View>}
        <View style={[s.row, { gap: 0, paddingRight: 8 }]}>
          {several && <><PlayerButton icon="chevron-up" label="Previous channel" onPress={() => step(-1)} /><PlayerButton icon="chevron-down" label="Next channel" onPress={() => step(1)} /></>}
          {info.tracks && <PlayerButton icon="chatbox-ellipses-outline" label="Audio and captions" onPress={() => open('tracks')} />}
          <PlayerButton icon="contract" label="Leave full screen" onPress={() => (landscape ? turn(false) : close())} />
          <PlayerButton icon="ellipsis-horizontal" label="More" onPress={() => open('more')} />
        </View>
      </View>}
    </View>}
    {!!st.moved && !inPip && <View pointerEvents="box-none" style={{ position: 'absolute', top: upright ? 8 : Math.max(12, insets.top), left: 0, right: 0, alignItems: 'center' }}>
      <View accessibilityLiveRegion="polite" style={{ flexDirection: upright ? 'column' : 'row', alignItems: upright ? 'flex-start' : 'center', gap: upright ? 6 : 14, maxWidth: upright ? width - 16 : width - 190,
        borderRadius: 16, backgroundColor: CD.s1, paddingLeft: 16, paddingRight: 10, paddingVertical: 8 }}>
        <Text style={[ds.text, { color: CD.ink, flexShrink: 1 }]}><Text style={{ fontFamily: F.b }}>{st.moved.title}</Text> {st.moved.text}</Text>
        <Button dark small text={st.moved.back} onPress={() => engine.pick(st.moved.from)} />
      </View></View>}
  </View>;

  return <View style={[s.page, { backgroundColor: upright ? C.bg : '#000' }]}>
    {upright && <View style={{ height: insets.top, backgroundColor: '#000' }} />}
    {video}
    {upright && <FlatList data={several ? list : []} keyExtractor={c => c.id} windowSize={5} initialNumToRender={8}
      contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 16, gap: 4 }}
      ListHeaderComponent={<View style={{ gap: 12, paddingVertical: 14, paddingHorizontal: 4 }}>
        {card ? <StateCard st={st} name={name} cfg={cfg} act={act} upright /> : <View style={{ gap: 6 }}>
          <Text style={s.small}>{[item.title ? item.group : [item.num, name].filter(v => v != null).join(' '), line].filter(Boolean).join(', ')}</Text>
          <Text accessibilityRole="header" style={s.title} numberOfLines={2}>{item.title || program?.title || name}</Text>
          {program && <Progress value={(now - program.start) / (program.end - program.start)} color={C.live} style={{ marginVertical: 2 }} />}
          {!!next && <Text style={s.text} numberOfLines={1}>{clock(next.start)}  {next.title}</Text>}
          {!!feed && <Text style={s.text} numberOfLines={1}>{feed}</Text>}
          <View style={[s.row, { gap: 7 }]}><View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: health[1] }} />
            <Text style={[s.small, { color: C.fg2 }]}>{[health[0], who, sharp].filter(Boolean).join(', ')}</Text></View>
        </View>}
        <View style={s.wrap}>
          <Button small icon={saved ? 'star' : 'star-outline'} selected={saved} text={saved ? 'Saved' : 'Save'} label={saved ? 'Remove from favorites' : 'Add to favorites'} onPress={favorite} />
          <Button small icon="calendar-outline" text="Schedule" onPress={() => open('schedule')} />
          {info.tracks && <Button small icon="chatbox-ellipses-outline" label="Audio and captions" onPress={() => open('tracks')} />}
          <Button small icon="ellipsis-horizontal" text="More" onPress={() => open('more')} />
        </View>
      </View>}
      renderItem={({ item: c }) => <ChannelRow channel={c} now={now} on={c.id === item.id} play={() => select(c)} />}
      onViewableItemsChanged={viewable} />}
    {sheet === 'tracks' && player && <Tracks player={player} close={shut} session={session} cfg={cfg} live {...{ captions, setCaptions, delay, setDelay, size, setSize, duration: 0 }} />}
    {sheet === 'schedule' && <Schedule channel={item.title ? { ...st.channel, label: feed } : item} cfg={cfg} close={shut} />}
    {sheet === 'channels' && <Channels cfg={cfg} list={list} item={item} close={shut} select={c => { shut(); select(c); }} />}
    {sheet === 'more' && <Sheet title={name} close={shut}><ScrollView contentContainerStyle={[s.box, { paddingTop: 0, gap: 20 }]}>
      <View style={{ marginHorizontal: -14 }}>
        <Pick icon="refresh" title="Refresh the stream" text="Starts this channel afresh" onPress={() => { shut(); engine.refresh(); }} />
        {act.elsewhere && <Pick icon="swap-horizontal" title={`Switch to ${act.elsewhere.name}`} text="The same thing from your other provider" onPress={act.elsewhere.go} />}
        {!upright && <Pick icon={saved ? 'star' : 'star-outline'} title={saved ? 'Remove from favorites' : 'Add to favorites'} onPress={() => { favorite(); shut(); }} />}
        {!upright && cfg.pip && playing && <Pick icon="browsers-outline" title="Picture in picture" onPress={pictureInPicture} />}
      </View>
      {!upright && <Section title="Picture"><Segments label="Picture" value={fit} choose={setFit} items={[['contain', 'Whole picture'], ['cover', 'Fill the screen']]} /></Section>}
      {engine.copies.length > 1 && <Section title={item.title ? 'Feeds for this game' : 'Copies of this channel'}><View style={{ marginHorizontal: -14 }}>
        {engine.copies.map(c => { const q = measured(c.id); return <Pick key={c.id} on={c.id === st.channel?.id} title={chanName(c)} text={[providerName(cfg, c.slot), q ? quality(q).replace(/(p|i)(\d+)/, '$1 at $2').replace(' · ', ', ') : 'not measured yet'].join(', ')}
          onPress={() => { shut(); engine.pick(c); }} />; })}
      </View></Section>}
    </ScrollView></Sheet>}
  </View>;
}
