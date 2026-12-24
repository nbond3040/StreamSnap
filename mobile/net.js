// Has this phone any internet at all? Asked only when a channel stops: a provider that has gone quiet and a phone without a connection look
// the same from the channel's side. (The computer's app does the same: src/lib/homenet.js.)
import * as Network from 'expo-network';

const PLACES = ['https://1.1.1.1/', 'https://8.8.8.8/', 'https://9.9.9.9/'];   // big public name servers, by number: nothing about you goes there
const TRY_MS = 3500;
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
