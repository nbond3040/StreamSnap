// Pieces of both players (LivePlayer.js, FilmPlayer.js): the touch surface, the position line, captions, full screen and turning.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, PanResponder, Platform, ScrollView, StatusBar, StyleSheet, Text, View } from 'react-native';
import * as NavigationBar from 'expo-navigation-bar';
import * as ScreenOrientation from 'expo-screen-orientation';
import Storage from '@react-native-async-storage/async-storage';
import { received } from './liveline';
import { mediaId } from './model';
import * as subtitles from './subtitles';
import { Button, C, CD, Choices, F, Icon, Notice, Section, Segments, Sheet, Tap, ds, elapsed, s, useRequest } from './ui';

export const JUMP = 10;
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const android = Platform.OS === 'android';
// An error message without addresses or logins in it (the stream address carries the account's username and password).
export const clean = (m) => String(m).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>').replace(/\/live\/[^/\s]+\/[^/\s]+\//gi, '/live/<login>/').slice(0, 140);

/** What the players sit their controls on: the panel color, seen through a little. */
export const glass = () => CD.bg + 'e6';

/** One of a player's round-cornered icon buttons. */
export function PlayerButton({ icon, label, onPress, color = CD.ink, boxed, size = 46, disabled, selected }) {
  return <Tap label={label} onPress={onPress} disabled={disabled} selected={selected} hitSlop={2}
    style={{ width: size, height: size, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: boxed ? glass() : 'transparent' }}>
    <Icon name={icon} color={color} size={23} /></Tap>;
}

/** Is the player allowed to run? Not in the background, unless the picture went to picture-in-picture. */
export function useActive(pip, onHide) {
  const [active, set] = useState(AppState.currentState !== 'background');
  const hide = useRef(onHide); hide.current = onHide;
  useEffect(() => {
    let timer;
    const sub = AppState.addEventListener('change', state => {
      if (state === 'inactive') return;
      clearTimeout(timer);
      if (state === 'active') return set(true);
      hide.current?.();
      // Entering picture-in-picture also sends the app to the background. The PiP start event can arrive just after, so wait for it
      // before releasing the player.
      timer = setTimeout(() => { if (!pip.current) set(false); }, 1500);
    });
    return () => { clearTimeout(timer); sub.remove(); };
  }, []);
  return [active, () => { if (AppState.currentState !== 'active') set(false); }];
}

// Full-screen video hides the status and navigation bars. A swipe from the
// edge brings them back briefly, which is the Android immersive convention.
export function useImmersive(on) {
  useEffect(() => {
    StatusBar.setHidden(on, 'fade');
    if (android) NavigationBar.setVisibilityAsync(on ? 'hidden' : 'visible').catch(() => {});
  }, [on]);
  useEffect(() => () => {
    StatusBar.setHidden(false, 'fade');
    if (android) NavigationBar.setVisibilityAsync('visible').catch(() => {});
  }, []);
}
export function useOrientation(landscape) {
  useEffect(() => {
    const lock = ScreenOrientation.OrientationLock;
    (landscape ? ScreenOrientation.lockAsync(lock.LANDSCAPE) : ScreenOrientation.unlockAsync()).catch(() => {});
  }, [landscape]);
  useEffect(() => () => { ScreenOrientation.unlockAsync().catch(() => {}); }, []);
}

// Position updates come from the player as events while something on screen
// shows them, instead of re-rendering the whole player once a second.
export function useClock(player, on) {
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

export function Seek({ time, buffered, duration, seek, hold }) {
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
    <Text style={[ds.small, { minWidth: 46, color: CD.ink, fontVariant: ['tabular-nums'] }]}>{elapsed(shown)}</Text>
    <View style={{ flex: 1, height: 44, justifyContent: 'center' }} onLayout={e => measure(e.nativeEvent.layout.width)}
      accessible accessibilityRole="adjustable" accessibilityLabel="Playback position"
      accessibilityValue={{ text: elapsed(shown) + ' of ' + elapsed(duration) }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e => seek(shown + (e.nativeEvent.actionName === 'increment' ? 15 : -15))}
      {...pan.panHandlers}>
      <View pointerEvents="none" style={{ height: drag === null ? 4 : 7, borderRadius: 4, backgroundColor: '#ffffff33', overflow: 'hidden' }}>
        <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#ffffff55',
          width: (duration ? clamp(buffered / duration, 0, 1) * 100 : 0) + '%' }} />
        <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: fraction * 100 + '%', backgroundColor: CD.pri }} />
      </View>
      <View pointerEvents="none" style={{ position: 'absolute', left: width * fraction - (drag === null ? 7 : 10),
        width: drag === null ? 14 : 20, height: drag === null ? 14 : 20, borderRadius: 10, backgroundColor: CD.pri }} />
      {drag !== null && <View pointerEvents="none" style={{ position: 'absolute', bottom: 42, left: bubble, width: 76,
        paddingVertical: 5, borderRadius: 10, backgroundColor: CD.bg, alignItems: 'center' }}>
        <Text style={[ds.name, { fontVariant: ['tabular-nums'] }]}>{elapsed(drag)}</Text>
      </View>}
    </View>
    <Text style={[ds.small, { minWidth: 46, textAlign: 'right', fontVariant: ['tabular-nums'] }]}>{elapsed(duration)}</Text>
  </View>;
}

