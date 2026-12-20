import React, { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import { LANGS } from '../src/lib/language';
import { settings, qualities, isHttp } from './catalog';
import { s, C, Button, Choices, HUES, PRESETS, Sheet, Tap, Icon, palette } from './ui';
import * as diag from './diag';

function Field({ label, value, change, secret, url, placeholder }) {
  return <View style={{ gap: 5 }}>
    <Text style={s.text}>{label}</Text>
    <TextInput style={s.input} accessibilityLabel={label} autoCapitalize="none" autoCorrect={false}
      keyboardType={url ? 'url' : 'default'} value={value} onChangeText={change} secureTextEntry={secret}
      placeholder={placeholder ?? (url ? 'https://example.com:8443' : '')} placeholderTextColor={C.dim} />
  </View>;
}
function Provider({ draft, update }) {
  const field = key => ({ value: draft[key], change: value => update({ ...draft, [key]: value }) });
  return <>
    <Field label="Server address and optional port" url value={draft.base}
      change={base => update({ ...draft, base, allowHttp: false })} />
    {isHttp(draft.base) && <View style={{ gap: 4 }}>
      <View style={s.spaced}>
        <Text style={s.name}>Allow HTTP</Text>
        <Switch accessibilityLabel="Allow HTTP for this provider" value={draft.allowHttp}
          onValueChange={allowHttp => update({ ...draft, allowHttp })} trackColor={{ true: C.action }} />
      </View>
      <Text style={[s.text, { color: C.warn }]}>HTTP sends your username and password unencrypted. Use HTTPS if your provider offers it.</Text>
    </View>}
    <Field label="Username" {...field('user')} />
    <Field label="Password" secret {...field('pass')} />
  </>;
}
// Saved as soon as they change. Logins and keys wait for Save settings.
const AUTO = new Set(['autoSource', 'failover', 'buffer', 'multi', 'autoplay', 'quality', 'hdr', 'animeAudio', 'rotate', 'pip', 'nativeLanguage']);
const VERSION = require('./app.json').expo.version;

function Appearance({ look, later }) {
  const a = { color: 'violet', mode: 'dark', black: false, hue: 200, tint: true, ...look.value };
  const dot = (key, colour, label, selected, onPress) => <Tap key={key} label={label} selected={selected} onPress={onPress}
    style={{ alignItems: 'center', gap: 4, width: 64 }}>
    <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: colour, borderWidth: selected ? 3 : 0, borderColor: C.ink }} />
    <Text style={s.small} numberOfLines={1}>{label}</Text>
  </Tap>;
  return <View style={s.panel}>
    <View style={s.row}><Icon name="color-palette-outline" color={C.mint} /><Text style={s.h}>Appearance</Text></View>
    <Choices value={a.mode} choose={mode => look.set({ mode })} items={[['dark', 'Dark'], ['light', 'Light'], ['system', 'System']]} />
    <Text style={s.name}>Colour</Text>
    <View style={[s.row, { flexWrap: 'wrap', gap: 8 }]}>
      {Object.entries(PRESETS).map(([id, p]) => dot(id, palette({ color: id }).action, p.name, a.color === id, () => look.set({ color: id })))}
      {dot('custom', palette({ color: 'custom', hue: a.hue }).action, 'Custom', a.color === 'custom', () => look.set({ color: 'custom' }))}
    </View>
    {a.color === 'custom' && <>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {HUES.map(h => <Tap key={h} label={'Hue ' + h} selected={a.hue === h} onPress={() => look.set({ hue: h })}>
          <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: palette({ color: 'custom', hue: h }).action,
            borderWidth: a.hue === h ? 3 : 0, borderColor: C.ink }} />
        </Tap>)}
      </ScrollView>
      <View style={s.spaced}><Text style={s.name}>Tint the background too</Text>
        <Switch accessibilityLabel="Tint the background too" value={a.tint !== false} onValueChange={tint => look.set({ tint })}
          trackColor={{ true: C.action }} /></View>
    </>}
    {a.mode !== 'light' && <View style={s.spaced}>
      <View style={s.flex}><Text style={s.name}>True black background</Text>
        <Text style={s.small}>Saves power on OLED screens.</Text></View>
      <Switch accessibilityLabel="True black background" value={!!a.black} onValueChange={black => look.set({ black })}
        trackColor={{ true: C.action }} />
    </View>}
    {later && <Text style={[s.small, { color: C.warn }]}>The new look appears when the download finishes.</Text>}
  </View>;
}

