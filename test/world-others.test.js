// Hiding other drivers (13 Nov 2026, the owner's ruling): a page that hides them says so in hi (others: false) or later with
// { t: 'others', show }, and the room sends it no pose snapshots; its own car is still sent to others, and everything else
// (joins, leaves, counts, records, races) still reaches it.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, RACE_JOIN_MS } from '../src/world.js';

const hi = (r, id, now, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: id.toUpperCase(), batch: true, near: true, raceTracks: true, ...extra }), now); };
const pose = (r, id, now, x = 1) => r.onMessage(id, JSON.stringify({ t: 'p', x, z: 2, h: 0, s: 3 }), now);
const snapsTo = (out, to) => out.filter(([i, m]) => i === to && m.t === 's');

test('a page that hides others gets no snapshots; its own car still reaches the others', () => {
  const r = new Room();
  hi(r, 'a', 0); hi(r, 'h', 0, { others: false }); r.flush(-2000);
  pose(r, 'a', 100); const f = pose(r, 'h', 250);
  const g = r.flush(400);
  const all = [...f.out, ...g.out];
  assert.equal(snapsTo(all, 'h').length, 0, 'nothing to the hidden page');
  assert.ok(snapsTo(all, 'a').some(([, m]) => m.p.some((row) => row[0] === 'h')), 'its car reaches a');
  assert.equal(r.attachment('h').oh, 1);
  const r2 = new Room(); r2.restore([r.attachment('h')]); assert.equal(r2.players.get('h').others, false);
});

test('it can change its mind without reconnecting; the count, joins, leaves and records still reach it', () => {
  const r = new Room();
  hi(r, 'a', 0); hi(r, 'h', 0); r.flush(-2000);
  r.onMessage('h', JSON.stringify({ t: 'others', show: false }), 10);
  pose(r, 'a', 200); assert.equal(snapsTo(r.flush(300).out, 'h').length, 0);
  hi(r, 'b', 400);
  const f = r.flush(1500);
  assert.ok(f.out.some(([to, m]) => to === 'h' && m.t === 'roster'), 'joins still come');
  assert.ok(f.out.some(([to, m]) => to === 'h' && m.t === 'n'), 'and the count');
  assert.ok(r.announce({ t: 'record', name: 'A', ms: 30_000, track: 'realfi-v1' }).out.some(([to]) => to === 'h'), 'and records');
  r.onMessage('h', JSON.stringify({ t: 'others', show: true }), 1600);
  const back = [...pose(r, 'a', 1700).out, ...r.flush(1800).out];
  assert.equal(snapsTo(back, 'h').length, 1, 'shown again: snapshots again');
  assert.equal(r.onMessage('h', JSON.stringify({ t: 'others', show: 'no' }), 1900).close, undefined, 'a bad value is one bad frame');
});

test('race messages still reach a page that hides others', () => {
  const r = new Room();
  hi(r, 'a', 0); hi(r, 'h', 0, { others: false });
  const open = r.onMessage('a', JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), 10).out;
  assert.ok(open.some(([to, m]) => to === 'h' && m.t === 'race.open'));
});

test('H-1: three quick toggles leave the room on the last one (a rate-limited toggle still sets the state)', () => {
  const r = new Room();
  hi(r, 'h', 0);
  for (const [t, show] of [[10, false], [20, true], [30, false]]) r.onMessage('h', JSON.stringify({ t: 'others', show }), t);
  assert.equal(r.players.get('h').others, false);
  r.onMessage('h', JSON.stringify({ t: 'others', show: true }), 40);
  assert.equal(r.players.get('h').others, true);
});
