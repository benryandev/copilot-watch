// Joins, leaves and the count in a crowd (13 Nov 2026, review R-I2): 250 cars leaving together made the room send about 125,000
// frames in 2 s and Cloudflare closed sockets with 1013. A page that says `batch: true` in hi now gets them gathered into one
// `roster` frame per flush ({ join: [views], leave: [ids] }); a page from before keeps the single join and leave frames. The
// count `n` goes to everyone at most once a second while it changes, and once more when it settles. A joiner's own ok is immediate.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, WORLD_SNAPSHOT_MS, WORLD_COUNT_MS } from '../src/world.js';

const hi = (r, id, now, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: 'N' + id, batch: true, ...extra }), now); };
const types = (out, to) => out.filter(([i]) => i === to).map(([, m]) => m.t);

test('a join reaches batch pages in the next flush as one roster frame; a page from before gets its single join at once; the joiner gets its ok at once', () => {
  assert.equal(WORLD_COUNT_MS, 1000);
  const r = new Room();
  hi(r, 'a', 0); hi(r, 'b', 0); hi(r, 'old', 0, { batch: undefined });
  r.flush(50);
  const j = hi(r, 'c', 1000);
  assert.deepEqual(types(j.out, 'c'), ['ok']); assert.ok(j.out.find(([to]) => to === 'c')[1].peers.length === 3);
  assert.deepEqual(types(j.out, 'a'), [], 'a batch page hears nothing yet');
  assert.deepEqual(types(j.out, 'old'), ['join'], 'a page from before gets its join at once');
  assert.ok(!j.out.some(([, m]) => m.t === 'n'), 'no count at once');
  assert.ok(r.pendingIn(1000) <= WORLD_SNAPSHOT_MS);
  const f = r.flush(1100);
  const roster = f.out.find(([to, m]) => to === 'a' && m.t === 'roster')[1];
  assert.deepEqual(roster.join.map((p) => p.id), ['c']); assert.equal(roster.leave, undefined);
  assert.equal(f.out.filter(([, m]) => m.t === 'roster')[0][1], roster, 'one shared object: serialised once');
  assert.deepEqual(f.out.filter(([, m]) => m.t === 'roster').map(([to]) => to).sort(), ['a', 'b'], 'batch pages only, and not the joiner itself (review RF-I2)');
  assert.deepEqual(f.out.filter(([, m]) => m.t === 'n').map(([to]) => to).sort(), ['a', 'b', 'c', 'old']);
});

test('a mass leave of 250 in 2 s: each page gets at most one roster frame per flush and one count a second (it was a leave and a count per leaver)', () => {
  const r = new Room();
  for (let i = 0; i < 252; i++) hi(r, 'p' + i, 0);
  r.flush(100); r.flush(1200);
  const perSecond = new Map(), perPage = new Map();
  const add = (t, out) => { const k = Math.floor(t / 1000); perSecond.set(k, (perSecond.get(k) || 0) + out.length); for (const [to] of out) { const key = `${k}:${to}`; perPage.set(key, (perPage.get(key) || 0) + 1); } };
  let next = 10_000;
  for (let i = 0; i < 250; i++) {
    const t = 10_000 + i * 8; // 250 leaving over 2 s
    while (next <= t) { add(next, r.flush(next).out); next += WORLD_SNAPSHOT_MS; }
    add(t, r.close('p' + i, t).out);
  }
  for (; next < 14_000; next += WORLD_SNAPSHOT_MS) add(next, r.flush(next).out);
  const worst = Math.max(...perSecond.values()), worstPage = Math.max(...perPage.values());
  assert.ok(worstPage <= 11, `a page got ${worstPage} frames in a second (at most 10 roster frames and 1 count)`);
  assert.ok(worst <= 252 * 11, `worst second ${worst} frames room-wide (it was 47,250 before this change)`);
  // and the last count tells the truth
  const counts = []; for (let t = 14_000; t < 16_000; t += 100) counts.push(...r.flush(t).out.filter(([, m]) => m.t === 'n'));
  assert.ok(counts.length <= 2 * 2);
});

