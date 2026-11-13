import test from 'node:test'; import assert from 'node:assert/strict';
import { pickName, isReserved, RESERVED, parsePose, WORLD_RADIUS, WORLD_MAX_SPEED, WORLD_FRAME_MAX, Room, WORLD_MAX, WORLD_IP_MAX, COLOURS, offChecker, WORLD_FLOOD_BLOCK_MS, WORLD_IDLE_MS, RACE_JOIN_MS, RACE_GRID, RACE_GO_LEAD_MS, RACE_CLOSE_MS, RACE_KEEP_MS, RACE_CHECKPOINTS, RACE_MAX_RUN_MS, EMOTE_COUNT, EMOTE_MAX_HZ } from '../src/world.js';

test('pickName: clean names pass, reserved and rude fall back, owner may be Ben', () => {
  assert.deepEqual(pickName('Aveli'), { name: 'Aveli', fallback: false });
  assert.deepEqual(pickName('BenRyan', { next: () => '07' }), { name: 'Driver 07', fallback: true, reason: 'reserved' });
  assert.deepEqual(pickName('B3n Ry@n'), { name: 'Driver 01', fallback: true, reason: 'reserved' });
  assert.deepEqual(pickName('Strike team'), { name: 'Strike team', fallback: false }); // free since 31 Oct
  assert.deepEqual(pickName('BenRyan', { owner: true }), { name: 'BenRyan', fallback: false });
  assert.deepEqual(pickName('Ben'), { name: 'Ben', fallback: false }); assert.deepEqual(pickName('Shan'), { name: 'Shan', fallback: false }); // another Ben or Shan may be themselves
  assert.deepEqual(pickName('fuck'), { name: 'Driver 01', fallback: true, reason: 'rude' });
  assert.deepEqual(pickName(undefined), { name: 'Driver 01', fallback: true, reason: 'bad' });
  assert.deepEqual(pickName('x'.repeat(21)), { name: 'Driver 01', fallback: true, reason: 'bad' });
  assert.deepEqual(RESERVED, ['benryan', 'benryanme']); assert.equal(isReserved('Shan'), false);
  assert.equal(isReserved('Bén Ryan'), true);
  assert.equal(isReserved('Benny'), false);
});

test('pickName: live duplicates get (2), (3); the fallback skips taken numbers', () => {
  assert.equal(pickName('Aveli', { taken: new Set(['aveli']) }).name, 'Aveli (2)');
  assert.equal(pickName('Aveli', { taken: new Set(['aveli', 'aveli (2)']) }).name, 'Aveli (3)');
  let n = 0; const next = () => String(++n).padStart(2, '0');
  assert.equal(pickName(null, { taken: new Set(['driver 01']), next }).name, 'Driver 02');
});

test('parsePose: accepts a rounded in-bounds pose, rejects garbage', () => {
  assert.deepEqual(parsePose({ t: 'p', x: 12.34, z: -98.16, h: 1.571, s: 9.44 }), { ok: true, x: 12.3, z: -98.2, h: 1.57, s: 9.4, j: false });
  assert.equal(parsePose({ t: 'p', x: 1, z: 1, h: 0, s: 0, j: 1 }).j, true);
  assert.equal(parsePose({ t: 'p', x: 1, z: 1, h: 0, s: 0, j: true }).j, true);
  assert.equal(parsePose({ t: 'p', x: 0, z: 0, h: 4, s: 0 }).h, 4 - 2 * Math.PI > -Math.PI ? Math.round((4 - 2 * Math.PI) * 100) / 100 : 4);
  assert.equal(parsePose({ t: 'p', x: 0, z: 0, h: 0, s: 40.3 }).s, 40);
  for (const bad of [{ x: NaN, z: 0, h: 0, s: 0 }, { x: '1', z: 0, h: 0, s: 0 }, { x: 1e9, z: 0, h: 0, s: 0 }, { x: 0, z: 0, h: 0, s: 41 },
    { x: 0, z: 0, h: 0, s: -1 }, { x: 606, z: 0, h: 0, s: 0 }, null, 'p', { x: 0, z: 0, h: Infinity, s: 0 }, { x: 0, z: 0, s: 0 }])
    assert.equal(parsePose(bad).ok, false, JSON.stringify(bad));
  assert.equal(WORLD_RADIUS, 605); assert.equal(parsePose({ x: 565, z: 0, h: 0, s: 0 }).ok, true, "world radius 575 - 10"); assert.equal(parsePose({ x: 605, z: 0, h: 0, s: 0 }).ok, true); assert.equal(WORLD_MAX_SPEED, 40); assert.equal(WORLD_FRAME_MAX, 256);
});

test('parsePose: an optional level l (0 or 1) at a bridge deck; any other value is refused; unknown fields are dropped', () => {
  // 1 is kept, 0 or none is no field at all, so a pose off every deck (and every old page's) is exactly as before
  assert.deepEqual(parsePose({ t: 'p', x: 1, z: 2, h: 0, s: 3, l: 1 }), { ok: true, x: 1, z: 2, h: 0, s: 3, j: false, l: 1 });
  assert.deepEqual(parsePose({ t: 'p', x: 1, z: 2, h: 0, s: 3, l: 0 }), { ok: true, x: 1, z: 2, h: 0, s: 3, j: false });
  assert.deepEqual(parsePose({ t: 'p', x: 1, z: 2, h: 0, s: 3 }), { ok: true, x: 1, z: 2, h: 0, s: 3, j: false });
  for (const l of [2, -1, 0.5, true, '1', null, NaN]) assert.equal(parsePose({ x: 1, z: 2, h: 0, s: 3, l }).ok, false, `l: ${String(l)}`);
  // what the room did with an unknown field before l (and still does): the pose passes and the field goes nowhere
  assert.deepEqual(parsePose({ x: 1, z: 2, h: 0, s: 3, q: 7 }), { ok: true, x: 1, z: 2, h: 0, s: 3, j: false });
});

// ---- the room ----
const room = o => new Room({ ownerToken: 'own', ...o });
const hi = (r, id, name, now = 0, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name, ...extra }), now); };
const to = (out, id) => out.filter(([i]) => i === id).map(([, m]) => m);
const pose = (r, id, now, over = {}) => r.onMessage(id, JSON.stringify({ t: 'p', x: 1, z: 2, h: 0.5, s: 3, ...over }), now);
const snaps = out => out.filter(([, m]) => m.t === 's');

test('room: hi joins, replies ok with peers, tells the others, counts', () => {
  const r = room(); hi(r, 'a', 'BenRyan');
  const { out } = hi(r, 'b', 'Aveli', 10);
  const ok = to(out, 'b').find(m => m.t === 'ok');
  assert.equal(ok.id, 'b'); assert.equal(ok.name, 'Aveli'); assert.equal(ok.now, 10);
  assert.equal(ok.peers.length, 1); assert.equal(ok.peers[0].name, 'Driver 01'); assert.equal(ok.peers[0].id, 'a');
  // a page from before (no batch in its hi) hears the join at once; the count follows in the next flush (13 Nov 2026, R-I2)
  assert.deepEqual(to(out, 'a').map(m => m.t), ['join']);
  assert.equal(to(r.flush(20).out, 'a').find(m => m.t === 'n').online, 2); assert.equal(r.online(), 2);
  assert.deepEqual(r.attachment('b'), { id: 'b', name: 'Aveli', colour: ok.colour, ipKey: 'kb', since: 10, heardAt: 10 });
});

test('room: owner token lets Ben be Ben; colours differ for the first eight', () => {
  const r = room(); const { out } = hi(r, 'a', 'BenRyan', 0, { owner: 'own' });
  assert.equal(to(out, 'a')[0].name, 'BenRyan');
  assert.equal(to(hi(r, 'z', 'BenRyan', 0, { owner: 'wrong' }).out, 'z')[0].name, 'Driver 01');
  const cols = new Set(); for (let i = 0; i < 8; i++) cols.add(to(hi(r, 'p' + i, 'P' + i).out, 'p' + i)[0].colour);
  assert.equal(cols.size, 8); assert.equal(COLOURS.length, 8);
});

