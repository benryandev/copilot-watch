// The world room for the ecosystem map's multiplayer: who's driving, where, under what name.
// Pure logic, no Cloudflare types; the Durable Object shell in world-worker.js wires it to websockets.
import { cleanName, parseDevice } from './race.js';
import { raceTrack, TRACK_IDS } from './race-tracks.js';

export const WORLD_VERSION = '2026-11-13.5'; // bumped on deploy so /presence shows which code the room runs
export const WORLD_OFF_KEY = 'world:off'; // any value under this KV key pauses new connections and closes live ones
export const WORLD_OFF_TTL_MS = 30_000; // how long the room trusts its last read of the kill switch

/** A cached read of a KV flag: `read()` resolves to the KV value (null when absent); the answer is whether it is present.
 * At most one read per `ttl`. Only the caller that starts a read waits on it, and never more than `timeoutMs`; every caller
 * while a read is in flight gets the cached answer at once (`initial` before any read has completed). A read that throws keeps
 * the last answer. A read slower than `timeoutMs` is abandoned: the next caller past the ttl starts a fresh one, and the
 * abandoned read's late answer is ignored. Only a completed, current read changes the answer. (13 Nov 2026: a stale initial
 * `false` closed the load room's owner; then a hung read made every main-room message wait. Neither can happen now.) */
export function kvFlag(read, { ttl, timeoutMs = 2000, initial = false }) {
  let at = -Infinity, value = initial, inflight = null;
  return async now => {
    if (inflight || now - at < ttl) return value;
    at = now;
    const job = { abandoned: false };
    job.done = (async () => { try { const v = (await read()) != null; if (!job.abandoned) value = v; } catch { /* keep the last answer */ } })();
    inflight = job;
    let timer;
    const late = await Promise.race([job.done.then(() => false), new Promise(r => { timer = setTimeout(() => r(true), timeoutMs); })]);
    clearTimeout(timer);
    if (late) job.abandoned = true;
    if (inflight === job) inflight = null;
    return value;
  };
}
/** The kill switch: true while `world:off` exists; absent (and before the first completed read) is not paused. */
export const offChecker = (read, ttl = WORLD_OFF_TTL_MS, timeoutMs = 2000) => kvFlag(read, { ttl, timeoutMs, initial: false });

export const WORLD_RADIUS = 605; // m from the world centre (site world 575 m plus a 30 m margin; the Lagoon is inside it now): anything further is not a place a car can be
export const WORLD_MAX_SPEED = 40; // m/s, above the car's top speed with a margin for a jump landing
export const WORLD_FRAME_MAX = 256; // bytes: a pose is ~50, a hi ~80

// ---- names ----

// Names nobody but the owner may wear. Ben's call (31 Oct 2026): only his own handle, so another Ben or Shan can be
// themselves; "Ben Ryan" folds to the same letters. Compared after the same folding isRude uses.
export const RESERVED = ['benryan', 'benryanme'];
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
// Cyrillic and Greek letters that look like Latin ones (lower case, applied after toLowerCase), so "Вen" is still Ben
const LOOKALIKE = { а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', ё: 'e',
  α: 'a', β: 'b', ε: 'e', ζ: 'z', η: 'h', ι: 'i', κ: 'k', μ: 'm', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'y', χ: 'x' };
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKE).join('')}]`, 'gu');
const fold = s => String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(LOOKALIKE_RE, c => LOOKALIKE[c]).replace(/[013457@$!]/g, c => LEET[c] ?? c).replace(/[^a-z]/g, '');
const RESERVED_FOLDED = new Set(RESERVED.map(fold));

/** True when the name is one of the reserved names (Ben, Shan, Strike and staff-sounding words), however spelled. */
export function isReserved(name) { return RESERVED_FOLDED.has(fold(name)); }

/**
 * Pick the name a player wears. A clean, polite, unreserved name is kept (owner may use reserved ones); anything else
 * becomes "Driver NN". A name already worn in the room gets " (2)", " (3)". `taken` holds lower-cased names in use;
 * `next()` returns the next two-digit string for the fallback.
 */
export function pickName(raw, { owner = false, allow = null, taken = new Set(), next = () => '01', keep = null } = {}) {
  const c = cleanName(raw);
  let name, fallback = false, reason;
  // The owner may wear any reserved name; a guest token (allow) only the folded names it was issued for
  const permitted = n => owner || !isReserved(n) || (allow instanceof Set && allow.has(fold(n)));
  if (c.ok && permitted(c.name)) name = c.name;
  else {
    fallback = true;
    reason = !c.ok ? (c.error === 'rude_name' ? 'rude' : 'bad') : 'reserved';
    // Already wearing a Driver number? Keep it, rather than handing out a new one for every refused try
    name = keep && /^Driver \d\d$/.test(keep) ? keep : `Driver ${next()}`;
    for (let i = 0; i < 99 && taken.has(name.toLowerCase()); i++) name = `Driver ${next()}`;
  }
  if (taken.has(name.toLowerCase())) reason ??= 'taken';
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${name.replace(/ \(\d+\)$/, '')} (${n})`;
  return reason ? { name, fallback, reason } : { name, fallback };
}

// ---- poses ----

const fin = v => typeof v === 'number' && Number.isFinite(v);
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;
const TAU = Math.PI * 2;

/** Validate and round a pose frame {x, z, h, s, j?, l?}. Returns {ok, x, z, h, s, j, l?} or {ok: false}. Unknown fields are
 * dropped (never relayed). `l` is the level a car is on at a track's bridge deck (11 Nov 2026): 1 on the deck, 0 or absent
 * anywhere else (the page sends it only when 1, and pages from before decks never do); any other value is a bad frame. */
export function parsePose(m) {
  if (!m || typeof m !== 'object' || !fin(m.x) || !fin(m.z) || !fin(m.h) || !fin(m.s)) return { ok: false };
  if (Math.hypot(m.x, m.z) > WORLD_RADIUS || m.s < 0 || m.s > WORLD_MAX_SPEED + 0.5) return { ok: false };
  if (m.l !== undefined && m.l !== 0 && m.l !== 1) return { ok: false };
  let h = m.h % TAU; if (h > Math.PI) h -= TAU; else if (h <= -Math.PI) h += TAU;
  const pose = { ok: true, x: r1(m.x), z: r1(m.z), h: r2(h), s: Math.min(WORLD_MAX_SPEED, r1(m.s)), j: m.j === 1 || m.j === true };
  if (m.l === 1) pose.l = 1;
  return pose;
}

// ---- the room ----

