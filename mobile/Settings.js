// Settings, a page per subject. A choice is kept the moment it's made; a login, once Save is pressed.
import React, { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, PanResponder, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { LANGS } from '../src/lib/language';
import { connections, isHttp, providerName, qualities, settings } from './catalog';
import { COLORS, DEFAULT, hsl, partnerOf, secondMode, swatch } from './palette';
import { Pick } from './player-parts';
import { LEAGUES } from './sportsdata';
import * as diag from './diag';
import { Computers, Update } from './Connect';
import { useComputers } from './sync';
import { Button, C, CD, Choices, F, Section, Segments, Setting, Sheet, Slant, Tap, Toggle, s } from './ui';

function Field({ label, value, change, secret, url, placeholder, max }) {
  return <View style={{ gap: 6 }}>
    <Text style={s.name}>{label}</Text>
    <TextInput style={[s.input, { backgroundColor: C.light ? C.s2 : C.bg }]} accessibilityLabel={label} autoCapitalize="none" autoCorrect={false} maxLength={max}
      keyboardType={url ? 'url' : 'default'} value={value} onChangeText={change} secureTextEntry={secret}
      placeholder={placeholder ?? (url ? 'https://example.com:8443' : '')} placeholderTextColor={C.dim} />
  </View>;
}
// Saved as soon as they change. Logins and keys wait for Save.
const AUTO = new Set(['autoSource', 'failover', 'buffer', 'multi', 'autoplay', 'quality', 'light', 'hdr', 'animeAudio', 'rotate', 'pip', 'nativeLanguage', 'sports']);
const PAGES = [['live', 'Live TV'], ['sports', 'Sports'], ['demand', 'Movies & shows'], ['look', 'Appearance'], ['phone', 'This phone']];

/** A provider on its two colors: its name, and its connections in use right now, as it counts them. */
function ProviderCard({ cfg, slot, edit, open }) {
  const account = slot ? cfg.backup : cfg, [state, set] = useState(null), [asked, ask] = useState(0);
  useEffect(() => {
    let gone = false;
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 10000);
    set(null);
    connections(account, ctrl.signal).then(v => { if (!gone) set(v || { error: 'It gave no account details.' }); }, e => { if (!gone) set({ error: ctrl.signal.aborted ? 'It isn’t answering.' : e.message }); }).finally(() => clearTimeout(timer));
    return () => { gone = true; ctrl.abort(); clearTimeout(timer); };
  }, [account.base, account.user, account.pass, asked]);
  const max = state?.max || 0, line = !state ? 'Asking…' : state.error ? 'No answer' : `${state.active}${max ? ` of ${max}` : ''}`;
  return <Slant left={slot ? CD.navy : CD.f2} right={slot ? CD.f1 : CD.navy} at={0.62} style={{ borderRadius: 18, padding: 18, gap: 4 }}>
    <View style={s.spaced}><Text style={[s.h, s.flex, { color: '#fff' }]} numberOfLines={1}>{providerName(cfg, slot)}</Text>
      <Button small dark text={open ? 'Close' : 'Edit login'} onPress={edit} /></View>
    <Text style={{ fontFamily: F.c, fontSize: 34, lineHeight: 38, color: '#fff' }}>{line}</Text>
    <View style={s.spaced}><Text style={[s.text, s.flex, { color: '#fff' }]}>{state?.error || (!state ? 'How many of its connections are in use' : `connection${max === 1 ? '' : 's'} in use right now`)}</Text>
      <Button small dark icon="refresh" label={`Ask ${providerName(cfg, slot)} again`} onPress={() => ask(n => n + 1)} /></View>
  </Slant>;
}
function Login({ draft, slot, update, remove }) {
  const field = key => ({ value: draft[key], change: value => update({ ...draft, [key]: value }) });
  return <View style={s.panel}>
    <Text style={s.h}>{slot ? 'Your second provider' : 'Your Live TV provider'}</Text>
    <Text style={s.text}>The Xtream Codes login it gave you. The address exactly as it was sent; without a prefix, HTTPS is used.</Text>
    <Field label="Server address and port" url value={draft.base} change={base => update({ ...draft, base, allowHttp: false })} />
    {isHttp(draft.base) && <Setting last title="Allow HTTP" text="It sends your username and password unencrypted. Use HTTPS if your provider offers it.">
      <Toggle label="Allow HTTP for this provider" value={draft.allowHttp} change={allowHttp => update({ ...draft, allowHttp })} /></Setting>}
    <Field label="Username" {...field('user')} />
    <Field label="Password" secret {...field('pass')} />
    <Field label="Name (optional)" max={24} placeholder={`Provider ${slot + 1}`} {...field('name')} />
    {remove && <Button text={slot ? 'Remove this provider' : 'Remove this login'} danger onPress={remove} />}
  </View>;
}