// One touch surface over the video: tap shows or hides the controls,
// double-tap on either side jumps (further taps keep adding), a sideways drag
// scrubs, a vertical swipe changes channel (live), and a pinch switches
// between fitting and filling the screen.
export function Surface({ handlers }) {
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


export const SIZES = { s: 16, m: 20, l: 26 };
/** One line of a list to choose from: the chosen one is ticked. */
export function Pick({ title, text, on, icon, disabled, onPress, warn }) {
  return <Tap role="radio" selected={!!on} disabled={disabled} label={title} onPress={onPress} style={[s.row, { minHeight: 52, paddingVertical: 8, paddingHorizontal: 14, borderRadius: 13, backgroundColor: on ? C.f2 : 'transparent' }]}>
    <View style={s.flex}><Text style={[s.name, on && { color: C.onF }]}>{title}</Text>
      {!!text && <Text style={[s.small, on && { color: C.onF }]}>{text}</Text>}
      {!!warn && <Text style={[s.small, { color: on ? C.onF : C.warn }]}>{warn}</Text>}</View>
    {(on || icon) && <Icon name={on ? 'checkmark' : icon} color={on ? C.onF : C.dim} size={20} />}
  </Tap>;
}
export function Tracks({ player, close, session, cfg, live, captions, setCaptions, delay, setDelay, size, setSize, duration }) {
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
  const list = { gap: 2, marginHorizontal: -14 };
  return <Sheet title="Audio and captions" close={close}>
    <ScrollView contentContainerStyle={[s.box, { paddingTop: 4, gap: 22 }]}>
      <Section title="Audio"><View style={list}>
        {!player.availableAudioTracks.length && <Pick title="Default audio" on />}
        {player.availableAudioTracks.map(t => <Pick key={t.id} title={name(t)} on={audio?.id === t.id} onPress={() => { player.audioTrack = t; sound(t); }} />)}
      </View></Section>
      <Section title="Captions"><View style={list}>
        <Pick title="Off" on={!sub && !captions} onPress={() => { embedded(null); setCaptions(null); }} />
        {player.availableSubtitleTracks.map(t => <Pick key={t.id} title={name(t)} text={live ? '' : 'In the file'} on={!captions && sub?.id === t.id} onPress={() => embedded(t)} />)}
        {!live && search.data?.map(item => <Pick key={item.id} title={item.label} on={captions?.id === item.id} disabled={!!loading}
          icon={loading === item.id ? 'hourglass-outline' : item.match === 'file' ? 'checkmark-circle-outline' : 'download-outline'} onPress={() => download(item)} />)}
      </View>
        {!live && search.busy && <Notice busy text="Looking for subtitles…" />}
        {!live && !!search.error && <Notice text={search.error} retry={search.retry} />}
        {!live && search.data && !search.data.length && <Text style={s.text}>No downloadable subtitles in your language.</Text>}
        {!!problem && <Text style={[s.text, { color: C.warn }]}>{problem}</Text>}
      </Section>
      {!!captions && <Section title="Timing">
        {captions.adjusted && <Text style={s.small}>Speed corrected: this file was made for a release at a different frame rate.</Text>}
        <View style={s.row}>
          <Button icon="remove" label="Captions earlier" onPress={() => nudge(-0.5)} />
          <Text style={[s.score, { minWidth: 110, textAlign: 'center', fontSize: 24 }]}>{delay === 0 ? 'In sync' : (delay > 0 ? '+' : '−') + Math.abs(delay).toFixed(1) + ' s'}</Text>
          <Button icon="add" label="Captions later" onPress={() => nudge(0.5)} />
          {delay !== 0 && <Button plain text="Reset" onPress={() => setDelay(0)} />}
        </View>
        <Text style={s.small}>Lines too early? Press +. Too late? Press −.</Text>
      </Section>}
      {(!!captions || !!sub) && <Section title="Size"><Segments label="Caption size" items={[['s', 'Small'], ['m', 'Medium'], ['l', 'Large']]} value={size} choose={setSize} /></Section>}
    </ScrollView>
  </Sheet>;
}
export function useCaptionSize() {
  const [size, set] = useState('m');
  useEffect(() => { Storage.getItem('streamsnap.captionSize').then(v => v && SIZES[v] && set(v)).catch(() => {}); }, []);
  return [size, v => { set(v); Storage.setItem('streamsnap.captionSize', v).catch(() => {}); }];
}

/** The seconds jumped by double taps, on the side that was tapped. */
export function Jumped({ jump }) {
  if (!jump) return null;
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { flexDirection: 'row', justifyContent: jump.side < 0 ? 'flex-start' : 'flex-end', alignItems: 'center', paddingHorizontal: '10%' }]}>
    <View style={{ alignItems: 'center', gap: 2, backgroundColor: glass(), borderRadius: 18, paddingHorizontal: 22, paddingVertical: 14 }}>
      <Icon name={jump.side < 0 ? 'play-back' : 'play-forward'} size={26} color={CD.ink} />
      <Text style={[ds.score, { fontSize: 24, lineHeight: 28 }]}>{jump.side < 0 ? '−' : '+'}{jump.total} s</Text>
    </View></View>;
}
/** The phone pauses a player by itself when something else takes the sound (a call, the assistant, a video in another app), and so does a headset's
 *  button. The app has to know: else it looks like buffering without an end. After a short interruption it goes on by itself. */