export const WORLD_MAX = 300; // sockets in the room (200 until 13 Nov 2026: a 250-driver crowd at the Enzo launch)
export const LOAD_IP_HEADER = 'x-load-ip'; // the address a load test names per socket (world-worker.js clientAddr, honoured in the load room only)
export const LOAD_ON_KEY = 'world:load:on'; // the load room's gate: while this KV key exists the load room is open (POST /load-open sets it for 30 min)
export const LOAD_ON_TTL_MS = 10_000; // how long the load room trusts its last read of the gate
export const LOAD_ROOM_MAX = 300; // sockets in the load room (world-worker.js), whatever WORLD_MAX becomes
export const WORLD_IP_MAX = 4; // sockets per client address
export const WORLD_POSE_MAX_HZ = 20; // poses per second per socket, sustained; faster ones are dropped
// A bucket of poses rather than a 1 s window (13 Nov 2026, review R-I1): it refills at WORLD_POSE_MAX_HZ and holds this many, so a
// 10 Hz page whose link stalls for 2 s and then delivers its backlog at once loses nothing (the window dropped from a 1.5 s
// stall), and a clock that holds still only stops the refill. A flood empties it in about half a second and is dropped.
export const WORLD_POSE_BURST = 40;
export const WORLD_SNAPSHOT_MS = 100; // at most one snapshot per 100 ms
// ── Joins, leaves and the count (13 Nov 2026, review R-I2: 250 leaving together sent about 125,000 frames in 2 s and Cloudflare
// closed sockets with 1013). A page that says `batch: true` in hi gets them gathered into one shared `roster` frame per flush,
// { join?: [views], leave?: [ids] }; a page from before keeps the single join and leave frames. The count `n` goes to everyone at
// most once per WORLD_COUNT_MS while it changes, and once more when it settles. A joiner's own ok stays immediate. ──
export const WORLD_COUNT_MS = 1000;
// ── Interest filtering in a crowd (13 Nov 2026, the Enzo launch) ──
// Up to WORLD_NEAR_FROM movers in a zone, everyone there gets every mover's row (the one snapshot, as always). Above it, and
// until the zone falls below WORLD_NEAR_LEAVE (so a crowd hovering at 60 does not flip), each recipient whose page said
// `near: true` in its hi gets its own row, its WORLD_NEAR nearest movers (from its own last pose) and its race mates; a mover stays in its
// set while it stays within rank WORLD_NEAR_KEEP (at most WORLD_NEAR_KEEP in all, by rank), so a car near the edge does not
// flicker in and out. A page from before (no `near`) keeps the full shared snapshot: it would leave dropped cars frozen. The page draws at most 24
// (site peers-math.js DRAW_CAP), so 40 leaves a margin. A mover that leaves a set is named once in the snapshot's `o`, and the
// page puts that car away rather than leaving it frozen where it was last heard.
export const WORLD_NEAR_FROM = 60;
export const WORLD_NEAR_LEAVE = 55;
export const WORLD_NEAR = 40;
export const WORLD_NEAR_KEEP = 48;
export const WORLD_RENAME_SEC = 10;
export const WORLD_BAD_MAX = 3; // bad frames in a row before the socket is closed
export const WORLD_JUMP_MS = 1000; // one teleport flag per second
export const WORLD_PING_MAX_HZ = 2;
export const WORLD_FLOOD_MAX = 100; // frames dropped for rate inside 10 s before the socket is closed as a flood
export const WORLD_FLOOD_WINDOW_MS = 10_000;
export const WORLD_FLOOD_BLOCK_MS = 60_000; // a flooder's address is refused for this long
/** How far the alarm's scheduled time may lead the room's clock (13 Nov 2026, review OG-I1): Date.now() in a busy object moves only
 * between events and ran about 0.5 s behind real time at 250 drivers (review R-I1); 1 s covers twice that. Kept here because the
 * worker's main module may export only functions and classes. */
export const WORLD_ALARM_LEAD_MS = 1000;
export const WORLD_IDLE_MS = 60_000; // nothing heard for this long (the client beats once a second): the socket is dead, drop it
// District colours from the map (content.js), minus the player's own hub green, so your car is always the green one.
// ── Live races (stage two) ──
export const RACE_JOIN_MS = 20_000; // from Race pressed to the grid
export const RACE_GRID = 8; // cars on the grid
export const RACE_GO_LEAD_MS = 3_000; // race.go goes out this long before startsAt (the 3-2-1)
export const RACE_CLOSE_MS = 60_000; // the race closes this long after the first finisher
export const RACE_DEAD_HEAT_MS = 100; // finishes closer than this share a position (compared on the times used, below)
// ── Race times from each driver's own page (13 Nov 2026, the owner's ruling "D") ──
// The page sends `el`, the ms from its own release at Go to each checkpoint and to the finish, on its own clock (performance.now).
// The room uses it when it is plausible and its own stamp (its clock since startsAt, when the message is handled) when it is not,
// or when a page from before sends none. Plausible: a finite number, at least the track's floor for that distance, after the
// driver's last time, no more than RACE_EL_LATE_MS after the room's stamp, and no more than RACE_EL_EARLY_MS before it. The early
// allowance covers the driver's connection delay and the room clock's lag (on the Cloudflare runs: ping up to 440 ms at p99 under
// load, the room's clock up to about 600 ms behind real time); the late one covers the page's start estimate, the room clock's
// 100 ms steps and a lag that grows during the race (the room's stamp then reads short; 450 ms in 20 s while a crowd arrived). A
// page gains nothing by claiming a slower time, so the late bound only has to catch nonsense.
// Round two (13 Nov 2026, review): RACE_EL_EARLY_MS is now the cap. Each driver's own early allowance is what the room measured
// of it: its worst round trip in the last RACE_MEASURE_MS (the page's ping carries the last pong's `now` and how long it held it,
// so the room times the loop on its own clock, its queue included) plus the room's own worst lag in that window (its snapshot timer
// running late), plus RACE_EL_MARGIN_MS for the page's clock estimate and its frames at release and at the gate. A page can make its
// round trip look longer by holding its pings, never shorter, so against a page built to cheat the cap is the bound; against
// everyone else, the measurement is.
export const RACE_EL_EARLY_MS = 1200;
export const RACE_EL_LATE_MS = 700;
export const RACE_EL_MARGIN_MS = 150;
export const RACE_MEASURE_MS = 30_000;
/** Whether the page's `el` is plausible: a finite number at or above the floor, after the driver's last time, and within the
 * allowances of the room's stamp (`early`, the driver's own, defaults to the cap). */
export function raceElOk(el, room, floor, after = -Infinity, early = RACE_EL_EARLY_MS) {
  return typeof el === 'number' && Number.isFinite(el) && el >= floor && el > after && el <= room + RACE_EL_LATE_MS && el >= room - early;
}
/** Whether a gate or finish is refused for its floor (re-check R2-3): only when there is no plausible page time and the room's
 * stamp plus the driver's allowance (the cap for a page that sent no time) is under the floor too. */