test('room: poses are coalesced into 100 ms snapshots for everyone, movers only', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  const first = pose(r, 'a', 0);
  assert.equal(snaps(first.out).length, 2); assert.equal(snaps(first.out)[0][1].p.length, 1); assert.equal(first.flushIn, undefined);
  const second = pose(r, 'b', 50);
  assert.equal(second.out.length, 0); assert.equal(second.flushIn, 50);
  assert.equal(pose(r, 'a', 60, { x: 5 }).flushIn, 40);
  const f = r.flush(100);
  assert.deepEqual(f.out.map(([id]) => id).sort(), ['a', 'b']);
  const s = f.out[0][1]; assert.equal(s.t, 's'); assert.equal(s.now, 100); assert.equal(s.p.length, 2);
  assert.deepEqual(s.p.find(p => p[0] === 'a'), ['a', 5, 2, 0.5, 3, 0, 0, 40]); // level slot 0, waited 40 ms
  assert.equal(r.flush(200).out.length, 0);
});

test('room: a jump flag survives into the snapshot once and is rate-limited to one per second', () => {
  const r = room(); hi(r, 'a', 'A');
  // Each pose is over 100 ms after the last, so each flushes at once
  const j = (now) => snaps(pose(r, 'a', now, { j: 1 }).out)[0][1].p[0][5];
  assert.equal(j(0), 1); assert.equal(j(500), 0); assert.equal(j(1100), 1);
});

test('room: garbage frames count, three in a row close, a good one resets', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  assert.equal(r.onMessage('a', 'x', 0).close, undefined);
  assert.equal(r.onMessage('a', '{"t":"zz"}', 1).close, undefined);
  assert.equal(pose(r, 'a', 2).close, undefined); // resets
  r.onMessage('a', 'x', 3); r.onMessage('a', '{"t":"p","x":"no"}', 4);
  assert.equal(r.onMessage('a', '[]', 5).close, 'bad');
  r.close('a', 6);
  assert.equal(r.online(), 1);
});

test('room: a pose before hi is bad', () => {
  const r = room(); r.open('a', { ipKey: 'ka' }, 0);
  assert.equal(pose(r, 'a', 0).close, undefined); pose(r, 'a', 1);
  assert.equal(pose(r, 'a', 2).close, 'bad');
});

test('room: pose floods over 20 Hz are dropped, not fatal', () => {
  const r = room(); hi(r, 'a', 'A');
  let landed = 0, closed = false;
  for (let i = 0; i < 30; i++) { const res = pose(r, 'a', i * 33, { x: i }); if (res.close) closed = true; for (const [, m] of snaps(res.out)) landed += m.p.length; }
  landed += r.flush(1000).out.reduce((n, [, m]) => n + m.p.length, 0);
  assert.equal(closed, false);
  assert.ok(landed <= 20, `landed ${landed}`); assert.ok(landed >= 5, `landed ${landed}`);
});

test('room: a frame over 256 bytes is bad', () => {
  const r = room(); hi(r, 'a', 'A');
  const big = JSON.stringify({ t: 'p', x: 1, z: 1, h: 0, s: 0, pad: 'x'.repeat(300) });
  r.onMessage('a', big, 0); r.onMessage('a', big, 1);
  assert.equal(r.onMessage('a', big, 2).close, 'bad');
});

test('room: rename is filtered, rate-limited and broadcast', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  const { out } = r.onMessage('a', JSON.stringify({ t: 'name', name: 'Aveli' }), 1000);
  assert.deepEqual(to(out, 'a'), [{ t: 'named', name: 'Aveli' }]);
  assert.deepEqual(to(out, 'b'), [{ t: 'rename', id: 'a', name: 'Aveli' }]);
  assert.deepEqual(to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'Other' }), 6000).out, 'a'), [{ t: 'err', error: 'rate' }]);
  assert.equal(to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'BenRyan' }), 11000).out, 'a')[0].name, 'Driver 01');
  assert.equal(r.who().find(p => p.id === 'a').name, 'Driver 01');
});

test('room: duplicates and fallbacks resolve across joins', () => {
  const r = room();
  assert.equal(to(hi(r, 'a', 'Aveli').out, 'a')[0].name, 'Aveli');
  assert.equal(to(hi(r, 'b', 'Aveli').out, 'b')[0].name, 'Aveli (2)');
  assert.equal(to(hi(r, 'c').out, 'c')[0].name, 'Driver 01');
  assert.equal(to(hi(r, 'd').out, 'd')[0].name, 'Driver 02');
});

test('room: close broadcasts leave and count; a leaver frees their name', () => {
  const r = room(); hi(r, 'a', 'Aveli'); hi(r, 'b', 'B');
  r.flush(1);
  const { out } = r.close('a', 5);
  assert.deepEqual(to(out, 'b'), [{ t: 'leave', id: 'a' }]);
  assert.deepEqual(to(r.flush(1001).out, 'b'), [{ t: 'n', online: 1, zones: { hub: 1 } }], 'the count in the next flush, a second after the last');
  assert.equal(to(hi(r, 'c', 'Aveli', 6).out, 'c')[0].name, 'Aveli');
  assert.equal(r.close('zz', 7).out.length, 0);
});

test('room: open refuses when full, over 4 per ip, or blocked', () => {
  assert.equal(WORLD_MAX, 300, 'the room holds 300 (13 Nov 2026: a 250-driver crowd at the Enzo launch, with room to spare)');
  const r = room();
  for (let i = 0; i < WORLD_MAX; i++) assert.equal(r.open('p' + i, { ipKey: 'ip' + i }, 0).ok, true);
  assert.deepEqual(r.open('late', { ipKey: 'ipx' }, 0), { ok: false, error: 'full' });
  const r2 = room();
  for (let i = 0; i < WORLD_IP_MAX; i++) assert.equal(r2.open('s' + i, { ipKey: 'same' }, 0).ok, true);
  assert.deepEqual(r2.open('s9', { ipKey: 'same' }, 0), { ok: false, error: 'ip' });
  hi(r2, 'v', 'Victim', 0);
  const k = r2.kick({ id: 'v' }, 30, 1000);
  assert.deepEqual(k.closed, ['v']);
  assert.deepEqual(r2.open('v', { ipKey: 'fresh' }, 2000), { ok: false, error: 'blocked' });
  assert.deepEqual(r2.open('other', { ipKey: 'kv' }, 2000), { ok: false, error: 'blocked' });
  assert.equal(r2.open('other', { ipKey: 'kv' }, 1000 + 30 * 60_000 + 1).ok, true);
  assert.equal(new Room({ blocks: k.blocks }).open('v', { ipKey: 'x' }, 2000).error, 'blocked');
});

test('room: kick by name closes every match and returns persistent blocks', () => {
  const r = room(); hi(r, 'a', 'Aveli'); hi(r, 'b', 'aveli'); hi(r, 'c', 'C'); // b wears "aveli (2)"
  const k = r.kick({ name: 'AVELI' }, 60, 0);
  assert.deepEqual(k.closed.sort(), ['a', 'b']);
  assert.deepEqual(Object.keys(k.blocks).sort(), ['i:ka', 'i:kb', 's:a', 's:b']);
  assert.equal(r.online(), 1);
  assert.deepEqual(to(k.out, 'c').map(m => m.t), ['leave', 'leave']);
});

test('room: restore rebuilds the roster from attachments and the next snapshot reaches all', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  const r2 = room(); r2.restore(['a', 'b'].map(id => r.attachment(id)));
  assert.equal(r2.online(), 2);
  assert.deepEqual(r2.who().map(p => p.name), ['A', 'B']);
  const { out } = pose(r2, 'a', 5000);
  assert.deepEqual(snaps(out).map(([id]) => id).sort(), ['a', 'b']);
  assert.equal(to(hi(r2, 'c', 'A', 6000).out, 'c')[0].name, 'A (2)');
});

