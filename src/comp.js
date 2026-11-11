// The Circuito Enzo lap-time competition: its fixed values, and the pure parsing of an entry.
import { cleanName, parseDevice, hashHex } from './race.js';

export const COMP = Object.freeze({
  id: 'enzo-2026',
  track: 'enzo-v1',
  closesAt: Date.parse('2026-12-24T00:00:00Z'), // new entries stop
  payAt: Date.parse('2026-12-25T00:00:00Z'), // corrections stop
  expiresAt: Date.parse('2027-01-31T00:00:00Z'), // entries and snapshot expire
  top: 5,
  maxEntries: 5000,
  savesPerDay: 5, // per hashed address
});

/** The competition whose track this is, or null. */
export const compFor = trackId => (trackId === COMP.track ? COMP : null);

/** The device key (24 hex, as hashHex gives): the hash of the device token alone, so a change of network never changes it. */
export const dkOf = device => hashHex('comp:device:' + device);

// ---- bech32 (the original checksum, constant 1; Cardano addresses run past the 90-character cap) ----

const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

/** A mainnet Cardano address: lower case, human part `addr`, valid bech32 checksum, 58 to 108 characters. */
export function bech32Ok(addr) {
  if (typeof addr !== 'string' || addr.length < 58 || addr.length > 108) return false;
  if (addr !== addr.toLowerCase() || !addr.startsWith('addr1')) return false;
  const data = [];
  for (const ch of addr.slice(5)) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return false;
    data.push(v);
  }
  const hrp = [...'addr'].map(c => c.charCodeAt(0));
  const expanded = [...hrp.map(c => c >> 5), 0, ...hrp.map(c => c & 31)];
  return polymod([...expanded, ...data]) === 1;
}

/** `$handle` to the bare lower-case handle, or null. */
export function parseHandle(v) {
  if (typeof v !== 'string') return null;
  const m = /^\$([A-Za-z0-9_.-]{1,15})$/.exec(v);
  return m ? m[1].toLowerCase() : null;
}

/** `@name` or `name` to the bare X name, or null. */
export function parseX(v) {
  if (typeof v !== 'string') return null;
  const m = /^@?([A-Za-z0-9_]{1,15})$/.exec(v);
  return m ? m[1] : null;
}

/** Validate an entry body. Errors: bad_device, bad_name, rude_name (both from cleanName), bad_x, bad_wallet, no_follow, no_adult. The first failure is returned, in that order. */
export function parseEntry(body) {
  const b = body && typeof body === 'object' ? body : {};
  const device = parseDevice(b.device);
  if (!device) return { ok: false, error: 'bad_device' };
  const nm = cleanName(b.name);
  if (!nm.ok) return { ok: false, error: nm.error };
  const x = parseX(b.x);
  if (!x) return { ok: false, error: 'bad_x' };
  let wallet = null;
  let handle = null;
  if (typeof b.wallet === 'string' && b.wallet.startsWith('$')) {
    handle = parseHandle(b.wallet);
    if (!handle) return { ok: false, error: 'bad_wallet' };
  } else {
    if (!bech32Ok(b.wallet)) return { ok: false, error: 'bad_wallet' };
    wallet = b.wallet;
  }
  if (b.follows !== true) return { ok: false, error: 'no_follow' };
  if (b.adult !== true) return { ok: false, error: 'no_adult' };
  return { ok: true, entry: { device, name: nm.name, x, wallet, handle } };
}
