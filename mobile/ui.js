import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, Image, KeyboardAvoidingView, Modal, Platform, Pressable,
  ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { palette } from './palette';

/* "Night Game", the desktop app's design (public/style.css): a floodlit ground, jersey fields cut on a slant, white for what you press,
   coral only for what's live or in trouble. Corners are rounded, nothing is a pill, nothing is shouted in capitals, nothing has a shadow.
   C and s are refilled in place by applyTheme, and App remounts the screens so every view picks up the new values. */
export const C = palette();
// Archivo, the desktop's typeface; condensed it is the scoreboard face (channel numbers, scores, times, big titles). Each cut is a
// font of its own (app.json, assets/fonts), so styles name the cut instead of a fontWeight, which would embolden it a second time.
export const F = { r: 'Archivo-Regular', m: 'Archivo-Medium', sb: 'Archivo-SemiBold', b: 'Archivo-Bold', n: 'ArchivoNarrow-Bold', c: 'ArchivoCondensed-Bold' };
function styles(c) {
  return {
  flex: { flex: 1 }, root: { flex: 1, backgroundColor: c.bg },
  page: { ...StyleSheet.absoluteFillObject, backgroundColor: c.bg },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  wrap: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  spaced: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  box: { padding: 16, gap: 16, alignSelf: 'center', width: '100%', maxWidth: 820 },
  panel: { backgroundColor: c.s0, borderRadius: 18, padding: 16, gap: 14 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 26, lineHeight: 32, color: c.ink, fontFamily: F.b, letterSpacing: -0.4, flexShrink: 1 },
  big: { fontSize: 34, lineHeight: 37, color: c.ink, fontFamily: F.n, letterSpacing: -0.4, flexShrink: 1 },
  score: { fontSize: 30, lineHeight: 33, color: c.ink, fontFamily: F.c, fontVariant: ['tabular-nums'] },
  h: { color: c.ink, fontSize: 18, lineHeight: 24, fontFamily: F.b, flexShrink: 1 },
  name: { color: c.ink, fontSize: 15, lineHeight: 21, fontFamily: F.sb, flexShrink: 1 },
  text: { color: c.dim, fontSize: 14, lineHeight: 20, fontFamily: F.r },
  small: { color: c.quiet, fontSize: 13, lineHeight: 18, fontFamily: F.r },
  input: { color: c.ink, fontSize: 16, minHeight: 50, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: c.light ? c.s2 : c.bg, borderRadius: 12, fontFamily: F.r },
  item: { minHeight: 64, paddingVertical: 12, borderBottomWidth: 1, borderColor: c.line },
  button: { minHeight: 46, minWidth: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    borderRadius: 13, gap: 8, paddingHorizontal: 16, backgroundColor: c.s2 },
};
}
export const s = styles(C);
// The players are dark whatever the mode.
export const CD = palette();
export const ds = styles(CD);
function refill(target, next) {
  for (const k of Object.keys(next)) {
    for (const p of Object.keys(target[k])) delete target[k][p];
    Object.assign(target[k], next[k]);
  }
}
export function applyTheme(appearance, scheme) {
  Object.assign(C, palette(appearance, scheme));
  Object.assign(CD, palette({ ...appearance, mode: 'dark' }));
  refill(s, styles(C));
  refill(ds, styles(CD));
}
// (`dark` below: on the player, or on a field: the dark palette's colors in either mode)
export function Icon({ name, color = C.ink, size = 22 }) {
  return <Ionicons name={name} size={size} color={color} />;
}
export function Tap({ children, style, label, onPress, selected, disabled, role = 'button', ...props }) {
  return <Pressable accessibilityRole={role} accessibilityLabel={label}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [style, { opacity: disabled ? 0.45 : pressed ? 0.65 : 1 }]} {...props}>{children}</Pressable>;
}
/** primary: the one thing to press (white on dark, the field color in light mode). plain: an icon or words without a box. */
export function Button({ icon, text, label, primary, plain, dark, small, danger, color, style, selected, ...props }) {
  const c = dark ? CD : C;
  const ink = color || (primary ? c.priInk : danger ? c.bad : c.ink);
  return <Tap label={label || text} selected={selected} style={[s.button, { backgroundColor: primary ? c.pri : plain ? 'transparent' : c.s2 },
    small && { minHeight: 40, minWidth: 40, paddingHorizontal: 12, borderRadius: 11 }, !text && { paddingHorizontal: 0 }, style]} {...props}>
    {icon && <Icon name={icon} color={ink} size={small ? 19 : 22} />}
    {!!text && <Text style={[s.name, { color: ink, textAlign: 'center' }, small && { fontSize: 14 }]} numberOfLines={2}>{text}</Text>}
  </Tap>;
}
export function Header({ title, back, children, style }) {
  return <View style={[s.spaced, { paddingLeft: back ? 6 : 16, paddingRight: 10, minHeight: 60 }, style]}>
    {back && <Button plain icon="chevron-back" label="Back" onPress={back} />}
    <Text accessibilityRole="header" style={[s.title, s.flex, back && { fontSize: 20, lineHeight: 26 }]} numberOfLines={1}>{title}</Text>{children}
  </View>;
}
/** A line of tabs: the chosen one sits on the field color. It scrolls the chosen one into view. */
export function Choices({ items, value, choose, style }) {
  const at = useRef({}), view = useRef(null);
  const show = (key, animated) => { const x = at.current[key]; if (x !== undefined) view.current?.scrollTo?.({ x: Math.max(0, x - 60), animated }); };
  useEffect(() => { show(value, true); }, [value]);
  return <View style={style}><ScrollView ref={view} horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 4 }}>
    {items.map(([key, name]) => <Tap key={key} role="tab" selected={value === key} onPress={() => choose(key)}
      onLayout={e => { at.current[key] = e.nativeEvent.layout.x; if (key === value) show(key, false); }}
      style={{ minHeight: 44, justifyContent: 'center', borderRadius: 12, paddingHorizontal: 15, backgroundColor: value === key ? C.f2 : 'transparent' }}>
      <Text style={[s.name, { color: value === key ? C.onF : C.fg2 }]}>{name}</Text>
    </Tap>)}
  </ScrollView></View>;
}
/** A setting with a few values side by side: the chosen one is what's pressed (white). */
export function Segments({ items, value, choose, label }) {
  return <View accessibilityLabel={label} style={{ flexDirection: 'row', flexWrap: 'wrap', alignSelf: 'flex-start', maxWidth: '100%', borderRadius: 13, padding: 4, backgroundColor: C.light ? C.s2 : C.bg }}>
    {items.map(([key, name]) => <Tap key={key} role="radio" selected={value === key} label={label ? `${label}: ${name}` : name} onPress={() => choose(key)}
      style={{ minHeight: 40, justifyContent: 'center', borderRadius: 10, paddingHorizontal: 14, backgroundColor: value === key ? C.pri : 'transparent' }}>
      <Text style={[s.name, { fontSize: 14, color: value === key ? C.priInk : C.fg2 }]}>{name}</Text>
    </Tap>)}
  </View>;
}
export function Toggle({ label, value, change }) {
  return <Tap role="switch" label={label} selected={!!value} onPress={() => change(!value)} accessibilityState={{ checked: !!value }}
    style={{ width: 54, height: 32, borderRadius: 11, padding: 4, backgroundColor: value ? C.f3 : C.light ? C.s3 : C.bg, borderWidth: value ? 0 : 1, borderColor: C.line2, justifyContent: 'center' }}>
    <View style={{ width: 24, height: 24, borderRadius: 8, marginLeft: value ? 22 : -1, backgroundColor: value ? '#fff' : C.dim }} />
  </Tap>;
}
/** A name and what it does on the left, its control on the right (or below, where there is no room). */
export function Setting({ title, text, children, stack, last }) {
  return <View style={[stack ? { gap: 10 } : s.spaced, { paddingVertical: 14, borderBottomWidth: last ? 0 : 1, borderColor: C.line }]}>
    <View style={[!stack && s.flex, { gap: 2 }]}><Text style={s.name}>{title}</Text>{!!text && <Text style={s.small}>{text}</Text>}</View>
    {children}
  </View>;
}
export function Search({ value, change, submit, placeholder, style, autoFocus }) {
  return <View style={[s.row, { borderRadius: 13, backgroundColor: C.light ? C.s2 : C.s0, paddingLeft: 14, gap: 8, minHeight: 48 }, style]}>
    <Icon name="search" color={C.dim} size={19} />
    <TextInput accessibilityLabel={placeholder} style={[s.input, s.flex, { paddingHorizontal: 0, minHeight: 46, backgroundColor: 'transparent' }]}
      autoCorrect={false} autoFocus={autoFocus} returnKeyType="search" value={value} onChangeText={change} placeholder={placeholder}
      placeholderTextColor={C.dim} onSubmitEditing={() => submit?.(value.trim())} />
    {!!value && <Button plain label="Clear search" icon="close" onPress={() => { change(''); submit?.(''); }} />}
  </View>;
}
export function Art({ uri, poster, style, children }) {
  const [bad, setBad] = useState(false);
  const shape = poster ? { aspectRatio: 2 / 3 } : { width: 46, height: 46 };
  return <View style={[{ backgroundColor: C.s2, overflow: 'hidden', borderRadius: 12, justifyContent: 'center', alignItems: 'center' }, shape, style]}>
    {!bad && typeof uri === 'string' && uri.startsWith('https://') ?
      <Image style={{ width: '100%', height: '100%' }} source={{ uri }} resizeMode={poster ? 'cover' : 'contain'}
        onError={() => setBad(true)} /> : children || <Icon name={poster ? 'film-outline' : 'tv-outline'} color={C.dim} />}
  </View>;
}
export function Progress({ value, color = C.accent, track = C.track, style }) {
  return <View style={[{ height: 4, borderRadius: 2, backgroundColor: track, overflow: 'hidden' }, style]}>
    <View style={{ height: 4, borderRadius: 2, backgroundColor: color, width: Math.max(0, Math.min(100, value * 100)) + '%' }} /></View>;
}
/** Two colors meeting on a slant, like two jerseys: `left` covers the box up to `at` (a share of the width), with a white line where
 *  they meet if asked. (A big rectangle turned about its own edge: it fits any height, and Android can't skew a view.) */
