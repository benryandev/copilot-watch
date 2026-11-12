import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMP, parseEntry, parseHandle, netOf, dkOf, entryKey, countKey, lookupsAllKey, resolveHandle, handleCompApi, elide } from '../src/comp.js';
import { RACE_ORIGINS, hashHex } from '../src/race.js';
import { openTracks } from '../src/race-tracks.js';
import registry from '../src/tracks.json' with { type: 'json' };
import handler from '../src/worker.js';
import { memKV } from './kv-mem.js';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/comp-addresses.json', import.meta.url)));
const O = RACE_ORIGINS[0], DEV = 'a'.repeat(32), DEV2 = 'b'.repeat(32);
const all = openTracks(registry, []); // enzo-v1 is closed in the default registry; tests open it through the lookup
const lookup = id => all[id] ?? null;
const NOW = Date.UTC(2026, 10, 20);
const env = () => ({ KV: memKV() });
const req = (method, path, { body, origin = O, ip = '9.9.9.9' } = {}) => new Request(`https://w${path}`, {
  method, headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json', 'cf-connecting-ip': ip },
  ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
const good = (over = {}) => ({ comp: COMP.id, device: DEV, name: 'Enzo', x: '@enzo_f', wallet: FIX.benryan, follows: true, adult: true, ...over });
const enter = (e, body, o = {}) => handleCompApi(req('POST', '/comp/enter', { body, ip: o.ip, origin: o.origin }), e, { now: NOW, lookup, ...o });
const entered = async (e, device = DEV, o = {}) => (await (await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${device}`), e, { now: NOW, lookup, ...o })).json()).entered;
const err = async r => (await r.json()).error;
const handleFetch = (address = FIX.benryan, name = 'benryan') => async url => {
  assert.equal(String(url), `https://api.handle.me/handles/${name}`);
  return new Response(JSON.stringify({ name, resolved_addresses: { ada: address } }), { status: 200 });
};

test('parseEntry trims a pasted trailing space from x and wallet', () => {
  const r = parseEntry({ device: DEV, name: 'Enzo', x: ' @enzo_f ', wallet: ` ${FIX.benryan}\n`, follows: true, adult: true });
  assert.equal(r.ok, true); assert.equal(r.entry.x, 'enzo_f'); assert.equal(r.entry.wallet, FIX.benryan);
  assert.equal(parseEntry({ device: DEV, name: 'Enzo', x: 'a', wallet: ' $BenRyan ', follows: true, adult: true }).entry.handle, 'benryan');
});

test('keys', async () => {
  assert.equal(entryKey(COMP, 'abc'), 'comp:enzo-2026:entry:abc');
  assert.equal(countKey(COMP), 'comp:enzo-2026:count');
});

test('refusals come in the specified order', async () => {
  const e = env();
  let r = await enter(e, good(), { origin: 'https://evil.example' });
  assert.equal(r.status, 403); assert.equal(await err(r), 'origin');
  r = await enter(e, '{nope'); assert.equal(r.status, 400); assert.equal(await err(r), 'bad_json');
  r = await enter(e, good({ comp: 'other' })); assert.equal(r.status, 404); assert.equal(await err(r), 'unknown_comp');
  r = await handleCompApi(req('POST', '/comp/enter', { body: good() }), e, { now: NOW }); // default lookup: closed, answered as an unknown route
  assert.equal(r.status, 404); assert.equal(await err(r), 'not_found');
  r = await enter(e, good(), { now: COMP.payAt }); assert.equal(r.status, 403); assert.equal(await err(r), 'closed');
  r = await enter(e, good({ name: '' })); assert.equal(r.status, 400); assert.equal(await err(r), 'bad_name');
  r = await enter(e, good({ follows: false })); assert.equal(await err(r), 'no_follow');
  assert.equal(await e.KV.get(countKey(COMP)), null);
});

test('closed track answers 404 not_found on every /comp/ route, default lookup, as for a route that does not exist', async () => {
  const e = env();
  for (const [m, p, body] of [['POST', '/comp/enter', good()], ['GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`], ['GET', `/comp/standings?comp=${COMP.id}`], ['GET', '/comp/nothing']]) {
    const r = await handleCompApi(req(m, p, { body }), e, { now: NOW });
    assert.equal(r.status, 404); assert.equal(await err(r), 'not_found');
  }
  const r = await handler.fetch(req('POST', '/comp/enter', { body: good() }), e, { waitUntil() {} });
  assert.equal(r.status, 404); assert.equal(await err(r), 'not_found');
});

test('OPTIONS preflight answers as the race routes do', async () => {
  const e = env();
  assert.equal((await handleCompApi(req('OPTIONS', '/comp/enter'), e, { lookup })).status, 204);
  assert.equal((await handleCompApi(req('OPTIONS', '/comp/enter', { origin: 'https://evil.example' }), e, { lookup })).status, 403);
});

test('a save, then entered is true; the stored value holds no device token or address', async () => {
  const e = env();
  assert.equal(await entered(e), false);
  const r = await enter(e, good());
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, entered: true });
  assert.equal(await entered(e), true);
  assert.equal(await entered(e, DEV2), false);
  assert.equal(await entered(e, 'zzz'), false);
  const dk = await dkOf(DEV);
  assert.deepEqual(await e.KV.get(entryKey(COMP, dk), 'json'), { name: 'Enzo', x: 'enzo_f', wallet: FIX.benryan, handle: null, at: NOW });
  assert.equal(await e.KV.get(countKey(COMP)), '1');
  const stored = JSON.stringify([...e.KV.m.values()]);
  assert.ok(!stored.includes(DEV) && !stored.includes('9.9.9.9'));
  assert.equal(e.KV.m.get(entryKey(COMP, dk)).expiresAt, COMP.expiresAt / 1000);
});

test('a second save from the same device replaces the value and leaves the count at 1', async () => {
  const e = env();
  await enter(e, good());
  const r = await enter(e, good({ name: 'Enzo2', wallet: FIX.snek }));
  assert.equal(r.status, 200);
  assert.equal((await e.KV.get(entryKey(COMP, await dkOf(DEV)), 'json')).name, 'Enzo2');
  assert.equal(await e.KV.get(countKey(COMP)), '1');
  await enter(e, good({ device: DEV2 }));
  assert.equal(await e.KV.get(countKey(COMP)), '2');
});

test('the close to the millisecond', async () => {
  const e = env();
  let r = await enter(e, good(), { now: COMP.closesAt - 1 });
  assert.equal(r.status, 200);
  // at closesAt a new entry is refused and a correction accepted
  r = await enter(e, good({ device: DEV2 }), { now: COMP.closesAt });
  assert.equal(r.status, 403); assert.equal(await err(r), 'closed');
  r = await enter(e, good({ name: 'Fixed' }), { now: COMP.closesAt });
  assert.equal(r.status, 200);
  assert.equal((await e.KV.get(entryKey(COMP, await dkOf(DEV)), 'json')).name, 'Fixed');
  // at payAt both are refused
  r = await enter(e, good({ name: 'Late' }), { now: COMP.payAt });
  assert.equal(r.status, 403); assert.equal(await err(r), 'closed');
  r = await enter(e, good({ name: 'Late' }), { now: COMP.payAt - 1 });
  assert.equal(r.status, 200);
});

test('netOf: IPv4 whole, IPv6 by its /64, compressed forms expanded, unknown as ?', () => {
  assert.equal(netOf('1.2.3.4'), '1.2.3.4');
  assert.equal(netOf('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2');
  assert.equal(netOf('2001:db8:1:2:ffff::1'), '2001:db8:1:2');
  assert.equal(netOf('2001:DB8:0:0::1'), '2001:db8:0:0');
  assert.equal(netOf('2001:db8::1'), '2001:db8:0:0');
  assert.equal(netOf('::1'), '0:0:0:0');
  assert.equal(netOf('::'), '0:0:0:0');
  assert.equal(netOf('fe80::'), 'fe80:0:0:0');
  assert.equal(netOf('2001:0db8:0001:0002::'), '2001:db8:1:2');
  assert.equal(netOf('?'), '?');
  assert.equal(netOf(''), '?');
  assert.equal(netOf(null), '?');
  assert.equal(netOf('nonsense'), '?');
});

test('parseHandle refuses a handle with no letter or digit', () => {
  for (const h of ['$.', '$..', '$-', '$_', '$-._']) assert.equal(parseHandle(h), null, h);
  assert.equal(parseHandle('$a.'), 'a.'); assert.equal(parseHandle('$_1'), '_1');
});

test('COMP limits: ten stored saves and twenty lookups a day', () => {
  assert.equal(COMP.savesPerDay, 10); assert.equal(COMP.lookupsPerDay, 20);
});

test('ten stored saves a day per network, the eleventh is 429 rate; the next day is fresh; another network is free; IPv6 shares its /64', async () => {
  const e = env();
  for (let i = 0; i < 10; i++) assert.equal((await enter(e, good({ name: 'N' + i }), { ip: '5.5.5.5' })).status, 200);
  const r = await enter(e, good({ name: 'N11' }), { ip: '5.5.5.5' });
  assert.equal(r.status, 429); assert.equal(await err(r), 'rate');
  assert.equal((await enter(e, good({ name: 'N12' }), { ip: '6.6.6.6' })).status, 200);
  assert.equal((await enter(e, good({ name: 'N13' }), { ip: '5.5.5.5', now: NOW + 86400000 })).status, 200);
  assert.ok([...e.KV.m.keys()].some(k => k.startsWith('comp:enzo-2026:rate:2026-11-20:')));
  const e6 = env();
  for (let i = 0; i < 10; i++) assert.equal((await enter(e6, good({ name: 'M' + i }), { ip: `2001:db8:1:2:${i}::${i}` })).status, 200);
  assert.equal((await enter(e6, good(), { ip: '2001:db8:1:2:ffff::9' })).status, 429);
  assert.equal((await enter(e6, good(), { ip: '2001:db8:1:3::9' })).status, 200);
});

test('refusals and the confirm answer do not use up a save', async () => {
  const e = env(); const fetchFn = handleFetch();
  for (let i = 0; i < 15; i++) await enter(e, good({ name: '' }), { ip: '4.4.4.4' }); // validation
  for (let i = 0; i < 12; i++) await enter(e, good({ wallet: '$benryan' }), { ip: '4.4.4.4', fetchFn }); // confirm answers
  await e.KV.put(countKey(COMP), '100000');
  for (let i = 0; i < 12; i++) await enter(e, good({ device: DEV2 }), { ip: '4.4.4.4' }); // full
  await e.KV.put(countKey(COMP), '0');
  assert.equal((await enter(e, good(), { ip: '4.4.4.4' })).status, 200);
});

test('handle lookups across all visitors stop at 5,000 a day: past it handle_unavailable, counted before the call, no call made (I2)', async () => {
  assert.equal(COMP.lookupsPerDayAll, 5000);
  const e = env(); let n = 0;
  const f = async (...a) => { n++; return handleFetch()(...a); };
  await e.KV.put(lookupsAllKey(COMP, NOW), '4999');
  assert.equal((await enter(e, good({ wallet: '$benryan' }), { fetchFn: f, ip: '6.6.6.1' })).status, 200, 'the 5,000th');
  assert.equal(n, 1); assert.equal(await e.KV.get(lookupsAllKey(COMP, NOW)), '5000');
  const r = await enter(e, good({ wallet: '$benryan', device: DEV2 }), { fetchFn: f, ip: '6.6.6.2' });
  assert.equal(r.status, 503); assert.equal(await err(r), 'handle_unavailable'); assert.equal(n, 1, 'no call past the ceiling');
  assert.equal((await enter(e, good({ device: DEV2 }), { ip: '6.6.6.2' })).status, 200, 'an address entry still works');
  assert.equal((await enter(e, good({ wallet: '$benryan', device: DEV2 }), { fetchFn: f, ip: '6.6.6.2', now: NOW + 86400000 })).status, 200, 'a new UTC day');
});

test('the entry ceiling: a new entry at 100,000 is full, a correction is not', async () => {
  assert.equal(COMP.maxEntries, 100000);
  const e = env();
  await enter(e, good());
  await e.KV.put(countKey(COMP), '100000');
  let r = await enter(e, good({ device: DEV2 }));
  assert.equal(r.status, 403); assert.equal(await err(r), 'full');
  r = await enter(e, good({ name: 'Again' }));
  assert.equal(r.status, 200);
  assert.equal(await e.KV.get(countKey(COMP)), '100000');
});

test('a handle entry needs the confirm round trip and stores both', async () => {
  const e = env();
  const fetchFn = handleFetch();
  let r = await enter(e, good({ wallet: '$BenRyan' }), { fetchFn });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: false, confirm: { handle: 'benryan', address: FIX.benryan } });
  assert.equal(await entered(e), false); assert.equal(await e.KV.get(countKey(COMP)), null);
  r = await enter(e, good({ wallet: '$BenRyan', confirm: FIX.snek }), { fetchFn });
  assert.equal((await r.json()).ok, false);
  assert.equal(await entered(e), false);
  r = await enter(e, good({ wallet: '$BenRyan', confirm: FIX.benryan }), { fetchFn });
  assert.deepEqual(await r.json(), { ok: true, entered: true });
  assert.deepEqual(await e.KV.get(entryKey(COMP, await dkOf(DEV)), 'json'), { name: 'Enzo', x: 'enzo_f', wallet: FIX.benryan, handle: 'benryan', at: NOW });
  assert.equal(await e.KV.get(countKey(COMP)), '1');
});

test('handle lookups are limited to twenty a day per network, counted before the call', async () => {
  const e = env(); let calls = 0;
  const fetchFn = async (...a) => { calls++; return handleFetch()(...a); };
  for (let i = 0; i < 20; i++) await enter(e, good({ wallet: '$benryan' }), { fetchFn, ip: '7.7.7.7' });
  assert.equal(calls, 20);
  const r = await enter(e, good({ wallet: '$benryan', confirm: FIX.benryan }), { fetchFn, ip: '7.7.7.7' });
  assert.equal(r.status, 429); assert.equal(await err(r), 'rate'); assert.equal(calls, 20);
  assert.equal(await e.KV.get(countKey(COMP)), null);
  assert.equal((await enter(e, good({ wallet: '$benryan' }), { fetchFn, ip: '8.8.8.8' })).status, 200);
  // a failed lookup is still counted
  const e2 = env();
  for (let i = 0; i < 20; i++) await enter(e2, good({ wallet: '$benryan' }), { fetchFn: async () => { throw new Error('x'); }, ip: '3.3.3.3', handleMs: 20 });
  assert.equal((await enter(e2, good({ wallet: '$benryan' }), { fetchFn, ip: '3.3.3.3' })).status, 429);
  // a full refusal never reaches the handle service
  const e3 = env(); await e3.KV.put(countKey(COMP), '100000'); calls = 0;
  assert.equal(await err(await enter(e3, good({ wallet: '$benryan' }), { fetchFn })), 'full'); assert.equal(calls, 0);
});

test('a handle entry at the save limit is refused 429 before the handle service is called', async () => {
  const e = env(); let calls = 0;
  for (let i = 0; i < 10; i++) await enter(e, good({ name: 'N' + i }), { ip: '2.2.2.2' });
  const r = await enter(e, good({ wallet: '$benryan' }), { ip: '2.2.2.2', fetchFn: async () => { calls++; return handleFetch()('https://api.handle.me/handles/benryan'); } });
  assert.equal(r.status, 429); assert.equal(calls, 0);
});

test('the handle fetch does not follow redirects, wants a 200, and caps the body', async () => {
  let init;
  const ok = (body, status = 200) => async (u, o) => { init = o; return new Response(body, { status }); };
  const good200 = JSON.stringify({ resolved_addresses: { ada: FIX.benryan } });
  assert.equal((await resolveHandle('x', ok(good200))).ok, true); assert.equal(init.redirect, 'manual');
  for (const st of [301, 302, 204, 201, 403, 500]) assert.deepEqual(await resolveHandle('x', ok(good200, st)), { ok: false, error: 'handle_unavailable' }, String(st));
  assert.deepEqual(await resolveHandle('x', ok('', 404)), { ok: false, error: 'handle_unknown' });
  const pad = (n) => JSON.stringify({ resolved_addresses: { ada: FIX.benryan }, pad: 'x'.repeat(n) });
  const base = pad(0).length;
  assert.equal((await resolveHandle('x', ok(pad(65536 - base)))).ok, true); // exactly 65,536 characters
  assert.deepEqual(await resolveHandle('x', ok(pad(65536 - base + 1))), { ok: false, error: 'handle_unavailable' });
});

test('handle service down, slow or unknown: refused, nothing saved', async () => {
  const e = env();
  const cases = [
    ['rejects', async () => { throw new Error('net'); }, 503, 'handle_unavailable'],
    ['500', async () => new Response('x', { status: 500 }), 503, 'handle_unavailable'],
    ['not json', async () => new Response('<html>', { status: 200 }), 503, 'handle_unavailable'],
    ['no address', async () => new Response(JSON.stringify({ name: 'benryan', resolved_addresses: {} }), { status: 200 }), 503, 'handle_unavailable'],
    ['bad address', async () => new Response(JSON.stringify({ resolved_addresses: { ada: 'addr1nope' } }), { status: 200 }), 503, 'handle_unavailable'],
    ['404', async () => new Response('', { status: 404 }), 404, 'handle_unknown'],
    ['hangs', () => new Promise(() => {}), 503, 'handle_unavailable'],
  ];
  for (const [label, fetchFn, status, code] of cases) {
    const r = await enter(e, good({ wallet: '$benryan', confirm: FIX.benryan }), { fetchFn, handleMs: 20, ip: '1.' + label.length + '.1.1' });
    assert.equal(r.status, status, label); assert.equal(await err(r), code, label);
  }
  assert.equal(await entered(e), false); assert.equal(await e.KV.get(countKey(COMP)), null);
});

test('resolveHandle: results and the abort', async () => {
  assert.deepEqual(await resolveHandle('benryan', handleFetch()), { ok: true, address: FIX.benryan });
  assert.deepEqual(await resolveHandle('x', async () => new Response('', { status: 404 })), { ok: false, error: 'handle_unknown' });
  const t0 = Date.now();
  let signal;
  const r = await resolveHandle('x', (u, o) => { signal = o?.signal; return new Promise(() => {}); }, 30);
  assert.deepEqual(r, { ok: false, error: 'handle_unavailable' });
  assert.ok(Date.now() - t0 < 1000); assert.equal(signal?.aborted, true);
});

test('no response carries dk, and only the confirm answer carries a wallet or handle', async () => {
  const e = env();
  const dk = await dkOf(DEV);
  const bodies = [];
  const grab = async r => { bodies.push(await r.text()); };
  await grab(await enter(e, good({ wallet: '$benryan' }), { fetchFn: handleFetch() })); // the confirm answer: the exception
  const confirmBody = bodies.pop();
  assert.ok(confirmBody.includes(FIX.benryan) && confirmBody.includes('benryan') && !confirmBody.includes(dk));
  await grab(await enter(e, good()));
  await grab(await enter(e, good({ name: '' })));
  await grab(await enter(e, good({ comp: 'x' })));
  await grab(await enter(e, good(), { origin: 'https://evil.example' }));
  await grab(await enter(e, good({ wallet: '$benryan', confirm: FIX.benryan }), { fetchFn: handleFetch() }));
  await grab(await enter(e, good({ wallet: '$benryan' }), { fetchFn: async () => new Response('', { status: 404 }) }));
  await grab(await enter(e, good({ wallet: '$benryan' }), { fetchFn: async () => { throw new Error('x'); }, handleMs: 20 })); // 503
  await grab(await enter(e, good({ device: DEV2 }), { now: COMP.payAt })); // closed
  await grab(await enter(e, good({ comp: 'nope' }))); // unknown_comp
  await e.KV.put(countKey(COMP), '100000');
  await grab(await enter(e, good({ device: 'c'.repeat(32) }))); // full
  for (let i = 0; i < 11; i++) await grab(await enter(e, good({ name: 'R' + i }), { ip: '3.3.3.3' })); // up to the 429
  const own = await (await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`), e, { lookup })).text(); // the one exception: the device's own entry, its address elided
  assert.deepEqual(Object.keys(JSON.parse(own)).sort(), ['entered', 'lap', 'name', 'wallet']);
  assert.equal(JSON.parse(own).wallet, elide(FIX.benryan));
  assert.ok(!own.includes(FIX.benryan) && !own.includes(dk) && !own.includes('enzo_f') && !/"handle"|\$benryan/.test(own), own);
  await grab(await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${DEV2}`), e, { lookup }));
  await grab(await handleCompApi(req('GET', '/comp/nothing'), e, { lookup }));
  for (const b of bodies) {
    assert.ok(!b.includes(dk), b); assert.ok(!/"dk"/.test(b), b);
    assert.ok(!b.includes(FIX.benryan) && !b.includes(FIX.snek) && !/handle|wallet/.test(b.replace(/handle_unknown|handle_unavailable/g, '')), b);
  }
});

