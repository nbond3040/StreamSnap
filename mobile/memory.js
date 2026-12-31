// What the phone remembers between runs: about channels and providers (src/lib/livehistory.js and chanmarks.js, the desktop app's own
// records, and pace.js; ids and numbers only, no names or logins), and which seasons make up an anime (animeshows.js). Kept in the app's storage.
import Storage from '@react-native-async-storage/async-storage';
import { connect } from '../src/lib/jsonstore.native';
import '../src/lib/livehistory';
import '../src/lib/chanmarks';
import '../src/lib/animeshows';
import './pace';

const key = name => 'streamsnap.' + name;
export const remembered = connect(name => Storage.getItem(key(name)).catch(() => null), (name, text) => { Storage.setItem(key(name), text).catch(() => {}); }).catch(() => {});
