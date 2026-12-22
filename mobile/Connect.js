// Settings, This phone: the computers it keeps in step with (sync.js), and newer versions of the app (updates.js).
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { connect, disconnect, find, hostOf, run, useComputers } from './sync';
import * as updates from './updates';
import { Button, C, F, Progress, Setting, Sheet, Tap, Toggle, s } from './ui';

const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

function Pairing({ close }) {
  const [list, add] = useState([]), [looking, look] = useState(true), [host, choose] = useState(''), [pin, code] = useState(''), [error, fail] = useState(''), [busy, wait] = useState(false);
  const gone = useRef(false);
  async function search() {
    look(true); add([]);
    await find(c => { if (gone.current) return; add(l => [...l, c]); choose(h => h || c.host); }, () => gone.current);
    if (!gone.current) look(false);
  }
  useEffect(() => { search(); return () => { gone.current = true; }; }, []);
  async function submit() {
    fail(''); wait(true);
    try { await connect(hostOf(host), pin); close(); } catch (e) { if (!gone.current) { fail(e.message); wait(false); } }
  }
  const digits = pin.replace(/\D/g, '');
  return <Sheet title="Connect a computer" close={close}><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[s.box, { paddingTop: 0 }]}>
    <Text style={s.text}>On the computer, open StreamSnap, go to Settings, Phone, and turn on syncing. It shows a code to enter here. The phone has to be on the same network.</Text>
    <View style={{ gap: 8 }}>
      {list.map(c => <Tap key={c.id} label={c.name} selected={host === c.host} onPress={() => choose(c.host)} style={[s.spaced, { padding: 14, borderRadius: 14, backgroundColor: host === c.host ? C.f2 : C.s2 }]}>
        <Text style={[s.name, s.flex, host === c.host && { color: C.onF }]} numberOfLines={1}>{c.name}</Text><Text style={[s.small, host === c.host && { color: C.onF }]}>{c.host}</Text></Tap>)}
      {looking ? <Text style={s.small}>Looking for computers on your network…</Text>
        : <View style={s.spaced}><Text style={[s.small, s.flex]}>{list.length ? 'Not the right one? Enter its address below.' : 'None found by itself. Enter the address the computer shows.'}</Text><Button small icon="refresh" text="Look again" onPress={search} /></View>}
    </View>
    <View style={{ gap: 6 }}><Text style={s.name}>Address</Text>
      <TextInput style={s.input} accessibilityLabel="Address" autoCapitalize="none" autoCorrect={false} keyboardType="url" value={host} onChangeText={choose} placeholder="192.168.1.20:7879" placeholderTextColor={C.dim} /></View>
    <View style={{ gap: 6 }}><Text style={s.name}>Code</Text>
      <TextInput style={[s.input, { fontFamily: F.c, fontSize: 30, letterSpacing: 4 }]} accessibilityLabel="Code" keyboardType="number-pad" maxLength={7} value={pin} onChangeText={code} placeholder="000 000" placeholderTextColor={C.dim} /></View>
    {!!error && <Text accessibilityRole="alert" style={[s.text, { color: C.warn }]}>{error}</Text>}
    <Button primary text={busy ? 'Connecting…' : 'Connect'} disabled={busy || digits.length !== 6 || !host.trim()} onPress={submit} />
  </ScrollView></Sheet>;
}
export function Computers() {
  const { computers, busy, forgotten } = useComputers(), [open, show] = useState(false);
  const stop = c => Alert.alert(`Stop syncing with ${c.name}?`, 'What both have now stays on both.', [{ text: 'Cancel', style: 'cancel' }, { text: 'Stop', style: 'destructive', onPress: () => disconnect(c.id) }]);
  return <View style={s.panel}>
    <Text style={s.h}>Sync with a computer</Text>
    <Text style={s.text}>Your list, your place in movies and shows, what you’ve watched and your favorite channels, the same here and in StreamSnap on your computer. They talk over your home network only, and logins are never sent.</Text>
    {!computers.length && !!forgotten && <Text style={[s.text, { color: C.warn }]}>{forgotten} no longer knows this phone. Connect it again to go on.</Text>}
    {computers.map(c => <View key={c.id} style={[s.spaced, { gap: 10 }]}><View style={s.flex}><Text style={s.name} numberOfLines={1}>{c.name}</Text>
      <Text style={s.small}>{c.error ? `${c.error === 'away' ? 'Not reachable right now' : c.error}${c.at ? `. In step ${ago(c.at)}` : ''}` : c.at ? `In step, ${ago(c.at)}` : 'Not synced yet'}</Text></View>
      <Button small text="Stop" label={`Stop syncing with ${c.name}`} onPress={() => stop(c)} /></View>)}
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {!!computers.length && <Button icon="sync" text={busy ? 'Syncing…' : 'Sync now'} disabled={busy} onPress={() => run()} />}
      <Button icon="add" text={computers.length ? 'Another computer' : 'Connect a computer'} onPress={() => show(true)} /></View>
    {open && <Pairing close={() => show(false)} />}
  </View>;
}

export function Update() {
  const u = updates.useUpdate(), f = u.found;
  if (Platform.OS !== 'android') return null;
  return <View style={s.panel}>
    <Text style={s.h}>{f ? `StreamSnap ${f.version} is out` : `StreamSnap ${updates.VERSION}`}</Text>
    {f ? <View style={{ gap: 4 }}>{f.notes.map((n, i) => <Text key={i} style={s.text}>{'\u2022'} {n}</Text>)}</View>
      : <Text style={s.text}>{u.status === 'checking' ? 'Looking for a newer version…' : u.at ? `The newest version, as of ${ago(u.at)}.` : 'Newer versions show up here.'}</Text>}
    {u.status === 'loading' && <Progress value={u.progress} />}
    {!!u.error && <Text accessibilityRole="alert" style={[s.text, { color: C.warn }]}>{u.error}</Text>}
    {f ? u.status === 'loading' ? <Button text={`Stop the download (${Math.round(u.progress * 100)}%)`} onPress={updates.cancel} />
      : <><Button primary icon="download-outline" text={`Update (${Math.round(f.size / 1e6)} MB)`} onPress={updates.install} />
        <Text style={s.small}>Android asks before it installs, and the first time whether StreamSnap may do this. Everything you have stays.</Text></>
      : <Button icon="refresh" text="Look for updates" disabled={u.status === 'checking'} onPress={() => updates.check()} />}
    <Setting last title="Look by itself" text="A few times a day, on StreamSnap’s page on GitHub."><Toggle label="Look for updates by itself" value={u.auto} change={updates.automatic} /></Setting>
  </View>;
}
/** On Home when there is a newer version, until it's put away. */
export function UpdateBar({ open }) {
  const { found: f, hidden, status, progress } = updates.useUpdate();
  if (!f || (hidden === f.version && status !== 'loading')) return null;
  return <View style={[s.row, { marginHorizontal: 12, marginVertical: 6, paddingLeft: 16, paddingRight: 4, minHeight: 56, borderRadius: 14, backgroundColor: C.s2 }]}>
    <Text style={[s.name, s.flex]} numberOfLines={1}>{status === 'loading' ? `Getting StreamSnap ${f.version}, ${Math.round(progress * 100)}%` : `StreamSnap ${f.version} is out`}</Text>
    <Button small text="See" label="See the update" onPress={open} />
    <Button plain icon="close" label="Not now" onPress={updates.hide} />
  </View>;
}