export function raceBelowFloor(page, el, room, floor, early) {
  return !page && room + (typeof el === 'number' && Number.isFinite(el) ? early : RACE_EL_EARLY_MS) < floor;
}
/** The time to use: the page's `el` when plausible, else the room's stamp. */
export function raceTime(el, room, floor, after = -Infinity, early = RACE_EL_EARLY_MS) {
  return raceElOk(el, room, floor, after, early) ? el : room;
}
export const RACE_KEEP_MS = 300_000; // a finished race is kept this long for the sheets
export const RACE_MAX_RUN_MS = 300_000; // a race nobody finishes ends on its own this long after the start
export const RACE_MSG_MAX_HZ = 2; // race.open/join/leave per second per socket
// Live races run on the hub's race tracks (every track in the one world, 7 Nov 2026): race.open names the host's track.
// Each one's checkpoint count comes from the registry; a race track that is missing or not open fails the import, so a
// deploy with a broken registry fails loudly rather than racing on a wrong count. WORLD_HUB_TRACK is the track of a race
// opened by a page from before tracks (no raceTracks in its hi, no track in its open), and the only one such pages hear.
export const WORLD_HUB_TRACK = 'realfi-v1';
export const WORLD_RACE_TRACKS = Object.freeze(['realfi-v1', 'lagoon-v2', 'enzo-v1']);
for (const id of WORLD_RACE_TRACKS) if (!raceTrack(id)) throw new Error(`world: the race track ${id} is not open in the registry`);
if (!WORLD_RACE_TRACKS.includes(WORLD_HUB_TRACK)) throw new Error(`world: the hub track ${WORLD_HUB_TRACK} is not a race track`);
export const RACE_CHECKPOINTS = raceTrack(WORLD_HUB_TRACK).checkpoints.length; // RealFi's: a page from before tracks races there
/** "The Lagoon" as it is; "RealFi Raceway" as "the RealFi Raceway". */
const placeOf = id => { const n = raceTrack(id)?.name ?? id; return /^the /i.test(n) ? n : `the ${n}`; };
// ── Zones: the hub and each venue page share the room, but see and hear only their own zone ──
export const ZONE_RE = /^[a-z0-9-]{1,16}$/;
/** Track ids gone from the registry that still name their own zone. A page cached before a relay deploy keeps its old
 * zone, and its poses are in that venue's frame, so they must never reach the hub. A retired id is never a race track. */
export const RETIRED_ZONES = Object.freeze(['lagoon-v1']);
/** A zone is `hub`, a key of src/tracks.json (open or not) or a retired id; anything else is the hub. `ids` is a test seam. */
export const parseZone = (z, ids = TRACK_IDS) => (typeof z === 'string' && ZONE_RE.test(z) && (z === 'hub' || ids.includes(z) || RETIRED_ZONES.includes(z)) ? z : 'hub');
const RACE_ZONE_ERR = { t: 'err', error: 'race_zone', why: 'Live races run at the Raceway for now' };
/** A race.open naming no race track (from a page that knows about tracks): `names` are the race tracks' places. */
const raceTrackErr = ids => ({ t: 'err', error: 'race_track', why: `Live races run on ${ids.map(placeOf).join(' and ').replace(/ and (?=.* and )/g, ', ')}` });
/** A page from before tracks pressing Race while a race it cannot see is open: race_zone, whose words such a page shows. */
const raceOldErr = r => ({ t: 'err', error: 'race_zone', why: `A race is on at ${raceTrack(r.track)?.name ?? 'another track'}. Reload the page to join ${r.state === 'open' ? 'it' : 'the next one'}` });
// One socket per device: a device joining again (a second tab, a reload before the old socket died) closes the older one
const DUP_ERR = { t: 'err', error: 'dup', why: 'This device is driving in another tab' };
// ── Emotes: a wave, a party, fire, a flag, a thumbs up (the page draws them; the room only relays an index) ──
export const EMOTE_COUNT = 5;
export const EMOTE_MAX_HZ = 2; // per socket per second; each one fans out to the room

// ── Car designs: the page saves one per device and sends its index on hi; the room only relays it ──
export const CAR_COUNT = 5; // car, car A, car B, car C, the trophy truck (9 Nov 2026)
/** A car design is an integer 0..CAR_COUNT-1; anything else is absent (null), so an old client simply has none. */
export const parseCar = c => (Number.isInteger(c) && c >= 0 && c < CAR_COUNT ? c : null);
const carOf = p => (p.car !== null && p.car !== undefined ? { car: p.car } : {});

export const COLOURS = ['#22d3ee', '#facc15', '#ec4899', '#3b82f6', '#f97316', '#a78bfa', '#0fb89c', '#94a3b8'];

const msg = (to, m) => [to, m];
/** A message may carry its JSON already built under WIRE (a snapshot built from per-row strings); the shell sends that. */
export const WIRE = Symbol('wire');
/** The k-th smallest value of `a` (1-based; k <= a.length), by quickselect. Reorders `a`. */
export function kth(a, k) {
  let lo = 0, hi = a.length - 1; const want = k - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (want <= j) hi = j; else if (want >= i) lo = i; else return a[want];
  }
  return a[want];
}
/** The text sent for message `m`: its prebuilt JSON, else JSON.stringify. The shell calls it once per distinct message. */
export const wireOf = m => m[WIRE] ?? JSON.stringify(m);

export class Room {
  /** @param {{ownerToken?: string, blocks?: Record<string, number>}} o blocks: kick blocks keyed s:<id> / i:<ipKey> → until ms */
  /** guests: { token: [names] } lets a named person (Shan, say) wear their own reserved name and nothing else */
  /** max: sockets in the room, WORLD_MAX (the shell's load room passes LOAD_ROOM_MAX) */
  constructor({ ownerToken = null, guests = {}, blocks = {}, raceTracks = WORLD_RACE_TRACKS, max = WORLD_MAX } = {}) {
    this.ownerToken = ownerToken;
    this.max = max;
    this.guests = new Map(Object.entries(guests || {}).filter(([t, names]) => t && Array.isArray(names)).map(([t, names]) => [t, new Set(names.map(fold))]));
    this.blocks = { ...blocks };
    this.players = new Map(); // id → player
    this.colourN = 0;
    this.driverN = 0;
    this.lastSnap = -Infinity;
    this.dirty = new Set();
    this.crowded = new Set();
    this.churn = { join: [], leave: [] }; // for batch pages, sent at the next flush
    this.countDirty = false; this.countAt = -Infinity; // the count, sent at most once per WORLD_COUNT_MS // zones in crowd mode (entered above WORLD_NEAR_FROM movers, left below WORLD_NEAR_LEAVE)
    this.race = null; // the live race, if any (see openRace)
    this.raceTracks = [...raceTracks]; // the tracks a race may run on (a test seam; WORLD_RACE_TRACKS)
  }

  /** What a presented token permits: {owner} for Ben's, {allow} for a guest's, nothing otherwise. */
  grant(token) {
    if (!(typeof token === 'string' && token)) return {};
    if (this.ownerToken && token === this.ownerToken) return { owner: true };
    const allow = this.guests.get(token);
    return allow ? { allow } : {};
  }

  joined() { return [...this.players.values()].filter(p => p.joined); }
  online() { return this.joined().length; }
  taken() { return new Set(this.joined().map(p => p.name.toLowerCase())); }
  nextDriver() { this.driverN = (this.driverN % 99) + 1; return String(this.driverN).padStart(2, '0'); }
  blocked(key, now) { const until = this.blocks[key]; if (!until) return false; if (until <= now) { delete this.blocks[key]; return false; } return true; }

  /** A socket arrives, before its hi. */
  open(id, { ipKey }, now) {
    if (this.blocked('s:' + id, now) || this.blocked('i:' + ipKey, now)) return { ok: false, error: 'blocked' };
    if ([...this.players.values()].filter(p => p.ipKey === ipKey).length >= WORLD_IP_MAX) return { ok: false, error: 'ip' };
    if (this.players.size >= this.max) return { ok: false, error: 'full' };
    this.players.set(id, { id, ipKey, since: now, joined: false, name: null, colour: null, zone: 'hub', device: null, car: null, raceTracks: false, nearOk: false, batch: false, others: true, views: [], pose: null, times: [], tokens: WORLD_POSE_BURST, tokensAt: now, pings: [], races: [], emotes: [], dropped: [], lastJump: -Infinity, bad: 0, renamedAt: -Infinity, lastMsg: now });
    return { ok: true };
  }

