import { useEffect, useRef, useState } from 'react';
import { Alert, Platform } from 'react-native';
import * as FS from 'expo-file-system/legacy';
import { compact, mediaId } from './model';

const path = file => FS.documentDirectory + file;
export const localSource = file => ({ uri: path(file), contentType: 'progressive' });

// Store only relative names. iOS may move the app container across upgrades.
// A partial transfer can't survive a cold start without saving signed URLs.
export async function cleanPartials() {
  const names = await FS.readDirectoryAsync(FS.documentDirectory);
  await Promise.all(names.filter(n => /^snap-\d+\.part$/.test(n)).map(n => FS.deleteAsync(path(n), { idempotent: true })));
}

export function useDownloads(edit, playing) {
  const [job, show] = useState(null);
  const ref = useRef(null);
  const serial = useRef(Promise.resolve());
  function discard(item) {
    if (ref.current !== item) return;
    ref.current = null;
    show(null);
    FS.deleteAsync(item.temp, { idempotent: true }).catch(() => {});
  }
  function error(item) {
    if (ref.current !== item || item.paused) return;
    discard(item);
    Alert.alert('Download interrupted', 'Check your connection and free space, then choose a source again.');
  }
  function transfer(item) {
    const resuming = item.paused;
    const pending = resuming ? item.task.resumeAsync() : item.task.downloadAsync();
    item.paused = false;
    pending.then(async result => {
      if (ref.current !== item || item.paused || !result) return;
      if (result.status < 200 || result.status >= 300 || /text\/html/i.test(result.headers?.['Content-Type'])) throw Error();
      // Android appends the response when resuming. A server that ignores
      // Range would produce a corrupt file containing the first part twice.
      if (resuming && Platform.OS === 'android' && result.status !== 206) throw Error();
      const info = await FS.getInfoAsync(item.temp);
      if (!info.size) throw Error();
      item.finishing = true;
      await FS.moveAsync({ from: item.temp, to: path(item.record.file) });
      edit(d => ({ ...d, downloads: [{ ...item.record, bytes: info.size }, ...d.downloads] }));
      ref.current = null;
      show(null);
      Alert.alert('Ready offline', 'Open Library → Downloads to play it.');
    }).catch(() => error(item));
  }
  useEffect(() => {
    const item = ref.current;
    if (!item) return;
    serial.current = serial.current.then(async () => {
      if (ref.current !== item || item.finishing || item.paused === playing) return;
      if (playing) {
        item.paused = true;
        await item.task.pauseAsync();
      } else transfer(item);
    }).catch(async () => {
      await item.task.cancelAsync().catch(() => {});
      item.paused = false;
      error(item);
    });
  }, [playing]);
  function start(title, episode, row) {
    if (ref.current || playing) return;
    const name = 'snap-' + Date.now();
    const ext = row.subtitle?.match(/\.(mp4|mkv|webm|mov|m4v)\b/i)?.[1] || 'mp4';
    const record = { ...compact(title, episode), key: mediaId(title, episode), file: name + '.' + ext };
    const item = { record, temp: path(name + '.part'), paused: false };
    let last = 0;
    item.task = FS.createDownloadResumable(row.source.uri, item.temp, {}, p => {
      if (ref.current !== item || Date.now() - last < 750) return;
      last = Date.now();
      const total = p.totalBytesExpectedToWrite || row.size;
      show({ name: title.name, progress: total > 0 ? Math.round(100 * p.totalBytesWritten / total) + '%' :
        Math.round(p.totalBytesWritten / 1048576) + ' MB' });
    });
    ref.current = item;
    show({ name: title.name, progress: 'Starting…' });
    transfer(item);
  }
  async function cancel() {
    const item = ref.current;
    if (!item || item.finishing) return;
    await item.task.cancelAsync().catch(() => {});
    discard(item);
  }
  function remove(item) {
    Alert.alert('Delete offline copy?', item.name, [{ text: 'Cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        try {
          await FS.deleteAsync(path(item.file), { idempotent: true });
          edit(d => ({ ...d, downloads: d.downloads.filter(v => v.file !== item.file) }));
        } catch { Alert.alert('Unable to delete this download'); }
      } }]);
  }
  return { job, start, cancel, remove };
}