test('room: who() never includes ipKey', () => {
  const r = room(); hi(r, 'a', 'A'); pose(r, 'a', 0);
  const w = r.who()[0];
  assert.deepEqual(Object.keys(w).sort(), ['colour', 'id', 'name', 'since', 'x', 'z', 'zone']);
  assert.equal(w.x, 1);
});

test('offChecker: reads the switch at most once per ttl and remembers the answer', async () => {
  let reads = 0, value = null;
  const paused = offChecker(async () => { reads++; return value; }, 30_000);
  assert.equal(await paused(0), false); assert.equal(await paused(10_000), false); assert.equal(reads, 1);
  value = '1';
  assert.equal(await paused(29_999), false); assert.equal(await paused(30_000), true); assert.equal(reads, 2);
  value = null;
  assert.equal(await paused(59_000), true); assert.equal(await paused(61_000), false); assert.equal(reads, 3);
});

// ---- review fixes ----
test('isReserved: Cyrillic and Greek look-alikes count', () => {
  assert.equal(isReserved('ВenRyan'), true); // Cyrillic capital Ve for B
  assert.equal(isReserved('BеnRyаn'), true); // Cyrillic e and a
  assert.equal(isReserved('ΒеnRyan'), true); // Greek Beta + Cyrillic e
  assert.equal(isReserved('Benny'), false);
  assert.equal(pickName('ВenRyan').name, 'Driver 01');
});

test('room: ping storms and rate-dropped floods close the socket and block the address briefly', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  let closed = null;
  for (let i = 0; i < 400 && !closed; i++) { const res = pose(r, 'a', i, { x: i % 50 }); if (res.close) closed = res.close; }
  assert.equal(closed, 'flood');
  r.close('a', 500);
  assert.deepEqual(r.open('a2', { ipKey: 'ka' }, 600), { ok: false, error: 'blocked' });
  assert.equal(r.open('a2', { ipKey: 'ka' }, 600 + WORLD_FLOOD_BLOCK_MS + 1).ok, true);
  assert.equal(r.online(), 1); // b is untouched by a's flood; a2 has opened but not said hi
  const r2 = room(); hi(r2, 'p', 'P');
  closed = null;
  for (let i = 0; i < 400 && !closed; i++) { const res = r2.onMessage('p', JSON.stringify({ t: 'ping', echo: i }), i * 10); if (res.close) closed = res.close; }
  assert.equal(closed, 'flood');
});

test('room: a ping neither resets the bad count nor counts as bad at a sane rate', () => {
  const r = room(); hi(r, 'a', 'A');
  r.onMessage('a', 'x', 0); r.onMessage('a', 'x', 1);
  assert.equal(r.onMessage('a', JSON.stringify({ t: 'ping', echo: 1 }), 2).close, undefined);
  assert.equal(r.onMessage('a', 'x', 3).close, 'bad');
});

test('room: rename with the owner token may take a reserved name', () => {
  const r = room(); hi(r, 'a', 'A');
  assert.equal(to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'BenRyan', owner: 'own' }), 1000).out, 'a')[0].name, 'BenRyan');
  assert.equal(to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'BenRyan', owner: 'nope' }), 20000).out, 'a')[0].name, 'Driver 01');
});

test('room: reap drops sockets silent for over a minute, joined or not, and tells the others', () => {
  const r = room(); hi(r, 'a', 'A', 0); hi(r, 'b', 'B', 0); r.open('c', { ipKey: 'kc' }, 0); // c never says hi
  pose(r, 'b', 30_000);
  assert.deepEqual(r.reap(59_000), { closed: [], out: [] });
  const k = r.reap(61_000);
  assert.deepEqual(k.closed.sort(), ['a', 'c']);
  assert.deepEqual(to(k.out, 'b').map(m => m.t), ['leave']);
  assert.equal(r.online(), 1);
  assert.deepEqual(r.reap(90_000).closed, []); // b spoke at 30 s
  assert.deepEqual(r.reap(90_001).closed, ['b']);
  assert.equal(WORLD_IDLE_MS, 60_000);
});

test('room: restore keeps when each socket was last heard (from the attachment), so a wake-up cannot refresh a dead one', () => {
  const r = room(); hi(r, 'a', 'A', 0); pose(r, 'a', 40_000);
  assert.equal(r.attachment('a').heardAt, 40_000);
  const r2 = room();
  r2.restore([r.attachment('a'), { id: 'z', name: 'Zombie', colour: '#fff', ipKey: 'kz', since: 0 }], 100_000);
  assert.deepEqual(r2.reap(99_000).closed, ['z']); // never heard since it joined at 0
  assert.deepEqual(r2.reap(100_001).closed, ['a']); // a was last heard at 40 s: over a minute ago now
});

test('room: a rejected rename keeps the Driver number you already wear and says why; a kept name says taken', () => {
  const r = room(); hi(r, 'a'); hi(r, 'b', 'Aveli'); // a is Driver 01
  const first = to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'BenRyan' }), 1000).out, 'a')[0];
  assert.deepEqual(first, { t: 'named', name: 'Driver 01', reason: 'reserved', asked: 'BenRyan' });
  const second = to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'fuck' }), 12000).out, 'a')[0];
  assert.deepEqual(second, { t: 'named', name: 'Driver 01', reason: 'rude', asked: 'fuck' });
  const third = to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'Aveli' }), 23000).out, 'a')[0];
  assert.deepEqual(third, { t: 'named', name: 'Aveli (2)', reason: 'taken', asked: 'Aveli' });
  const fourth = to(r.onMessage('a', JSON.stringify({ t: 'name', name: 'Nova' }), 34000).out, 'a')[0];
  assert.deepEqual(fourth, { t: 'named', name: 'Nova' });
  assert.equal(pickName('BenRyan').reason, 'reserved'); assert.equal(pickName('').reason, 'bad'); assert.equal(pickName('Nova').reason, undefined);
});

test('room: a guest token unlocks only the reserved names it was issued for, on hi and on rename', () => {
  const r = new Room({ ownerToken: 'own', guests: { 'guest-token': ['benryanme'] } });
  assert.equal(to(hi(r, 'a', 'benryanme', 0, { owner: 'guest-token' }).out, 'a')[0].name, 'benryanme');
  assert.equal(to(hi(r, 'b', 'BenRyan', 0, { owner: 'guest-token' }).out, 'b')[0].name, 'Driver 01'); // not theirs to take
  assert.equal(to(hi(r, 'c', 'benryanme', 0, { owner: 'nope' }).out, 'c')[0].name, 'Driver 02');
  assert.equal(to(r.onMessage('b', JSON.stringify({ t: 'name', name: 'benryanme', owner: 'guest-token' }), 1000).out, 'b')[0].name, 'benryanme (2)');
  assert.equal(to(hi(r, 'd', 'Nova', 0, { owner: 'guest-token' }).out, 'd')[0].name, 'Nova'); // ordinary names unaffected
  assert.equal(pickName('benryanme', { allow: new Set(['benryanme']) }).name, 'benryanme');
  assert.equal(pickName('BenRyan', { allow: new Set(['benryanme']) }).name, 'Driver 01');
});

