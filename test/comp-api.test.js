import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMP, parseEntry, parseHandle, netOf, dkOf, entryKey, countKey, resolveHandle, handleCompApi } from '../src/comp.js';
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
  r = await handleCompApi(req('POST', '/comp/enter', { body: good() }), e, { now: NOW }); // default lookup: closed
  assert.equal(r.status, 404); assert.equal(await err(r), 'closed_track');
  r = await enter(e, good(), { now: COMP.payAt }); assert.equal(r.status, 403); assert.equal(await err(r), 'closed');
  r = await enter(e, good({ name: '' })); assert.equal(r.status, 400); assert.equal(await err(r), 'bad_name');
  r = await enter(e, good({ follows: false })); assert.equal(await err(r), 'no_follow');
  assert.equal(await e.KV.get(countKey(COMP)), null);
});

test('closed track answers 404 closed_track on every /comp/ route, default lookup', async () => {
  const e = env();
  for (const [m, p, body] of [['POST', '/comp/enter', good()], ['GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`]]) {
    const r = await handleCompApi(req(m, p, { body }), e, { now: NOW });
    assert.equal(r.status, 404); assert.equal(await err(r), 'closed_track');
  }
  const r = await handler.fetch(req('POST', '/comp/enter', { body: good() }), e, { waitUntil() {} });
  assert.equal(r.status, 404); assert.equal(await err(r), 'closed_track');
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
  await e.KV.put(countKey(COMP), '5000');
  for (let i = 0; i < 12; i++) await enter(e, good({ device: DEV2 }), { ip: '4.4.4.4' }); // full
  await e.KV.put(countKey(COMP), '0');
  assert.equal((await enter(e, good(), { ip: '4.4.4.4' })).status, 200);
});

test('the entry ceiling: a new entry at 5000 is full, a correction is not', async () => {
  const e = env();
  await enter(e, good());
  await e.KV.put(countKey(COMP), '5000');
  let r = await enter(e, good({ device: DEV2 }));
  assert.equal(r.status, 403); assert.equal(await err(r), 'full');
  r = await enter(e, good({ name: 'Again' }));
  assert.equal(r.status, 200);
  assert.equal(await e.KV.get(countKey(COMP)), '5000');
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
  const e3 = env(); await e3.KV.put(countKey(COMP), '5000'); calls = 0;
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
  await e.KV.put(countKey(COMP), '5000');
  await grab(await enter(e, good({ device: 'c'.repeat(32) }))); // full
  for (let i = 0; i < 11; i++) await grab(await enter(e, good({ name: 'R' + i }), { ip: '3.3.3.3' })); // up to the 429
  await grab(await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`), e, { lookup }));
  await grab(await handleCompApi(req('GET', '/comp/nothing'), e, { lookup }));
  for (const b of bodies) {
    assert.ok(!b.includes(dk), b); assert.ok(!/"dk"/.test(b), b);
    assert.ok(!b.includes(FIX.benryan) && !b.includes(FIX.snek) && !/handle|wallet/.test(b.replace(/handle_unknown|handle_unavailable/g, '')), b);
  }
});
