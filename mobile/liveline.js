// What native/LiveLine.kt counts for the live channel that plays, and how many lines at once it may use. (Android; elsewhere nothing is known.)
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

const native = Platform.OS === 'android' ? requireOptionalNativeModule('ExpoVideo') : null;

/** { bytes, ms, need, secure, net: 'mobile' | 'wifi' | 'cable' | 'other' | null, vpn, lines, split, single, and of whole pieces fetched at once: ahead (how
 *  many the player got that way), wide (how many at once now), trying, one / two / most (kbit/s with so many), shared (more bring no more),
 *  refused (the code), cert, sound: 'away' | 'back' | 'gone' | null } or null */
export function received() { try { return native?.liveLine?.() || null; } catch { return null; } }
/** (0: nobody watches any more) */
export function setLines(n) { try { native?.liveLines?.(n); } catch { /* one, then */ } }