  /** What the shell stores on the socket so the roster survives hibernation. */
  attachment(id) {
    const p = this.players.get(id);
    return p?.joined ? { id: p.id, name: p.name, colour: p.colour, ipKey: p.ipKey, since: p.since, heardAt: p.lastMsg, ...(p.zone !== 'hub' ? { zone: p.zone } : {}), ...(p.device ? { device: p.device } : {}), ...carOf(p), ...(p.raceTracks ? { rt: 1 } : {}), ...(p.nearOk ? { nr: 1 } : {}), ...(p.batch ? { bt: 1 } : {}), ...(p.others === false ? { oh: 1 } : {}) } : null; // hub, no device, no car and a page from before tracks are the defaults, left out
  }

  /** Rebuild joined players from stored attachments after a wake-up. */
  restore(entries, now = Date.now()) {
    for (const e of entries) {
      if (!e?.id) continue;
      // Last heard is what the attachment says (refreshed every 30 s of messages), else when it joined: a wake-up must not make a dead socket look alive
      this.players.set(e.id, { id: e.id, ipKey: e.ipKey, since: e.since, joined: true, name: e.name, colour: e.colour, zone: parseZone(e.zone), device: parseDevice(e.device), car: parseCar(e.car), raceTracks: e.rt === 1, nearOk: e.nr === 1, batch: e.bt === 1, others: e.oh !== 1, views: [], pose: null, times: [], pings: [], races: [], emotes: [], dropped: [], lastJump: -Infinity, bad: 0, renamedAt: -Infinity, lastMsg: e.heardAt ?? e.since ?? now });
      this.colourN++;
    }
  }

  /** A player joined: pages from before hear the single join now; batch pages in the next roster, built then from the player as it
   * is (so a rename meanwhile is not lost, review RF-M1); the count is due. */
  announceJoin(p) {
    const view = { id: p.id, name: p.name, colour: p.colour, zone: p.zone, ...carOf(p) };
    this.churn.join.push(p.id); this.countDirty = true;
    return this.joined().filter((o) => o.id !== p.id && !o.batch).map((o) => msg(o.id, { t: 'join', ...view }));
  }
  /** A player left: pages from before hear the single leave now; batch pages in the next roster. Its pending join, if any, is
   * dropped, but the leave is always sent: a page that joined meanwhile had it in its ok (review RF-I1). The count is due. */
  announceLeave(id) {
    const k = this.churn.join.indexOf(id);
    if (k >= 0) this.churn.join.splice(k, 1);
    this.churn.leave.push(id);
    this.countDirty = true;
    return this.joined().filter((o) => !o.batch).map((o) => msg(o.id, { t: 'leave', id }));
  }
  /** When the shell should next call flush() for joins, leaves or the count waiting to go out, in ms from `now`, or null. */
  pendingIn(now) {
    let w = null;
    if (this.churn.join.length || this.churn.leave.length) w = Math.max(0, WORLD_SNAPSHOT_MS - (now - this.lastSnap));
    if (this.countDirty) { const c = Math.max(0, WORLD_COUNT_MS - (now - this.countAt)); w = w === null ? c : Math.min(w, c); }
    return w;
  }
  /** The roster frames due now: one shared frame for every batch page, and for a page that is itself among the joiners a copy
   * without its own id (review RF-I2: it was told it had just arrived). Clears the pending joins and leaves. */
  rosterOut() {
    const out = [];
    if (!this.churn.join.length && !this.churn.leave.length) return out;
    const views = this.churn.join.map((id) => this.players.get(id)).filter((p) => p?.joined).map((p) => ({ id: p.id, name: p.name, colour: p.colour, zone: p.zone, ...carOf(p) }));
    const leave = this.churn.leave;
    const frame = (join) => (join.length || leave.length ? { t: 'roster', ...(join.length ? { join } : {}), ...(leave.length ? { leave } : {}) } : null);
    const shared = frame(views), joiners = new Set(views.map((v) => v.id));
    for (const o of this.players.values()) {
      if (!o.joined || !o.batch) continue;
      const m = joiners.has(o.id) ? frame(views.filter((v) => v.id !== o.id)) : shared;
      if (m) out.push(msg(o.id, m));
    }
    this.churn = { join: [], leave: [] };
    return out;
  }
  /** The roster frames and the count due at `now`, to send before any snapshot. */
  churnOut(now) {
    const out = this.rosterOut();
    if (this.countDirty && now - this.countAt >= WORLD_COUNT_MS) { const n = this.count(); for (const o of this.players.values()) if (o.joined) out.push(msg(o.id, n)); this.countDirty = false; this.countAt = now; }
    return out;
  }
  /** Race frames go out at once; any roster change still pending goes just before them, so a page never reads a race frame naming
   * a racer it has not heard join (review RF-M2). */
  withRoster(out) { return out.some(([, m]) => typeof m.t === 'string' && m.t.startsWith('race.')) ? [...this.rosterOut(), ...out] : out; }

  broadcast(m, except = null) { return this.joined().filter(p => p.id !== except).map(p => msg(p.id, m)); }
  /** The same, to one zone only. */
  broadcastZone(m, zone, except = null) { return this.joined().filter(p => p.zone === zone && p.id !== except).map(p => msg(p.id, m)); }
  /** Live-race traffic for race `r`: only the hub hears it, and a race off the hub track only pages that know about tracks. */
  raceCast(m, r = this.race) { return this.joined().filter(p => this.seesRace(p, r)).map(p => msg(p.id, m)); }
  /** Whether player `p` may see (and join) race `r`: in the hub, and on a page that can drive to its track. */
  seesRace(p, r) { return p.zone === 'hub' && (p.raceTracks || r?.track === WORLD_HUB_TRACK); }
  /** Joined players per zone, e.g. { hub: 2, 'lagoon-v1': 1 }; a zone with nobody in it is left out. */
  zones() { const z = {}; for (const p of this.players.values()) if (p.joined) z[p.zone] = (z[p.zone] ?? 0) + 1; return z; }
  /** The head count everyone hears on join, leave and kick. */
  count() { return { t: 'n', online: this.online(), zones: this.zones() }; }

  peerView(p) { return { id: p.id, name: p.name, colour: p.colour, zone: p.zone, ...carOf(p), ...(p.pose ? { x: p.pose.x, z: p.pose.z, h: p.pose.h, s: p.pose.s, ...(p.pose.l ? { l: 1 } : {}) } : {}) }; }

