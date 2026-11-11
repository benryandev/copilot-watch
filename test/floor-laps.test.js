// Every recorded floor lap passes the lap check (final review C1, 12 Nov 2026). The site's lap simulator re-drives each track's
// floor line (copilot-check qa/fixtures/lapsim/line-*.json), builds the body the page would post (tools/lapsim/post-body.mjs:
// the 10 Hz trace and the splits), and this worker's own parseTime judges it against src/tracks.json's limits for that track,
// closed or not. Circuito Enzo's floor lap was refused for speed (maxSpeed 32.4 from its average; the ramp's boost carries onto
// tarmac at 36 m/s) through 16 reviewed tasks because no test fed a real lap to the validator.
// Skipped when no copilot-check checkout is beside this one (CHECK_DIR overrides, as test/tracks.test.js).
import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs'; import { resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
import { parseTime } from '../src/race.js';
import { openTracks } from '../src/race-tracks.js';
import registry from '../src/tracks.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '..');
const check = [process.env.CHECK_DIR && resolve(process.env.CHECK_DIR), resolve(root, '../copilot-check')].filter(Boolean).find((d) => existsSync(resolve(d, 'tools/lapsim/post-body.mjs')));
const fixtures = check ? readdirSync(resolve(check, 'qa/fixtures/lapsim')).filter((f) => /^line-[a-z0-9]+-\d+\.json$/.test(f)) : [];
const all = openTracks(registry, []); // every track with limits, closed ones too: a closed track's limits are what it opens with

test('there is a floor fixture for every track with limits (skipped without a copilot-check checkout)', (t) => {
  if (!check) return t.skip('no copilot-check checkout beside this one');
  const named = new Set(fixtures.map((f) => f.split('-')[1]));
  for (const id of Object.keys(all)) assert.ok(named.has(id.split('-')[0]), `${id} has a line-${id.split('-')[0]}-*.json floor fixture`);
});

for (const f of fixtures.length ? fixtures : ['(none)']) {
  test(`the floor lap ${f}, as the page posts it, passes parseTime with its track's registry limits`, async (t) => {
    if (!check) return t.skip('no copilot-check checkout beside this one');
    const url = (p) => pathToFileURL(resolve(check, p)).href;
    const { makeSim, trackForCli } = await import(url('tools/lapsim/sim.mjs'));
    const { postedLap } = await import(url('tools/lapsim/post-body.mjs'));
    const line = JSON.parse(readFileSync(resolve(check, 'qa/fixtures/lapsim', f), 'utf8'));
    const track = await trackForCli(f.split('-')[1]), sim = await makeSim({ track });
    const r = sim.runLap(sim.pathFrom(line.ctrl, line.DS), { look: line.look, thrFn: line.thr ? sim.throttleFrom(line.thr, line.DS) : undefined, log: true });
    assert.ok(r.valid, `the simulator drives it (${r.reason})`);
    const body = postedLap(sim, r);
    assert.equal(body.splits.length, all[track.id]?.checkpoints.length, `${track.id}: one split per checkpoint`);
    const got = parseTime(body, (id) => all[id] ?? null);
    assert.ok(got.ok, `${track.id} ${r.ms} ms refused: ${JSON.stringify({ error: got.error, why: got.why, segment: got.segment })}`);
  });
}