test('room: announce broadcasts a record to everyone joined; bad payloads are refused', () => {
  const r = room(); hi(r, 'a', 'Aveli'); hi(r, 'b', 'Rook'); r.open('c', { ipKey: 'kc' }, 0); // c never said hi
  const { out, ok } = r.announce({ t: 'record', name: 'BigBaws', ms: 24778.4, track: 'realfi-v1' });
  assert.equal(ok, true);
  assert.deepEqual(out.map(([id]) => id).sort(), ['a', 'b']);
  assert.deepEqual(out[0][1], { t: 'record', name: 'BigBaws', ms: 24778, track: 'realfi-v1' });
  const named = r.announce({ t: 'record', track: 'realfi-v1', trackName: 'RealFi Raceway', name: 'A', ms: 23000 });
  assert.deepEqual(named.out[0][1], { t: 'record', name: 'A', ms: 23000, track: 'realfi-v1', trackName: 'RealFi Raceway' });
  for (const trackName of ['x'.repeat(60), 7]) assert.equal('trackName' in r.announce({ t: 'record', track: 'realfi-v1', trackName, name: 'A', ms: 23000 }).out[0][1], false, 'a bad trackName is omitted');
  for (const bad of [null, {}, { t: 'record', name: '', ms: 1 }, { t: 'record', name: 'x', ms: -1 }, { t: 'record', name: 'x'.repeat(21), ms: 1 }, { t: 'nope', name: 'x', ms: 1 }]) {
    const b = r.announce(bad); assert.equal(b.ok, false, JSON.stringify(bad)); assert.equal(b.out.length, 0);
  }
});

// ---- stage two: live races ----
const raceMsg = (r, id, m, now) => r.onMessage(id, JSON.stringify(m), now);

test('race: open creates a race with the host in slot 1 and tells everyone; a second open while open joins instead', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B'); hi(r, 'c', 'C');
  const { out } = raceMsg(r, 'a', { t: 'race.open' }, 1000);
  const o = to(out, 'b').find(m => m.t === 'race.open');
  assert.ok(o); assert.equal(o.host, 'a'); assert.equal(o.name, 'A'); assert.equal(o.startsAt, 1000 + RACE_JOIN_MS);
  assert.deepEqual(o.grid, [{ id: 'a', name: 'A', slot: 1 }]);
  assert.deepEqual(to(out, 'a').map(m => m.t), ['race.open']); assert.deepEqual(to(out, 'c').map(m => m.t), ['race.open']);
  assert.equal(r.race.state, 'open'); assert.equal(o.id, r.race.id); assert.equal(typeof r.race.id, 'string');
  const j = raceMsg(r, 'b', { t: 'race.open' }, 1500);
  const g = to(j.out, 'c').find(m => m.t === 'race.grid');
  assert.deepEqual(g.grid.map(x => [x.id, x.slot]), [['a', 1], ['b', 2]]);
  assert.equal(r.race.state, 'open');
});

test('race: join fills slots in order, the ninth is told race_full and can watch; joining twice is nothing', () => {
  const r = room(); for (let i = 0; i < 10; i++) hi(r, 'p' + i, 'P' + i);
  raceMsg(r, 'p0', { t: 'race.open' }, 0);
  for (let i = 1; i < RACE_GRID; i++) raceMsg(r, 'p' + i, { t: 'race.join' }, i);
  assert.equal(r.grid().length, RACE_GRID); assert.equal(r.grid()[7].slot, 8);
  const { out } = raceMsg(r, 'p8', { t: 'race.join' }, 20);
  assert.deepEqual(out, [['p8', { t: 'err', error: 'race_full' }]]);
  assert.equal(raceMsg(r, 'p1', { t: 'race.join' }, 21).out.length, 0);
});

test('race: leave before Go frees the slot, later slots keep their numbers, the host leaving keeps the race open', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B'); hi(r, 'c', 'C');
  raceMsg(r, 'a', { t: 'race.open' }, 0); raceMsg(r, 'b', { t: 'race.join' }, 1); raceMsg(r, 'c', { t: 'race.join' }, 2);
  const { out } = raceMsg(r, 'b', { t: 'race.leave' }, 3);
  assert.deepEqual(to(out, 'a').find(m => m.t === 'race.grid').grid.map(x => [x.id, x.slot]), [['a', 1], ['c', 3]]);
  hi(r, 'd', 'D'); raceMsg(r, 'd', { t: 'race.join' }, 4);
  assert.deepEqual(r.grid().map(x => [x.id, x.slot]), [['a', 1], ['d', 2], ['c', 3]]);
  raceMsg(r, 'a', { t: 'race.leave' }, 5);
  assert.equal(r.race.state, 'open'); assert.deepEqual(r.grid().map(x => x.id), ['d', 'c']);
  assert.equal(raceMsg(r, 'b', { t: 'race.leave' }, 6).out.length, 0);
});

test('race: close(id) of an entrant before Go drops them from the grid and broadcasts race.grid', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B'); hi(r, 'c', 'C');
  raceMsg(r, 'a', { t: 'race.open' }, 0); raceMsg(r, 'b', { t: 'race.join' }, 1);
  const { out } = r.close('b');
  assert.ok(to(out, 'c').some(m => m.t === 'race.grid' && m.grid.length === 1));
  assert.ok(to(out, 'c').some(m => m.t === 'leave'));
  assert.equal(r.grid().length, 1);
});

test('race: open or join before hi is bad; join with no race is race_none', () => {
  const r = room(); r.open('x', { ipKey: 'kx' }, 0); hi(r, 'a', 'A');
  assert.deepEqual(raceMsg(r, 'x', { t: 'race.open' }, 1), { out: [] });
  assert.deepEqual(raceMsg(r, 'a', { t: 'race.join' }, 2).out, [['a', { t: 'err', error: 'race_none' }]]);
});

const raceOf = (n, now = 0) => { const r = room(); for (let i = 0; i < n; i++) hi(r, 'p' + i, 'P' + i); raceMsg(r, 'p0', { t: 'race.open' }, now); for (let i = 1; i < n; i++) raceMsg(r, 'p' + i, { t: 'race.join' }, now + i); return r; };
const running = (n) => { const r = raceOf(n); r.timers(17_000); r.timers(20_000); return r; };
const cp = (r, id, i, now) => raceMsg(r, id, { t: 'race.cp', i }, now);
const fin = (r, id, ms, now) => raceMsg(r, id, { t: 'race.fin', ms }, now);
// each checkpoint after its floor from the grid (distance at segMaxSpeed, review RT-I1): 16 s on, then a second apart
const lapTo = (r, id, upTo, from) => { for (let i = 1; i <= upTo; i++) cp(r, id, i, from + 15_000 + i * 1000); };

test('race timers: alone at go time cancels with "Nobody joined"; two entrants get race.go 3 s before startsAt', () => {
  const alone = raceOf(1);
  assert.equal(alone.due(), 20_000 - RACE_GO_LEAD_MS);
  assert.equal(alone.timers(16_999).out.length, 0);
  const c = alone.timers(17_000);
  assert.deepEqual(to(c.out, 'p0'), [{ t: 'race.cancel', id: c.out[0][1].id, why: 'Nobody joined' }]);
  assert.equal(alone.race, null); assert.equal(alone.due(), null);
  const r = raceOf(2);
  const g = r.timers(17_000);
  assert.deepEqual(to(g.out, 'p1'), [{ t: 'race.go', id: r.race.id, startsAt: 20_000 }]);
  assert.equal(r.race.state, 'countdown'); assert.equal(r.due(), 20_000);
  assert.equal(r.timers(20_000).out.length, 0); assert.equal(r.race.state, 'running'); assert.equal(r.due(), 20_000 + RACE_MAX_RUN_MS, 'a running race always has an end in sight');
});

test('race: checkpoints count only in order and only while running; a repeat or a skip is ignored, not bad', () => {
  const r = raceOf(2);
  assert.equal(cp(r, 'p0', 1, 5000).out.length, 0, 'before Go: ignored'); assert.equal(r.players.get('p0').bad, 0);
  r.timers(17_000); r.timers(20_000);
  assert.equal(cp(r, 'p0', 1, 24_000).out.length, 0, 'more than the 1.2 s cap under its floor from the grid (5.9 s on the Raceway): ignored');
  const a = cp(r, 'p0', 1, 26_000);
  const pos = to(a.out, 'p1').find(m => m.t === 'race.pos');
  assert.deepEqual(pos.order.find(o => o.id === 'p0'), { id: 'p0', name: 'P0', cp: 1, at: 6000, ms: null, fin: false, dnf: false, pos: 1 });
  assert.equal(cp(r, 'p0', 1, 26_500).out.length, 0, 'repeat'); assert.equal(cp(r, 'p0', 3, 27_000).out.length, 0, 'skip');
  assert.equal(r.players.get('p0').bad, 0);
  assert.equal(cp(r, 'p0', 2, 29_000).out.length, 2); assert.equal(r.race.entrants.get('p0').cps.length, 2);
});

