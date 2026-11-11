// In-memory stand-in for a Workers KV namespace (get/put/delete/list, expirationTtl and absolute expiration, a clock tests can move).
export function memKV() {
  const m = new Map(); const kv = { now: 0, m, writes: 0, ops: 0, log: [] };
  const note = (op, k) => { kv.ops++; kv.log.push([op, k]); };
  const live = k => { const e = m.get(k); if (!e) return null; if (e.exp && e.exp <= kv.now) { m.delete(k); return null; } return e; };
  kv.get = async (k, type) => { note('get', k); const e = live(k); if (!e) return null; return type === 'json' ? JSON.parse(e.v) : e.v; };
  kv.put = async (k, v, o = {}) => { kv.writes++; note('put', k); m.set(k, { v: String(v), exp: o.expiration ? o.expiration * 1000 : o.expirationTtl ? kv.now + o.expirationTtl * 1000 : 0, expiresAt: o.expiration ?? null }); };
  kv.delete = async k => { note('delete', k); m.delete(k); };
  kv.list = async ({ prefix = '', cursor, limit = 1000 } = {}) => { note('list', prefix);
    const all = [...m.keys()].filter(k => k.startsWith(prefix) && live(k)).sort().map(name => ({ name }));
    const from = cursor ? Number(cursor) : 0, keys = all.slice(from, from + Math.min(limit, 1000));
    const done = from + keys.length >= all.length;
    return { keys, list_complete: done, cursor: done ? undefined : String(from + keys.length) };
  };
  return kv;
}