// ---- Task 4: standings, snapshot, deletion ----
import { boardKey, frozenKey, RACE_ADMIN_HEADER } from '../src/race.js';

const ADMIN = 'adm-tok';
const aenv = () => ({ KV: memKV(), RACE_ADMIN_TOKEN: ADMIN });
const areq = (method, path, { admin = true, origin = O } = {}) => new Request(`https://w${path}`, { method, headers: { ...(origin ? { origin } : {}), ...(admin ? { [RACE_ADMIN_HEADER]: ADMIN } : {}) } });
const adm = (e, method, path, o = {}) => handleCompApi(areq(method, path, o), e, { now: NOW, lookup, ...o });
const dev = n => String(n).padStart(32, '0');
const row = async (n, ms, device, over = {}) => ({ id: 'r' + n, name: 'P' + n, key: 'p' + n, ipk: 'ipk' + n, ak: 'ak' + n, ms, splits: [ms], trace: [[0, 0]], at: 1000 + n, ...(device ? { dk: await dkOf(device) } : {}), ...over });
const seedEntry = async (e, device, over = {}) => e.KV.put(entryKey(COMP, await dkOf(device)), JSON.stringify({ name: 'N', x: 'xx', wallet: FIX.benryan, handle: null, at: 5, ...over }), { expiration: COMP.expiresAt / 1000 });
const putBoard = (e, rows) => e.KV.put(boardKey(COMP.track), JSON.stringify(rows));

