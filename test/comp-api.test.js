import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMP, parseEntry, dkOf, entryKey, countKey, resolveHandle, handleCompApi } from '../src/comp.js';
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

test('five saves a day per address, the sixth is 429 rate; the next day starts fresh; another address is free', async () => {
  const e = env();
  for (let i = 0; i < 5; i++) assert.equal((await enter(e, good({ name: 'N' + i }), { ip: '5.5.5.5' })).status, 200);
  const r = await enter(e, good({ name: 'N6' }), { ip: '5.5.5.5' });
  assert.equal(r.status, 429); assert.equal(await err(r), 'rate');
  assert.equal((await enter(e, good({ name: 'N7' }), { ip: '6.6.6.6' })).status, 200);
  assert.equal((await enter(e, good({ name: 'N8' }), { ip: '5.5.5.5', now: NOW + 86400000 })).status, 200);
  assert.ok([...e.KV.m.keys()].some(k => k.startsWith('comp:enzo-2026:rate:2026-11-20:')));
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

test('the confirm attempt counts toward the day\'s save limit but not the ceiling', async () => {
  const e = env();
  const fetchFn = handleFetch();
  for (let i = 0; i < 5; i++) await enter(e, good({ wallet: '$benryan' }), { fetchFn, ip: '7.7.7.7' });
  const r = await enter(e, good({ wallet: '$benryan', confirm: FIX.benryan }), { fetchFn, ip: '7.7.7.7' });
  assert.equal(r.status, 429);
  assert.equal(await e.KV.get(countKey(COMP)), null);
  await e.KV.put(countKey(COMP), '5000');
  const r2 = await enter(e, good({ wallet: '$benryan' }), { fetchFn, ip: '8.8.8.8' });
  assert.equal(r2.status, 403); assert.equal(await err(r2), 'full');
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
  await grab(await handleCompApi(req('GET', `/comp/entered?comp=${COMP.id}&device=${DEV}`), e, { lookup }));
  await grab(await handleCompApi(req('GET', '/comp/nothing'), e, { lookup }));
  for (const b of bodies) {
    assert.ok(!b.includes(dk), b); assert.ok(!/"dk"/.test(b), b);
    assert.ok(!b.includes(FIX.benryan) && !b.includes(FIX.snek) && !/handle|wallet/.test(b.replace(/handle_unknown|handle_unavailable/g, '')), b);
  }
});