test('race: a non-entrant\'s cp or fin is a bad frame (a spectator who arrived mid-race too)', () => {
  const r = running(2); hi(r, 'late', 'Late');
  assert.deepEqual(cp(r, 'late', 1, 21_000), { out: [] }); assert.equal(r.players.get('late').bad, 1);
  assert.deepEqual(fin(r, 'late', 25_000, 22_000), { out: [] }); assert.equal(r.players.get('late').bad, 2);
});

test('race: fin needs all checkpoints; order is finishers first by time, then furthest checkpoint earliest; dead heat shares a position', () => {
  const r = running(3);
  assert.equal(fin(r, 'p0', 24_000, 30_000).out.length, 0, 'no checkpoints yet');
  lapTo(r, 'p0', RACE_CHECKPOINTS, 20_000); lapTo(r, 'p1', RACE_CHECKPOINTS, 20_100); lapTo(r, 'p2', 3, 20_200);
  let o = r.order();
  assert.deepEqual(o.map(x => x.id), ['p0', 'p1', 'p2'], 'furthest then earliest');
  fin(r, 'p1', 25_010, 45_080); // p1 is received first…
  fin(r, 'p0', 25_000, 45_000); // …but p0's finish carries an earlier server time? No: `at` is the receive time; 45000 < 45080 means p0 crossed earlier on the server clock
  o = r.order();
  assert.deepEqual(o.map(x => [x.id, x.pos]), [['p0', 1], ['p1', 1], ['p2', 3]], 'within 100 ms: dead heat for P1, next is P3');
  assert.equal(o[0].ms, 25_000); assert.equal(o[0].at, 25_000); assert.equal(r.due(), 45_080 + RACE_CLOSE_MS, 'close runs from the first to cross by the server clock (p1)');
  cp(r, 'p2', 4, 46_000); cp(r, 'p2', 5, 47_000);
  const end = fin(r, 'p2', 27_000, 47_500);
  const e = to(end.out, 'p0').find(m => m.t === 'race.end');
  assert.ok(e, 'everyone finished: race.end'); assert.deepEqual(e.dnf, []); assert.equal(e.order[2].pos, 3);
  assert.equal(r.race.state, 'done'); assert.equal(r.due(), 47_500 + RACE_KEEP_MS);
  assert.equal(r.timers(47_500 + RACE_KEEP_MS).raceChanged, true); assert.equal(r.race, null);
});

test('race: 60 s after the first finisher the race ends with the rest DNF; a leaver mid-race is DNF; the host leaving after Go changes nothing', () => {
  const r = running(3);
  lapTo(r, 'p1', RACE_CHECKPOINTS, 20_000); fin(r, 'p1', 25_000, 46_000);
  raceMsg(r, 'p0', { t: 'race.leave' }, 47_000); // the host, mid-race
  assert.equal(r.race.state, 'running'); assert.equal(r.race.entrants.get('p0').dnf, true);
  assert.equal(cp(r, 'p2', 1, 48_000).out.length, 3, 'p2 still racing: race.pos to all three in the room');
  assert.equal(r.due(), 46_000 + RACE_CLOSE_MS);
  const t = r.timers(46_000 + RACE_CLOSE_MS);
  const e = to(t.out, 'p2').find(m => m.t === 'race.end');
  assert.deepEqual(e.dnf.sort(), ['p0', 'p2']); assert.equal(e.order[0].id, 'p1');
  // a new race can start once this one is done
  assert.equal(raceMsg(r, 'p2', { t: 'race.open' }, 200_000).out.filter(([, m]) => m.t === 'race.open').length, 3);
});

test('race: raceState() round-trips through restoreRace() with entrants, slots, checkpoints and timers intact', () => {
  const r = running(3);
  lapTo(r, 'p1', 2, 20_000); fin(r, 'p0', 1, 1); // p0's fin is ignored (no cps); p1 has two checkpoints
  const snap = JSON.parse(JSON.stringify(r.raceState()));
  const r2 = room(); for (let i = 0; i < 3; i++) hi(r2, 'p' + i, 'P' + i);
  r2.restoreRace(snap);
  assert.equal(r2.race.id, r.race.id); assert.equal(r2.race.state, 'running'); assert.equal(r2.race.startsAt, 20_000);
  assert.deepEqual(r2.grid(), r.grid()); assert.deepEqual(r2.order(), r.order()); assert.equal(r2.due(), r.due());
  assert.deepEqual(cp(r2, 'p1', 3, 40_000).out.length, 3, 'the restored race takes the next checkpoint');
  assert.equal(room().raceState(), null); const r3 = room(); r3.restoreRace(null); assert.equal(r3.race, null);
});

// ---- review fixes ----
test('race: a field that empties during the countdown is cancelled at Go, never left running', () => {
  const r = raceOf(2); r.timers(17_000);
  raceMsg(r, 'p0', { t: 'race.leave' }, 18_000);
  const last = raceMsg(r, 'p1', { t: 'race.leave' }, 18_500);
  assert.ok(to(last.out, 'p0').some(m => m.t === 'race.cancel'), 'the last one out cancels it at once');
  assert.equal(r.race, null);
  assert.equal(r.timers(20_000).out.length, 0);
});

test('race: a running race ends on its own after RACE_MAX_RUN_MS even if nobody finishes', () => {
  const r = running(2);
  assert.equal(r.due(), 20_000 + RACE_MAX_RUN_MS);
  const t = r.timers(20_000 + RACE_MAX_RUN_MS);
  const e = to(t.out, 'p1').find(m => m.t === 'race.end');
  assert.deepEqual(e.dnf.sort(), ['p0', 'p1']); assert.equal(r.race.state, 'done');
});

test('race: restoreRace marks entrants the roster no longer has as DNF, and ends the race if nobody is left', () => {
  const r = running(3); lapTo(r, 'p1', 2, 20_000);
  const snap = JSON.parse(JSON.stringify(r.raceState()));
  const r2 = room(); hi(r2, 'p1', 'P1'); // only p1 came back after the restart
  const res = r2.restoreRace(snap, 30_000);
  assert.equal(r2.race.entrants.get('p0').dnf, true); assert.equal(r2.race.entrants.get('p2').dnf, true); assert.equal(r2.race.entrants.get('p1').dnf, false);
  assert.equal(r2.race.state, 'running');
  const r3 = room(); hi(r3, 'x', 'X'); const res3 = r3.restoreRace(snap, 30_000); // nobody from the race came back
  assert.equal(r3.race.state, 'done'); assert.ok(res3.out.length >= 0);
});

test('race: open/join/leave are rate-limited like poses (over 2 a second is dropped, a flood closes)', () => {
  const r = raceOf(2);
  let dropped = 0;
  for (let i = 0; i < 10; i++) { const o = raceMsg(r, 'p1', { t: i % 2 ? 'race.join' : 'race.leave' }, 100 + i * 10); if (!o.out.length) dropped++; }
  assert.ok(dropped >= 7, `dropped ${dropped}`);
  assert.equal(r.players.get('p1').bad, 0, 'rate drops are not bad frames');
});