  /** One frame from a socket. Returns the messages to send, whether to close, and when to flush a held snapshot. */
  onMessage(id, raw, now) {
    const p = this.players.get(id);
    if (!p) return { out: [] };
    p.lastMsg = now;
    const bad = () => (++p.bad >= WORLD_BAD_MAX ? { out: [], close: 'bad' } : { out: [] });
    // A frame dropped for rate is free for the sender and billed to us: too many of them and the socket goes, the address rests
    const flooded = () => {
      p.dropped = p.dropped.filter(t => now - t < WORLD_FLOOD_WINDOW_MS);
      p.dropped.push(now);
      if (p.dropped.length <= WORLD_FLOOD_MAX) return { out: [] };
      this.blocks['i:' + p.ipKey] = now + WORLD_FLOOD_BLOCK_MS;
      return { out: [], close: 'flood' };
    };
    const over = (times, hz) => { const keep = times.filter(t => now - t < 1000); times.length = 0; times.push(...keep); if (keep.length >= hz) return true; times.push(now); return false; };
    if (typeof raw !== 'string' || raw.length > WORLD_FRAME_MAX) return bad();
    let m;
    try { m = JSON.parse(raw); } catch { return bad(); }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return bad();
    if (m.t === 'hi' && !p.joined) {
      // The same device already joined: drop the older player first, so its name is free and no count ever shows both
      p.device = parseDevice(m.device);
      const dups = p.device ? this.joined().filter(o => o.device === p.device) : [];
      const dupOut = []; let dupRace = false;
      for (const o of dups) {
        const c = this.close(o.id, now);
        dupOut.push(msg(o.id, DUP_ERR), ...c.out.filter(([, x]) => x.t !== 'n')); // the one count goes out below, after the join
        dupRace ||= !!c.raceChanged;
      }
      p.name = pickName(m.name, { ...this.grant(m.owner), taken: this.taken(), next: () => this.nextDriver() }).name;
      p.colour = COLOURS[this.colourN++ % COLOURS.length];
      p.car = parseCar(m.car);
      p.zone = parseZone(m.zone); // set once, on hi: a venue is its own page, so changing zone is a new socket
      p.raceTracks = m.raceTracks === true; // a page that sends race.open with its track and can drive to any race track
      p.nearOk = m.near === true; // a page that puts away the cars named in a snapshot's o: it may get the crowd's cut
      p.batch = m.batch === true; // a page that reads the roster frame: it gets joins and leaves gathered, once per flush
      p.others = m.others !== false; // a page hiding other drivers gets no pose snapshots (13 Nov 2026); its own car is still sent
      p.joined = true; p.bad = 0;
      const peers = this.joined().filter(o => o !== p).map(o => this.peerView(o));
      const race = this.race && this.race.state !== 'done' && this.seesRace(p, this.race) ? { ...this.raceView(), t: undefined, state: this.race.state, order: this.order() } : null;
      if (race) delete race.t;
      const res = { out: [...dupOut, msg(id, { t: 'ok', id, name: p.name, colour: p.colour, now, peers, zones: this.zones(), race }),
        ...this.announceJoin(p)] };
      if (dups.length) res.closeOthers = dups.map(o => ({ id: o.id, reason: 'dup' })); // the shell closes these sockets
      if (dupRace) res.raceChanged = true;
      return res;
    }
    if (m.t === 'ping') {
      if (over(p.pings, WORLD_PING_MAX_HZ)) return flooded();
      // the round trip on the room's own clock: from the pong it sent (`back`, checked against the one it did send) to this ping,
      // less the time the page says it held it; a forged or negative one measures nothing
      const held = m.held;
      if (p.pongAt != null && m.back === p.pongAt && typeof held === 'number' && Number.isFinite(held) && held >= 0) {
        const rtt = now - m.back - held;
        if (rtt >= 0 && rtt <= 10_000) (p.rtts ||= []).push([now, rtt]);
        if (p.rtts?.length > 8) p.rtts.shift();
      }
      p.pongAt = now;
      return { out: [msg(id, { t: 'pong', now, echo: m.echo })] };
    }
    if (!p.joined) return bad();
    if (m.t === 'p') {
      const pose = parsePose(m);
      if (!pose.ok) return bad();
      p.bad = 0;
      // the pose bucket: refilled at WORLD_POSE_MAX_HZ since the last pose (a clock that steps back refills nothing), up to the burst
      if (p.tokensAt === undefined) { p.tokens = WORLD_POSE_BURST; p.tokensAt = now; } // restored after a wake-up
      p.tokens = Math.min(WORLD_POSE_BURST, p.tokens + Math.max(0, now - p.tokensAt) * WORLD_POSE_MAX_HZ / 1000); p.tokensAt = Math.max(p.tokensAt, now);
      if (p.tokens < 1) return flooded(); // dropped; a sustained flood closes the socket
      p.tokens -= 1;
      if (pose.j) { if (now - p.lastJump < WORLD_JUMP_MS) pose.j = false; else p.lastJump = now; }
      pose.at = now; // when it arrived: the row's age is measured from here
      p.pose = pose;
      this.dirty.add(id);
      const wait = WORLD_SNAPSHOT_MS - (now - this.lastSnap);
      if (wait > 0 && this.flushDue == null) this.flushDue = now + wait; // when the held snapshot should go: how late it goes is the room's lag
      return wait <= 0 ? this.flush(now) : { out: [], flushIn: wait };
    }
    if (m.t === 'name') {
      p.bad = 0;
      if (now - p.renamedAt < WORLD_RENAME_SEC * 1000) return { out: [msg(id, { t: 'err', error: 'rate' })] };
      p.renamedAt = now;
      const taken = this.taken(); taken.delete(p.name.toLowerCase());
      const pick = pickName(m.name, { ...this.grant(m.owner), taken, next: () => this.nextDriver(), keep: p.name });
      p.name = pick.name;
      const asked = typeof m.name === 'string' ? m.name.slice(0, 40) : '';
      const named = pick.reason ? { t: 'named', name: p.name, reason: pick.reason, asked } : { t: 'named', name: p.name };
      return { out: [msg(id, named), ...this.broadcast({ t: 'rename', id, name: p.name }, id)] };
    }
    if (m.t === 'others') { // show or hide other drivers without reconnecting
      if (typeof m.show !== 'boolean') return bad();
      p.bad = 0;
      if (m.show && !p.others) p.nearSet = null; // shown again: its first cut names every car outside it, as on joining
      p.others = m.show; // the latest always wins (review H-1): a toggle over the rate still sets the state, it only counts toward a flood
      return over(p.views ||= [], 2) ? flooded() : { out: [] };
    }
    if (m.t === 'emote') {
      if (!Number.isInteger(m.e) || m.e < 0 || m.e >= EMOTE_COUNT) return bad();
      p.bad = 0;
      if (over(p.emotes, EMOTE_MAX_HZ)) return flooded();
      return { out: this.broadcastZone({ t: 'emote', id, e: m.e }, p.zone, id) };
    }
    if (m.t === 'race.open' || m.t === 'race.join' || m.t === 'race.leave') {
      p.bad = 0;
      if (over(p.races, RACE_MSG_MAX_HZ)) return flooded(); // each one fans out to the whole room
      const res = m.t === 'race.open' ? this.openRace(id, now, m.track) : m.t === 'race.join' ? this.joinRace(id, now) : this.leaveRace(id, now);
      return { ...res, out: this.withRoster(res.out) };
    }
    if (m.t === 'race.cp' || m.t === 'race.fin') {
      const res = m.t === 'race.cp' ? this.checkpoint(id, m.i, now, m.el) : this.finish(id, m.ms, now, m.el);
      if (res === 'bad') return bad();
      p.bad = 0;
      return { ...res, out: this.withRoster(res.out) };
    }
    return bad();
  }

