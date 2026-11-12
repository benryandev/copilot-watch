// The Circuito Enzo lap-time competition: its fixed values, and the pure parsing of an entry.
import { cleanName, parseDevice, hashHex, RACE_ORIGINS, cors, json, readJson, readBoard, readFrozen, dropFrozen, isAdmin, PREVIEW_HEADER } from './race.js';
import { safeEqual } from './telegram.js';
import { raceTrack } from './race-tracks.js';
import { BOARD_BUSY } from './boards.js';

export const COMP = Object.freeze({
  id: 'enzo-2026',
  track: 'enzo-v1',
  closesAt: Date.parse('2026-12-24T00:00:00Z'), // new entries stop
  payAt: Date.parse('2026-12-25T00:00:00Z'), // corrections stop
  expiresAt: Date.parse('2027-01-31T00:00:00Z'), // entries expire, and the frozen board on the KV path (in the Durable Object it stays until the last DELETE /comp/entries)
  top: 5,
  maxEntries: 100000, // a ceiling one person cannot fill from a few networks in an afternoon (final review I2)
  savesPerDay: 10, // stored saves per network per day
  lookupsPerDay: 20, // handle lookups per network per day
  lookupsPerDayAll: 5000, // handle lookups across all visitors per UTC day, so a flood cannot get the worker refused by the handle service
});

export { PREVIEW_HEADER };

/** The organiser's preview key: 16 hex derived from the admin token (not the token, and not a prefix of its plain hash), or null with no token. */
export async function previewKey(env) {
  return env?.RACE_ADMIN_TOKEN ? (await hashHex('comp:preview:' + env.RACE_ADMIN_TOKEN)).slice(0, 16) : null;
}

/** Whether the request carries the preview key, compared in constant time. Call it only when the header is present. */
export async function previewOk(req, env) {
  const k = await previewKey(env);
  return !!k && safeEqual(req.headers.get(PREVIEW_HEADER), k);
}

/** An address shown short, as the page's comp-math.js elide shows it: the first 12 characters, an ellipsis and the last 6. */
export const elide = a => (a.length <= 19 ? a : a.slice(0, 12) + '…' + a.slice(-6));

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
/** The day's count of handle lookups across all visitors (UTC day). */
export const lookupsAllKey = (c, now) => 'comp:' + c.id + ':lookups-all:' + new Date(now).toISOString().slice(0, 10);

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

// ---- the organiser's side: standings, deletion ----
// Every request here stays inside 40 KV operations, so it works whatever the plan's per-request limit is.

const entryPrefix = c => 'comp:' + c.id + ':entry:';
const PAGE = 35; // entry reads, entry deletes or entries listed in one request

/** Walk `rows` from index `from`, joining each to its entry, until `need` have one or `reads` entry reads are spent. A row with no dk costs no read.
 *  Returns the joined rows, `others` (the rows walked in this call that had no entry, so the organiser can see a lap a copy may
 *  have come from: name, time, when, splits and trace, never a private field), `skipped` (their count), and when it stopped on
 *  the read limit with rows left, `next`: the index of the first row not walked. */
async function joinRows(env, c, rows, { need, from = 0, reads = PAGE }) {
  const out = [], others = [];
  const other = r => others.push({ name: r.name, ms: r.ms, postedAt: r.at, splits: r.splits ?? null, trace: r.trace ?? null });
  let spent = 0;
  for (let i = from; i < rows.length; i++) {
    if (out.length >= need) break;
    const r = rows[i];
    if (!r.dk) { other(r); continue; }
    if (spent >= reads) return { out, others, skipped: others.length, next: i };
    spent++;
    const entry = await env.KV.get(entryKey(c, r.dk), 'json');
    if (entry) out.push({ row: r, entry }); else other(r);
  }
  return { out, others, skipped: others.length, next: null };
}

/** The board the organiser's routes read: with snapshot=1 the frozen copy, or the live board without rows posted at or after the
 *  close (400 not_closed before the close); otherwise the live board. One board read, two with snapshot=1 and no frozen copy. */
async function boardFor(env, c, url, now) {
  if (url.searchParams.get('snapshot') !== '1') return { rows: await readBoard(env, c.track), sourceName: 'live' };
  if (now < c.closesAt) return { error: 'not_closed' };
  const frozen = await readFrozen(env, c.track);
  return frozen ? { rows: frozen, sourceName: 'frozen' } : { rows: (await readBoard(env, c.track)).filter(r => r.at < c.closesAt), sourceName: 'live' };
}

