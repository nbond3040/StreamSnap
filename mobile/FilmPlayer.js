// The player for movies, shows, anime and downloads: one source at a time, the next ranked one by itself when it fails, your place kept.
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { tagMatches } from '../src/lib/language';
import { log } from './diag';
import { tag } from './model';
import { buffering, fallback } from './recovery';
import { Captions, JUMP, Jumped, Pick, PlayerButton, Seek, Surface, Tracks, clamp, clean, glass, useActive, useCaptionLook, useCaptions, useCaptionSize, useClock, useControls, useImmersive, useInterruptions, useJump, useOrientation } from './player-parts';
import { Button, C, CD, Header, Notice, Section, Sheet, ds, elapsed, s } from './ui';

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const Speed = ({ rate, choose, close }) => <Sheet title="Playback speed" close={close}>
  <ScrollView contentContainerStyle={[s.box, { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingTop: 0 }]}>
    {RATES.map(r => <Button key={r} text={r === 1 ? 'Normal' : r + '×'} primary={r === rate} style={{ minWidth: 92 }} onPress={() => { choose(r); close(); }} />)}
  </ScrollView></Sheet>;

function Native({ cfg, session, position, callbacks, paused, fit, setFit, landscape, rotate, rate, pip, caps, size, setSize }) {
  const [sheet, open] = useState(null), close = () => open(null);
  const [stopped, stop] = useState(paused.current), [info, set] = useState({});
  const [held, hold] = useState(false), [scrub, setScrub] = useState(null), [inPip, setPip] = useState(false), [speed, setSpeed] = useState(rate.current);
  const [show, controls, touched] = useControls(!!sheet || stopped || held || scrub !== null), [jump, jumped] = useJump();
  const { width, height } = useWindowDimensions(), insets = useSafeAreaInsets(), view = useRef(null);
  const player = useVideoPlayer(session.row.source, p => {
    p.playbackRate = rate.current;
    p.keepScreenOnWhilePlaying = true;
    if (!paused.current) p.play();
  });
  const clockOn = (show && !inPip) || scrub !== null, now = useClock(player, clockOn), text = caps.state, captionsOn = !!text.cues;
  const [bar, tall] = useState(98), low = Math.max(12, insets.bottom), above = show && !inPip ? low + bar + 8 : 0;
  useCaptionLook(player, size, above);
  useEffect(() => { try { player.timeUpdateEventInterval = clockOn || captionsOn ? 0.25 : 0; } catch { /* released */ } }, [player, clockOn, captionsOn]);
  const starved = useRef(buffering(Date.now()));
  useEffect(() => {
    let ended = false, ready = false, lastSave = Date.now(), dead = false, played = false, last = null, lastError = '', errorTicks = 0, lastStatus = '';
    const t0 = Date.now(), tune = t0.toString(36) + Math.random().toString(36).slice(2, 5);
    log('vod.open', { tune, kind: session.title?.type, source: session.row?.name, resume: Math.round(position.current.time || 0) });
    const fail = reason => {
      if (dead) return;
      dead = true;
      log('vod.fail', { tune, reason, error: lastError || undefined, status: lastStatus, ms: Date.now() - t0 });
      callbacks.current.fail(reason);
    };
    function init() {
      if (ready || player.status !== 'readyToPlay') return;
      ready = true;
      if (position.current.time) player.currentTime = position.current.time;
      const lang = session.title?.anime && session.audio === 'sub' ? 'ja' : cfg.nativeLanguage;
      const matches = (track, code) => tagMatches(code, (track.language || '').split('-')[0]);
      const track = player.availableAudioTracks.find(t => matches(t, lang));
      if (track) player.audioTrack = track;
      caps.attach(player);
    }
    const status = player.addListener('statusChange', e => {
      if (e.status !== lastStatus) log('vod.status', { tune, status: e.status, ms: Date.now() - t0, error: e.error?.message ? clean(e.error.message) : undefined });
      lastStatus = e.status;
      if (e.status === 'error') { lastError = e.error?.message ? clean(e.error.message) : lastError; fail('Player error'); } else init();
    });
    const more = player.addListener('availableSubtitleTracksChange', () => { if (ready) caps.attach(player); });
    const end = player.addListener('playToEnd', () => { ended = true; callbacks.current.ended(); });
    function tick() {
      if (ended || dead) return;
      if (player.status === 'error') { if (++errorTicks >= 2) fail('Player error'); return; }
      init();
      const time = player.currentTime, t = Date.now(), loading = player.status === 'loading', height = player.videoTrack?.size?.height;
      const duration = Number.isFinite(player.duration) ? player.duration : 0, nearEnd = duration > 0 && duration - time < 90;
      const advancing = Number.isFinite(time) && last !== null && Math.abs(time - last) >= 0.1;
      if (Number.isFinite(time)) last = time;
      set(old => old.height === height && old.loading === loading && old.duration === duration && old.nearEnd === nearEnd ? old : { height, loading, duration, nearEnd });
      if (paused.current) return;
      const starve = starved.current(t, loading, advancing);
      if (starve) return fail(starve);
      if (ready && Number.isFinite(time) && time > 0) {
        position.current = { time, duration };
        if (!played && advancing) { played = true; callbacks.current.playing(); log('vod.playing', { tune, ms: t - t0, height }); }
        caps.beat();
        if (t - lastSave >= 15000) { callbacks.current.save(); lastSave = t; }
      }
    }
    tick();
    const timer = setInterval(tick, 1000);
    return () => { clearInterval(timer); status.remove(); end.remove(); more.remove(); caps.detach(player); if (!dead && !ended) log('vod.end', { tune, ms: Date.now() - t0, status: lastStatus }); };
  }, [player]);
  useInterruptions(player, paused, stop, true, (on, sound) => { starved.current = buffering(Date.now()); if (!on) callbacks.current.save(); log(on ? 'vod.resumed' : 'vod.paused', { sound }); },
    () => player.duration > 0 && player.duration - player.currentTime < 2);
  function toggle() {
    paused.current = !paused.current;
    stop(paused.current);
    starved.current = buffering(Date.now());
    if (paused.current) { player.pause(); callbacks.current.save(); } else player.play();
  }
  const actions = callbacks.current, duration = info.duration || 0;
  const seekTo = target => { player.currentTime = clamp(target, 0, Math.max(0, duration - 1)); };
  const gestures = {
    width, tap: () => { if (!inPip) { controls(v => !v); touched(); } },
    jump: side => { player.seekBy(side * JUMP); jumped(side); },
    scrub: duration ? dx => { const span = clamp(duration * 0.25, 60, 300); setScrub(v => v && { ...v, to: clamp(v.from + dx / (width || 1) * span, 0, duration) }); } : null,
    scrubStart: () => setScrub({ from: player.currentTime, to: player.currentTime }),
    scrubEnd: commit => setScrub(v => { if (commit && v) seekTo(v.to); return null; }),
    pinch: setFit,
  };
  function pictureInPicture() { controls(false); view.current?.startPictureInPicture?.()?.catch?.(() => actions.note('Picture in picture isn’t available on this device')); }
  const buttons = [
    ['chatbox-ellipses-outline', 'Audio and captions', () => open('tracks')], ['speedometer-outline', 'Playback speed', () => open('speed')],
    session.rows.length > 1 && ['albums-outline', 'Change source', () => open('sources')], actions.next && ['play-skip-forward', 'Next episode', actions.next],
    cfg.pip && ['browsers-outline', 'Picture in picture', pictureInPicture], [fit === 'contain' ? 'expand' : 'contract', fit === 'contain' ? 'Fill the screen' : 'Whole picture', () => setFit(fit === 'contain' ? 'cover' : 'contain')],
    [landscape ? 'phone-portrait-outline' : 'phone-landscape-outline', landscape ? 'Allow portrait' : 'Turn to landscape', rotate],
  ].filter(Boolean);
  const pad = { left: Math.max(14, insets.left), right: Math.max(14, insets.right) };
  return <View style={[s.flex, { backgroundColor: '#000' }]}>
    <VideoView ref={view} style={StyleSheet.absoluteFill} player={player} nativeControls={false} contentFit={fit} allowsPictureInPicture={cfg.pip} startsPictureInPictureAutomatically={cfg.pip}
      onPictureInPictureStart={() => { pip.current = true; setPip(true); controls(false); }} onPictureInPictureStop={() => { pip.current = false; setPip(false); actions.pipStopped?.(); }} />
    {captionsOn && <Captions player={player} cues={text.cues} delay={text.delay} size={size} above={above} fill={fit !== 'contain'} />}
    {!inPip && <Surface handlers={gestures} />}
    {info.loading && !stopped && !inPip && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}><ActivityIndicator size="large" color="#fff" /></View>}
    <Jumped jump={jump} />
    {scrub !== null && <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}><View style={{ backgroundColor: glass(), borderRadius: 16, paddingHorizontal: 20, paddingVertical: 10, alignItems: 'center' }}>
      <Text style={ds.score}>{elapsed(scrub.to)}</Text><Text style={ds.text}>{scrub.to >= scrub.from ? '+' : '−'}{elapsed(Math.abs(scrub.to - scrub.from))}</Text></View></View>}
    {!!actions.said && !inPip && <View pointerEvents="none" style={{ position: 'absolute', top: Math.max(70, insets.top + 58), left: 0, right: 0, alignItems: 'center' }}>
      <Text style={[ds.name, { backgroundColor: CD.s1, borderRadius: 14, overflow: 'hidden', paddingHorizontal: 16, paddingVertical: 10 }]}>{actions.said}</Text></View>}
    {info.nearEnd && actions.next && !show && !inPip && <View style={{ position: 'absolute', right: pad.right, bottom: Math.max(18, insets.bottom) }}><Button primary dark icon="play-skip-forward" text="Next episode" onPress={actions.next} /></View>}
    {show && !inPip && <View pointerEvents="box-none" style={StyleSheet.absoluteFill} onTouchStart={touched}>
      <View pointerEvents="box-none" style={[s.row, { position: 'absolute', top: Math.max(12, insets.top), ...pad }]}>
        <PlayerButton boxed icon="chevron-back" label="Back" onPress={actions.close} />
        <View pointerEvents="none" style={{ flexShrink: 1, backgroundColor: glass(), borderRadius: 13, paddingHorizontal: 14, minHeight: 46, justifyContent: 'center' }}>
          <Text style={ds.name} numberOfLines={1}>{session.title.name}</Text>
          <Text style={ds.small} numberOfLines={1}>{[tag(session.episode), session.episode?.name, info.height && info.height + 'p', speed !== 1 && speed + '×'].filter(Boolean).join(', ')}</Text></View>
      </View>
      {/* on its side there is little height: these stand between the two bars, clear of a caption with two rows */}
      <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, s.row, { justifyContent: 'center', gap: 22 }, width > height && { paddingTop: Math.max(12, insets.top) + 46, paddingBottom: above }]}>
        <PlayerButton boxed icon="play-back" label={'Back ' + JUMP + ' seconds'} size={52} onPress={() => { player.seekBy(-JUMP); jumped(-1); }} />
        <PlayerButton boxed icon={stopped ? 'play' : 'pause'} label={stopped ? 'Play' : 'Pause'} size={68} onPress={toggle} />
        <PlayerButton boxed icon="play-forward" label={'Forward ' + JUMP + ' seconds'} size={52} onPress={() => { player.seekBy(JUMP); jumped(1); }} />
      </View>
      <View onLayout={e => tall(e.nativeEvent.layout.height)} style={{ position: 'absolute', bottom: low, ...pad, borderRadius: 16, backgroundColor: CD.bg, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 2 }}>
        <Seek time={now.time} buffered={now.buffered || 0} duration={duration} seek={seekTo} hold={hold} />
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', maxWidth: 520 }}>
          {buttons.map(([icon, label, press]) => <PlayerButton key={label} icon={icon} label={label} onPress={press} size={width < 380 ? 42 : 46} />)}</View>
      </View>
    </View>}
    {sheet === 'tracks' && <Tracks {...{ player, close, cfg, caps, size, setSize }} />}
    {sheet === 'speed' && <Speed rate={speed} choose={r => { rate.current = r; player.playbackRate = r; setSpeed(r); }} close={close} />}
    {sheet === 'sources' && <Sheet title="Change source" close={close}><ScrollView contentContainerStyle={[s.box, { paddingHorizontal: 4, paddingTop: 0, gap: 2 }]}>
      {session.rows.map(row => <SourceRow key={row.id} row={row} current={row === session.row} onPress={() => { close(); actions.source(row); }} />)}</ScrollView></Sheet>}
  </View>;
}
const SourceRow = ({ row, current, onPress }) => <Pick title={row.name} text={row.subtitle} warn={row.warn} on={current} onPress={onPress} />;

