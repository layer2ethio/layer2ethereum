// Two copies of the service overlap during a deploy. Only one may use the wallets.
import test from 'node:test'; import assert from 'node:assert/strict'; import { MongoClient } from 'mongodb';
import { Turn } from '../src/turn.js';

/** Just enough of a Mongo collection, with the same unique _id rule. */
const memory = () => { let d = null; return { peek: () => d, fail: false,
  async updateOne(q, u) { if (this.fail) throw new Error('down'); const hit = d && q.$or.some((o) => (o.owner ? d.owner === o.owner : d.until < o.until.$lt)); if (d && !hit) throw Object.assign(new Error('dup'), { code: 11000 }); d = { _id: q._id, ...u.$set }; },
  async deleteOne(q) { if (d?.owner === q.owner) d = null; } }; };
const pair = async (state) => { let t = 1_000_000; const o = { ttl: 45_000, every: 1e9, now: () => t }; const a = new Turn(state, o), b = new Turn(state, o);
  assert.equal(await a.mine(), true); assert.equal(await b.mine(), false); // the old copy works, the new one waits
  t += 40_000; await a.take(); t += 40_000; assert.equal(await b.mine(), false); // renewed in time
  await a.give(); assert.equal(await b.mine(), true); assert.equal(await a.mine(), false); // handed over at once
  t += 46_000; const c = new Turn(state, o); assert.equal(await c.mine(), true); assert.equal(await b.mine(), false); for (const x of [a, b, c]) x.end(); }; // b died, its turn ran out
test('one copy at a time, handed over or run out', async () => { await pair(memory()); });
test('the same on a real database', { skip: !process.env.TEST_MONGO_URL && 'TEST_MONGO_URL not set' }, async () => {
  const m = await new MongoClient(process.env.TEST_MONGO_URL).connect(); const db = m.db(`turn_${Date.now()}`); try { await pair(db.collection('state'));
    const all = Array.from({ length: 12 }, () => new Turn(db.collection('fresh'))); assert.equal((await Promise.all(all.map((x) => x.mine()))).filter(Boolean).length, 1); all.forEach((x) => x.end()); } finally { await db.dropDatabase(); await m.close(); } });
test('without the database a copy stops before its turn is over', async () => { let t = 0; const s = memory(); const a = new Turn(s, { ttl: 40_000, every: 1e9, now: () => t }); assert.equal(await a.mine(), true); s.fail = true; t = 25_000; assert.equal(await a.mine(), true); t = 31_000; assert.equal(await a.mine(), false); a.end(); });