async function adminApi(req, env, url, { now, fetchFn, handleMs }, origin) {
  const c = COMP, kv = env.KV;
  if (!isAdmin(req, env)) return json({ error: 'admin' }, 403, origin);
  const path = url.pathname;
  if (req.method === 'GET' && path === '/comp/preview-key') { // the only place the key is ever returned
    const key = await previewKey(env);
    return json({ key, link: 'https://strikedrive.xyz/?track=enzo&enzo=1#key=' + key }, 200, origin);
  }
  if (url.searchParams.get('comp') !== c.id) return json({ error: 'unknown_comp' }, 404, origin);

  if (req.method === 'GET' && path === '/comp/standings') {
    // Standings walk the board in order, joining entries, until COMP.top are eligible or 35 entry reads are spent.
    // On the read limit they answer truncated: true, next (the index of the first row not walked) and nextFound (the eligible rows so far).
    // Call again with ?from=<next>&found=<nextFound>: ranks continue from found + 1, eligibleBefore echoes found, skipped counts only the rows walked in this call.
    // The live board changes while laps arrive, so paging it is unreliable; page snapshot=1, which is the board as it stood at the close:
    // the rows the board's writer froze on the first post at or after the close (source 'frozen'), or, when nobody has posted since, the live board
    // without rows posted at or after the close (source 'live'). Before the close snapshot=1 answers 400 not_closed.
    const num = k => Math.max(0, Number.parseInt(url.searchParams.get(k), 10) || 0);
    const from = num('from'), found = num('found');
    const b = await boardFor(env, c, url, now);
    if (b.error) return json({ error: b.error }, 400, origin);
    const { rows: source, sourceName } = b;
    const at = now;
    const j = await joinRows(env, c, source, { need: Math.max(0, c.top - found), from });
    const snap = url.searchParams.get('snapshot') === '1';
    const rows = j.out, skipped = j.skipped, truncated = j.next !== null;
    const outRows = [];
    for (const [i, { row: r, entry }] of rows.entries()) {
      let handleNow = null, handleMoved = false, handleError = false;
      if (entry?.handle) {
        const h = await resolveHandle(entry.handle, fetchFn, handleMs);
        if (h.ok) { handleNow = h.address; handleMoved = h.address !== entry.wallet; } else handleError = true;
      }
      outRows.push({ rank: found + i + 1, name: r.name, ms: r.ms, postedAt: r.at, eligible: !!entry, entry: entry ?? null, handleNow, handleMoved, ...(handleError ? { handleError } : {}), splits: r.splits ?? null, trace: r.trace ?? null });
    }
    return json({ comp: c.id, track: c.track, at, closesAt: c.closesAt, eligibleBefore: found, skipped, ...(snap ? { source: sourceName } : {}), ...(truncated ? { truncated, next: j.next, nextFound: found + rows.length } : {}), rows: outRows, others: j.others }, 200, origin);
  }

  // The whole board for the lap review (round 2 N2): every row, public fields only, the same source rules as the standings
  if (req.method === 'GET' && path === '/comp/board') {
    const b = await boardFor(env, c, url, now);
    if (b.error) return json({ error: b.error }, 400, origin);
    const rows = b.rows.map(r => ({ name: r.name, ms: r.ms, postedAt: r.at, splits: r.splits ?? null, trace: r.trace ?? null }));
    return json({ comp: c.id, track: c.track, at: now, ...(url.searchParams.get('snapshot') === '1' ? { source: b.sourceName } : {}), rows }, 200, origin);
  }

  if (path === '/comp/entries' && req.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    const page = await kv.list({ prefix: entryPrefix(c), limit: PAGE, ...(cursor ? { cursor } : {}) });
    const entries = [];
    for (const k of page.keys) { const e = await kv.get(k.name, 'json'); if (e) entries.push(e); }
    return json({ count: Number(await kv.get(countKey(c))) || 0, entries, cursor: page.list_complete ? null : page.cursor }, 200, origin);
  }

  if (path === '/comp/entries' && req.method === 'DELETE') {
    const page = await kv.list({ prefix: entryPrefix(c), limit: PAGE });
    for (const k of page.keys) await kv.delete(k.name);
    if (page.keys.length) return json({ removed: page.keys.length, done: false }, 200, origin);
    await kv.delete(countKey(c)); // only once no entries are left
    await dropFrozen(env, c.track);
    return json({ removed: 0, done: true }, 200, origin);
  }

  return json({ error: 'not_found' }, 404, origin);
}

