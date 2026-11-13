// The load tool's rules, kept apart from its sockets so the test suite can check them (test/world-load-tool.test.js).

const KEY_RE = /^[0-9a-f]{16}$/;

/** The address each driver's socket opens. For the load room (?room=load) the key comes from the env var LOAD_KEY, never from
 * the command line (a key in --url would sit in shell history), and is added here. Any other address is used as given. */
export function socketUrl(url, env = process.env) {
  const u = new URL(url);
  if (u.searchParams.get('room') !== 'load') return url;
  if (u.searchParams.has('key')) throw new Error('put the load key in the env var LOAD_KEY, not in --url');
  const k = env.LOAD_KEY;
  if (!KEY_RE.test(k ?? '')) throw new Error('room=load needs LOAD_KEY: 16 hex from GET /load-key (admin header)');
  u.searchParams.set('key', k);
  return u.toString();
}

/** Local hosts always; any other only with --remote-ok. */
export function hostAllowed(url, remoteOk) {
  return remoteOk || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname);
}

export const MAIN_PING_P95_MS = 250; // the main room's watch socket: stop when its ping p95 passes this
export const BUSY_MAX = 3; // a remote run starts only while the main room holds this many or fewer

/** The main room's socket address on the same host: the load URL without room and key. */
export function mainUrl(url) {
  const u = new URL(url);
  u.searchParams.delete('room'); u.searchParams.delete('key');
  return u.toString();
}
/** GET /presence on the same host, over http(s). */
export function presenceUrl(url) {
  const u = new URL(url.replace(/^ws/, 'http'));
  return `${u.protocol}//${u.host}/presence`;
}
/** Why a run must not start: a remote run while the main room holds more than BUSY_MAX (real visitors), unless --busy-ok. */
export function startRefusal({ online, remote, busyOk }) {
  if (!remote || busyOk) return null;
  if (!Number.isFinite(online)) return 'could not read the main room\'s /presence; not starting (--busy-ok to override)';
  return online > BUSY_MAX ? `the main room has ${online} people in it, more than ${BUSY_MAX}: run in a quiet hour (--busy-ok to override)` : null;
}
/** --no-main-watch is for local runs only. */
export const mainWatchRefusal = ({ remote, noMainWatch }) => (remote && noMainWatch ? '--no-main-watch is for local runs only: a remote run always watches the main room' : null);

/** Why a run stops after step `r`, or null to carry on: ping p95 over 500 ms, relay p95 over 1 s, or any server close but 1000;
 * and on the main room's watch socket (r.main), ping p95 over 250 ms, a refusal or a close. */
export function abortWhy(r) {
  const why = [];
  const m = r.main;
  if (m) {
    if (m.pingMs?.p95 != null && m.pingMs.p95 > MAIN_PING_P95_MS) why.push(`the main room ping p95 ${m.pingMs.p95} ms is over ${MAIN_PING_P95_MS} ms`);
    if (m.refused) why.push('the main room refused the watch socket');
    if (m.closed) why.push(`the main room closed the watch socket (${m.closed})`);
  }
  if (r.rttMs?.p95 != null && r.rttMs.p95 > 500) why.push(`ping p95 ${r.rttMs.p95} ms is over 500 ms`);
  if (r.relayMs?.p95 != null && r.relayMs.p95 > 1000) why.push(`relay p95 ${r.relayMs.p95} ms is over 1 s`);
  const closes = Object.entries(r.serverClosed ?? {}).filter(([k]) => k.split(' ')[0] !== '1000');
  if (closes.length) why.push(`the server closed sockets: ${closes.map(([k, n]) => `${k} ×${n}`).join(', ')}`);
  return why.length ? why.join('; ') : null;
}

/** The observer's line for the report: never closed, or each close with its code, reason and when. */
export function observerReport({ joined, closes }) {
  if (!joined) return 'observer: never got its ok';
  if (!closes.length) return 'observer: in the load room for the whole run, never closed';
  return `observer: CLOSED ${closes.length} time${closes.length > 1 ? 's' : ''}: ${closes.map(c => `${`${c.code} ${c.reason || ''}`.trim()} at ${c.when}`).join('; ')}`;
}

const wrapAngle = a => Math.atan2(Math.sin(a), Math.cos(a));
/** The point `s` metres round the line `L` ({ len, step, p: [[x, z, h, v, l?], …] }), `lat` metres right of it, interpolated
 * between its points (position, heading the short way round, speed); `l` is the level of the point before. */
export function lineAt(L, s, lat) {
  const n = L.p.length, u = (((s % L.len) + L.len) % L.len) / L.step, i = Math.floor(u) % n, f = u - Math.floor(u);
  const a = L.p[i], b = L.p[(i + 1) % n];
  const h = a[2] + wrapAngle(b[2] - a[2]) * f;
  const x = a[0] + (b[0] - a[0]) * f, z = a[1] + (b[1] - a[1]) * f;
  return { x: x + Math.cos(h) * lat, z: z - Math.sin(h) * lat, h, v: a[3] + (b[3] - a[3]) * f, l: a[4] === 1 ? 1 : 0 };
}

/** One line of world-load's --truth log: the pose a car sent, with its room id and the epoch ms it was sent (performance.timeOrigin
 * + performance.now(), the clock world-record.mjs writes as `ep`, so the two files join on id and time). */
export const truthLine = (id, ep, m) => JSON.stringify([id, Math.round(ep * 100) / 100, m.x, m.z, m.h, m.s, m.l === 1 ? 1 : 0]);

/** The most frames counted in any one second (`perSecond`: second → count) from `fromMs` to `toMs`. */
export function worstSecond(perSecond, fromMs, toMs) {
  let w = 0;
  for (const [s, n] of perSecond) if (s * 1000 >= Math.floor(fromMs / 1000) * 1000 && s * 1000 <= toMs) w = Math.max(w, n);
  return w;
}
