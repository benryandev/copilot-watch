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

// ---- Task 4: standings, snapshot, deletion ----
import { takeSnapshot } from '../src/comp.js';
import { boardKey, RACE_ADMIN_HEADER } from '../src/race.js';

const ADMIN = 'adm-tok';
const aenv = () => ({ KV: memKV(), RACE_ADMIN_TOKEN: ADMIN });
const areq = (method, path, { admin = true, origin = O } = {}) => new Request(`https://w${path}`, { method, headers: { ...(origin ? { origin } : {}), ...(admin ? { [RACE_ADMIN_HEADER]: ADMIN } : {}) } });
const adm = (e, method, path, o = {}) => handleCompApi(areq(method, path, o), e, { now: NOW, lookup, ...o });
const dev = n => String(n).padStart(32, '0');
const row = async (n, ms, device, over = {}) => ({ id: 'r' + n, name: 'P' + n, key: 'p' + n, ipk: 'ipk' + n, ak: 'ak' + n, ms, splits: [ms], trace: [[0, 0]], at: 1000 + n, ...(device ? { dk: await dkOf(device) } : {}), ...over });
const seedEntry = async (e, device, over = {}) => e.KV.put(entryKey(COMP, await dkOf(device)), JSON.stringify({ name: 'N', x: 'xx', wallet: FIX.benryan, handle: null, at: 5, ...over }), { expiration: COMP.expiresAt / 1000 });
const putBoard = (e, rows) => e.KV.put(boardKey(COMP.track), JSON.stringify(rows));

test('admin routes answer 403 admin without the header, and work on a closed track', async () => {
  const e = aenv();
  for (const [m, p] of [['GET', 'standings'], ['GET', 'entries'], ['DELETE', 'entries'], ['POST', 'snapshot']]) {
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
  assert.equal(body.comp, COMP.id); assert.equal(body.closesAt, COMP.closesAt); assert.equal(body.rows[0].handleNow, null); assert.equal(body.rows[0].handleMoved, false);
  for (const k of ['"dk"', '"ipk"', '"ak"', '"key"', await dkOf(dev(3))]) assert.ok(!text.includes(k), k);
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

test('snapshot freezes rows; a faster lap afterwards is absent, a corrected wallet shows', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1)), await row(2, 31000, dev(2))]);
  await seedEntry(e, dev(1), { wallet: FIX.benryan }); await seedEntry(e, dev(2));
  const at = COMP.closesAt + 1000;
  assert.deepEqual(await takeSnapshot(e, at), { rows: 2, stored: true });
  await putBoard(e, [await row(9, 20000, dev(9)), await row(1, 30000, dev(1)), await row(2, 31000, dev(2))]);
  await seedEntry(e, dev(9));
  await seedEntry(e, dev(1), { wallet: FIX.snek }); // corrected
  const body = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`)).json();
  assert.deepEqual(body.rows.map(x => x.name), ['P1', 'P2']);
  assert.equal(body.rows[0].entry.wallet, FIX.snek); assert.equal(body.at, at);
  const live = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`)).json();
  assert.equal(live.rows[0].name, 'P9');
});

test('snapshot window, no overwrite, force, and expiry', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1))]); await seedEntry(e, dev(1));
  assert.deepEqual(await takeSnapshot(e, COMP.closesAt - 1), { rows: 0, stored: false });
  assert.deepEqual(await takeSnapshot(e, COMP.closesAt + 365 * 86400000), { rows: 0, stored: false }); // a year late
  assert.equal(await e.KV.get(`comp:${COMP.id}:snapshot`), null);
  assert.deepEqual(await takeSnapshot(e, COMP.closesAt), { rows: 1, stored: true });
  assert.equal(e.KV.m.get(`comp:${COMP.id}:snapshot`).expiresAt, COMP.expiresAt / 1000);
  const first = await e.KV.get(`comp:${COMP.id}:snapshot`);
  await putBoard(e, [await row(2, 29000, dev(2)), await row(1, 30000, dev(1))]); await seedEntry(e, dev(2));
  assert.equal((await takeSnapshot(e, COMP.closesAt + 5)).stored, false);
  assert.equal(await e.KV.get(`comp:${COMP.id}:snapshot`), first);
  assert.equal((await takeSnapshot(e, COMP.closesAt + 365 * 86400000, { force: true })).rows, 2);
  const snap = JSON.parse(await e.KV.get(`comp:${COMP.id}:snapshot`));
  assert.ok(snap.rows[0].dk && snap.rows[0].trace && snap.rows[0].splits);
});