  // ── Live races: one at a time, in memory (the shell persists it) ──
  /** The grid in slot order, names as the room knows them now. */
  grid() {
    if (!this.race) return [];
    return [...this.race.entrants].map(([id, e]) => ({ id, name: this.players.get(id)?.name ?? e.name, slot: e.slot })).sort((a, b) => a.slot - b.slot);
  }
  raceView() { const r = this.race; return { t: 'race.open', id: r.id, host: r.host, name: r.hostName, track: r.track, startsAt: r.startsAt, grid: this.grid() }; }
  /** The checkpoint count of race `r`'s track. */
  raceCps(r) { return raceTrack(r.track).checkpoints.length; }
  /** Race pressed: a new race on `track` (the host's active track) with this player in slot 1, or a join if one is open.
   * A page from before tracks sends none and races on WORLD_HUB_TRACK; a page that knows tracks must name a race track. */
  openRace(id, now, track) {
    const p = this.players.get(id);
    if (p.zone !== 'hub') return { out: [msg(id, RACE_ZONE_ERR)] };
    if (this.race && this.race.state === 'open') return this.joinRace(id, now);
    if (this.race && this.race.state !== 'done') return { out: [msg(id, this.seesRace(p, this.race) ? { t: 'err', error: 'race_running' } : raceOldErr(this.race))] };
    if (!p.raceTracks) track = WORLD_HUB_TRACK; // a page that did not announce tracks races on RealFi, whatever it sends: it could not see a race anywhere else
    if (typeof track !== 'string' || !this.raceTracks.includes(track) || !raceTrack(track)) return { out: [msg(id, raceTrackErr(this.raceTracks))] };
    this.race = { id: crypto.randomUUID().slice(0, 8), host: id, hostName: p.name, track, state: 'open', openedAt: now, startsAt: now + RACE_JOIN_MS, entrants: new Map([[id, { slot: 1, name: p.name, cps: [], fin: null, dnf: false }]]), firstFinAt: null, endedAt: null };
    return { out: this.raceCast(this.raceView()), raceChanged: true };
  }
  joinRace(id) {
    const r = this.race, p = this.players.get(id);
    if (p.zone !== 'hub') return { out: [msg(id, RACE_ZONE_ERR)] };
    if (!r || r.state === 'done') return { out: [msg(id, { t: 'err', error: 'race_none' })] };
    if (!this.seesRace(p, r)) return { out: [msg(id, raceOldErr(r))] };
    if (r.state !== 'open') return { out: [msg(id, { t: 'err', error: 'race_running' })] };
    if (r.entrants.has(id)) return { out: [] };
    const used = new Set([...r.entrants.values()].map(e => e.slot));
    let slot = 1; while (used.has(slot)) slot++;
    if (slot > RACE_GRID) return { out: [msg(id, { t: 'err', error: 'race_full' })] };
    r.entrants.set(id, { slot, name: p.name, cps: [], fin: null, dnf: false });
    return { out: this.raceCast({ t: 'race.grid', id: r.id, grid: this.grid() }), raceChanged: true };
  }
  /** Off the grid before Go (the slot is freed); a DNF once running. */
  leaveRace(id, now = 0) {
    const r = this.race;
    if (!r || !r.entrants.has(id)) return { out: [] };
    if (r.state === 'open' || r.state === 'countdown') {
      r.entrants.delete(id);
      if (r.state === 'countdown' && r.entrants.size === 0) { this.race = null; return { out: this.raceCast({ t: 'race.cancel', id: r.id, why: 'Nobody left' }, r), raceChanged: true }; }
      return { out: this.raceCast({ t: 'race.grid', id: r.id, grid: this.grid() }), raceChanged: true };
    }
    const e = r.entrants.get(id);
    if (r.state === 'running' && !e.fin && !e.dnf) {
      e.dnf = true;
      const done = [...r.entrants.values()].every(x => x.fin || x.dnf);
      return { out: done ? this.endRace(now) : this.raceCast({ t: 'race.pos', id: r.id, order: this.order() }), raceChanged: true };
    }
    return { out: [] };
  }
  /** The race as plain data for the shell to persist (entrants as pairs), and back. */
  raceState() { const r = this.race; return r ? { ...r, entrants: [...r.entrants] } : null; }
  restoreRace(st, now = Date.now()) {
    this.race = st && typeof st === 'object' && Array.isArray(st.entrants) ? { ...st, track: st.track ?? WORLD_HUB_TRACK, entrants: new Map(st.entrants) } : null; // stored before tracks: RealFi
    if (this.race && !(this.raceTracks.includes(this.race.track) && raceTrack(this.race.track))) this.race = null; // a track no longer raced
    const r = this.race;
    if (!r || r.state === 'done') return { out: [] };
    // After a restart nobody keeps their socket id: entrants who have not come back are out of the race
    for (const [id, e] of r.entrants) if (!this.players.get(id)?.joined) { if (r.state === 'running') e.dnf = true; else r.entrants.delete(id); }
    if (r.state === 'running' && [...r.entrants.values()].every(e => e.fin || e.dnf)) return { out: this.endRace(now) };
    if (r.state !== 'running' && r.entrants.size === 0) { this.race = null; return { out: [] }; }
    return { out: [] };
  }