/** Any color: a bar with all of them, and a handle. The look changes when it's let go. */
function Hue({ value, label, done }) {
  const [at, move] = useState(value), [w, size] = useState(0), live = useRef({});
  Object.assign(live.current, { w, at, done });
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true, onMoveShouldSetPanResponder: () => true, onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: e => { live.current.x0 = e.nativeEvent.locationX; to(live.current.x0); },
    onPanResponderMove: (e, g) => to(live.current.x0 + g.dx),
    onPanResponderRelease: () => live.current.done(live.current.at),
  })).current;
  function to(x) { const v = Math.round(Math.min(1, Math.max(0, x / (live.current.w || 1))) * 359); live.current.at = v; move(v); }
  return <View {...pan.panHandlers} accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityValue={{ min: 0, max: 359, now: at }}
    accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]} onAccessibilityAction={e => done((at + (e.nativeEvent.actionName === 'increment' ? 10 : 350)) % 360)}
    onLayout={e => size(e.nativeEvent.layout.width)} style={{ height: 48, justifyContent: 'center' }}>
    <View pointerEvents="none" style={{ flexDirection: 'row', height: 26, borderRadius: 13, overflow: 'hidden' }}>{Array.from({ length: 60 }, (_, i) => <View key={i} style={{ flex: 1, backgroundColor: hsl(i * 6, 75, 52) }} />)}</View>
    <View pointerEvents="none" style={{ position: 'absolute', left: Math.max(0, Math.min(w - 34, at / 359 * w - 17)), width: 34, height: 34, borderRadius: 12, backgroundColor: hsl(at, 75, 52), borderWidth: 3, borderColor: C.ink }} />
  </View>;
}
const SECOND = [['auto', 'Automatic'], ['opposite', 'Opposite'], ['grey', 'Gray'], ['own', 'My own']];
const SAY = { auto: 'StreamSnap picks one that goes with your color.', opposite: 'The color straight across the wheel from yours.', grey: 'No second color: neutral gray behind everything.', own: 'Any color you like.' };
function Appearance({ look, later }) {
  const a = { ...DEFAULT, ...look.value }, mode = secondMode(a);
  const chip = (id, name, two) => <Tap key={id} label={name} selected={a.color === id} onPress={() => look.set({ color: id })}
    style={{ width: 98, borderRadius: 14, padding: 5, gap: 5, borderWidth: 2, borderColor: a.color === id ? C.ink : 'transparent' }}>
    <Slant left={two[0]} right={two[1]} style={{ height: 46, borderRadius: 10 }} /><Text style={[s.small, { color: C.ink, textAlign: 'center' }]}>{name}</Text></Tap>;
  const rows = [s.panel, { paddingVertical: 4, gap: 0 }];
  return <>
    <View style={rows}>
      <Setting title="Mode" stack last><Segments label="Mode" value={a.mode} choose={v => look.set({ mode: v })} items={[['dark', 'Dark'], ['light', 'Light'], ['system', 'Like the phone']]} /></Setting>
      <Setting title="Color" stack last><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginLeft: -7 }}>
        {Object.entries(COLORS).map(([id, c]) => chip(id, c.name, swatch({ color: id })))}{chip('custom', 'Custom', swatch({ ...a, color: 'custom' }))}</View></Setting>
      {a.mode !== 'light' && <Setting title="True black background" text="Dark mode only. Saves power on OLED screens." last>
        <Toggle label="True black background" value={!!a.black} change={black => look.set({ black })} /></Setting>}
    </View>
    {a.color === 'custom' && <View style={rows}>
      <Setting title="Main color" text="The active tab, buttons and highlights." stack last><Hue label="Main color" value={a.hue} done={hue => look.set({ hue })} /></Setting>
      <Setting title="Second color" text={`The background and panels. ${SAY[mode]}`} stack last>
        <Segments label="Second color" value={mode} items={SECOND} choose={second => look.set(second === 'own' && mode !== 'own' ? { second, hue2: partnerOf(a.hue) } : { second })} />
        {mode === 'own' && <Hue label="Second color" value={a.hue2} done={hue2 => look.set({ hue2 })} />}</Setting>
    </View>}
    {later && <Text style={[s.text, { color: C.warn }]}>The new look appears when the download is done.</Text>}
  </>;
}