test('entered also answers lap: whether a row on the board carries this device\'s key, with one board read (I3)', async () => {
  const e = aenv();
  const get = async (device, o = {}) => (await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${device}`), e, { now: NOW, lookup, ...o })).json();
  await enter(e, good());
  assert.deepEqual(await get(DEV), { entered: true, name: 'Enzo', wallet: elide(FIX.benryan), lap: false });
  await putBoard(e, [await row(1, 30000, DEV2), await row(2, 31000, DEV)]);
  let reads = 0; const kv = e.KV, get0 = kv.get.bind(kv);
  kv.get = (k, ...a) => { if (k === boardKey(COMP.track)) reads++; return get0(k, ...a); };
  assert.equal((await get(DEV)).lap, true);
  assert.equal(reads, 1);
  assert.deepEqual(await get(DEV2), { entered: false, lap: true }, 'a lap without an entry');
  assert.deepEqual(await get('nope'), { entered: false, lap: false });
});

test('admin routes answer 403 admin without the header, and work on a closed track', async () => {
  const e = aenv();
  for (const [m, p] of [['GET', 'standings'], ['GET', 'entries'], ['DELETE', 'entries']]) {
    const r = await adm(e, m, `/comp/${p}?comp=${COMP.id}`, { admin: false });
    assert.equal(r.status, 403, p); assert.equal(await err(r), 'admin');
  }
  const r = await handleCompApi(areq('GET', `/comp/standings?comp=${COMP.id}`), e, { now: NOW }); // default lookup: track closed
  assert.equal(r.status, 200);
  assert.equal((await handleCompApi(areq('GET', '/comp/standings?comp=nope'), e, { now: NOW })).status, 404);
});

test('standings join board rows to entries, count faster rows without one, never carry dk', async () => {
  const e = aenv();
  const rows = [await row(1, 30000, null), await row(2, 31000, dev(2)), await row(3, 32000, dev(3)), await row(4, 33000, dev(4))];
  await putBoard(e, rows);
  await seedEntry(e, dev(3), { name: 'Three' });
  await seedEntry(e, dev(4), { name: 'Four' });
  const r = await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`);
  const text = await r.text(), body = JSON.parse(text);
  assert.equal(body.skipped, 2); assert.equal(body.rows.length, 2);
  assert.deepEqual(body.rows.map(x => [x.rank, x.name, x.ms, x.postedAt, x.eligible, x.entry.name]), [[1, 'P3', 32000, 1003, true, 'Three'], [2, 'P4', 33000, 1004, true, 'Four']]);
  assert.deepEqual(body.rows[0].trace, [[0, 0]]);
  assert.deepEqual(body.rows[0].splits, [32000], 'the checkpoint splits, for the lap review');
  assert.equal(body.track, COMP.track, 'and the track, so the review tool knows which');
  assert.equal(body.comp, COMP.id); assert.equal(body.closesAt, COMP.closesAt); assert.equal(body.rows[0].handleNow, null); assert.equal(body.rows[0].handleMoved, false);
  for (const k of ['"dk"', '"ipk"', '"ak"', '"key"', await dkOf(dev(3))]) assert.ok(!text.includes(k), k);
});

