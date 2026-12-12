import React, { useEffect, useState } from 'react';
import { ActivityIndicator, BackHandler, Image, KeyboardAvoidingView, Modal, Platform, Pressable,
  ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';

// Colours come from the appearance settings (same presets as the desktop app).
// C and s are mutated in place by applyTheme, and App remounts the screens so
// every view picks up the new values.
export const PRESETS = {
  violet: { name: 'Violet', h: 229, sat: 28, ah: 252 },
  blue: { name: 'Blue', h: 222, sat: 26, ah: 216 },
  ocean: { name: 'Ocean', h: 196, sat: 28, ah: 194 },
  green: { name: 'Green', h: 150, sat: 20, ah: 148 },
  orange: { name: 'Orange', h: 24, sat: 22, ah: 24 },
  rose: { name: 'Rose', h: 336, sat: 22, ah: 338 },
  graphite: { name: 'Graphite', h: 230, sat: 4, ah: 222 },
};
export const HUES = [0, 20, 40, 60, 90, 130, 165, 190, 210, 235, 265, 290, 315, 340];
const hsl = (h, sat, l) => {
  sat /= 100; l /= 100;
  const k = n => (n + h / 30) % 12, a = sat * Math.min(l, 1 - l);
  const f = n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return '#' + [f(0), f(8), f(4)].map(v => v.toString(16).padStart(2, '0')).join('');
};
export function palette({ color = 'violet', hue = 200, tint = true, mode = 'dark', black = false } = {}, scheme = 'dark') {
  const p = color === 'custom' ? { h: hue, sat: tint ? 22 : 4, ah: hue } : PRESETS[color] || PRESETS.violet;
  const light = mode === 'light' || (mode === 'system' && scheme === 'light');
  const { h, sat, ah } = p;
  if (light) return { light: true, bg: hsl(h, sat, 96), panel: hsl(h, sat, 99), high: hsl(h, sat + 8, 90), line: hsl(h, sat, 84),
    ink: hsl(h, 30, 10), dim: hsl(h, 12, 36), accent: hsl(ah, 70, 42), action: hsl(ah, 66, 50), mint: hsl(162, 72, 30), warn: hsl(8, 72, 42) };
  return { light: false, bg: black ? '#000000' : hsl(h, sat, 7), panel: hsl(h, sat, black ? 8 : 13), high: hsl(h, sat - 3, black ? 14 : 20),
    line: hsl(h, sat - 6, black ? 17 : 22), ink: hsl(h, 60, 98), dim: hsl(h, 16, 74), accent: hsl(ah, 100, 84),
    action: hsl(ah, 66, 55), mint: hsl(162, 68, 65), warn: hsl(10, 100, 83) };
}
export const C = palette();
function styles(c) {
  return {
  flex: { flex: 1 }, root: { flex: 1, backgroundColor: c.bg },
  page: { ...StyleSheet.absoluteFillObject, backgroundColor: c.bg },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  spaced: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  box: { padding: 16, gap: 14, alignSelf: 'center', width: '100%', maxWidth: 760 },
  panel: { backgroundColor: c.panel, borderRadius: 18, padding: 16, gap: 12 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 20, gap: 12 },
  title: { fontSize: 25, color: c.ink, fontWeight: '800', letterSpacing: -0.5, flexShrink: 1 },
  h: { color: c.ink, fontSize: 18, fontWeight: '700', flexShrink: 1 },
  name: { color: c.ink, fontSize: 15, lineHeight: 21, fontWeight: '600', flexShrink: 1 },
  text: { color: c.dim, fontSize: 14, lineHeight: 21 },
  small: { color: c.dim, fontSize: 12, lineHeight: 17 },
  kicker: { color: c.mint, fontSize: 12, letterSpacing: 1.3, fontWeight: '700' },
  input: { color: c.ink, fontSize: 16, minHeight: 48, paddingHorizontal: 14, backgroundColor: c.high, borderRadius: 12 },
  item: { minHeight: 64, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  button: { minHeight: 46, minWidth: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    borderRadius: 14, gap: 7, paddingHorizontal: 12, backgroundColor: c.high },
};
}
export const s = styles(C);
// The player draws over video, so its controls always use the dark palette.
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
export function Icon({ name, color = C.ink, size = 22 }) {
  return <Ionicons name={name} size={size} color={color} />;
}
export function Tap({ children, style, label, onPress, selected, disabled, ...props }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [style, { opacity: disabled ? 0.48 : pressed ? 0.62 : 1 }]} {...props}>{children}</Pressable>;
}
export function Button({ icon, text, label, primary, plain, style, color = C.ink, ...props }) {
  return <Tap label={label || text} style={[s.button, primary && { backgroundColor: C.action },
    plain && { backgroundColor: 'transparent' }, style]} {...props}>
    {icon && <Icon name={icon} color={color} />}
    {!!text && <Text style={[s.name, { color, textAlign: 'center' }]}>{text}</Text>}
  </Tap>;
}
export function Header({ title, back, children }) {
  return <View style={[s.spaced, { paddingHorizontal: back ? 6 : 16, minHeight: 58 }]}>
    {back && <Button plain icon="chevron-back" label="Back" onPress={back} />}
    <Text style={[s.title, s.flex, back && { fontSize: 19 }]} numberOfLines={1}>{title}</Text>{children}
  </View>;
}
export function Choices({ items, value, choose }) {
  return <View><ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ gap: 7 }}>
    {items.map(([key, name]) => <Tap key={key} selected={value === key} onPress={() => choose(key)}
      style={{ minHeight: 44, justifyContent: 'center' }}>
      <Text style={{ borderRadius: 14, overflow: 'hidden', backgroundColor: value === key ? C.accent : C.panel,
        paddingVertical: 9, paddingHorizontal: 14, fontSize: 14, fontWeight: '700',
        color: value === key ? C.bg : C.dim }}>{name}</Text>
    </Tap>)}
  </ScrollView></View>;
}
export function Search({ value, change, submit, placeholder }) {
  return <View style={[s.row, { borderRadius: 14, backgroundColor: C.panel, paddingLeft: 14 }]}>
    <Icon name="search" color={C.dim} size={19} />
    <TextInput accessibilityLabel={placeholder} style={[s.input, s.flex, { paddingHorizontal: 0, backgroundColor: 'transparent' }]}
      autoCorrect={false} returnKeyType="search" value={value} onChangeText={change} placeholder={placeholder}
      placeholderTextColor={C.dim} onSubmitEditing={() => submit?.(value.trim())} />
    {!!value && <Button plain label="Clear search" icon="close-circle" onPress={() => { change(''); submit?.(''); }} />}
    {submit && <Button label="Search" icon="arrow-forward" primary onPress={() => submit(value.trim())} />}
  </View>;
}
export function Art({ uri, poster, style }) {
  const [bad, setBad] = useState(false);
  const shape = poster ? { aspectRatio: 2 / 3 } : { width: 44, height: 44 };
  return <View style={[{ backgroundColor: C.high, overflow: 'hidden', borderRadius: 10,
    justifyContent: 'center', alignItems: 'center' }, shape, style]}>
    {!bad && typeof uri === 'string' && uri.startsWith('https://') ?
      <Image style={{ width: '100%', height: '100%' }} source={{ uri }} resizeMode={poster ? 'cover' : 'contain'}
        onError={() => setBad(true)} /> : <Icon name={poster ? 'film-outline' : 'tv-outline'} color={C.dim} />}
  </View>;
}
export function Sheet({ title, close, children }) {
  return <Modal transparent animationType="slide" visible onRequestClose={close}
    supportedOrientations={['portrait', 'landscape', 'landscape-left', 'landscape-right']}>
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0009', justifyContent: 'flex-end' }}>
      <Pressable accessibilityLabel="Dismiss" style={StyleSheet.absoluteFill} onPress={close} />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ maxHeight: '93%', width: '100%', alignSelf: 'center', maxWidth: 700, backgroundColor: C.panel,
          borderTopLeftRadius: 22, borderTopRightRadius: 22 }}>
        <Header title={title}><Button plain label="Close" icon="close" onPress={close} /></Header>
        {children}
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
}
export function Notice({ busy, title, text, retry, children }) {
  return <View style={s.center}>
    {busy && <ActivityIndicator color={C.accent} size="large" />}
    {!!title && <Text style={[s.h, { textAlign: 'center' }]}>{title}</Text>}
    {!!text && <Text style={[s.text, { textAlign: 'center' }]}>{text}</Text>}
    {retry && <Button icon="refresh" text="Try again" onPress={retry} />}{children}
  </View>;
}
export function useBack(callback) {
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', callback);
    return () => sub.remove();
  }, [callback]);
}
export function useRequest(load, deps, enabled = true, timeout = 25000) {
  const [state, set] = useState({ busy: true });
  const [count, reload] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    set({ busy: true });
    load(ctrl.signal).then(data => {
      if (!gone) set({ data });
    }).catch(error => {
      if (!gone) set({ error: ctrl.signal.aborted ? 'Request timed out.' : error.message });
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