test('POST /comp/snapshot obeys the window unless force=1', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1))]); await seedEntry(e, dev(1));
  const post = (q, now) => handleCompApi(areq('POST', `/comp/snapshot?comp=${COMP.id}${q}`), e, { now, lookup });
  assert.deepEqual(await (await post('', NOW)).json(), { rows: 0, stored: false });
  assert.equal((await (await post('&force=1', NOW)).json()).rows, 1);
  assert.equal((await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`)).json()).rows.length, 1);
});

test('snapshot=1 with no snapshot answers 404 no_snapshot', async () => {
  const r = await adm(aenv(), 'GET', `/comp/standings?comp=${COMP.id}&snapshot=1`);
  assert.equal(r.status, 404); assert.equal(await err(r), 'no_snapshot');
});

test('scheduled routes the new cron to the snapshot and leaves the others alone', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1))]); await seedEntry(e, dev(1));
  const jobs = [];
  const realNow = Date.now; Date.now = () => COMP.closesAt + 60000;
  try { await handler.scheduled({ cron: '0 0 24 12 *' }, e, { waitUntil: p => jobs.push(p) }); await Promise.all(jobs); } finally { Date.now = realNow; }
  assert.ok(await e.KV.get(`comp:${COMP.id}:snapshot`));
});

// ---- Task 4 fix round 1 ----
import { handleRaceApi, getBoard } from '../src/race.js';
import { RACE_TRACKS } from '../src/race-tracks.js';

const lapOf = (T, track, name, ms, over = {}) => {
  const v = T.length / (ms / 1000), tr = [];
  for (let t = 0; t <= ms; t += 200) tr.push([t, (v * t) / 1000, 0, 0]);
  if (tr.at(-1)[0] !== ms) tr.push([ms, T.length, 0, 0]);
  return { track, name, ms, splits: T.checkpoints.map(d => Math.round((d * 1000) / v)), trace: tr, ...over };
};
const E1 = all['enzo-v1'];
let ipn = 0;
const rpost = (e, body, now) => handleRaceApi(new Request('https://w/race/time', { method: 'POST', headers: { origin: O, 'content-type': 'application/json', 'cf-connecting-ip': '7.7.' + (ipn >> 8) + '.' + (ipn++ & 255) }, body: JSON.stringify(body) }), e, { now, lookup });

test('a lap posted just after the close cannot replace the pre-close row in the snapshot', async () => {
  const e = aenv();
  await seedEntry(e, DEV2); await seedEntry(e, DEV);
  assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Bee', 47200, { device: DEV2 }), COMP.closesAt - 60000)).status, 200);
  assert.equal((await rpost(e, lapOf(E1, 'enzo-v1', 'Bee', 46000, { device: DEV2 }), COMP.closesAt + 500)).status, 200);
  const snap = JSON.parse(await e.KV.get(`comp:${COMP.id}:snapshot`));
  assert.deepEqual(snap.rows.map(r => [r.name, r.ms]), [['Bee', 47200]]);
  assert.equal((await getBoard(e.KV, 'enzo-v1'))[0].ms, 46000);
});

test('rows at or after closesAt are left out of the snapshot and not counted skipped; one just before is in', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1), { at: COMP.closesAt }), await row(2, 31000, dev(2), { at: COMP.closesAt - 1 })]);
  await seedEntry(e, dev(1)); await seedEntry(e, dev(2));
  await takeSnapshot(e, COMP.closesAt + 10);
  const snap = JSON.parse(await e.KV.get(`comp:${COMP.id}:snapshot`));
  assert.deepEqual(snap.rows.map(r => r.name), ['P2']);
});

test('a post on lagoon-v2 after the close takes no snapshot and reads no comp key; a snapshot present costs one get', async () => {
  const e = aenv();
  const LT = RACE_TRACKS['lagoon-v2'];
  const r = await rpost(e, lapOf(LT, 'lagoon-v2', 'Ana', 60000), COMP.closesAt + 500);
  assert.equal(r.status, 200);
  assert.ok(!e.KV.log.some(([, k]) => k.startsWith('comp:')), JSON.stringify(e.KV.log));
  await e.KV.put(`comp:${COMP.id}:snapshot`, '{"at":1,"rows":[]}');
  e.KV.log.length = 0;
  await rpost(e, lapOf(E1, 'enzo-v1', 'Cee', 47200, { device: DEV }), COMP.closesAt + 900);
  assert.equal(e.KV.log.filter(([, k]) => k.startsWith('comp:')).length, 1);
});

test('a failing snapshot does not fail the post', async () => {
  const e = aenv();
  const orig = e.KV.get;
  e.KV.get = async (k, ...a) => { if (k === `comp:${COMP.id}:snapshot`) throw new Error('kv down'); return orig(k, ...a); };
  const r = await rpost(e, lapOf(E1, 'enzo-v1', 'Cee', 47200, { device: DEV }), COMP.closesAt + 900);
  assert.equal(r.status, 200);
});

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
  await takeSnapshot(e, COMP.closesAt + 1);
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
    if (!d.done) { assert.ok(d.removed <= 35); assert.notEqual(await e.KV.get(countKey(COMP)), null); assert.notEqual(await e.KV.get(`comp:${COMP.id}:snapshot`), null); }
  } while (!d.done);
  assert.equal(removed, 1200); assert.equal(calls, Math.ceil(1200 / 35) + 1);
  assert.equal(await e.KV.get(countKey(COMP)), null); assert.equal(await e.KV.get(`comp:${COMP.id}:snapshot`), null);
  assert.equal(await e.KV.get(`comp:${COMP.id}:rate:2026-11-20:x`), '3');
  assert.deepEqual(await (await adm(e, 'DELETE', `/comp/entries?comp=${COMP.id}`)).json(), { removed: 0, done: true }); // again is safe
});

test('board_busy on an admin route answers 503 board_busy', async () => {
  const e = { ...aenv(), BOARD_WRITER: 'do', WORLD: { fetch: async () => new Response('x', { status: 500 }) } };
  for (const [m, p] of [['GET', 'standings'], ['POST', 'snapshot&force=1']]) {
    const r = await adm(e, m, `/comp/${p.includes('&') ? p.replace('&', `?comp=${COMP.id}&`) : p + `?comp=${COMP.id}`}`);
    assert.equal(r.status, 503, p); assert.equal(await err(r), 'board_busy');
  }
  assert.equal(await e.KV.get(`comp:${COMP.id}:snapshot`), null); // a failed board read leaves no snapshot
});

test('standings flag handleError when the lookup failed', async () => {
  const e = aenv();
  await putBoard(e, [await row(1, 30000, dev(1)), await row(2, 31000, dev(2))]);
  await seedEntry(e, dev(1), { handle: 'gone' }); await seedEntry(e, dev(2));
  const out = (await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}`, { fetchFn: async () => { throw new Error('x'); }, handleMs: 20 })).json()).rows;
  assert.deepEqual([out[0].handleError, out[0].handleNow, out[0].handleMoved], [true, null, false]);
  assert.ok(!out[1].handleError);
});