test('standings also return the rows walked without an entry as others, with the lap and no private field (C1)', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, null), await row(2, 31000, dev(2)), await row(3, 32000, dev(3))]);
  await seedEntry(e, dev(3), { name: 'Three' });
  const text = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).text(), body = JSON.parse(text);
  assert.deepEqual(body.others.map(o => Object.keys(o).sort()), [['ms', 'name', 'postedAt', 'splits', 'trace'], ['ms', 'name', 'postedAt', 'splits', 'trace']]);
  assert.deepEqual(body.others.map(o => [o.name, o.ms, o.postedAt]), [['P1', 30000, 1001], ['P2', 31000, 1002]]);
  assert.deepEqual(body.others[0].trace, [[0, 0]]);
  for (const k of ['"dk"', '"ipk"', '"ak"', '"key"', '"id"', await dkOf(dev(2))]) assert.ok(!text.includes(k), k);
  assert.equal(body.skipped, body.others.length);
});

test('GET /comp/board: every row as name, ms, postedAt, splits, trace; snapshot=1 from the frozen copy, else the live board before the close; admin only, works while closed (N2)', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, DEV), await row(2, 31000, null), await row(3, 32000, DEV2, { at: COMP.closesAt + 5 })]);
  const get = async (q = '', o = {}) => adm(e, 'GET', `/comp/board?comp=${COMP.id}${q}`, { now: COMP.closesAt + 3600000, ...o });
  const text = await (await get()).text(), body = JSON.parse(text);
  assert.deepEqual(body.rows.map(r => [r.name, r.ms, r.postedAt]), [['P1', 30000, 1001], ['P2', 31000, 1002], ['P3', 32000, COMP.closesAt + 5]]);
  assert.deepEqual(Object.keys(body.rows[0]).sort(), ['ms', 'name', 'postedAt', 'splits', 'trace']);
  assert.equal(body.track, COMP.track);
  for (const k of ['"dk"', '"ipk"', '"ak"', '"key"', '"id"', await dkOf(DEV)]) assert.ok(!text.includes(k), k);
  const live = await (await get('&snapshot=1')).json();
  assert.equal(live.source, 'live'); assert.deepEqual(live.rows.map(r => r.name), ['P1', 'P2']);
  await e.KV.put(frozenKey(COMP.track), JSON.stringify([await row(9, 29000, DEV)]));
  const fr = await (await get('&snapshot=1')).json();
  assert.equal(fr.source, 'frozen'); assert.deepEqual(fr.rows.map(r => r.name), ['P9']);
  assert.equal((await get('&snapshot=1', { now: NOW })).status, 400);
  const no = await adm(e, 'GET', `/comp/board?comp=${COMP.id}`, { admin: false });
  assert.equal(no.status, 403); assert.equal(await err(no), 'admin');
  assert.equal((await handleCompApi(areq('GET', `/comp/board?comp=${COMP.id}`), e, { now: NOW })).status, 200, 'the default lookup: the track closed');
});

