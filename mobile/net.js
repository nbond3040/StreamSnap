// Has this phone any internet at all? Asked only when a channel stops: a provider that has gone quiet and a phone without a connection look
// the same from the channel's side. (The computer's app does the same: src/lib/homenet.js.)
import * as Network from 'expo-network';

const PLACES = ['https://1.1.1.1/', 'https://8.8.8.8/', 'https://9.9.9.9/'];   // big public name servers, by number: nothing about you goes there
const TRY_MS = 3500;

let kind = null;   // 'mobile' | 'wifi' | 'cable' | 'other' | null: not known
const told = new Set();
const take = s => {
  const next = !s || s.isConnected === false ? null : { CELLULAR: 'mobile', WIFI: 'wifi', ETHERNET: 'cable' }[s.type] || 'other';
  if (next !== kind) { kind = next; for (const f of told) f(kind); }
};
Network.getNetworkStateAsync().then(take, () => {});
try { Network.addNetworkStateListener?.(take); } catch { /* asked again at each start */ }
/** What the phone is on right now. (Over a VPN: what carries it.) */
export const network = () => kind;
export const onMobile = () => kind === 'mobile';
export const whenNetwork = f => { told.add(f); return () => told.delete(f); };

let proven = false;   // they have answered this phone: from then on their silence means something (some networks keep them out)

/** true: something answers. false: nothing does. null: can't tell. */
export async function online(signal) {
  try { if ((await Network.getNetworkStateAsync()).isConnected === false) return false; } catch { /* asked below */ }
  const ctrl = new AbortController(), stop = () => ctrl.abort(), t = setTimeout(stop, TRY_MS);
  signal?.addEventListener('abort', stop);
  const any = await new Promise(done => {
    let left = PLACES.length;
    for (const url of PLACES) fetch(url, { method: 'HEAD', signal: ctrl.signal }).then(() => done(true), () => { if (!--left) done(false); });
  });
  clearTimeout(t); stop();
  if (any) proven = true;
  return any || (proven && !signal?.aborted ? false : null);
}