test('force snapshot after expiresAt answers 400 expired and stores nothing', async () => {
  const e = aenv();
  const r = await handleCompApi(areq('POST', `/comp/snapshot?comp=${COMP.id}&force=1`), e, { now: COMP.expiresAt, lookup });
  assert.equal(r.status, 400); assert.equal(await err(r), 'expired');
  assert.equal(await e.KV.get(`comp:${COMP.id}:snapshot`), null);
});

test('the other crons do not touch the snapshot', async () => {
  for (const cron of ['*/2 * * * *', '0 22 * * *']) {
    const e = aenv(); let called = 0;
    await handler.scheduled({ cron }, e, { waitUntil: p => { called++; Promise.resolve(p).catch(() => {}); } });
    assert.equal(called, 1, cron);
    assert.ok(!e.KV.log.some(([, k]) => k.includes('snapshot')), cron);
  }
});

test('the snapshot holds the whole board, reads no entries, and standings continue past the read limit with from and found', async () => {
  const e = aenv();
  const rows = [...await Promise.all(Array.from({ length: 60 }, (_, i) => row(i + 1, 30000 + i, dev(i + 1)))), ...await Promise.all(Array.from({ length: 5 }, (_, i) => row(61 + i, 31000 + i, dev(61 + i))))];
  await putBoard(e, rows);
  for (let n = 61; n <= 65; n++) await seedEntry(e, dev(n));
  e.KV.log.length = 0;
  assert.deepEqual(await takeSnapshot(e, COMP.closesAt + 1), { rows: 65, stored: true });
  assert.ok(!e.KV.log.some(([, k]) => k.includes(':entry:')));
  for (const q of ['', '&snapshot=1']) {
    const one = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}${q}`)).json();
    assert.equal(one.truncated, true); assert.equal(one.next, 35); assert.equal(one.rows.length, 0); assert.equal(one.skipped, 35);
    const two = await (await adm(e, 'GET', `/comp/standings?comp=${COMP.id}${q}&from=${one.next}&found=0`)).json();
    assert.ok(!two.truncated); assert.equal(two.skipped, 25);
    assert.deepEqual(two.rows.map(r => [r.rank, r.name]), [[1, 'P61'], [2, 'P62'], [3, 'P63'], [4, 'P64'], [5, 'P65']]);
  }
});