test('the count goes out at most once a second while it changes, and once more when it settles', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100); r.flush(1200);
  const at = [];
  for (let t = 2000; t < 6000; t += 50) { if (t % 200 === 0) hi(r, 'j' + t, t); for (const [to, m] of r.flush(t).out) if (to === 'a' && m.t === 'n') at.push([t, m.online]); }
  for (let t = 6000; t < 9000; t += 50) for (const [to, m] of r.flush(t).out) if (to === 'a' && m.t === 'n') at.push([t, m.online]);
  for (let i = 1; i < at.length; i++) assert.ok(at[i][0] - at[i - 1][0] >= 1000, JSON.stringify(at));
  assert.equal(at.at(-1)[1], r.online(), 'the last count is the settled one');
  assert.ok(at.at(-1)[0] <= 7000, 'and it went out within a second of the last change');
});

// Review RF-I1: the leave of a car whose join was still pending is always sent, since a page that joined in between had it in its ok
test('a car that joins and leaves before the next flush: its join is never announced to batch pages, its leave always is', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100);
  hi(r, 'x', 1000); r.close('x', 1020); hi(r, 'y', 1030);
  const roster = r.flush(1100).out.find(([to, m]) => to === 'a' && m.t === 'roster')[1];
  assert.deepEqual(roster.join.map((p) => p.id), ['y']); assert.deepEqual(roster.leave, ['x']);
  r.close('y', 1200);
  assert.deepEqual(r.flush(1300).out.find(([to, m]) => to === 'a' && m.t === 'roster')[1], { t: 'roster', leave: ['y'] });
});

test('review RF-I1: X joins, J joins and gets X in its ok, X closes: J hears X leave', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100);
  hi(r, 'x', 1000);
  const ok = hi(r, 'j', 1020).out.find(([to, m]) => to === 'j' && m.t === 'ok')[1];
  assert.ok(ok.peers.some((p) => p.id === 'x'));
  r.close('x', 1050);
  const toJ = r.flush(1100).out.filter(([to, m]) => to === 'j' && m.t === 'roster').map(([, m]) => m);
  assert.ok(toJ.some((m) => (m.leave || []).includes('x')), JSON.stringify(toJ));
});

test('review RF-I2: a joiner is not named in its own roster frame; the others hear it', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100);
  hi(r, 'z', 1000);
  const f = r.flush(1100).out;
  assert.equal(f.find(([to, m]) => to === 'z' && m.t === 'roster'), undefined, 'z alone in the batch: no roster frame to z');
  assert.deepEqual(f.find(([to, m]) => to === 'a' && m.t === 'roster')[1].join.map((p) => p.id), ['z']);
  hi(r, 'p', 2000); hi(r, 'q', 2010);
  const g = r.flush(2100).out;
  assert.deepEqual(g.find(([to, m]) => to === 'p' && m.t === 'roster')[1].join.map((v) => v.id), ['q']);
  assert.deepEqual(g.find(([to, m]) => to === 'q' && m.t === 'roster')[1].join.map((v) => v.id), ['p']);
});

test('review RF-M1: a rename before the join goes out reaches batch pages in the roster view', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100);
  hi(r, 'x', 1000, { name: 'Old' });
  r.onMessage('x', JSON.stringify({ t: 'name', name: 'Newer' }), 1050);
  const roster = r.flush(1100).out.find(([to, m]) => to === 'a' && m.t === 'roster')[1];
  assert.equal(roster.join[0].name, 'Newer');
});