  /** When the shell's alarm should next call timers(): the go/cancel moment, the start, the close after the first
   * finisher, or when a done race is forgotten. */
  due() {
    const r = this.race;
    if (!r) return null;
    if (r.state === 'open') return r.startsAt - RACE_GO_LEAD_MS;
    if (r.state === 'countdown') return r.startsAt;
    if (r.state === 'running') return Math.min(r.startsAt + RACE_MAX_RUN_MS, r.firstFinAt == null ? Infinity : r.firstFinAt + RACE_CLOSE_MS);
    return r.endedAt + RACE_KEEP_MS;
  }
  /** Run every timer due by `now`. A field of one is cancelled when its countdown would have started. */
  timers(now) {
    const out = [];
    let raceChanged = false;
    for (let guard = 0; guard < 8; guard++) {
      const d = this.due(), r = this.race;
      if (d == null || d > now) break;
      raceChanged = true;
      if (r.state === 'open') {
        if (r.entrants.size < 2) { out.push(...this.raceCast({ t: 'race.cancel', id: r.id, why: 'Nobody joined' }, r)); this.race = null; }
        else { r.state = 'countdown'; out.push(...this.raceCast({ t: 'race.go', id: r.id, startsAt: r.startsAt })); }
      } else if (r.state === 'countdown') {
        if (r.entrants.size === 0) { out.push(...this.raceCast({ t: 'race.cancel', id: r.id, why: 'Nobody left' }, r)); this.race = null; }
        else r.state = 'running';
      }
      else if (r.state === 'running') out.push(...this.endRace(now));
      else this.race = null;
    }
    return { out: this.withRoster(out), raceChanged };
  }
  endRace(now) {
    const r = this.race;
    r.state = 'done'; r.endedAt = now;
    for (const e of r.entrants.values()) if (!e.fin) e.dnf = true;
    return this.raceCast({ t: 'race.end', id: r.id, order: this.order(), dnf: [...r.entrants].filter(([, e]) => e.dnf).map(([id]) => id) });
  }
  /** The room's lag: how late its own snapshot timer ran, kept for RACE_MEASURE_MS. */
  noteLag(now, ms) {
    (this.lags ||= []).push([now, ms]);
    while (this.lags.length && now - this.lags[0][0] > RACE_MEASURE_MS) this.lags.shift();
  }
  /** A driver's early allowance: its worst measured round trip and the room's worst lag in the last RACE_MEASURE_MS, plus the
   * margin, capped at RACE_EL_EARLY_MS; the cap when nothing of it was measured. */
  raceAllowance(id, now) {
    const rtts = (this.players.get(id)?.rtts ?? []).filter(([t]) => now - t <= RACE_MEASURE_MS);
    if (!rtts.length) return RACE_EL_EARLY_MS;
    const lag = (this.lags ?? []).filter(([t]) => now - t <= RACE_MEASURE_MS).reduce((m, [, v]) => Math.max(m, v), 0);
    return Math.min(RACE_EL_EARLY_MS, Math.max(...rtts.map(([, v]) => v)) + lag + RACE_EL_MARGIN_MS);
  }
  /** A checkpoint from an entrant: only the next one counts; repeats and skips are ignored (lag, a backed-over gate). */
  checkpoint(id, i, now, el) {
    const r = this.race;
    if (!r || !r.entrants.has(id)) return 'bad';
    const e = r.entrants.get(id);
    if (r.state !== 'running' || e.fin || e.dnf) return { out: [] };
    if (!Number.isInteger(i) || i !== e.cps.length + 1 || i > this.raceCps(r)) return { out: [] };
    // the floor: the checkpoint's distance from the line at the track's segment speed ceiling, which no car exceeds; from the grid
    // a car also has to reach the line first, from a standstill, so an honest time is always above it
    const t = raceTrack(r.track), floor = (t.checkpoints[i - 1] / t.segMaxSpeed) * 1000;
    const room = now - r.startsAt, early = this.raceAllowance(id, now), page = raceElOk(el, room, floor, e.cps.at(-1) ?? -Infinity, early);
    // review RT-I1: a gate under the floor is refused, as an out-of-order one is (the registry holds no gate positions, so the room
    // cannot check where the car is); refused only when no plausible page time clears it and neither does the room's stamp plus
    // the driver's allowance (re-check R2-3: a stamp read short by the room's lag must not strand an honest driver)
    if (raceBelowFloor(page, el, room, floor, early)) return { out: [] };
    e.cps.push(page ? el : room); (e.cpsRoom ||= []).push(room); e.page = (e.page ?? true) && page;
    return { out: this.raceCast({ t: 'race.pos', id: r.id, order: this.order() }), raceChanged: true };
  }
  /** The finish line, after every checkpoint. `ms` is the lap time the car measured, for the card only; the order is by the
   * time used (raceTime: the page's elapsed time when plausible, else the room's). The race ends at once when nobody is left. */
  finish(id, ms, now, el) {
    const r = this.race;
    if (!r || !r.entrants.has(id)) return 'bad';
    const e = r.entrants.get(id);
    if (r.state !== 'running' || e.fin || e.dnf || e.cps.length < this.raceCps(r)) return { out: [] };
    // the floor: the track's own lap floor (the board refuses a lap under it), and from the grid a race is that lap and more;
    // a finish under it by either clock is refused (review RT-I1)
    const floor = raceTrack(r.track).minMs, room = now - r.startsAt, early = this.raceAllowance(id, now);
    const page = raceElOk(el, room, floor, e.cps.at(-1) ?? -Infinity, early);
    if (raceBelowFloor(page, el, room, floor, early)) return { out: [] };
    e.fin = { at: page ? el : room, room, ms: Number.isFinite(ms) && ms > 0 && ms <= 600_000 ? Math.round(ms) : null };
    e.page = (e.page ?? true) && page;
    if (r.firstFinAt == null) r.firstFinAt = now;
    const done = [...r.entrants.values()].every(x => x.fin || x.dnf);
    return { out: done ? this.endRace(now) : this.raceCast({ t: 'race.pos', id: r.id, order: this.order() }), raceChanged: true };
  }
  /** Running order: finishers first by the time used, then the furthest checkpoint, earliest first; DNFs last.
   * Finishes within RACE_DEAD_HEAT_MS of the one ahead share its position. */
  order() {
    const r = this.race;
    if (!r) return [];
    // page times only when every racer still in it that has a time gave a plausible page time for each one; else the room's
    // stamps for everyone, so nobody is favoured by another's connection (review RT-M3). A race stored before keeps its times.
    const live = [...r.entrants.values()].filter(e => !e.dnf && (e.cps.length || e.fin));
    const byPage = live.every(e => e.page !== false);
    const roomOf = e => (e.fin ? (e.fin.room ?? e.fin.at) : (e.cpsRoom?.at(-1) ?? e.cps.at(-1) ?? null));
    const rows = [...r.entrants].map(([id, e]) => ({ id, name: this.players.get(id)?.name ?? e.name, cp: e.cps.length, at: byPage ? (e.fin ? e.fin.at : (e.cps.at(-1) ?? null)) : roomOf(e), ms: e.fin?.ms ?? null, fin: !!e.fin, dnf: e.dnf, slot: e.slot }));
    rows.sort((a, b) => (a.dnf - b.dnf) || (b.fin - a.fin) || (a.fin ? a.at - b.at : (b.cp - a.cp) || ((a.at ?? Infinity) - (b.at ?? Infinity)) || (a.slot - b.slot)));
    let lead = null; // the first finisher of the current dead-heat group
    rows.forEach((x, i) => {
      if (x.fin && lead && x.at - lead.at <= RACE_DEAD_HEAT_MS) x.pos = lead.pos;
      else { x.pos = i + 1; lead = x.fin ? x : null; }
    });
    return rows.map(({ slot, ...x }) => x);
  }

  /** Send the held snapshots (movers since the last one): one per zone that has movers, to that zone's players only.
   * The movers are grouped by zone in one pass over `dirty`; nothing per zone is kept between flushes. In a zone with more
   * than WORLD_NEAR_FROM movers (players with a pose) each recipient gets its own cut instead (nearSnap). */
  flush(now) {
    if (this.flushDue != null) { this.noteLag(now, Math.max(0, now - this.flushDue)); this.flushDue = null; }
    const churn = this.churnOut(now);
    if (!this.dirty.size) return { out: churn };
    const snaps = new Map(); // zone → { t: 's', now, p }
    for (const id of this.dirty) {
      const q = this.players.get(id);
      if (!q?.pose) continue;
      // [id, x, z, h, s, j, l, age]. l (1 on a bridge deck, else 0) is always there now, so the age can follow it without a page
      // from before ever reading an age as a level; age is the ms the pose waited in the room, so a page can time each pose
      // from when it arrived here rather than when the snapshot reached it (13 Nov 2026)
      const row = [q.id, q.pose.x, q.pose.z, q.pose.h, q.pose.s, q.pose.j ? 1 : 0, q.pose.l ? 1 : 0, Math.max(0, Math.round(now - (q.pose.at ?? now)))];
      const s = snaps.get(q.zone);
      if (s) s.p.push(row); else snaps.set(q.zone, { t: 's', now, p: [row] });
    }
    this.dirty.clear();
    this.lastSnap = now;
    const movers = new Map(); // zone → players with a pose, in the room's order
    for (const o of this.players.values()) if (o.joined && o.pose && snaps.has(o.zone)) { const l = movers.get(o.zone); if (l) l.push(o); else movers.set(o.zone, [o]); }
    for (const [z, l] of movers) {
      if (l.length > WORLD_NEAR_FROM) this.crowded.add(z);
      else if (l.length < WORLD_NEAR_LEAVE) this.crowded.delete(z);
    }
    const crowd = new Map(); // zone → { rows: id → [row, its JSON] } for a zone in crowd mode, built when first needed
    const out = [];
    out.push(...churn);
    for (const o of this.players.values()) {
      const s = o.joined && o.others !== false && snaps.get(o.zone); // a page hiding other drivers gets no snapshots at all
      if (!s) continue;
      if (!o.nearOk || !this.crowded.has(o.zone)) { o.nearSet = null; out.push(msg(o.id, s)); continue; }
      let c = crowd.get(o.zone);
      if (!c) crowd.set(o.zone, (c = { rows: new Map(s.p.map(row => [row[0], [row, JSON.stringify(row)]])) }));
      const m = this.nearSnap(o, s, movers.get(o.zone), c.rows);
      if (m) out.push(msg(o.id, m));
    }
    return { out };
  }

