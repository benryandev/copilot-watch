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

/** Why a run stops after step `r`, or null to carry on: ping p95 over 500 ms, relay p95 over 1 s, or any server close but 1000. */
export function abortWhy(r) {
  const why = [];
  if (r.rttMs?.p95 != null && r.rttMs.p95 > 500) why.push(`ping p95 ${r.rttMs.p95} ms is over 500 ms`);
  if (r.relayMs?.p95 != null && r.relayMs.p95 > 1000) why.push(`relay p95 ${r.relayMs.p95} ms is over 1 s`);
  const closes = Object.entries(r.serverClosed ?? {}).filter(([k]) => k.split(' ')[0] !== '1000');
  if (closes.length) why.push(`the server closed sockets: ${closes.map(([k, n]) => `${k} ×${n}`).join(', ')}`);
  return why.length ? why.join('; ') : null;
}