export function useInterruptions(player, paused, stop, active, onChange, over) {
  useEffect(() => {
    if (!player || !active) return;
    let ticks = 0, byItself = false;
    const t = setInterval(() => {
      // (in the background the system pauses it and starts it again on the way back)
      let on; try { on = player.playing; if (player.status !== 'readyToPlay' || AppState.currentState !== 'active' || over?.()) { ticks = 0; return; } } catch { return; }
      if (byItself && !paused.current) byItself = false;
      if (byItself && !on && received()?.sound === 'back') { byItself = false; player.play(); return; }
      if (on !== paused.current || ++ticks < 3) { if (on !== paused.current) ticks = 0; return; }
      ticks = 0;
      byItself = !on;
      paused.current = !on; stop(!on);
      onChange?.(on, received()?.sound || undefined);
    }, 400);
    return () => clearInterval(t);
  }, [player, active]);
}
export function useJump() {
  const [jump, set] = useState(null);
  useEffect(() => { if (!jump) return; const timer = setTimeout(() => set(null), 750); return () => clearTimeout(timer); }, [jump]);
  return [jump, side => set(j => ({ side, total: (j?.side === side ? j.total : 0) + JUMP }))];
}
/** Shown for four and a half seconds after a touch, and for as long as `stay`. */
export function useControls(stay) {
  const [show, set] = useState(true), [touch, again] = useState(0);
  useEffect(() => {
    if (!show || stay) return;
    const timer = setTimeout(() => set(false), 4500);
    return () => clearTimeout(timer);
  }, [show, stay, touch]);
  return [show, set, () => again(n => n + 1)];
}

// Downloaded captions drawn over the video, following the player's clock.
export function Captions({ player, captions, delay, size, raised }) {
  const [line, setLine] = useState('');
  useEffect(() => {
    const show = time => setLine(subtitles.at(captions.cues, time, delay));
    try { show(player.currentTime); } catch {}
    const sub = player.addListener('timeUpdate', e => show(e.currentTime));
    return () => sub.remove();
  }, [player, captions, delay]);
  if (!line) return null;
  return <View pointerEvents="none" style={{ position: 'absolute', left: 24, right: 24, bottom: raised ? 150 : 26, alignItems: 'center' }}>
    <Text style={{ color: '#fff', fontSize: SIZES[size], lineHeight: SIZES[size] * 1.3, fontFamily: F.sb, textAlign: 'center',
      backgroundColor: '#000a', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, overflow: 'hidden' }}>{line}</Text>
  </View>;
}