// (a new look draws every screen anew: this is what Settings comes back to)
const kept = { page: '', y: 0, draft: null };
/** Settings opens on this page next. */
export const showPage = page => { Object.assign(kept, { page, y: 0 }); };
export default function Settings({ cfg, save, data, edit, look, downloads, page: first }) {
  const [draft, set] = useState(kept.draft || cfg);
  const [page, turn] = useState(first || kept.page || 'live');
  const [login, openLogin] = useState(cfg.base ? null : 0);
  const [report, showReport] = useState(false), [language, showLanguage] = useState(false);
  const [saving, busy] = useState(false), [sharing, setSharing] = useState(false), [, refresh] = useState(0);
  const start = useRef(kept.y).current;
  useEffect(() => { kept.draft = null; kept.y = 0; }, []);
  const { computers } = useComputers();
  const at = useRef(0), restyle = look && { value: look.value, set: next => { Object.assign(kept, { page, y: at.current, draft: dirty ? draft : null }); look.set(next); } };
  const recent = report ? diag.events().filter(e => /^(live|vod)\.(fail|playing|why|wait|outage|outage\.end|failover|problem)$/.test(e.type)).slice(-40).reverse() : [];
  const findings = report ? diag.summary() : [];
  // What the report says about the setup: how, not where or who (no addresses, no logins).
  const setup = () => ({ buffer: cfg.buffer, failover: !!cfg.failover, providers: cfg.backup?.base ? 2 : 1, https: /^https:/i.test(cfg.base || ''), pip: !!cfg.pip, sports: cfg.sports.length });
  async function shareReport() {
    setSharing(true);
    try { await diag.share(setup()); } catch { Alert.alert('Cannot share on this device'); } finally { setSharing(false); }
  }
  // Quick successive changes build on each other, not on the last stored copy.
  const stored = useRef(cfg), pending = useRef(0);
  useEffect(() => { if (!pending.current) stored.current = cfg; }, [cfg]);
  function change(name, v) {
    set(d => ({ ...d, [name]: v }));
    if (!AUTO.has(name)) return;
    stored.current = settings({ ...stored.current, [name]: v });
    pending.current++;
    save(stored.current, true).catch(() => {}).finally(() => { pending.current--; });
  }
  const LOGINS = ['base', 'user', 'pass', 'allowHttp', 'name', 'realDebridKey', 'torrentioUrl', 'tmdbKey'];
  const dirty = LOGINS.some(k => draft[k] !== cfg[k]) || ['base', 'user', 'pass', 'allowHttp', 'name'].some(k => draft.backup[k] !== cfg.backup[k]);
  const toggle = (key, title, text, last) => <Setting title={title} text={text} last={last}><Toggle label={title} value={draft[key]} change={v => change(key, v)} /></Setting>;
  const options = (key, items, label) => <Segments label={label} value={draft[key]} items={items} choose={v => change(key, v)} />;
  async function submit(value = draft) {
    let next;
    try { next = settings(value); } catch (e) { return Alert.alert('Check your settings', e.message); }
    busy(true);
    try { const moved = next.base && (next.base !== cfg.base || next.user !== cfg.user) && !cfg.base; await save(next, !moved); set(next); openLogin(null); }
    catch { Alert.alert('Could not save', 'Check that secure storage is available.'); }
    finally { busy(false); }
  }
  function remove(slot) {
    const name = providerName(cfg, slot), none = settings({}).backup;
    // (without the first, the second moves up)
    Alert.alert(`Remove ${name}?`, slot || cfg.backup.base ? 'Its channels leave the lists.' : 'Live TV turns off until you add one.', [{ text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => submit(slot ? { ...draft, backup: none } : { ...draft, ...(cfg.backup.base ? cfg.backup : none), backup: none }) }]);
  }
  const two = !!cfg.backup.base, rows = [s.panel, { paddingVertical: 4, gap: 0 }];
  return <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <Choices style={{ paddingHorizontal: 12, paddingBottom: 8 }} value={page} choose={turn} items={look ? PAGES : PAGES.filter(p => p[0] !== 'look')} />
    <ScrollView key={page} keyboardShouldPersistTaps="handled" contentContainerStyle={[s.box, { paddingTop: 6 }]} contentOffset={{ x: 0, y: start }} scrollEventThrottle={100} onScroll={e => { at.current = e.nativeEvent.contentOffset.y; }}>
      {page === 'live' && <>
        {!!cfg.base && <ProviderCard cfg={cfg} slot={0} open={login === 0} edit={() => openLogin(login === 0 ? null : 0)} />}
        {login === 0 && <Login slot={0} draft={draft} update={set} remove={cfg.base && (() => remove(0))} />}
        {two && <ProviderCard cfg={cfg} slot={1} open={login === 1} edit={() => openLogin(login === 1 ? null : 1)} />}
        {login === 1 && <Login slot={1} draft={draft.backup} update={v => change('backup', v)} remove={two && (() => remove(1))} />}
        {!!cfg.base && !two && login !== 1 && <Button text="Add a second provider" icon="add" onPress={() => openLogin(1)} />}
        {two && <Text style={s.text}>Each channel starts on whichever provider has been sending it best, by picture and by how rarely it stops. Neither one is the main one.</Text>}
        <View style={rows}>
          {toggle('failover', 'Move to another copy when a stream dies', 'Also when your connection is too slow for the one that plays. A short hiccup is ridden out. It stays on the same channel or game, and says so.')}
          {toggle('light', '720p on mobile data', 'Away from Wi-Fi, a channel starts on its 720p copy where a provider has one, and movies and shows do the same. You can still pick another copy yourself.')}
          <Setting title="Distance from live" text={{ stable: 'About 55 seconds behind live: rides out most gaps at the provider and Wi-Fi that drops out.', balanced: 'About 45 seconds behind live.', quick: 'About 30 seconds behind live, with the least in hand.' }[draft.buffer]} stack last>
            {options('buffer', [['stable', 'Extra stable'], ['balanced', 'Balanced'], ['quick', 'Close']], 'Distance from live')}</Setting>
        </View>
      </>}
      {page === 'sports' && <><Text style={s.text}>The leagues you follow: their games, teams and box scores, and tonight’s game on Home.</Text>
        <View style={rows}><View>{LEAGUES.map((l, i) => <Setting key={l.key} title={l.label} last={i === LEAGUES.length - 1}><Toggle label={l.label} value={draft.sports.includes(l.key)}
          change={on => change('sports', on ? [...draft.sports, l.key] : draft.sports.filter(k => k !== l.key))} /></Setting>)}</View></View></>}
      {page === 'demand' && <>
        <View style={s.panel}><Text style={s.h}>Sources</Text>
          <Text style={s.text}>Browsing needs no key. Looking for sources sends your Real-Debrid key, or your Torrentio setup, to Torrentio.</Text>
          <Field label="Real-Debrid API key" secret value={draft.realDebridKey} change={v => change('realDebridKey', v)} />
          <Field label="Torrentio link (optional)" secret url value={draft.torrentioUrl} change={v => change('torrentioUrl', v)} placeholder="https://torrentio.strem.fun/…/manifest.json" />
          <Text style={s.small}>From Torrentio’s own Configure page, for your choice of sources, order and debrid service. The key above is added if it has none.</Text>
          <Field label="TMDB API key (optional)" secret value={draft.tmdbKey} change={v => change('tmdbKey', v)} />
          <Text style={s.small}>Free. Adds photos of the cast, everything a person has made, and the other films in a series.</Text></View>
        <View style={rows}><View>
          <Setting title="Language"><Button small icon="language" text={LANGS[draft.nativeLanguage].name} onPress={() => showLanguage(true)} /></Setting>
          {toggle('multi', 'Include multi-audio releases')}
          {toggle('autoSource', 'Pick the best source for me', 'Play starts the best match, or the release you were watching. The list button, or a long press on an episode, lets you choose.')}
          {toggle('autoplay', 'Play the next episode by itself')}
          <Setting title="Highest resolution" stack>{options('quality', qualities.map(v => [v, v]), 'Highest resolution')}</Setting>
          {toggle('light', '720p on mobile data', 'Away from Wi-Fi, Play picks a 720p source, or the smallest there is. Live TV does the same. You can still choose a source yourself.')}
          <Setting title="HDR" stack>{options('hdr', [['avoid', 'Prefer SDR'], ['allow', 'Allow'], ['only', 'HDR only']], 'HDR')}</Setting>
          <Setting title="Anime" stack last>{options('animeAudio', [['sub', 'Subbed'], ['dub', 'Dubbed']], 'Anime')}</Setting></View></View>
      </>}
      {page === 'look' && restyle && <Appearance look={restyle} later={!!downloads?.job} />}
      {page === 'phone' && <>
        <Computers /><Update />
        <View style={[rows, { paddingBottom: 14, gap: 4 }]}><View>
          {toggle('rotate', 'Turn movies and shows to landscape')}
          {toggle('pip', 'Picture in picture', 'Keeps playing in a small window when you leave the app.', true)}</View>
          <Text style={s.small}>In the player: tap twice on a side to skip 10 seconds, drag across the picture to look for a place, pinch to fill the screen. On live TV, swipe up or down to change the channel.</Text></View>
        <View style={s.panel}>
          <Section title="When something goes wrong"><Text style={s.text}>The app keeps notes on what Live TV and the player did, on this phone only. Share them to see what went wrong.</Text>
            <Button text="Playback diagnostics" icon="pulse-outline" onPress={() => showReport(true)} /></Section>
        </View>
        <Button text="Clear viewing history" icon="trash-outline" danger disabled={!data.recent.length && !data.history.length}
          onPress={() => Alert.alert('Clear your history?', `Removes recent channels, watched marks and your place in everything${computers.length ? `, on ${computers.map(c => c.name).join(' and ')} too` : ''}.`,
            [{ text: 'Cancel', style: 'cancel' }, { text: 'Clear', style: 'destructive', onPress: () => edit(d => ({ ...d, history: [], recent: [] })) }])} />
        <Text style={s.small}>Your logins are kept in this phone’s secure storage.</Text>
      </>}
    </ScrollView>
    {dirty && <View style={{ paddingHorizontal: 16, paddingVertical: 10 }}>
      <Button primary disabled={saving} text={saving ? 'Saving…' : 'Save'} onPress={() => submit()} /></View>}
    {report && <Sheet title="Playback diagnostics" close={() => showReport(false)}>
      <ScrollView contentContainerStyle={[s.box, { paddingTop: 0 }]}>
        <Text style={s.text}>The last {diag.events().length} things Live TV and the player did. The report has no addresses, logins or passwords.</Text>
        <Button primary icon="share-outline" text={sharing ? 'Preparing…' : 'Share the report'} disabled={sharing} onPress={shareReport} />
        <Section title="Findings">
          {!findings.length && <Text style={s.text}>Nothing yet: open a few channels first.</Text>}
          {findings.map((f, i) => <Text key={i} selectable style={s.text}>{f}</Text>)}</Section>
        {!!recent.length && <Section title="Lately">{recent.map((e, i) => <Text key={i} selectable style={s.small}>{new Date(e.t).toLocaleTimeString()}  {e.type.replace(/^\w+\./, '')}  {[
          e.ch || e.from, e.to && 'to ' + e.to, e.fmt, e.ms != null && e.ms + ' ms', e.kind, e.status, e.reason, e.why, e.error, e.text, e.max ? `${e.active} of ${e.max} connections` : null].filter(Boolean).join(', ')}</Text>)}</Section>}
        <Button icon="trash-outline" text="Clear the log" danger disabled={!diag.events().length}
          onPress={() => Alert.alert('Clear the diagnostics log?', 'Starts it afresh.', [{ text: 'Cancel', style: 'cancel' },
            { text: 'Clear', style: 'destructive', onPress: () => { diag.clear(); refresh(n => n + 1); } }])} />
      </ScrollView>
    </Sheet>}
    {language && <Sheet title="Language" close={() => showLanguage(false)}>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 4, paddingBottom: 16 }}>
        {Object.entries(LANGS).map(([key, l]) => <Pick key={key} title={l.name} on={key === draft.nativeLanguage} onPress={() => { change('nativeLanguage', key); showLanguage(false); }} />)}
      </ScrollView>
    </Sheet>}
  </KeyboardAvoidingView>;
}