  /** Recipient `o`'s cut of zone snapshot `s` in a crowd: its own row, the rows of its set (the WORLD_NEAR nearest movers, plus
   * last flush's members still within WORLD_NEAR_KEEP, plus race mates), and in `o` the ids that left its set (on its first
   * cut, every mover outside it). Null when it has nothing to hear. `rows` maps each mover this flush to [row, its JSON], built
   * once per flush. Rows go own first, then the set in the room's order. */
  nearSnap(o, s, movers, rows) {
    const set = new Set(), prev = o.nearSet;
    if (!o.pose) { for (let i = 0; i < movers.length && set.size < WORLD_NEAR; i++) if (movers[i] !== o) set.add(movers[i].id); } // nowhere yet: the first 40
    else {
      const n = movers.length, d = this.nearBuf?.length >= 2 * n ? this.nearBuf : (this.nearBuf = new Float64Array(2 * n + 64));
      const ox = o.pose.x, oz = o.pose.z;
      for (let i = 0; i < n; i++) { const q = movers[i]; const dx = q.pose.x - ox, dz = q.pose.z - oz; d[i] = q === o ? Infinity : dx * dx + dz * dz; }
      // The 48th and the 40th smallest: select the 48th in a copy (its first 48 are then the 48 smallest), the 40th among those
      const c = d.subarray(n, 2 * n); c.set(d.subarray(0, n));
      const others = n - 1;
      const vKeep = others > WORLD_NEAR_KEEP ? kth(c, WORLD_NEAR_KEEP) : Infinity;
      const vIn = others > WORLD_NEAR ? kth(others > WORLD_NEAR_KEEP ? c.subarray(0, WORLD_NEAR_KEEP) : c.subarray(0, n), WORLD_NEAR) : Infinity;
      let less = 0; if (vIn !== Infinity) for (let i = 0; i < n; i++) if (d[i] < vIn) less++;
      let ties = WORLD_NEAR - less; // equal to the 40th: the first ones in the room's order
      const kept = []; // last flush's members outside the nearest 40 but within the keep distance
      for (let i = 0; i < n; i++) {
        const di = d[i];
        if (di > vKeep || movers[i] === o) continue;
        if (di < vIn || (di === vIn && ties-- > 0)) set.add(movers[i].id);
        else if (prev && prev.has(movers[i].id)) kept.push(i);
      }
      if (kept.length > WORLD_NEAR_KEEP - set.size) kept.sort((a, b) => d[a] - d[b] || a - b); // by rank, then the room's order
      for (let k = 0; k < kept.length && set.size < WORLD_NEAR_KEEP; k++) set.add(movers[kept[k]].id);
    }
    const r = this.race;
    if (r && r.state !== 'done' && r.entrants.has(o.id)) for (const id of r.entrants.keys()) if (id !== o.id && this.players.get(id)?.zone === o.zone) set.add(id); // quiet this flush or not: never put away
    const gone = [];
    if (prev) { for (const id of prev) if (!set.has(id) && this.players.has(id)) gone.push(id); }
    else for (const q of movers) if (q !== o && !set.has(q.id)) gone.push(q.id);
    o.nearSet = set;
    const p = [], txt = [];
    const own = rows.get(o.id);
    if (own) { p.push(own[0]); txt.push(own[1]); }
    for (const id of set) { const r = rows.get(id); if (r) { p.push(r[0]); txt.push(r[1]); } } // only those that moved this flush
    if (!p.length && !gone.length) return null;
    const m = gone.length ? { t: 's', now: s.now, p, o: gone } : { t: 's', now: s.now, p };
    m[WIRE] = `{"t":"s","now":${JSON.stringify(s.now)},"p":[${txt.join(',')}]${gone.length ? `,"o":${JSON.stringify(gone)}` : ''}}`;
    return m;
  }

  /** A socket went away. */
  close(id, now = Date.now()) {
    const p = this.players.get(id);
    if (!p) return { out: [] };
    const race = p.joined ? this.leaveRace(id, now) : { out: [] }; // off the grid, or a DNF, before the roster forgets them
    this.players.delete(id);
    this.dirty.delete(id);
    if (!p.joined) return { out: [] };
    const leaving = this.announceLeave(id); // queued first, so a race frame below goes out after the roster that drops the leaver
    return { out: [...this.withRoster(race.out.filter(([to]) => to !== id)), ...leaving], raceChanged: !!race.raceChanged };
  }

  /** Drop sockets nothing has been heard from for WORLD_IDLE_MS: browsers killed without a close frame. The shell closes them. */
  reap(now) {
    const dead = [...this.players.values()].filter(p => now - p.lastMsg > WORLD_IDLE_MS).map(p => p.id);
    const out = [];
    for (const id of dead) out.push(...this.close(id, now).out);
    return { closed: dead, out };
  }

  /** An announcement from the race worker (a new #1 lap): everyone joined hears it, for the fireworks. */
  announce(m) {
    if (!m || typeof m !== 'object' || m.t !== 'record') return { ok: false, out: [] };
    const name = typeof m.name === 'string' ? m.name.trim() : '';
    const ms = Number(m.ms), track = typeof m.track === 'string' ? m.track.slice(0, 40) : '';
    if (!name || name.length > 20 || !Number.isFinite(ms) || ms <= 0) return { ok: false, out: [] };
    const trackName = typeof m.trackName === 'string' && m.trackName.length <= 40 ? m.trackName : null;
    return { ok: true, out: this.broadcast({ t: 'record', name, ms: Math.round(ms), track, ...(trackName ? { trackName } : {}) }) };
  }

  /** For the admin: who's here (no addresses). */
  who() { return this.joined().map(p => ({ id: p.id, name: p.name, colour: p.colour, zone: p.zone, x: p.pose?.x ?? null, z: p.pose?.z ?? null, since: p.since })); }

  /** Block matching players (by id, or by name ignoring case and a " (2)" suffix) for `minutes` and drop them. The shell closes the sockets. */
  kick({ id, name } = {}, minutes, now) {
    const base = n => n.trim().toLowerCase().replace(/ \(\d+\)$/, '');
    const key = typeof name === 'string' ? base(name) : null;
    const hits = this.joined().filter(p => (id && p.id === id) || (key && base(p.name) === key));
    const until = now + Math.max(1, Number(minutes) || 60) * 60_000;
    const out = [];
    for (const p of hits) { this.blocks['s:' + p.id] = until; this.blocks['i:' + p.ipKey] = until; out.push(...this.close(p.id).out); }
    return { closed: hits.map(p => p.id), blocks: { ...this.blocks }, out };
  }
}
