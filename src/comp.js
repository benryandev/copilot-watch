// The Circuito Enzo lap-time competition: its fixed values, and the pure parsing of an entry.
import { cleanName, parseDevice, hashHex, RACE_ORIGINS, cors, json, readJson } from './race.js';
import { raceTrack } from './race-tracks.js';

export const COMP = Object.freeze({
  id: 'enzo-2026',
  track: 'enzo-v1',
  closesAt: Date.parse('2026-12-24T00:00:00Z'), // new entries stop
  payAt: Date.parse('2026-12-25T00:00:00Z'), // corrections stop
  expiresAt: Date.parse('2027-01-31T00:00:00Z'), // entries and snapshot expire
  top: 5,
  maxEntries: 5000,
  savesPerDay: 10, // stored saves per network per day
  lookupsPerDay: 20, // handle lookups per network per day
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
  return m && /[A-Za-z0-9]/.test(m[1]) ? m[1].toLowerCase() : null;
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
  const trim = v => (typeof v === 'string' ? v.trim() : v); // a pasted trailing space is not an error
  const x = parseX(trim(b.x));
  if (!x) return { ok: false, error: 'bad_x' };
  const w = trim(b.wallet);
  let wallet = null;
  let handle = null;
  if (typeof w === 'string' && w.startsWith('$')) {
    handle = parseHandle(w);
    if (!handle) return { ok: false, error: 'bad_wallet' };
  } else {
    if (!bech32Ok(w)) return { ok: false, error: 'bad_wallet' };
    wallet = w;
  }
  if (b.follows !== true) return { ok: false, error: 'no_follow' };
  if (b.adult !== true) return { ok: false, error: 'no_adult' };
  return { ok: true, entry: { device, name: nm.name, x, wallet, handle } };
}

// ---- entering ----

export const entryKey = (c, dk) => 'comp:' + c.id + ':entry:' + dk;
export const countKey = c => 'comp:' + c.id + ':count';

/** Resolve an ADA handle (bare, lower case) to its address. Never throws; gives up after timeoutMs. */
export async function resolveHandle(name, fetchFn = fetch, timeoutMs = 5000) {
  const ctl = new AbortController();
  let timer;
  const gaveUp = new Promise(res => { timer = setTimeout(() => { ctl.abort(); res(null); }, timeoutMs); }); // a fetch that ignores the signal still ends here
  const unavailable = { ok: false, error: 'handle_unavailable' };
  try {
    const run = (async () => {
      const res = await fetchFn('https://api.handle.me/handles/' + encodeURIComponent(name), { signal: ctl.signal, redirect: 'manual', headers: { accept: 'application/json' } });
      if (res.status === 404) return { ok: false, error: 'handle_unknown' };
      if (res.status !== 200) return unavailable;
      const text = await res.text();
      if (text.length > 65536) return unavailable;
      const data = JSON.parse(text);
      const address = data?.resolved_addresses?.ada;
      return bech32Ok(address) ? { ok: true, address } : unavailable;
    })();
    run.catch(() => {}); // if the timeout wins, a late failure is not unhandled
    return (await Promise.race([run, gaveUp])) ?? unavailable;
  } catch { return unavailable; } finally { clearTimeout(timer); }
}

/** The network a limit is counted on: an IPv4 address whole, an IPv6 address by its /64 (first four groups, `::` expanded), '?' for anything else. */
export function netOf(ip) {
  if (typeof ip !== 'string') return '?';
  const v = ip.trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v;
  if (!/^[0-9a-f:]+$/.test(v) || !v.includes(':')) return '?';
  const halves = v.split('::');
  if (halves.length > 2) return '?';
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return '?';
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':');
}

const utcDay = now => new Date(now).toISOString().slice(0, 10);

/** Routes under /comp/. `lookup` and `fetchFn` are for tests; they are never read from the request. */
export async function handleCompApi(req, env, { now = Date.now(), fetchFn = fetch, lookup = raceTrack, handleMs = 5000 } = {}) {
  const origin = req.headers.get('origin') || '';
  const url = new URL(req.url), kv = env.KV, c = COMP;
  if (req.method === 'OPTIONS') return new Response(null, { status: RACE_ORIGINS.includes(origin) ? 204 : 403, headers: cors(origin) });
  const isEnter = req.method === 'POST' && url.pathname === '/comp/enter';
  const isEntered = req.method === 'GET' && url.pathname === '/comp/entered';
  if (!isEnter && !isEntered) return json({ error: 'not_found' }, 404, origin);

  if (isEntered) {
    if (url.searchParams.get('comp') !== c.id) return json({ error: 'unknown_comp' }, 404, origin);
    if (!lookup(c.track)) return json({ error: 'closed_track' }, 404, origin);
    const device = parseDevice(url.searchParams.get('device'));
    if (!device) return json({ entered: false }, 200, origin);
    return json({ entered: (await kv.get(entryKey(c, await dkOf(device)))) !== null }, 200, origin);
  }

  if (!RACE_ORIGINS.includes(origin)) return json({ error: 'origin' }, 403, origin);
  const r = await readJson(req);
  if (r.error) return json({ error: r.error }, r.status, origin);
  const body = r.body && typeof r.body === 'object' ? r.body : {};
  if (body.comp !== c.id) return json({ error: 'unknown_comp' }, 404, origin);
  if (!lookup(c.track)) return json({ error: 'closed_track' }, 404, origin);
  if (now >= c.payAt) return json({ error: 'closed' }, 403, origin);
  const p = parseEntry(body);
  if (!p.ok) return json({ error: p.error }, 400, origin);
  const { device, name, x, wallet, handle } = p.entry;
  const key = entryKey(c, await dkOf(device));
  const existing = await kv.get(key);
  if (now >= c.closesAt && existing === null) return json({ error: 'closed' }, 403, origin);

  // Limits are per network (IPv4 address, IPv6 /64). Stored saves are counted after the write, handle lookups before the call.
  const net = await hashHex('comp:net:' + netOf(req.headers.get('cf-connecting-ip')));
  const day = utcDay(now), saveKey = 'comp:' + c.id + ':rate:' + day + ':' + net, lookupKey = 'comp:' + c.id + ':lookups:' + day + ':' + net;
  const saves = Number(await kv.get(saveKey)) || 0;
  if (saves >= c.savesPerDay) return json({ error: 'rate' }, 429, origin);

  const count = Number(await kv.get(countKey(c))) || 0;
  if (existing === null && count >= c.maxEntries) return json({ error: 'full' }, 403, origin);

  let address = wallet;
  if (handle) {
    const looked = Number(await kv.get(lookupKey)) || 0;
    if (looked >= c.lookupsPerDay) return json({ error: 'rate' }, 429, origin);
    await kv.put(lookupKey, String(looked + 1), { expirationTtl: 2 * 86400 });
    const h = await resolveHandle(handle, fetchFn, handleMs);
    if (!h.ok) return json({ error: h.error }, h.error === 'handle_unknown' ? 404 : 503, origin);
    if (body.confirm !== h.address) return json({ ok: false, confirm: { handle, address: h.address } }, 200, origin);
    address = h.address;
  }

  await kv.put(key, JSON.stringify({ name, x, wallet: address, handle: handle ?? null, at: now }), { expiration: c.expiresAt / 1000 });
  await kv.put(saveKey, String(saves + 1), { expirationTtl: 2 * 86400 });
  if (existing === null) await kv.put(countKey(c), String(count + 1), { expiration: c.expiresAt / 1000 });
  return json({ ok: true, entered: true }, 200, origin);
}