test('a board the writer cannot reach answers 503 board_busy with CORS on enter and entered (N4)', async () => {
  const e = { KV: memKV(), BOARD_WRITER: 'do', RACE_ADMIN_TOKEN: ADMIN, WORLD: { fetch: async () => new Response('', { status: 503 }) } };
  for (const r of [await enter(e, good()), await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`), e, { now: NOW, lookup })]) {
    assert.equal(r.status, 503); assert.equal(await err(r), 'board_busy'); assert.equal(r.headers.get('access-control-allow-origin'), O);
  }
});

test('name_held never stops a device correcting its entry under the name it entered with; it stops a new entry or a change to a held name (N6)', async () => {
  const e = aenv();
  assert.equal((await enter(e, good({ name: 'Enzo' }))).status, 200);
  await putBoard(e, [await row(1, 30000, DEV2, { name: 'Enzo', key: 'enzo' }), await row(2, 31000, DEV2, { name: 'Held', key: 'held' })]);
  assert.equal((await enter(e, good({ name: 'enzo', wallet: '$benryan' }), { fetchFn: handleFetch(), ip: '5.5.5.1' })).status, 200, 'a correction under its own name');
  assert.equal(await err(await enter(e, good({ name: 'Held' }), { ip: '5.5.5.2' })), 'name_held', 'a change to a held name');
  assert.equal(await err(await enter(e, good({ name: 'Enzo', device: 'c'.repeat(32) }), { ip: '5.5.5.3' })), 'name_held', 'a new entry');
});

test('standings stop at the top five eligible', async () => {
  const e = aenv();
  await putBoard(e, await Promise.all([1, 2, 3, 4, 5, 6, 7].map(n => row(n, 30000 + n, dev(n)))));
  for (let n = 1; n <= 7; n++) await seedEntry(e, dev(n));
  const body = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).json();
  assert.equal(body.rows.length, 5); assert.equal(body.skipped, 0);
});

test('handleMoved is true only when the handle resolves elsewhere; a failed lookup gives null and false', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1)), await row(2, 31000, dev(2)), await row(3, 32000, dev(3))]);
  await seedEntry(e, dev(1), { handle: 'benryan', wallet: FIX.benryan });
  await seedEntry(e, dev(2), { handle: 'snek', wallet: FIX.benryan });
  await seedEntry(e, dev(3), { handle: 'gone', wallet: FIX.benryan });
  const fetchFn = async url => {
    if (String(url).endsWith('/benryan')) return new Response(JSON.stringify({ resolved_addresses: { ada: FIX.benryan } }), { status: 200 });
    if (String(url).endsWith('/snek')) return new Response(JSON.stringify({ resolved_addresses: { ada: FIX.snek } }), { status: 200 });
    return new Response('', { status: 404 });
  };
  const rowsOut = (await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`, { fetchFn })).json()).rows;
  assert.deepEqual(rowsOut.map(x => [x.handleNow, x.handleMoved]), [[FIX.benryan, false], [FIX.snek, true], [null, false]]);
});

// ---- Task 4 fix round 1 ----
import { handleRaceApi, getBoard, getStats } from '../src/race.js';
import { Boards } from '../src/boards-do.js';
import worldWorker from '../src/world-worker.js';
import { RACE_TRACKS } from '../src/race-tracks.js';

const lapOf = (T, track, name, ms, over = {}) => {
  const v = T.length / (ms / 1000), tr = [], lat = ([...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 13) * 1.5; // each name its own line, so two drivers' laps are not one path (C1)
  for (let t = 0; t <= ms; t += 200) tr.push([t, (v * t) / 1000, lat, 0]);
  if (tr.at(-1)[0] !== ms) tr.push([ms, T.length, lat, 0]);
  return { track, name, ms, splits: T.checkpoints.map(d => Math.round((d * 1000) / v)), trace: tr, ...over };
};
const E1 = all['enzo-v1'];
let ipn = 0;
const rpost = (e, body, now) => handleRaceApi(new Request('https://w/race/time', { method: 'POST', headers: { origin: O, 'content-type': 'application/json', 'cf-connecting-ip': '7.7.' + (ipn >> 8) + '.' + (ipn++ & 255) }, body: JSON.stringify(body) }), e, { now, lookup });

test('standings stay inside 40 KV operations with a 100-row board; truncated when the walk runs out', async () => {
  const e = aenv();
  await putBoard(e, await Promise.all(Array.from({ length: 100 }, (_, i) => row(i + 1, 30000 + i, dev(i + 1)))));
  await seedEntry(e, dev(100)); // the only entry, last on the board
  e.KV.ops = 0;
  const body = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).json();
  assert.ok(e.KV.ops <= 40, 'ops ' + e.KV.ops);
  assert.equal(body.truncated, true); assert.equal(body.rows.length, 0); assert.equal(body.skipped, 35);
  for (const n of [3, 4, 5, 6, 7]) await seedEntry(e, dev(n)); // five within reach
  const ok = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).json();
  assert.ok(!ok.truncated); assert.equal(ok.rows[0].name, 'P3'); assert.equal(ok.skipped, 2);
});

test('entries page at 35 with a cursor, count is the stored counter; delete removes 35 a call and reports done', async () => {
  const e = aenv();
  for (let n = 1; n <= 1200; n++) await seedEntry(e, dev(n), { name: 'E' + n });
  await e.KV.put(countKey(COMP), '1200');
  await putBoard(e, [await row(1, 30000, dev(1))]);
  await e.KV.put(frozenKey(COMP.track), '[]');
  await e.KV.put(`comp:${COMP.id}:rate:2026-11-20:x`, '3');
  let cursor = null, seen = 0, pages = 0;
  do {
    e.KV.ops = 0;
    const text = await (await adm(e, 'GET', `/comp/entries?comp=${COMP.id}${cursor ? '&cursor=' + cursor : ''}`)).text(), b = JSON.parse(text);
    assert.ok(e.KV.ops <= 40, 'ops ' + e.KV.ops);
    assert.ok(b.entries.length <= 35); assert.equal(b.count, 1200);
    assert.ok(!text.includes(await dkOf(dev(1))) && !/"dk"/.test(text));
    seen += b.entries.length; pages++; cursor = b.cursor;
  } while (cursor);
  assert.equal(seen, 1200); assert.equal(pages, Math.ceil(1200 / 35));
  let removed = 0, calls = 0, d;
  do {
    e.KV.ops = 0;
    d = await (await adm(e, 'DELETE', `/comp/entries?comp=${COMP.id}`)).json();
    assert.ok(e.KV.ops <= 40, 'ops ' + e.KV.ops);
    removed += d.removed; calls++;
    if (!d.done) { assert.ok(d.removed <= 35); assert.notEqual(await e.KV.get(countKey(COMP)), null); assert.notEqual(await e.KV.get(frozenKey(COMP.track)), null); }
  } while (!d.done);
  assert.equal(removed, 1200); assert.equal(calls, Math.ceil(1200 / 35) + 1);
  assert.equal(await e.KV.get(countKey(COMP)), null); assert.equal(await e.KV.get(frozenKey(COMP.track)), null);
  assert.equal(await e.KV.get(`comp:${COMP.id}:rate:2026-11-20:x`), '3');
  assert.deepEqual(await (await adm(e, 'DELETE', `/comp/entries?comp=${COMP.id}`)).json(), { removed: 0, done: true }); // again is safe
});