const ADMIN_PATHS = new Set(['/comp/standings', '/comp/entries', '/comp/preview-key', '/comp/board']);

const utcDay = now => new Date(now).toISOString().slice(0, 10);

/** Routes under /comp/. `lookup` and `fetchFn` are for tests; they are never read from the request. */
export async function handleCompApi(req, env, { now = Date.now(), fetchFn = fetch, lookup = raceTrack, handleMs = 5000, preview = false } = {}) { // `preview` is accepted so the worker can pass one option set to both handlers; the open lookup does the work here
  const origin = req.headers.get('origin') || '';
  const url = new URL(req.url), kv = env.KV, c = COMP;
  if (req.method === 'OPTIONS') return new Response(null, { status: RACE_ORIGINS.includes(origin) ? 204 : 403, headers: cors(origin) });
  // While the track is closed, without the preview key or the admin header every route answers as an unknown one, so a prober
  // learns nothing from /comp/ (final review minor 6)
  if (!lookup(c.track) && !isAdmin(req, env)) return json({ error: 'not_found' }, 404, origin);
  if (ADMIN_PATHS.has(url.pathname)) {
    try { return await adminApi(req, env, url, { now, fetchFn, handleMs }, origin); } catch (e) {
      if (e?.message === BOARD_BUSY) return json({ error: BOARD_BUSY }, 503, origin);
      throw e;
    }
  }
  try { return await publicApi(req, env, url, { now, fetchFn, lookup, handleMs }, origin); } catch (e) { // the board read on enter and entered (round 2 N4)
    if (e?.message === BOARD_BUSY) return json({ error: BOARD_BUSY }, 503, origin);
    throw e;
  }
}

async function publicApi(req, env, url, { now, fetchFn, lookup, handleMs }, origin) {
  const kv = env.KV, c = COMP;
  const isEnter = req.method === 'POST' && url.pathname === '/comp/enter';
  const isEntered = req.method === 'GET' && url.pathname === '/comp/entered';
  if (!isEnter && !isEntered) return json({ error: 'not_found' }, 404, origin);

  if (isEntered) {
    if (url.searchParams.get('comp') !== c.id) return json({ error: 'unknown_comp' }, 404, origin);
    if (!lookup(c.track)) return json({ error: 'closed_track' }, 404, origin);
    const device = parseDevice(url.searchParams.get('device'));
    if (!device) return json({ entered: false, lap: false }, 200, origin);
    // The device's own entry: its board name and the prize address elided (the device token is the only key to it); never the
    // X handle, the ADA handle or the whole address. And lap: whether a row on the board carries this device's key (one board
    // read), so a device whose storage was cleared can see its laps no longer count for it (final review I3)
    const dk = await dkOf(device);
    const entry = await kv.get(entryKey(c, dk), 'json');
    const lap = (await readBoard(env, c.track)).some(r => r.dk === dk);
    return json(entry ? { entered: true, name: entry.name, wallet: elide(entry.wallet), lap } : { entered: false, lap }, 200, origin);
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
  const dk = await dkOf(device), key = entryKey(c, dk);
  const existing = await kv.get(key);
  // A board name another device holds would have every lap refused name_taken later: say so now (one board read; minor 8), for a
  // new entry or a change of name only, so an entry can always be corrected under the name it has (round 2 N6)
  let was = null;
  try { was = existing === null ? null : JSON.parse(existing)?.name ?? null; } catch {}
  if ((was === null || was.toLowerCase() !== name.toLowerCase()) && (await readBoard(env, c.track)).some(r => r.key === name.toLowerCase() && r.dk && r.dk !== dk)) return json({ error: 'name_held' }, 409, origin);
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
    const allKey = lookupsAllKey(c, now), lookedAll = Number(await kv.get(allKey)) || 0;
    if (lookedAll >= c.lookupsPerDayAll) return json({ error: 'handle_unavailable' }, 503, origin); // the page then asks for the address
    await kv.put(lookupKey, String(looked + 1), { expirationTtl: 2 * 86400 });
    await kv.put(allKey, String(lookedAll + 1), { expirationTtl: 2 * 86400 });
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