test('race: hi during a race carries the race, so late arrivals see it', () => {
  const r = running(2); lapTo(r, 'p0', 1, 20_000);
  const { out } = hi(r, 'late', 'Late', 30_000);
  const ok = to(out, 'late').find(m => m.t === 'ok');
  assert.equal(ok.race.id, r.race.id); assert.equal(ok.race.state, 'running'); assert.equal(ok.race.order[0].id, 'p0'); assert.equal(ok.race.grid.length, 2);
  const r2 = room(); hi(r2, 'a', 'A');
  assert.equal(to(hi(r2, 'b', 'B').out, 'b')[0].race, null);
});

test('race: close(id, now) that ends the race keeps the result for the usual time', () => {
  const r = running(2); lapTo(r, 'p0', RACE_CHECKPOINTS, 20_000); fin(r, 'p0', 25_000, 46_000);
  r.close('p1', 47_000);
  assert.equal(r.race.state, 'done'); assert.equal(r.race.endedAt, 47_000); assert.equal(r.due(), 47_000 + RACE_KEEP_MS);
});

test('race: dead heats are measured from the first of the group, so a chain does not creep', () => {
  const r = running(3);
  for (const id of ['p0', 'p1', 'p2']) lapTo(r, id, RACE_CHECKPOINTS, 20_000);
  fin(r, 'p0', 25_000, 45_000); fin(r, 'p1', 25_000, 45_090); fin(r, 'p2', 25_000, 45_180);
  assert.deepEqual(r.order().map(o => [o.id, o.pos]), [['p0', 1], ['p1', 1], ['p2', 3]]);
});

// ---- emotes ----
test('room: an emote goes to everyone else, not back to the sender; garbage is bad; more than two a second are dropped', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B'); hi(r, 'c', 'C');
  assert.equal(EMOTE_COUNT, 5); assert.equal(EMOTE_MAX_HZ, 2);
  const send = (e, now) => r.onMessage('a', JSON.stringify({ t: 'emote', e }), now);
  let { out } = send(3, 1000);
  assert.deepEqual(out.map(([id]) => id).sort(), ['b', 'c']);
  assert.deepEqual(to(out, 'b'), [{ t: 'emote', id: 'a', e: 3 }]);
  for (const bad of [5, -1, 1.5, '2', null, undefined]) {
    const res = send(bad, 1100);
    assert.deepEqual(res.out, [], JSON.stringify(bad)); assert.notEqual(res.close, 'flood');
  }
  assert.equal(send(0, 1200).out.length, 2); // second in the second: fine
  assert.deepEqual(send(1, 1300).out, []); // third: dropped
  assert.equal(send(1, 2001).out.length, 2); // the window has moved on
  assert.deepEqual(r.onMessage('zz', JSON.stringify({ t: 'emote', e: 1 }), 3000).out, [], 'unknown socket');
});

// ---- zones: venues share the room, each sees only its own zone ----
import { WORLD_HUB_TRACK, ZONE_RE, parseZone, RETIRED_ZONES, WORLD_RACE_TRACKS } from '../src/world.js';
import { raceTrack } from '../src/race-tracks.js';
import { RACE_TRACKS, TRACK_IDS } from '../src/race-tracks.js';

test('zones: parseZone keeps a short lower-case slug, anything else is hub', () => {
  const ids = ['realfi-v1', 'lagoon-v2'];
  assert.equal(parseZone('lagoon-v2', ids), 'lagoon-v2'); assert.equal(parseZone('hub', ids), 'hub'); assert.equal(parseZone('realfi-v1'), 'realfi-v1');
  for (const bad of [undefined, null, '', 'Bad Zone!', 'Lagoon', 'a'.repeat(17), 7, {}, ['lagoon']]) assert.equal(parseZone(bad, ids), 'hub', JSON.stringify(bad));
  assert.ok(ZONE_RE.test('lagoon-v2')); assert.equal(parseZone('lagoon-v1'), 'lagoon-v1', 'a retired id keeps its own zone'); assert.equal(parseZone('lagoon-v1', ids), 'lagoon-v1');
  // only the hub or a registry key is a zone: a made-up slug cannot put text on everyone's sheet
  assert.equal(parseZone('evil-zone', ids), 'hub'); assert.equal(parseZone('evil-zone'), 'hub'); assert.equal(parseZone('lagoon-v2'), 'lagoon-v2', 'in the registry');
  assert.ok(TRACK_IDS.includes('realfi-v1'));
});

test('zones: hi carries a zone, bad or missing zones are hub, counts are per zone', () => {
  const r = room();
  hi(r, 'a', 'A', 0, { zone: 'realfi-v1' }); hi(r, 'b', 'B', 0);
  const { out } = hi(r, 'c', 'C', 0, { zone: 'Bad Zone!' });
  const ok = to(out, 'c').find(m => m.t === 'ok');
  assert.deepEqual(ok.zones, { hub: 2, 'realfi-v1': 1 });
  assert.deepEqual(Object.fromEntries(ok.peers.map(p => [p.id, p.zone])), { a: 'realfi-v1', b: 'hub' });
  assert.deepEqual(to(out, 'a'), [{ t: 'join', id: 'c', name: 'C', colour: ok.colour, zone: 'hub' }]);
  assert.deepEqual(to(out, 'b').map(m => m.t), ['join']);
  assert.deepEqual(to(r.flush(0).out, 'a'), [{ t: 'n', online: 3, zones: { hub: 2, 'realfi-v1': 1 } }], 'the count, per zone, in the next flush');
  assert.equal(r.players.get('c').zone, 'hub');
  // leave and kick: the single leave at once, the count a second after the last
  assert.deepEqual(to(r.close('b', 10).out, 'a'), [{ t: 'leave', id: 'b' }]);
  assert.deepEqual(to(r.flush(1000).out, 'a'), [{ t: 'n', online: 2, zones: { hub: 1, 'realfi-v1': 1 } }]);
  assert.deepEqual(to(r.kick({ name: 'C' }, 5, 1100).out, 'a'), [{ t: 'leave', id: 'c' }]);
  assert.deepEqual(to(r.flush(2000).out, 'a'), [{ t: 'n', online: 1, zones: { 'realfi-v1': 1 } }]);
});

test('zones: snapshots go to the mover\'s zone only; movers in two zones make two snapshots', () => {
  const r = room();
  hi(r, 'a', 'A'); hi(r, 'b', 'B', 0, { zone: 'realfi-v1' }); hi(r, 'c', 'C', 0, { zone: 'realfi-v1' });
  // a hub-only mover: the hub hears it, the lagoon hears nothing
  const first = pose(r, 'a', 0);
  assert.deepEqual(snaps(first.out).map(([id]) => id), ['a']);
  assert.deepEqual(snaps(first.out)[0][1], { t: 's', now: 0, p: [['a', 1, 2, 0.5, 3, 0, 0, 0]] });
  // a lagoon mover and a hub mover in the same window: one snapshot per zone, each with only its own movers
  assert.equal(pose(r, 'b', 50, { x: 7 }).flushIn, 50); assert.equal(pose(r, 'a', 60, { x: 5 }).flushIn, 40);
  const f = r.flush(100);
  assert.deepEqual(f.out.map(([id]) => id).sort(), ['a', 'b', 'c']);
  assert.deepEqual(to(f.out, 'a'), [{ t: 's', now: 100, p: [['a', 5, 2, 0.5, 3, 0, 0, 40]] }]);
  assert.deepEqual(to(f.out, 'b'), [{ t: 's', now: 100, p: [['b', 7, 2, 0.5, 3, 0, 0, 50]] }]);
  assert.deepEqual(to(f.out, 'c'), to(f.out, 'b'));
  assert.ok(f.out.every(([, m]) => m.t === 's'), 'no n on snapshots');
  assert.equal(r.dirty.size, 0); assert.equal(r.flush(200).out.length, 0);
});

