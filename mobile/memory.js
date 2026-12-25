// What the phone remembers about channels and providers between runs (src/lib/livehistory.js and chanmarks.js, the desktop app's own
// records, and pace.js): kept in the app's storage. Ids and numbers only, no names or logins.
import Storage from '@react-native-async-storage/async-storage';
import { connect } from '../src/lib/jsonstore.native';
import '../src/lib/livehistory';
import '../src/lib/chanmarks';
import './pace';

const key = name => 'streamsnap.' + name;
export const remembered = connect(name => Storage.getItem(key(name)).catch(() => null), (name, text) => { Storage.setItem(key(name), text).catch(() => {}); }).catch(() => {});