test('standings flag handleError when the lookup failed', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1)), await row(2, 31000, dev(2))]);
  await seedEntry(e, dev(1), { handle: 'gone' }); await seedEntry(e, dev(2));
  const out = (await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`, { fetchFn: async () => { throw new Error('x'); }, handleMs: 20 })).json()).rows;
  assert.deepEqual([out[0].handleError, out[0].handleNow, out[0].handleMoved], [true, null, false]);
  assert.ok(!out[1].handleError);
});


// ---- Task 4 fix round 3: the board's writer keeps the board as it stood at the close ----
function fakeCtx() {
  const m = new Map(); let chain = Promise.resolve();
  return { m, storage: { get: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async k => m.delete(k), deleteAll: async () => m.clear() }, blockConcurrencyWhile: fn => (chain = chain.then(fn, fn)) };
}
function doEnv() {
  const KV = memKV(), objects = new Map();
  const BOARDS = { idFromName: n => n, get: id => { if (!objects.has(id)) objects.set(id, new Boards(fakeCtx(), { KV })); return objects.get(id); } };
  const worldEnv = { KV, BOARDS, RACE_ADMIN_TOKEN: ADMIN };
  return { KV, objects, RACE_ADMIN_TOKEN: ADMIN, BOARD_WRITER: 'do', WORLD: { fetch: async (url, init) => { const r = url instanceof Request ? url : new Request(url, init); return worldWorker.fetch(r, worldEnv); } } };
}
const frozenOf = async e => (e.objects ? [...e.objects.values()][0].ctx.storage.get(frozenKey(COMP.track)) : e.KV.get(frozenKey(COMP.track)));
const standings = async (e, q = '') => (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}${q}`, { now: COMP.closesAt + 3600000 })).json();
const admAt = (e, method, path, now) => handleCompApi(areq(method, path), e, { now, lookup });

for (const [label, mk] of [['KV path', aenv], ['Durable Object path', doEnv]]) {
  test(`${label}: a post-close lap cannot hide the pre-close board; snapshot=1 ranks the pre-close laps from the frozen rows`, async () => {
    const e = mk();
    const EX = 'e'.repeat(32), WHY = 'f'.repeat(32);
    await seedEntry(e, EX); await seedEntry(e, WHY);
    assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Ex', 47200, { device: EX }), COMP.closesAt - 60000)).status, 200);
    assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Why', 47500, { device: WHY }), COMP.closesAt - 50000)).status, 200);
    assert.ok(!(await frozenOf(e)));
    assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Ex', 46000, { device: EX }), COMP.closesAt + 500)).status, 200);
    const first = await frozenOf(e);
    assert.ok(first);
    assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Why', 46500, { device: WHY }), COMP.closesAt + 900)).status, 200);
    assert.equal(await frozenOf(e), first, 'the second post leaves the frozen rows untouched');
    const snap = await standings(e, '&snapshot=1');
    assert.equal(snap.source, 'frozen');
    assert.deepEqual(snap.rows.map(r => [r.rank, r.name, r.ms]), [[1, 'Ex', 47200], [2, 'Why', 47500]]);
    assert.deepEqual(snap.others, [], 'others come from the frozen rows too');
    const text = JSON.stringify(snap);
    for (const k of ['"dk"', '"ipk"', '"ak"', '"key"', await dkOf(EX)]) assert.ok(!text.includes(k), k);
    assert.deepEqual((await standings(e)).rows.map(r => [r.name, r.ms]), [['Ex', 46000], ['Why', 46500]]); // the live board moved on
  });

  test(`${label}: a slower post-close lap that changes nothing still freezes`, async () => {
    const e = mk();
    await seedEntry(e, DEV);
    await rpost(e, lapOf(E1, 'enzo-v1', 'Cee', 46000, { device: DEV }), COMP.closesAt - 60000);
    assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Cee', 48000, { device: DEV }), COMP.closesAt + 10)).status, 200);
    assert.deepEqual(JSON.parse(await frozenOf(e)).map(r => r.ms), [46000]);
  });

  test(`${label}: the last delete call unfreezes`, async () => {
    const e = mk();
    await seedEntry(e, DEV);
    await rpost(e, lapOf(E1, 'enzo-v1', 'Cee', 46000, { device: DEV }), COMP.closesAt + 10);
    assert.ok(await frozenOf(e));
    assert.equal((await (await adm(e, 'DELETE', `/comp/entries?comp=${COMP.id}`)).json()).done, false);
    assert.ok(await frozenOf(e));
    assert.equal((await (await adm(e, 'DELETE', `/comp/entries?comp=${COMP.id}`)).json()).done, true);
    assert.ok(!(await frozenOf(e)));
  });
}

test('with no post since the close, snapshot=1 uses the live board without rows at or after the close; before the close it is 400', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1), { at: COMP.closesAt }), await row(2, 31000, dev(2), { at: COMP.closesAt - 1 })]);
  await seedEntry(e, dev(1)); await seedEntry(e, dev(2));
  const b = await (await admAt(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`, COMP.closesAt + 5)).json();
  assert.equal(b.source, 'live'); assert.deepEqual(b.rows.map(r => r.name), ['P2']);
  const early = await admAt(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`, COMP.closesAt - 1);
  assert.equal(early.status, 400); assert.equal(await err(early), 'not_closed');
});

test('Raceway and Lagoon posts read and write no frozen key at any time', async () => {
  const e = aenv();
  for (const [track, T, at] of [['lagoon-v2', RACE_TRACKS['lagoon-v2'], COMP.closesAt + 500], ['lagoon-v2', RACE_TRACKS['lagoon-v2'], COMP.closesAt - 500], ['realfi-v1', RACE_TRACKS['realfi-v1'], COMP.closesAt + 500]]) {
    assert.equal((await rpost(e, lapOf(T, track, 'Ana' + at, track === 'lagoon-v2' ? 60000 : 50000), at)).status, 200);
  }
  assert.ok(!e.KV.log.some(([, k]) => k.includes('frozen') || k.startsWith('comp:')), JSON.stringify(e.KV.log.filter(([, k]) => k.includes('frozen'))));
});