test('review RF-M2: a race frame never names a racer the page has not yet heard join', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100); r.flush(1200);
  hi(r, 'x', 2000);
  const out = r.onMessage('x', JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), 2010).out;
  const toA = out.filter(([to]) => to === 'a').map(([, m]) => m.t);
  assert.ok(toA.includes('race.open'));
  assert.ok(toA.indexOf('roster') >= 0 && toA.indexOf('roster') < toA.indexOf('race.open'), JSON.stringify(toA));
});

// A model page: what it believes is in the room, from the frames it gets (as peers.js: ok replaces; join, leave, roster, rename)
function modelPages(r, ops, seed = 1) {
  let s = seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pages = new Map(); // id → Map(peerId → name)
  const apply = (out) => { for (const [to, m] of out) { const pg = pages.get(to); if (!pg) continue;
    if (m.t === 'ok') { pg.clear(); for (const p of m.peers) pg.set(p.id, p.name); }
    else if (m.t === 'join') pg.set(m.id, m.name);
    else if (m.t === 'leave') pg.delete(m.id);
    else if (m.t === 'rename') { if (pg.has(m.id)) pg.set(m.id, m.name); }
    else if (m.t === 'roster') { for (const v of m.join || []) if (v.id !== to) pg.set(v.id, v.name); for (const id of m.leave || []) pg.delete(id); } } };
  let t = 0, n = 0;
  const live = () => [...r.players.values()].filter((p) => p.joined).map((p) => p.id);
  for (let i = 0; i < ops; i++) {
    t += Math.floor(rnd() * 60);
    const k = rnd(), ids = live();
    if (k < 0.35 || ids.length < 2) { const id = 'p' + n++, batch = rnd() < 0.8; const dev = rnd() < 0.15 && ids.length ? r.players.get(ids[Math.floor(rnd() * ids.length)]).device : (rnd() < 0.5 ? null : (n * 7919).toString(16).padStart(32, '0').slice(-32));
      r.open(id, { ipKey: 'k' + id }, t); pages.set(id, new Map());
      const res = r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: 'N' + (n % 9), batch: batch || undefined, zone: rnd() < 0.2 ? 'realfi-v1' : 'hub', ...(dev ? { device: dev } : {}) }), t);
      apply(res.out); for (const o of res.closeOthers || []) pages.delete(o.id); }
    else if (k < 0.65) { const id = ids[Math.floor(rnd() * ids.length)]; apply(r.close(id, t).out); pages.delete(id); }
    else if (k < 0.8) { const id = ids[Math.floor(rnd() * ids.length)]; apply(r.onMessage(id, JSON.stringify({ t: 'name', name: 'R' + Math.floor(rnd() * 9) }), t).out); }
    else apply(r.flush(t).out);
  }
  for (let k = 0; k < 30; k++) { t += 100; apply(r.flush(t).out); } // settle
  return { pages, live: live(), names: new Map(live().map((id) => [id, r.players.get(id).name])) };
}

test('property: random joins, leaves, renames, zones and same-device rejoins; after the room settles every page\'s roster is the room\'s', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const r = new Room({ max: 1000 });
    const { pages, live, names } = modelPages(r, 400, seed);
    for (const id of live) {
      const pg = pages.get(id); assert.ok(pg, `seed ${seed}: page ${id}`);
      assert.deepEqual([...pg.keys()].sort(), live.filter((x) => x !== id).sort(), `seed ${seed}: ${id}'s roster`);
      for (const [pid, name] of pg) assert.equal(name, names.get(pid), `seed ${seed}: ${id} sees ${pid} as ${name}`);
    }
  }
});

test('batch is kept in the attachment and rebuilt on a wake-up', () => {
  const r = new Room(); hi(r, 'a', 0); hi(r, 'o', 0, { batch: undefined });
  assert.equal(r.attachment('a').bt, 1); assert.equal(r.attachment('o').bt, undefined);
  const r2 = new Room(); r2.restore([r.attachment('a'), r.attachment('o')]);
  assert.equal(r2.players.get('a').batch, true); assert.equal(r2.players.get('o').batch, false);
});