function UpNext({ next, episode, close, autoplay }) {
  const [seconds, set] = useState(8);
  useEffect(() => {
    if (!autoplay) return;
    if (!seconds) { next(); return; }
    const id = setTimeout(() => set(n => n - 1), 1000);
    return () => clearTimeout(id);
  }, [seconds, autoplay]);
  return <View style={[s.flex, s.center, { padding: 28 }]}><View style={{ gap: 10, width: '100%', maxWidth: 460, backgroundColor: C.s0, borderRadius: 20, padding: 24 }}>
    <Text style={s.text}>Up next{autoplay ? ` in ${seconds} s` : ''}</Text>
    <Text style={s.big}>{episode.name}</Text><Text style={s.text}>{`Season ${episode.season}, episode ${episode.episode}`}</Text>
    <View style={[s.wrap, { marginTop: 8 }]}><Button primary icon="play" text="Play now" onPress={next} /><Button text="Not now" onPress={close} /></View></View></View>;
}

export default function FilmPlayer({ cfg, session, close, watch, record, next }) {
  const insets = useSafeAreaInsets(), pip = useRef(false), callbacks = useRef({});
  const [problem, stopWith] = useState(''), [done, finish] = useState(false), [revision, remount] = useState(0);
  const [landscape, setLandscape] = useState(cfg.rotate), [note, setNote] = useState(session.notice || '');
  const caps = useCaptions(cfg, session), [size, setSize] = useCaptionSize();
  const position = useRef({ time: session.start || 0, duration: 0 }), paused = useRef(false), attempt = useRef({ tried: 0 }), rate = useRef(1);
  const [fit, setFit] = useState('contain');
  const save = () => { if (!done && position.current.duration) record(session, position.current); };
  const [active, pipOver] = useActive(pip, () => callbacks.current.save());
  useEffect(() => () => callbacks.current.save(), []);
  useOrientation(landscape);
  useImmersive(active && !problem && !done);
  useEffect(() => { if (!note) return; const timer = setTimeout(() => setNote(''), 4000); return () => clearTimeout(timer); }, [note]);
  function restart() { paused.current = false; stopWith(''); remount(n => n + 1); }
  function switchSource(row, message) { save(); watch({ ...session, row, start: position.current.time }); if (message) setNote(message); restart(); }
  callbacks.current = {
    save, close, next, said: note, note: setNote, pipStopped: pipOver, playing: () => { attempt.current.played = true; },
    // The next ranked source by itself, at the same place, instead of an error screen.
    fail: reason => {
      const step = fallback(session.rows || [], session.row, attempt.current);
      if (step.action === 'resume') { attempt.current.resumed = true; setNote('The connection dropped. Resuming…'); remount(n => n + 1); }
      else if (step.action === 'next') { attempt.current = { tried: attempt.current.tried + 1 }; switchSource(step.row, 'That source failed. Trying the next one…'); }
      else stopWith(reason);
    },
    ended: () => { position.current = { time: 0, duration: 0 }; record(session, position.current, true); if (next) finish(true); else close(); },
    source: row => { attempt.current = { tried: 0 }; switchSource(row); },
  };
  const others = problem ? (session.rows || []).filter(r => r !== session.row).slice(0, 5) : [];
  // (the player covers the whole screen, under the system bars: a message keeps clear of them)
  const clear = { paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right };
  return <View style={[s.page, problem || done ? clear : { backgroundColor: '#000' }]}>
    {!active ? null : done ? <UpNext episode={session.next} next={next} close={close} autoplay={cfg.autoplay} /> : problem ? <ScrollView contentContainerStyle={{ flexGrow: 1 }}>
      <Header title={session.title.name} back={close} />
      <Notice title="Playback stopped" text="Try again, or pick another source." retry={() => { attempt.current = { tried: 0 }; restart(); }} />
      {!!others.length && <View style={s.box}><Section title="Other sources"><View style={{ marginHorizontal: -14 }}>
        {others.map(row => <SourceRow key={row.id} row={row} onPress={() => callbacks.current.source(row)} />)}</View></Section></View>}
    </ScrollView> : <Native key={revision} {...{ cfg, session, position, callbacks, paused, fit, setFit, landscape, rate, pip, caps, size, setSize }} rotate={() => setLandscape(v => !v)} />}
  </View>;
}