test('a truncated answer carries next and nextFound; the frozen board pages the same way', async () => {
  const e = aenv();
  await e.KV.put(frozenKey(COMP.track), JSON.stringify([...await Promise.all(Array.from({ length: 40 }, (_, i) => row(i + 1, 30000 + i, dev(i + 1)))), ...await Promise.all([41, 42].map(n => row(n, 31000 + n, dev(n))))]));
  for (const n of [41, 42]) await seedEntry(e, dev(n));
  const one = await (await admAt(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`, COMP.closesAt + 5)).json();
  assert.equal(one.truncated, true); assert.equal(one.next, 35); assert.equal(one.nextFound, 0); assert.equal(one.source, 'frozen');
  const two = await (await admAt(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1&from=${one.next}&found=${one.nextFound}`, COMP.closesAt + 5)).json();
  assert.deepEqual(two.rows.map(r => [r.rank, r.name]), [[1, 'P41'], [2, 'P42']]);
});

test('the snapshot route and the snapshot cron are gone', async () => {
  const e = aenv();
  assert.equal((await adm(e, 'POST', `/comp/snapshot?comp=${COMP.id}&force=1`)).status, 404);
  const jobs = [];
  await handler.scheduled({ cron: '0 0 24 12 *' }, { KV: memKV() }, { waitUntil: p => { jobs.push(p); Promise.resolve(p).catch(() => {}); } });
  assert.equal(jobs.length, 1); // goes to the poll like any unknown cron; no snapshot code remains
});

// ---- Task 4b: the organiser's preview key ----
import { previewKey, previewOk, PREVIEW_HEADER } from '../src/comp.js';

const PTOK = 'preview-admin-token-xyz';
const penv = (o = {}) => ({ KV: memKV(), RACE_ADMIN_TOKEN: PTOK, ...o });
const wreq = (method, path, { body, hdr, admin = false, ip = '5.5.5.5' } = {}) => new Request(`https://w${path}`, {
  method, headers: { origin: O, 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(hdr !== undefined ? { [PREVIEW_HEADER]: hdr } : {}), ...(admin ? { [RACE_ADMIN_HEADER]: PTOK } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const wf = (e, ...a) => handler.fetch(wreq(...a), e, { waitUntil() {} });
const sha24 = async s => hashHex(s);

test('previewKey is 16 hex, null without a token, differs by token, and is neither the token nor a prefix of its plain hash', async () => {
  const k = await previewKey({ RACE_ADMIN_TOKEN: PTOK });
  assert.match(k, /^[0-9a-f]{16}$/);
  assert.equal(await previewKey({}), null);
  assert.notEqual(k, await previewKey({ RACE_ADMIN_TOKEN: PTOK + 'x' }));
  assert.notEqual(k, PTOK.slice(0, 16)); assert.ok(!(await sha24(PTOK)).startsWith(k));
  assert.equal(await previewOk(wreq('GET', '/x', { hdr: k }), { RACE_ADMIN_TOKEN: PTOK }), true);
  for (const bad of ['', 'x'.repeat(16), k.slice(0, 15)]) assert.equal(await previewOk(wreq('GET', '/x', { hdr: bad }), { RACE_ADMIN_TOKEN: PTOK }), false);
  assert.equal(await previewOk(wreq('GET', '/x'), { RACE_ADMIN_TOKEN: PTOK }), false);
  assert.equal(await previewOk(wreq('GET', '/x', { hdr: k }), {}), false);
});

test('a preview post on the closed track is not counted in the funnel (minor 5)', async () => {
  const e = { KV: memKV() };
  const r = await handleRaceApi(new Request('https://w/race/time', { method: 'POST', headers: { origin: O, 'content-type': 'application/json', 'cf-connecting-ip': '5.5.5.5' }, body: JSON.stringify(lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV })) }), e, { now: NOW, lookup, preview: true });
  assert.equal(r.status, 200);
  assert.deepEqual((await getStats(e.KV, 'enzo-v1', 1, NOW))[0].post ?? 0, 0);
});

test('an entry under a name another device holds on the board is refused name_held; the holder may enter it (minor 8)', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, DEV2, { name: 'Enzo', key: 'enzo' })]);
  const r = await enter(e, good({ name: ' enzo ' }));
  assert.equal(r.status, 409); assert.equal(await err(r), 'name_held');
  assert.equal(await e.KV.get(countKey(COMP)), null, 'nothing stored');
  assert.equal((await enter(e, good({ device: DEV2 }))).status, 200);
});

test('end to end: a lap through /race/time and an entry through /comp/enter with one token join in the standings (minor 10)', async () => {
  const e = aenv();
  assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Joined', 47200, { device: DEV.toUpperCase() }), NOW)).status, 200);
  assert.equal((await enter(e, good({ name: 'Joined' }))).status, 200);
  const body = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).json();
  assert.deepEqual(body.rows.map(r => [r.name, r.eligible, r.entry.wallet]), [['Joined', true, FIX.benryan]]);
});

test('Durable Object path: with no frozen copy in the object, snapshot=1 reads the one the KV fallback wrote (minor 3)', async () => {
  const e = doEnv();
  await e.KV.put(frozenKey(COMP.track), JSON.stringify([await row(1, 30000, DEV)]));
  await seedEntry(e, DEV);
  const snap = await standings(e, '&snapshot=1');
  assert.equal(snap.source, 'frozen'); assert.deepEqual(snap.rows.map(r => r.name), ['P1']);
});

test('without a valid key the closed track answers exactly as today; with it every route works', async () => {
  const k = await previewKey({ RACE_ADMIN_TOKEN: PTOK });
  const lap = lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV });
  const calls = [
    ['GET', '/race/top?track=enzo-v1', undefined, 404, 'unknown_track'],
    ['GET', '/race/ghost?track=enzo-v1', undefined, 404, 'unknown_track'],
    ['POST', '/race/time', lap, 400, 'unknown_track'],
    ['POST', '/comp/enter', good(), 404, 'not_found'], // minor 6: every /comp/ route answers the generic not_found while the track is closed
    ['GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`, undefined, 404, 'not_found'],
    ['GET', '/comp/entered?comp=nope', undefined, 404, 'not_found'],
    ['GET', `/comp/standings?comp=${COMP.id}`, undefined, 404, 'not_found'],
    ['GET', '/comp/preview-key', undefined, 404, 'not_found'],
  ];
  for (const [label, hdr, env] of [['none', undefined, penv()], ['wrong', 'f'.repeat(16), penv()], ['empty', '', penv()], ['no token', k, { KV: memKV() }]]) {
    for (const [m, p, body, status, code] of calls) {
      const r = await wf(env, m, p, { body, hdr });
      assert.equal(r.status, status, `${label} ${p}`); assert.equal(await err(r), code, `${label} ${p}`);
    }
    assert.equal(await env.KV.get(boardKey('enzo-v1')), null, label);
  }
  const e = penv();
  assert.equal((await wf(e, 'GET', '/race/top?track=enzo-v1', { hdr: k })).status, 200);
  assert.equal((await wf(e, 'GET', '/race/ghost?track=enzo-v1', { hdr: k })).status, 200);
  assert.equal((await wf(e, 'POST', '/race/time', { body: lap, hdr: k })).status, 200);
  assert.equal((await wf(e, 'GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`, { hdr: k })).status, 200);
  assert.equal((await wf(e, 'POST', '/comp/enter', { body: good(), hdr: k })).status, 200);
});

test('a rank 1 preview post makes no call to the world binding, and neither does a preview Lagoon post; a Lagoon post without the header still announces', async () => {
  const k = await previewKey({ RACE_ADMIN_TOKEN: PTOK });
  const mk = () => { const calls = []; return { calls, env: penv({ WORLD: { fetch: async u => { calls.push(String(u)); return new Response('{}'); } } }) }; };
  const LT = RACE_TRACKS['lagoon-v2'];
  let m = mk();
  assert.equal((await wf(m.env, 'POST', '/race/time', { body: lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV }), hdr: k })).status, 200);
  assert.equal((await wf(m.env, 'POST', '/race/time', { body: lapOf(LT, 'lagoon-v2', 'Ana', 60000), hdr: k })).status, 200);
  assert.deepEqual(m.calls, []);
  m = mk();
  assert.equal((await wf(m.env, 'POST', '/race/time', { body: lapOf(LT, 'lagoon-v2', 'Ana', 60000) })).status, 200);
  assert.ok(m.calls.some(u => u.endsWith('/announce')));
});