export default function Settings({ cfg, save, data, edit, diagnostics, look, downloads }) {
  const [draft, set] = useState(cfg);
  const [more, expand] = useState(!!cfg.backup.base);
  const [report, showReport] = useState(false);
  const [language, showLanguage] = useState(false);
  const [saving, busy] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [, refresh] = useState(0);
  const recent = report ? diag.events().filter(e => /^(live|vod)\.(fail|playing|probe|problem|cooldown)$/.test(e.type)).slice(-40).reverse() : [];
  const findings = report ? diag.summary() : [];
  // What the report says about the setup: how, not where or who (no addresses, no logins).
  const setup = () => ({ buffer: cfg.buffer, failover: !!cfg.failover, providers: cfg.backup?.base ? 2 : 1, https: /^https:/i.test(cfg.base || ''),
    pip: !!cfg.pip, interruptions: diagnostics.stalls, switches: diagnostics.switches });
  async function shareReport() {
    setSharing(true);
    try { await diag.share(setup()); } catch { Alert.alert('Cannot share on this device'); } finally { setSharing(false); }
  }
  // Quick successive changes build on each other, not on the last stored copy.
  const stored = useRef(cfg);
  const pending = useRef(0);
  useEffect(() => { if (!pending.current) stored.current = cfg; }, [cfg]);
  function change(name, v) {
    set(d => ({ ...d, [name]: v }));
    if (!AUTO.has(name)) return;
    stored.current = settings({ ...stored.current, [name]: v });
    pending.current++;
    save(stored.current, true).catch(() => {}).finally(() => { pending.current--; });
  }
  const toggle = (key, name) => <View style={s.spaced}>
    <Text style={s.name}>{name}</Text>
    <Switch accessibilityLabel={name} value={draft[key]} onValueChange={v => change(key, v)}
      trackColor={{ true: C.action }} />
  </View>;
  const options = (key, items) => <Choices value={draft[key]} items={items} choose={v => change(key, v)} />;
  async function submit() {
    let next;
    try { next = settings(draft); } catch (e) { return Alert.alert('Check settings', e.message); }
    busy(true);
    try { await save(next); }
    catch { Alert.alert('Could not save', 'Check that secure storage is available.'); }
    finally { busy(false); }
  }
  return <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.box}>
      {look && <Appearance look={look} later={!!downloads?.job} />}
      <View style={s.panel}>
        <View style={s.row}><Icon name="tv-outline" color={C.mint} /><Text style={s.h}>Live TV</Text></View>
        <Text style={s.text}>Enter the address exactly as your Xtream provider supplied it. Without a prefix, the app uses HTTPS.</Text>
        <Provider draft={draft} update={set} />
        {more ? <>
          <Text style={s.h}>Second provider</Text>
          <Provider draft={draft.backup} update={v => change('backup', v)} />
          {toggle('failover', 'Switch feeds after repeated stalls')}
          <Button text="Remove second provider" onPress={() => { change('backup', settings({}).backup); expand(false); }} />
        </> : <Button text="Add second provider" icon="add" onPress={() => expand(true)} />}
        <Text style={s.name}>Live buffer</Text>
        {options('buffer', [['stable', 'Stable'], ['balanced', 'Balanced'], ['quick', 'Low delay']])}
        <Text style={s.small}>Aim for up to {{ stable: 30, balanced: 20, quick: 10 }[draft.buffer]} seconds ahead when the feed allows it.</Text>
      </View>
      <View style={s.panel}>
        <View style={s.row}><Icon name="film-outline" color={C.mint} /><Text style={s.h}>On demand</Text></View>
        <Text style={s.text}>Browse without a key. Requesting sources sends your Real-Debrid key (or your Torrentio config) to Torrentio.</Text>
        <Field label="Real-Debrid API key" secret value={draft.realDebridKey} change={v => change('realDebridKey', v)} />
        <Field label="Torrentio config URL (optional)" secret url value={draft.torrentioUrl} change={v => change('torrentioUrl', v)}
          placeholder="https://torrentio.strem.fun/…/manifest.json" />
        <Text style={s.small}>Paste the link from Torrentio's Configure page to use your own providers, sorting and debrid service. The Real-Debrid key above is added if the config has none. Leave blank for the defaults.</Text>
        <Field label="TMDB API key (optional)" secret value={draft.tmdbKey} change={v => change('tmdbKey', v)} />
        <Text style={s.small}>With a free TMDB key: cast photos, everything a person has made, and other films in a franchise.</Text>
        <Button icon="language" text={LANGS[draft.nativeLanguage].name} onPress={() => showLanguage(true)} />
        {toggle('multi', 'Include multi-audio releases')}
        {toggle('autoSource', 'Pick the best source automatically')}
        <Text style={s.small}>Play starts the best match for your settings (or the release you were watching). Use the list button, or long-press an episode, to choose yourself.</Text>
        {toggle('autoplay', 'Autoplay next episode')}
        <Text style={s.name}>Maximum resolution</Text>
        {options('quality', qualities.map(v => [v, v]))}
        <Text style={s.name}>HDR</Text>
        {options('hdr', [['avoid', 'Prefer SDR'], ['allow', 'Allow'], ['only', 'HDR only']])}
        <Text style={s.name}>Anime preference</Text>
        {options('animeAudio', [['sub', 'Subbed'], ['dub', 'Dubbed']])}
      </View>
      <View style={s.panel}>
        <View style={s.row}><Icon name="play-circle-outline" color={C.mint} /><Text style={s.h}>Player</Text></View>
        {toggle('rotate', 'Turn movies and shows to landscape')}
        {toggle('pip', 'Picture-in-picture when leaving the app')}
        <Text style={s.small}>Double-tap either side to skip 10 seconds, drag across the picture to scrub, and pinch to fill the screen. On live TV, swipe up or down to change channel.</Text>
      </View>
      <View style={s.panel}>
        <Text style={s.h}>This device</Text>
        <Text style={s.text}>Live TV this session · {diagnostics.stalls} interruptions · {diagnostics.switches} automatic feed switches</Text>
        <Button text="Playback diagnostics" icon="pulse-outline" onPress={() => showReport(true)} />
        <Button text="Clear viewing history" icon="trash-outline" color={C.warn}
          disabled={!data.recent.length && !data.history.length}
          onPress={() => Alert.alert('Clear history?', 'Removes recent channels, watched marks and resume positions.',
            [{ text: 'Cancel' }, { text: 'Clear', style: 'destructive', onPress: () => edit(d => ({ ...d, history: [], recent: [] })) }])} />
        <Text style={s.small}>StreamSnap {VERSION} · Credentials stay in secure device storage.</Text>
      </View>
    </ScrollView>
    <View style={{ paddingHorizontal: 16, paddingVertical: 6 }}>
      <Button primary icon="checkmark" disabled={saving} text={saving ? 'Saving…' : 'Save settings'} onPress={submit} />
    </View>
    {report && <Sheet title="Playback diagnostics" close={() => showReport(false)}>
      <ScrollView contentContainerStyle={s.box}>
        <Text style={s.text}>What Live TV and the player did, kept on this phone (the last {diag.events().length} events). The report has no addresses,
          logins or passwords: share it to see what goes wrong.</Text>
        <Button primary icon="share-outline" text={sharing ? 'Preparing…' : 'Share report'} disabled={sharing} onPress={shareReport} />
        <Button icon="trash-outline" text="Clear the log" color={C.warn} disabled={!diag.events().length}
          onPress={() => Alert.alert('Clear the diagnostics log?', 'Starts it afresh.', [{ text: 'Cancel' },
            { text: 'Clear', style: 'destructive', onPress: () => { diag.clear(); refresh(n => n + 1); } }])} />
        <Text style={s.kicker}>FINDINGS</Text>
        {!findings.length && <Text style={s.text}>Nothing yet: open a few channels first.</Text>}
        {findings.map((f, i) => <Text key={i} selectable style={s.text}>• {f}</Text>)}
        <Text style={s.kicker}>RECENT</Text>
        {recent.map((e, i) => <Text key={i} selectable style={s.small}>{new Date(e.t).toLocaleTimeString()}  {e.type.replace(/^\w+\./, '')}  {[
          e.ch, e.fmt, e.ms != null && e.ms + ' ms', e.kind, e.status, e.reason, e.error, e.text, e.max ? `${e.active}/${e.max} conn` : null,
          e.segment && (e.segment.ok ? `segment ${e.segment.kbps} kbit/s` : `segment failed ${e.segment.status || e.segment.error || ''}`)].filter(Boolean).join(' · ')}</Text>)}
      </ScrollView>
    </Sheet>}
    {language && <Sheet title="Audio language" close={() => showLanguage(false)}>
      <ScrollView contentContainerStyle={s.box}>
        {Object.entries(LANGS).map(([key, l]) => <Tap key={key} style={[s.spaced, { minHeight: 46 }]}
          onPress={() => { change('nativeLanguage', key); showLanguage(false); }}>
          <Text style={s.name}>{l.name}</Text>{key === draft.nativeLanguage && <Icon name="checkmark" color={C.mint} />}
        </Tap>)}
      </ScrollView>
    </Sheet>}
  </KeyboardAvoidingView>;
}
