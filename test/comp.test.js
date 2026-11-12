import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMP, compFor, dkOf, bech32Ok, parseHandle, parseX, parseEntry } from '../src/comp.js';
import { hashHex } from '../src/race.js';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/comp-addresses.json', import.meta.url)));
const BASE = FIX.benryan;
const SCRIPT = FIX.snek;
const DEV = 'a'.repeat(32);
const good = (over = {}) => ({ device: DEV, name: 'Enzo', x: '@enzo_f', wallet: BASE, follows: true, adult: true, ...over });
const swap = (s, i) => s.slice(0, i) + (s[i] === 'q' ? 'p' : 'q') + s.slice(i + 1);

test('COMP holds the competition values and is frozen', () => {
  assert.equal(COMP.id, 'enzo-2026');
  assert.equal(COMP.track, 'enzo-v1');
  assert.equal(COMP.closesAt, Date.parse('2026-12-16T00:00:00Z'));
  assert.equal(COMP.payAt, Date.parse('2026-12-17T00:00:00Z'));
  assert.equal(COMP.expiresAt, Date.parse('2027-01-31T00:00:00Z'));
  assert.equal(COMP.top, 5);
  assert.equal(COMP.maxEntries, 100000); assert.equal(COMP.lookupsPerDayAll, 5000);
  assert.equal(COMP.savesPerDay, 10);
  assert.ok(Object.isFrozen(COMP));
});

test('compFor finds the competition by track', () => {
  assert.equal(compFor('enzo-v1'), COMP);
  assert.equal(compFor('lagoon'), null);
  assert.equal(compFor(undefined), null);
});

test('dkOf is 24 hex, stable, and not the plain hash of the device', async () => {
  const a = await dkOf(DEV);
  assert.match(a, /^[0-9a-f]{24}$/);
  assert.equal(await dkOf(DEV), a);
  assert.notEqual(a, await hashHex(DEV));
  assert.notEqual(a, await dkOf('b'.repeat(32)));
});

test('bech32Ok accepts real mainnet base and script addresses', () => {
  assert.equal(BASE.length, 103);
  assert.ok(BASE.startsWith('addr1q'));
  assert.ok(SCRIPT.startsWith('addr1x'));
  assert.equal(bech32Ok(BASE), true);
  assert.equal(bech32Ok(SCRIPT), true);
});

test('bech32Ok refuses a changed character, testnet, upper case, and 109 characters', () => {
  for (const a of [BASE, SCRIPT]) {
    for (const i of [8, 30, a.length - 1]) assert.equal(bech32Ok(swap(a, i)), false);
  }
  assert.equal(bech32Ok('addr_test1' + BASE.slice(5)), false);
  assert.equal(bech32Ok(BASE.toUpperCase()), false);
  assert.equal(bech32Ok(BASE + 'qqqqqq'), false); // 109 characters
  assert.equal(bech32Ok(''), false);
  assert.equal(bech32Ok(null), false);
});

test('parseHandle', () => {
  assert.equal(parseHandle('$BenRyan'), 'benryan');
  assert.equal(parseHandle('$a_b.c-9'), 'a_b.c-9');
  assert.equal(parseHandle('benryan'), null);
  assert.equal(parseHandle('$'), null);
  assert.equal(parseHandle('$' + 'a'.repeat(15)), 'a'.repeat(15));
  assert.equal(parseHandle('$' + 'a'.repeat(16)), null);
  assert.equal(parseHandle('$ben ryan'), null);
  assert.equal(parseHandle(5), null);
});

test('parseX', () => {
  assert.equal(parseX('@StrikeDriveX'), 'StrikeDriveX');
  assert.equal(parseX('StrikeDriveX'), 'StrikeDriveX');
  assert.equal(parseX('a b'), null);
  assert.equal(parseX('a'.repeat(15)), 'a'.repeat(15));
  assert.equal(parseX('a'.repeat(16)), null);
  assert.equal(parseX('@'), null);
  assert.equal(parseX('a-b'), null);
  assert.equal(parseX(undefined), null);
});

test('parseEntry accepts an address', () => {
  const r = parseEntry(good());
  assert.deepEqual(r, { ok: true, entry: { device: DEV, name: 'Enzo', x: 'enzo_f', wallet: BASE, handle: null } });
});

test('parseEntry accepts a handle', () => {
  const r = parseEntry(good({ wallet: '$BenRyan' }));
  assert.deepEqual(r, { ok: true, entry: { device: DEV, name: 'Enzo', x: 'enzo_f', wallet: null, handle: 'benryan' } });
});

test('parseEntry reports each error', () => {
  const err = b => parseEntry(b).error;
  assert.equal(err(good({ device: 'nope' })), 'bad_device');
  assert.equal(err(good({ name: '' })), 'bad_name');
  assert.equal(err(good({ x: 'a b' })), 'bad_x');
  assert.equal(err(good({ wallet: swap(BASE, 30) })), 'bad_wallet');
  assert.equal(err(good({ wallet: '$' })), 'bad_wallet');
  assert.equal(err(good({ wallet: 'hello' })), 'bad_wallet');
  assert.equal(err(good({ follows: false })), 'no_follow');
  assert.equal(err(good({ follows: undefined })), 'no_follow');
  assert.equal(err(good({ adult: false })), 'no_adult');
  assert.equal(err(good({ adult: 'yes' })), 'no_adult');
  assert.equal(err(null), 'bad_device');
  assert.equal(parseEntry(good({ device: 'nope' })).ok, false);
});