test('zones: a retired track id is its own zone, so a cached v1 page never draws in the hub', () => {
  assert.deepEqual([...RETIRED_ZONES], ['lagoon-v1']); assert.ok(Object.isFrozen(RETIRED_ZONES));
  assert.equal(raceTrack('lagoon-v1'), null, 'still not a race track');
  const r = room();
  hi(r, 'a', 'A'); const { out } = hi(r, 'v', 'V', 0, { zone: 'lagoon-v1' });
  assert.equal(r.players.get('v').zone, 'lagoon-v1');
  assert.deepEqual(to(out, 'v').find(m => m.t === 'ok').zones, { hub: 1, 'lagoon-v1': 1 });
  assert.deepEqual(r.who().map(w => [w.id, w.zone]), [['a', 'hub'], ['v', 'lagoon-v1']]);
  // a hub mover and a v1 mover in the same window: each gets only its own zone's poses
  // the first (immediate) hub snapshot goes to the hub player only
  assert.deepEqual(snaps(pose(r, 'a', 0).out).map(([id]) => id), ['a']);
  assert.equal(pose(r, 'v', 50, { x: 7 }).flushIn, 50); assert.equal(pose(r, 'a', 60, { x: 5 }).flushIn, 40);
  const f = r.flush(100);
  assert.deepEqual(to(f.out, 'a'), [{ t: 's', now: 100, p: [['a', 5, 2, 0.5, 3, 0, 0, 40]] }]);
  assert.deepEqual(to(f.out, 'v'), [{ t: 's', now: 100, p: [['v', 7, 2, 0.5, 3, 0, 0, 50]] }]);
  assert.deepEqual(r.onMessage('v', JSON.stringify({ t: 'race.open' }), 1000).out, [['v', { t: 'err', error: 'race_zone', why: 'Live races run at the Raceway for now' }]]);
});

test('zones: emotes stay in the zone', () => {
  const r = room();
  hi(r, 'a', 'A'); hi(r, 'b', 'B', 0, { zone: 'realfi-v1' }); hi(r, 'c', 'C', 0, { zone: 'realfi-v1' });
  assert.deepEqual(r.onMessage('b', JSON.stringify({ t: 'emote', e: 2 }), 1000).out, [['c', { t: 'emote', id: 'b', e: 2 }]]);
  assert.deepEqual(r.onMessage('a', JSON.stringify({ t: 'emote', e: 1 }), 1000).out, [], 'alone in the hub: nobody to tell');
});

test('zones: who reports zones; the attachment keeps a venue zone through a wake-up', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B', 0, { zone: 'realfi-v1' });
  assert.deepEqual(r.who().map(w => [w.id, w.zone]), [['a', 'hub'], ['b', 'realfi-v1']]);
  assert.equal(r.attachment('b').zone, 'realfi-v1');
  const r2 = room(); r2.restore(['a', 'b'].map(id => r.attachment(id)));
  assert.deepEqual(r2.zones(), { hub: 1, 'realfi-v1': 1 });
  assert.deepEqual(snaps(pose(r2, 'b', 5000).out).map(([id]) => id), ['b']);
  r2.restore([{ id: 'x', name: 'X', colour: '#fff', ipKey: 'kx', since: 0, zone: 'NOT OK' }]);
  assert.equal(r2.players.get('x').zone, 'hub');
});

test('zones: race.open and race.join from a venue are refused with the note; the race is untouched', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B', 0, { zone: 'realfi-v1' });
  const refused = [['b', { t: 'err', error: 'race_zone', why: 'Live races run at the Raceway for now' }]];
  const open = r.onMessage('b', JSON.stringify({ t: 'race.open' }), 1000);
  assert.deepEqual(open, { out: refused }); assert.equal(r.race, null);
  assert.equal(r.onMessage('a', JSON.stringify({ t: 'race.open' }), 2000).raceChanged, true);
  assert.deepEqual(r.onMessage('b', JSON.stringify({ t: 'race.join' }), 3000), { out: refused });
  assert.deepEqual(r.onMessage('b', JSON.stringify({ t: 'race.open' }), 4000), { out: refused }, 'an open race is not joined through open either');
  assert.equal(r.race.entrants.size, 1); assert.ok(r.race.entrants.has('a'));
});

test('RACE_CHECKPOINTS comes from the registry', () => {
  assert.equal(WORLD_HUB_TRACK, 'realfi-v1');
  assert.equal(RACE_CHECKPOINTS, RACE_TRACKS[WORLD_HUB_TRACK].checkpoints.length);
  assert.equal(RACE_CHECKPOINTS, 5);
});

test('zones: a venue pose beyond the world radius is rejected like any other', () => {
  const r = room(); hi(r, 'b', 'B', 0, { zone: 'realfi-v1' });
  assert.equal(pose(r, 'b', 0, { x: 605, z: 0 }).close, undefined);
  assert.equal(r.players.get('b').pose.x, 605);
  assert.deepEqual(pose(r, 'b', 100, { x: 606 }), { out: [] });
  assert.deepEqual(pose(r, 'b', 200, { x: 606 }), { out: [] });
  assert.deepEqual(pose(r, 'b', 300, { x: 606 }), { out: [], close: 'bad' });
  assert.equal(r.players.get('b').pose.x, 605, 'the bad poses never landed');
});

// ---- device dedupe: one socket per device ----
const D = '0123456789abcdef0123456789abcdef', D2 = 'fedcba9876543210fedcba9876543210';
const DUP = { t: 'err', error: 'dup', why: 'This device is driving in another tab' };

test('dedupe: the same device joining again closes the older socket, the count never shows two', () => {
  const r = room(); hi(r, 'c', 'Other', 0);
  hi(r, 'a', 'Aveli', 0, { device: D });
  const res = hi(r, 'b', 'Aveli', 10, { device: D.toUpperCase() });
  assert.deepEqual(res.closeOthers, [{ id: 'a', reason: 'dup' }], 'the older socket is the one closed');
  assert.deepEqual(to(res.out, 'a'), [DUP], 'the old socket hears why, and nothing else');
  assert.equal(r.online(), 2); assert.equal(r.players.has('a'), false);
  const ok = to(res.out, 'b').find(m => m.t === 'ok');
  assert.deepEqual(ok.peers.map(p => p.id), ['c'], 'the new tab does not see its old self');
  assert.equal(ok.name, 'Aveli', 'the old name is free again');
  const cMsgs = to(res.out, 'c');
  assert.deepEqual(cMsgs.filter(m => m.t === 'leave'), [{ t: 'leave', id: 'a' }]);
  assert.deepEqual(cMsgs.filter(m => m.t === 'n'), [], 'no count at once');
  assert.deepEqual(to(r.flush(20).out, 'c').filter(m => m.t === 'n'), [{ t: 'n', online: 2, zones: { hub: 2 } }], 'one count, after the dedupe');
  assert.equal(r.attachment('b').device, D);
});

test('dedupe: no device, a malformed device, or two different devices never close anything', () => {
  const none = room(); hi(none, 'a', 'A'); const r1 = hi(none, 'b', 'B');
  assert.equal(r1.closeOthers, undefined); assert.equal(none.online(), 2); assert.equal('device' in none.attachment('a'), false);
  const bad = room(); hi(bad, 'a', 'A', 0, { device: 'not-a-token' }); const r2 = hi(bad, 'b', 'B', 0, { device: 'not-a-token' });
  assert.equal(r2.closeOthers, undefined); assert.equal(bad.online(), 2);
  const two = room(); hi(two, 'a', 'A', 0, { device: D }); const r3 = hi(two, 'b', 'B', 0, { device: D2 });
  assert.equal(r3.closeOthers, undefined); assert.equal(two.online(), 2);
});

test('dedupe across a wake-up: the roster rebuilt from attachments keeps devices, so a rejoin still dedupes', () => {
  const r0 = room(); hi(r0, 'a', 'Aveli', 0, { device: D });
  const att = r0.attachment('a'); assert.equal(att.device, D);
  const r = room(); r.restore([att], 100);
  const res = hi(r, 'b', 'Aveli', 200, { device: D });
  assert.deepEqual(res.closeOthers, [{ id: 'a', reason: 'dup' }]);
  assert.deepEqual(to(res.out, 'a'), [DUP]); assert.equal(r.online(), 1);
});