export function Slant({ left, right, at = 0.5, line, tilt = 20, style, children }) {
  const edge = { position: 'absolute', top: -900, bottom: -900, width: 1600, right: `${(1 - at) * 100}%`, transformOrigin: '100% 50%', transform: [{ rotate: tilt + 'deg' }] };
  return <View style={[{ overflow: 'hidden', backgroundColor: right }, style]}>
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <View style={[edge, { backgroundColor: left }, line && { borderRightWidth: 3, borderColor: '#fff' }]} />
    </View>
    {children}
  </View>;
}
/** The small coral sign for something live. */
export function LiveChip({ text = 'Live', style }) {
  return <View style={[{ backgroundColor: C.live, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3, alignSelf: 'flex-start' }, style]}>
    <Text style={{ fontFamily: F.c, fontSize: 15, lineHeight: 19, color: C.liveInk }}>{text}</Text></View>;
}
/** A heading over a part of a page, with something to press at its end. */
export function Section({ title, more, go, children, style }) {
  return <View style={[{ gap: 10 }, style]}>
    <View style={[s.spaced, { minHeight: 32 }]}><Text accessibilityRole="header" style={s.h}>{title}</Text>
      {!!more && <Tap onPress={go} hitSlop={10} label={more}><Text style={[s.name, { color: C.accent, fontSize: 14 }]}>{more}</Text></Tap>}</View>
    {children}
  </View>;
}
export function Sheet({ title, close, children }) {
  return <Modal transparent animationType="slide" visible onRequestClose={close} statusBarTranslucent navigationBarTranslucent
    supportedOrientations={['portrait', 'landscape', 'landscape-left', 'landscape-right']}>
    <SafeAreaView edges={['top', 'left', 'right']} style={{ flex: 1, backgroundColor: '#0009', justifyContent: 'flex-end' }}>
      <Pressable accessibilityLabel="Dismiss" style={StyleSheet.absoluteFill} onPress={close} />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ maxHeight: '93%', width: '100%', alignSelf: 'center', maxWidth: 700, backgroundColor: C.light ? C.bg : C.s0, borderTopLeftRadius: 22, borderTopRightRadius: 22, overflow: 'hidden' }}>
        <SafeAreaView edges={['bottom']} style={{ flexShrink: 1 }}>
          <Header title={title} style={{ paddingLeft: 18 }}><Button plain label="Close" icon="close" onPress={close} /></Header>
          {children}
        </SafeAreaView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
}
export function Notice({ busy, title, text, retry, children, dark }) {
  const c = dark ? CD : C;
  return <View style={s.center}>
    {busy && <ActivityIndicator color={c.accent} size="large" />}
    {!!title && <Text style={[s.h, { textAlign: 'center', color: c.ink }]}>{title}</Text>}
    {!!text && <Text style={[s.text, { textAlign: 'center', maxWidth: 440, color: c.dim }]}>{text}</Text>}
    {retry && <Button dark={dark} icon="refresh" text="Try again" onPress={retry} />}{children}
  </View>;
}
export function useBack(callback) {
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', callback);
    return () => sub.remove();
  }, [callback]);
}
/** The time, renewed twice a minute. */
export function useMinute() {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => set(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
/** @param keep  the last answer stays on screen while the next one loads (a scoreboard brought up to date), as long as `keep` is the same */
export function useRequest(load, deps, enabled = true, timeout = 25000, keep = false) {
  const [state, set] = useState({ busy: true });
  const [count, reload] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    set(old => keep && old.data && old.of === keep ? { ...old, error: '' } : { busy: true });
    load(ctrl.signal).then(data => {
      if (!gone) set({ data, of: keep });
    }).catch(error => {
      if (!gone) set(old => keep && old.data && old.of === keep ? old : { error: ctrl.signal.aborted ? 'Request timed out.' : error.message });
    }).finally(() => clearTimeout(timer));
    return () => { gone = true; ctrl.abort(); clearTimeout(timer); };
  }, [...deps, enabled, count]);
  return { ...state, retry: () => reload(n => n + 1) };
}
export function clock(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
export function elapsed(time) {
  const t = Math.floor(time || 0);
  return [Math.floor(t / 3600) || null, Math.floor((t % 3600) / 60), t % 60].filter(v => v !== null)
    .map((v, i) => i ? String(v).padStart(2, '0') : String(v)).join(':');
}
