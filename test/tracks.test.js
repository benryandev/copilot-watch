import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs'; import { resolve } from 'node:path';
import { RACE_TRACKS, raceTrack, openTracks, CLOSED_TRACKS, TRACK_IDS } from '../src/race-tracks.js';
import registry from '../src/tracks.json' with { type: 'json' };
// src/tracks.json is a copy; edits belong in copilot-check (then `pnpm sync-tracks`).
test('the registry is read from src/tracks.json and the Raceway is pinned to the 1 Nov constants', () => {
  assert.deepEqual(RACE_TRACKS['realfi-v1'], { name: 'RealFi Raceway', checkpoints: [211, 300, 420, 500, 550], length: 642, minMs: 22138, maxSpeed: 29, segMaxSpeed: 36 });
  assert.equal(raceTrack('realfi-v1'), RACE_TRACKS['realfi-v1']); assert.equal(raceTrack('nope'), null);
});
test('a track without limits is not open: it is absent from RACE_TRACKS and raceTrack returns null', () => {
  const full = { name: 'Y', checkpoints: [10, 20], length: 30, minMs: 1000, maxSpeed: 29, segMaxSpeed: 36 };
  const t = openTracks({ 'x-v1': { name: 'X', checkpoints: [10, 20], length: 30 }, 'y-v1': full });
  assert.deepEqual(Object.keys(t), ['y-v1']);
  for (const k of ['minMs', 'maxSpeed', 'segMaxSpeed', 'length', 'checkpoints']) {
    const { [k]: _, ...rest } = full;
    assert.deepEqual(Object.keys(openTracks({ z: rest })), [], `missing ${k}`);
  }
  assert.deepEqual(Object.keys(openTracks({ a: { ...full, checkpoints: [20, 10] }, b: { ...full, checkpoints: [10, 30] }, c: { ...full, maxSpeed: 0 }, d: { ...full, length: 30.5 } })), []);
  assert.equal(raceTrack('toString'), null);
});
// An unopened track (no limits yet: its floor is not recorded) is a legitimate registry entry since the Lagoon (5 Nov 2026)
test('every key in src/tracks.json is a sane entry, and every one is open (a broken sync fails here rather than making a track vanish)', () => {
  for (const [id, e] of Object.entries(registry)) {
    assert.ok(typeof e.name === 'string' && e.name.length > 0, `${id} name`);
    assert.ok(Number.isInteger(e.length) && e.length > 0, `${id} length`);
    assert.ok(Array.isArray(e.checkpoints) && e.checkpoints.length > 0 && e.checkpoints.every((c, i) => Number.isInteger(c) && c > 0 && c < e.length && (i === 0 || c > e.checkpoints[i - 1])), `${id} checkpoints`);
  }
  assert.ok(Object.hasOwn(RACE_TRACKS, 'realfi-v1'), 'the Raceway is open');
  for (const id of Object.keys(registry)) assert.equal(Object.hasOwn(RACE_TRACKS, id), !CLOSED_TRACKS.includes(id), `${id} is open unless it is closed on purpose`); // the Lagoon has its limits (5 Nov 2026)
  for (const id of Object.keys(RACE_TRACKS)) assert.ok(Object.hasOwn(registry, id), id);
});
test('sanity: checkpoints increasing and inside the lap, minMs at most length / maxSpeed × 1000 × 1.05', () => {
  for (const [id, t] of Object.entries(RACE_TRACKS)) {
    assert.ok(t.checkpoints.every((c, i) => c > 0 && c < t.length && (i === 0 || c > t.checkpoints[i - 1])), id);
    assert.ok(t.minMs <= t.length / t.maxSpeed * 1000 * 1.05, id);
  }
});
test("src/tracks.json matches the site's copy (skipped when no sibling checkout is present)", (t) => {
  const root = resolve(import.meta.dirname, '..');
  const c = [process.env.CHECK_DIR && resolve(process.env.CHECK_DIR, 'ecosystem/tracks/tracks.json'),
    resolve(root, '../copilot-check-enzo/ecosystem/tracks/tracks.json'),
    resolve(root, '../copilot-check-lagoon-v2/ecosystem/tracks/tracks.json'),
    resolve(root, '../copilot-check-lagoon/ecosystem/tracks/tracks.json'),
    resolve(root, '../copilot-check-venue/ecosystem/tracks/tracks.json'), resolve(root, '../copilot-check-registry/ecosystem/tracks/tracks.json'), resolve(root, '../copilot-check/ecosystem/tracks/tracks.json')].filter(Boolean);
  const sib = c.find(existsSync);
  if (!sib) return t.skip('no copilot-check checkout beside this one');
  assert.equal(readFileSync(resolve(root, 'src/tracks.json'), 'utf8'), readFileSync(sib, 'utf8'));
});

// Circuito Enzo (11 Nov 2026): in the registry with its limits, closed until the owner opens it.
const OLD = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/tracks-before-enzo.json'), 'utf8'));
test('enzo-v1 is in the registry with the limits the site generated, and closed on purpose', () => {
  const e = registry['enzo-v1'];
  assert.equal(e.name, 'Circuito Enzo'); assert.equal(e.length, 1181); assert.equal(e.minMs, 38178); assert.equal(e.maxSpeed, 32.4); assert.equal(e.segMaxSpeed, 42.4);
  assert.deepEqual([...CLOSED_TRACKS], ['enzo-v1']); assert.ok(Object.isFrozen(CLOSED_TRACKS));
  assert.equal(raceTrack('enzo-v1'), null); assert.ok(!('enzo-v1' in RACE_TRACKS)); assert.ok(TRACK_IDS.includes('enzo-v1'), 'the zone is still known');
});
test('the two open tracks\' registry entries are byte-identical to before Enzo', () => {
  for (const id of ['realfi-v1', 'lagoon-v2']) {
    assert.equal(JSON.stringify(registry[id]), JSON.stringify(OLD[id]), id);
    assert.equal(JSON.stringify(RACE_TRACKS[id]), JSON.stringify(openTracks(OLD)[id]), `${id} reduced`);
  }
  assert.deepEqual(Object.keys(RACE_TRACKS).sort(), ['lagoon-v2', 'realfi-v1']);
});
test('openTracks keeps a closed id out and everything else as before', () => {
  const full = { name: 'Y', checkpoints: [10, 20], length: 30, minMs: 1000, maxSpeed: 29, segMaxSpeed: 36 };
  assert.deepEqual(Object.keys(openTracks({ a: full, b: full }, ['b'])), ['a']); assert.deepEqual(Object.keys(openTracks({ a: full, b: full }, [])), ['a', 'b']);
});