test('zones: live-race traffic is hub only; a venue player hears none of a hub race and joins with race null', () => {
  const r = room(); hi(r, 'p0', 'P0'); hi(r, 'p1', 'P1'); hi(r, 'v', 'V', 0, { zone: 'realfi-v1' });
  const heard = [];
  const keep = res => { heard.push(...to(res.out, 'v')); return res; };
  keep(raceMsg(r, 'p0', { t: 'race.open' }, 0)); keep(raceMsg(r, 'p1', { t: 'race.join' }, 1));
  keep(r.timers(17_000)); keep(r.timers(20_000));
  const late = hi(r, 'v2', 'V2', 20_500, { zone: 'realfi-v1' });
  assert.equal(to(late.out, 'v2').find(m => m.t === 'ok').race, null);
  const hubLate = hi(r, 'h', 'H', 20_600);
  assert.equal(to(hubLate.out, 'h').find(m => m.t === 'ok').race.state, 'running', 'a hub joiner still sees the race');
  for (const id of ['p0', 'p1']) for (let i = 1; i <= RACE_CHECKPOINTS; i++) keep(raceMsg(r, id, { t: 'race.cp', i }, 36_000 + i * 1000 + (id === 'p1' ? 100 : 0)));
  keep(raceMsg(r, 'p0', { t: 'race.fin', ms: 25_000 }, 45_000));
  const end = keep(raceMsg(r, 'p1', { t: 'race.fin', ms: 25_100 }, 45_100));
  assert.ok(to(end.out, 'p0').find(m => m.t === 'race.end'), 'the hub heard the end');
  assert.deepEqual(heard.filter(m => String(m.t).startsWith('race.')), [], 'the venue heard none of it');
});

// ---- car designs: each player's chosen car reaches the others ----
test('car: hi with car 0..4 is kept, shown to peers in ok and join, and absent when unset', () => {
  for (const car of [0, 1, 2, 3, 4]) {
    const r = room(); hi(r, 'a', 'A', 0, { car });
    const res = hi(r, 'b', 'B', 10);
    const ok = to(res.out, 'b').find(m => m.t === 'ok');
    assert.equal(ok.peers[0].car, car, 'the joiner sees the earlier player\'s car');
    assert.equal('car' in r.peerView(r.players.get('b')), false, 'no car sent, none shown');
    const res2 = hi(r, 'c', 'C', 20, { car });
    assert.equal(to(res2.out, 'a').find(m => m.t === 'join').car, car, 'the join carries it');
    assert.equal('car' in to(res.out, 'a').find(m => m.t === 'join'), false, 'a join without car has none');
  }
});

test('car: anything but an integer 0..4 is dropped', () => {
  for (const car of [5, -1, 1.5, '2', null, true, [], {}, NaN]) {
    const r = room(); hi(r, 'a', 'A', 0, { car });
    assert.equal('car' in r.peerView(r.players.get('a')), false, JSON.stringify(car));
    assert.equal('car' in r.attachment('a'), false, JSON.stringify(car));
  }
});

test('car: the attachment keeps it through a wake-up; a junk stored car is dropped', () => {
  const r = room(); hi(r, 'a', 'A', 0, { car: 2 }); hi(r, 'b', 'B', 0);
  assert.equal(r.attachment('a').car, 2); assert.equal('car' in r.attachment('b'), false);
  const r2 = room(); r2.restore(['a', 'b'].map(id => r.attachment(id)));
  assert.equal(r2.peerView(r2.players.get('a')).car, 2); assert.equal('car' in r2.peerView(r2.players.get('b')), false);
  const r3 = room(); r3.restore([{ id: 'x', name: 'X', colour: '#fff', ipKey: 'kx', since: 0, car: 9 }]);
  assert.equal('car' in r3.peerView(r3.players.get('x')), false);
});

test('room: a pose with l: 1 is relayed with its level, l: 2 is a bad frame, no l is relayed as before', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B'); r.flush(-1000); // the joins' count goes out first
  // on the deck: the seventh field is 1 (since 13 Nov it is always there, 0 off a deck, then the pose's age)
  assert.deepEqual(to(pose(r, 'a', 0, { l: 1 }).out, 'b'), [{ t: 's', now: 0, p: [['a', 1, 2, 0.5, 3, 0, 1, 0]] }]);
  assert.equal(r.peerView(r.players.get('a')).l, 1, 'a joiner hears the level in ok.peers');
  // off it (l omitted, or 0): level 0
  assert.deepEqual(to(pose(r, 'a', 100, { x: 5 }).out, 'b'), [{ t: 's', now: 100, p: [['a', 5, 2, 0.5, 3, 0, 0, 0]] }]);
  assert.equal('l' in r.peerView(r.players.get('a')), false);
  assert.deepEqual(to(pose(r, 'a', 200, { x: 6, l: 0 }).out, 'b'), [{ t: 's', now: 200, p: [['a', 6, 2, 0.5, 3, 0, 0, 0]] }]);
  // any other level is a bad frame: the pose is not taken, and three in a row close the socket as any bad frame does
  const bad = pose(r, 'a', 500, { x: 9, l: 2 });
  assert.equal(r.players.get('a').pose.x, 6); assert.equal(r.players.get('a').bad, 1); assert.equal(bad.close, undefined);
  pose(r, 'a', 510, { l: 2 });
  assert.equal(pose(r, 'a', 520, { l: 2 }).close, 'bad');
});

test('room: the version names the deploy (13 Nov 2026: the gate read, the pose age)', async () => {
  const { WORLD_VERSION } = await import('../src/world.js');
  assert.equal(WORLD_VERSION, '2026-11-13.4');
});

// Circuito Enzo (11 Nov 2026): closed in the registry, its zone and its far corner still belong to the room
test('enzo-v1 is a known zone while closed, and a pose at the track\'s far corner (45 m inside the site\'s 575 m edge) passes', () => {
  assert.equal(parseZone('enzo-v1'), 'enzo-v1'); assert.ok(!WORLD_RACE_TRACKS.includes('enzo-v1'), 'no live races there');
  const r = 575 - 45, a = Math.PI / 4;
  assert.equal(parsePose({ x: r * Math.cos(a), z: -r * Math.sin(a), h: 0, s: 0 }).ok, true); assert.equal(parsePose({ x: 0, z: 575 + 30, h: 0, s: 0 }).ok, true); assert.equal(parsePose({ x: 0, z: 606, h: 0, s: 0 }).ok, false);
});

// ── After the Cloudflare run (13 Nov 2026): rows carry the pose's age, so the page can time it when it was made ──
test('room: a snapshot row is [id, x, z, h, s, j, l, age]: the level slot always there (0 or 1), then the ms the pose waited in the room', () => {
  const r = room(); hi(r, 'a', 'A'); hi(r, 'b', 'B');
  pose(r, 'a', 0); // flushed at once: age 0
  pose(r, 'a', 60, { x: 5 }); // held: the last snapshot was at 0
  pose(r, 'b', 80, { x: 7, l: 1 });
  const f = r.flush(100);
  const s = to(f.out, 'a')[0];
  assert.deepEqual(s.p.find(p => p[0] === 'a'), ['a', 5, 2, 0.5, 3, 0, 0, 40]);
  assert.deepEqual(s.p.find(p => p[0] === 'b'), ['b', 7, 2, 0.5, 3, 0, 1, 20]);
  // what a page from before reads: the seventh field is 1 only on a deck, so an age never looks like a level
  for (const [id, , , , , , l] of s.p) assert.equal(l === 1, id === 'b');
  assert.deepEqual(snaps(pose(r, 'a', 500).out)[0][1].p[0].slice(6), [0, 0], 'flushed on arrival: age 0');
});