test('GET /comp/preview-key needs the admin header and is the only place the key appears; no log line carries it', async () => {
  const e = penv(), k = await previewKey(e);
  const logs = [], orig = [console.log, console.warn]; console.log = console.warn = (...a) => logs.push(a.join(' '));
  try {
    const no = await wf(e, 'GET', '/comp/preview-key');
    assert.equal(no.status, 404); assert.ok(!(await no.text()).includes(k)); // closed track, no header: not_found (minor 6)
    assert.equal((await wf(e, 'GET', '/comp/preview-key', { hdr: k })).status, 403, 'the preview key is not admin');
    const r = await wf(e, 'GET', '/comp/preview-key', { admin: true });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { key: k, link: `https://strikedrive.xyz/?track=enzo&enzo=1#key=${k}` });
    await wf(e, 'POST', '/race/time', { body: lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV }), hdr: k });
    await wf(e, 'POST', '/race/time', { body: lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV }), hdr: 'bad' });
  } finally { [console.log, console.warn] = orig; }
  assert.ok(!logs.some(l => l.includes(k)));
});

test('the preflight for an allowed origin lists the preview header on /race/ and /comp/', async () => {
  for (const path of ['/race/time', '/comp/enter']) {
    const r = await handler.fetch(new Request('https://w' + path, { method: 'OPTIONS', headers: { origin: O } }), penv(), { waitUntil() {} });
    assert.equal(r.status, 204); assert.ok(r.headers.get('access-control-allow-headers').split(',').map(s => s.trim()).includes(PREVIEW_HEADER), path);
  }
});

// ---- Task 4b fix: the admin header alone reaches the closed track's cleanup routes ----
test('the admin header alone opens enzo-v1 for the cleanup routes; the public view is unchanged', async () => {
  const k = await previewKey({ RACE_ADMIN_TOKEN: PTOK });
  const e = penv();
  assert.equal((await wf(e, 'POST', '/race/time', { body: lapOf(E1, 'enzo-v1', 'Pre', 47200, { device: DEV }), hdr: k })).status, 200);
  const adminTop = await wf(e, 'GET', '/race/top?track=enzo-v1', { admin: true });
  assert.equal(adminTop.status, 200);
  const all = (await adminTop.json()).all; assert.equal(all.length, 1);
  const stats = await wf(e, 'GET', '/race/stats?track=enzo-v1', { admin: true });
  assert.equal(stats.status, 200);
  for (const p of ['/race/top?track=enzo-v1', '/race/ghost?track=enzo-v1', '/race/stats?track=enzo-v1']) {
    const r = await wf(e, 'GET', p);
    assert.ok([403, 404].includes(r.status), p); // public (no headers): as before
  }
  assert.equal((await wf(e, 'GET', '/race/top?track=enzo-v1')).status, 404);
  const del = await wf(e, 'DELETE', '/race/time', { body: { track: 'enzo-v1', id: all[0].id }, admin: true });
  assert.equal(del.status, 200); assert.equal((await del.json()).removed, 1);
  assert.equal(JSON.parse(await e.KV.get(boardKey('enzo-v1'))).length, 0);
  // admin alone may also post; it is the admin, but a closed track never announces a record
  const w = { calls: 0 }; const e2 = penv({ WORLD: { fetch: async () => { w.calls++; return new Response('{}'); } } });
  assert.equal((await wf(e2, 'POST', '/race/time', { body: lapOf(E1, 'enzo-v1', 'Adm', 47200, { device: DEV }), admin: true })).status, 200);
  assert.equal(w.calls, 0);
  // a wrong admin header gets nothing
  const bad = await handler.fetch(new Request('https://w/race/top?track=enzo-v1', { headers: { origin: O, [RACE_ADMIN_HEADER]: 'nope' } }), e, { waitUntil() {} });
  assert.equal(bad.status, 404);
});

test('an empty preview header with no token configured, and an open track with and without the key', async () => {
  const none = { KV: memKV() }, k = await previewKey({ RACE_ADMIN_TOKEN: PTOK });
  const r = await wf(none, 'GET', '/race/top?track=enzo-v1', { hdr: '' });
  assert.equal(r.status, 404); assert.equal(await err(r), 'unknown_track');
  const e = penv(), a = await wf(e, 'GET', '/race/top?track=lagoon-v2'), b = await wf(e, 'GET', '/race/top?track=lagoon-v2', { hdr: k });
  assert.equal(await a.text(), await b.text()); assert.equal(a.status, b.status);
});

// Task 9 blind read: after a reload the sheet confirms the entry and where the prize goes, from the worker (the page keeps only a flag)
const enteredBody = async (e, device) => (await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${device}`), e, { now: NOW, lookup })).json();
test('elide keeps the first 12 characters, an ellipsis and the last 6, as the page does', () => {
  assert.equal(elide(FIX.benryan), FIX.benryan.slice(0, 12) + '…' + FIX.benryan.slice(-6));
  assert.equal(elide('addr1short'), 'addr1short');
});
test('entered answers the device its own board name and elided address, and nothing more', async () => {
  const e = env();
  await enter(e, good());
  assert.deepEqual(await enteredBody(e, DEV), { entered: true, name: 'Enzo', wallet: elide(FIX.benryan), lap: false });
});
test('a handle entry answers the resolved address elided, never the handle or the X handle', async () => {
  const e = env();
  await enter(e, good({ wallet: '$benryan', confirm: FIX.benryan }), { fetchFn: handleFetch() });
  const b = await enteredBody(e, DEV);
  assert.deepEqual(b, { entered: true, name: 'Enzo', wallet: elide(FIX.benryan), lap: false });
  assert.ok(!JSON.stringify(b).includes('benryan"') && !JSON.stringify(b).includes('enzo_f'));
});
test('a wrong or malformed device answers entered false and lap false, and nothing else', async () => {
  const e = env();
  await enter(e, good());
  for (const d of [DEV2, 'zzz', '', 'g'.repeat(32), 'a'.repeat(31)]) assert.deepEqual(await enteredBody(e, d), { entered: false, lap: false }, d);
});
