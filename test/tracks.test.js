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
// Every track with limits, closed ones too (they open with these). minMs lies between a lap at maxSpeed all the way round (the
// trace check refuses anything faster, so a lower minMs would mean nothing) and a lap averaging 20 m/s (the dirt top is 24; a
// higher minMs would refuse real laps). Until 12 Nov 2026 the upper bound was length / maxSpeed × 1.05, which only held while
// maxSpeed was the floor lap's average × 1.08: Circuito Enzo's covers its ramp boost on tarmac (36.4), so it would have failed
// on opening day (final review C1 and I2).
test('sanity: checkpoints increasing and inside the lap, minMs between a lap at maxSpeed and a lap at 20 m/s', () => {
  for (const [id, t] of Object.entries(openTracks(registry, []))) {
    assert.ok(t.checkpoints.every((c, i) => c > 0 && c < t.length && (i === 0 || c > t.checkpoints[i - 1])), id);
    assert.ok(t.minMs >= t.length / t.maxSpeed * 1000, `${id}: minMs ${t.minMs} under a lap at maxSpeed`);
    assert.ok(t.minMs <= t.length / 20 * 1000, `${id}: minMs ${t.minMs} over a lap at 20 m/s`);
  }
});
test("src/tracks.json matches the site's copy (skipped when no sibling checkout is present)", (t) => {
  const root = resolve(import.meta.dirname, '..');
  // CHECK_DIR (the site checkout to compare with) wins; otherwise the canonical sibling, ../copilot-check. No worktree paths: a
  // stale worktree beside this one must never stand in for the site (final review I4, 12 Nov 2026)
  const c = [process.env.CHECK_DIR && resolve(process.env.CHECK_DIR, 'ecosystem/tracks/tracks.json'), resolve(root, '../copilot-check/ecosystem/tracks/tracks.json')].filter(Boolean);
  const sib = c.find(existsSync);
  if (!sib) return t.skip('no copilot-check checkout beside this one');
  assert.equal(readFileSync(resolve(root, 'src/tracks.json'), 'utf8'), readFileSync(sib, 'utf8'));
});

// Circuito Enzo (11 Nov 2026): in the registry with its limits; opened 2 Dec 2026.
const OLD = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/tracks-before-enzo.json'), 'utf8'));
test('enzo-v1 is in the registry with the limits the site generated, and open', () => {
  const e = registry['enzo-v1'];
  assert.equal(e.name, 'Circuito Enzo'); assert.equal(e.length, 1181); assert.equal(e.minMs, 37794); assert.equal(e.maxSpeed, 36.3); assert.equal(e.segMaxSpeed, 68); // the 38,963 floor of 12 Nov 2026; maxSpeed covers its fastest second (C1); segMaxSpeed raised 4 Dec 2026 for the south west corner's grass cut (copilot-check qa/enzo-cut-unit.mjs)
  assert.deepEqual([...CLOSED_TRACKS], []); assert.ok(Object.isFrozen(CLOSED_TRACKS));
  assert.equal(raceTrack('enzo-v1'), RACE_TRACKS['enzo-v1']); assert.ok(raceTrack('enzo-v1')); assert.ok(TRACK_IDS.includes('enzo-v1'), 'the zone is known');
});
test('the two open tracks\' registry entries are byte-identical to before Enzo', () => {
  for (const id of ['realfi-v1', 'lagoon-v2']) {
    assert.equal(JSON.stringify(registry[id]), JSON.stringify(OLD[id]), id);
    assert.equal(JSON.stringify(RACE_TRACKS[id]), JSON.stringify(openTracks(OLD)[id]), `${id} reduced`);
  }
  assert.deepEqual(Object.keys(RACE_TRACKS).sort(), ['enzo-v1', 'lagoon-v2', 'realfi-v1']);
});
test('openTracks keeps a closed id out and everything else as before', () => {
  const full = { name: 'Y', checkpoints: [10, 20], length: 30, minMs: 1000, maxSpeed: 29, segMaxSpeed: 36 };
  assert.deepEqual(Object.keys(openTracks({ a: full, b: full }, ['b'])), ['a']); assert.deepEqual(Object.keys(openTracks({ a: full, b: full }, [])), ['a', 'b']);
});
