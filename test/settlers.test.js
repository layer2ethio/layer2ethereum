// Settlers: the check itself on real mainnet data, counting, balance sampling, and payouts through
// the real judge program. The database parts need TEST_MONGO_URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { getAddress } from 'viem';
import { MongoClient } from 'mongodb';
import { fixture } from './helpers/deploy.js';
import { TOKEN_2022_PROGRAM_ID, createCloseAccountInstruction, createTransferInstruction } from '@solana/spl-token';
import { chain, token as makeToken } from './helpers/settle.js';
import { Committee as Signers, update } from './helpers/beacon.js';
import { committeeRoot } from '../src/lib/ssz.js';
import { FULU, GVR, readOutbox, readState } from '../src/solana/program.js';
import { Committee, FORK, GENESIS_ROOT, compareWithSolana, readProgramState, verifyUpdate } from '../src/settlers/verify.js';
import { ethAddress, resultMessage, sign, startMessage, toHex, workValue } from '../src/settlers/message.js';
import { split, weigh, windowOf, sampleMoments } from '../src/settlers/windows.js';
import { openStore, treasuryKey } from '../src/settlers/store.js';
import { Checkpoints } from '../src/settlers/checkpoints.js';
import { Balances } from '../src/settlers/balances.js';
import { PER_TX, Payouts, RESERVE } from '../src/settlers/payouts.js';
import { TOKENS_PER_TX, TokenPayouts } from '../src/settlers/tokens.js';
import { createView } from '../src/settlers/routes.js';

const live = fixture('ethereum/finality_update.json').data; const keys = fixture('ethereum/updates.json')[0].data.next_sync_committee; const root = '0x' + committeeRoot(keys).toString('hex'); const mainnet = new Committee(keys, root);
const flip = (s) => { const i = s.length - 1; return s.slice(0, i) + (s[i] === '0' ? '1' : '0'); };

// ---------------------------------------------------------------- the check
test('a real mainnet update passes, with the same constants as the bridge', async () => {
  assert.equal(FORK, FULU); assert.equal(GENESIS_ROOT, GVR); let n = 0; const v = await verifyUpdate(live, mainnet, { onSigners: (p) => { n += p.length; } });
  assert.equal(n, v.participants); assert.equal(v.slot, Number(live.finalized_header.beacon.slot)); assert.equal(v.stateRoot, live.finalized_header.execution.state_root); assert.equal(v.aggregate.length, 48);
});
test('every field that the update proves is refused when it changes', async () => {
  const paths = []; const walk = (o, p) => { for (const k of Object.keys(o)) typeof o[k] === 'object' ? walk(o[k], [...p, k]) : paths.push([...p, k]); };
  walk({ attested_header: { beacon: live.attested_header.beacon }, finalized_header: live.finalized_header, finality_branch: live.finality_branch, sync_aggregate: live.sync_aggregate }, []); assert.ok(paths.length >= 40, String(paths.length));
  for (const p of paths) { const u = structuredClone(live); let o = u; for (const k of p.slice(0, -1)) o = o[k]; const v = o[p.at(-1)]; o[p.at(-1)] = v === '0x' ? '0x01' : flip(v); await assert.rejects(verifyUpdate(u, mainnet), undefined, p.join('.')); }
  for (const p of paths) { const u = structuredClone(live); let o = u; for (const k of p.slice(0, -1)) o = o[k]; delete o[p.at(-1)]; await assert.rejects(verifyUpdate(u, mainnet), undefined, 'missing ' + p.join('.')); }
});
test('the committee must be the known one, and two thirds must sign', async () => {
  const swap = structuredClone(keys); [swap.pubkeys[0], swap.pubkeys[1]] = [swap.pubkeys[1], swap.pubkeys[0]]; assert.throws(() => new Committee(swap, root), /known committee/); assert.throws(() => new Committee(keys, flip(root)), /known committee/);
  const A = new Signers('x'); const set = new Committee(A.json, '0x' + A.root.toString('hex')); const make = (n) => update({ signer: A, finalizedSlot: 1950 * 8192 + 64, exec: { block_number: '1' }, absent: Array.from({ length: 512 - n }, (_, i) => i) });
  assert.equal((await verifyUpdate(make(342), set)).participants, 342); await assert.rejects(verifyUpdate(make(341), set), /only 341/);
});
test('the block is compared with the one the Solana program stores', async () => {
  const net = chain(); const a = net.bench.data(net.program.state); const mine = readProgramState(new Uint8Array(a)); const full = readState(a); assert.equal(mine.finalizedSlot, full.finalizedSlot); assert.equal(mine.committees[full.period], full.currentCommitteeRoot);
  const v = await verifyUpdate(live, mainnet); const r = { slot: v.slot, blockNumber: v.block, stateRoot: v.stateRoot, blockHash: v.blockHash }; assert.equal(compareWithSolana({ roots: [] }, v), 'missing'); assert.equal(compareWithSolana({ roots: [r] }, v), 'same'); for (const k of ['stateRoot', 'blockHash']) assert.throws(() => compareWithSolana({ roots: [{ ...r, [k]: flip(r[k]) }] }, v), /another block/);
});
test('Ethereum addresses are checksummed like everywhere else', () => {
  for (let i = 0; i < 50; i++) { const low = '0x' + crypto.randomBytes(20).toString('hex'); assert.equal(ethAddress(low), getAddress(low)); }
  const a = getAddress('0x' + 'ab12'.repeat(10)); const wrong = '0x' + [...a.slice(2)].map((c) => (/[a-z]/.test(c) ? c.toUpperCase() : c.toLowerCase())).join(''); assert.equal(ethAddress(wrong), null); for (const x of ['', '0x', '0x' + '0'.repeat(40), a.slice(0, -1), a + '0', null]) assert.equal(ethAddress(x), null);
});

// ---------------------------------------------------------------- arithmetic
test('shares sum to the pool exactly, and splitting a wallet gains nothing', () => {
  for (let k = 0; k < 300; k++) { const rows = Array.from({ length: 1 + crypto.randomInt(60) }, (_, i) => ({ wallet: 'w' + String(i).padStart(3, '0'), weight: BigInt(crypto.randomInt(0, 2 ** 40)) * 10n ** 6n })); const pool = crypto.randomInt(1, 5_000_000_000); const { total, shares } = split(pool, rows); if (total === 0n) continue; assert.equal(shares.reduce((a, s) => a + s.lamports, 0), pool); for (const s of shares) assert.ok(Number.isSafeInteger(s.lamports) && s.lamports >= 0); assert.deepEqual(split(pool, [...rows].reverse()).shares.sort((a, b) => (a.wallet < b.wallet ? -1 : 1)), shares); }
  assert.deepEqual(split(100, [{ wallet: 'a', weight: 0n }]).shares, [{ wallet: 'a', lamports: 0 }]); const w = (b) => weigh({ checkpoints: 100, samples: [b, b, b], min: 100n, max: 1000n }).weight; assert.equal(w(400n), w(200n) * 2n);
});
test('the lowest sample counts, with a minimum, a maximum and at least three samples', () => {
  const w = (samples) => weigh({ checkpoints: 2, samples, min: 100n, max: 1000n }).weight; assert.equal(w(['500', '300', '900']), 600n); assert.equal(w(['500', '0', '900']), 0n); assert.equal(w(['99', '500', '500']), 0n); assert.equal(w(['5000', '5000', '5000']), 2000n); assert.equal(w(['500', '500']), 0n);
  const t = windowOf(Date.UTC(2026, 11, 22, 11, 59, 59)); assert.equal(t.id, '2026-12-22T12:00Z'); assert.equal(windowOf(Date.UTC(2026, 11, 22, 12)).id, '2026-12-23T00:00Z'); const m = sampleMoments(t, Math.random); assert.equal(m.length, 72); assert.ok(m.every((x, i) => x >= t.start && x < t.end && (!i || x > m[i - 1])));
});

// ---------------------------------------------------------------- with a database
const url = process.env.TEST_MONGO_URL; const skip = !url && 'TEST_MONGO_URL not set'; const SITE = 'https://site.test'; const HOUR = 3600_000;
async function withDb(fn) { const c = new MongoClient(url); await c.connect(); const db = c.db('ethl2_settle_' + crypto.randomBytes(5).toString('hex')); try { await fn(db, await openStore(db)); } finally { await db.dropDatabase(); await c.close(); } }
const A = new Signers('s'); const S0 = 1950 * 8192; const eth = (n) => getAddress('0x' + String(n).padStart(40, 'c'));
function tab(wallet, { origin = SITE, expires, at, to = eth(1) }) { const seed = crypto.randomBytes(32); const tabKey = Keypair.fromSeed(seed).publicKey.toBase58(); const m = { wallet: wallet.publicKey.toBase58(), tabKey, eth: to, origin, expires: expires ?? Math.floor(at / 1000) + 86_400 }; return { seed, tabKey, start: { ...m, signature: sign(startMessage(m), wallet.secretKey.slice(0, 32)) } }; }
const answer = (t, cp, wallet, o = {}) => { const r = { tabKey: t.tabKey, slot: cp.slot, root: cp.root, solana: 'off', value: workValue(Uint8Array.from(Buffer.from(cp.aggregate, 'hex')), wallet.publicKey.toBytes(), cp.slot), ...o }; return { ...r, signature: sign(resultMessage({ wallet: wallet.publicKey.toBase58(), ...r }), t.seed) }; };
const fake = () => { const b = { slot: S0 + 64, finality: async () => update({ signer: A, finalizedSlot: b.slot, exec: { block_number: String(b.slot) } }), updates: async () => [{ attested_header: { beacon: { slot: String(S0 - 100) } }, next_sync_committee: A.json }] }; return b; };

test('counting: only this wallet, this tab, this checkpoint, once and in time', { skip }, () => withDb(async (_db, store) => {
  let t = Date.UTC(2026, 11, 22, 3); const beacon = fake(); const c = new Checkpoints({ store, beacon, origins: [SITE], bridge: () => eth(9), now: () => t }); assert.equal(await c.tick(), true); assert.equal(await c.tick(), false); const cp = await c.latest(); assert.equal(cp.rewarded, false, 'no token, no reward');
  const w = Keypair.generate(); const x = Keypair.generate(); const a = tab(w, { at: t }); const no = (p, re) => assert.rejects(p, re);
  await no(c.start(tab(w, { at: t, origin: 'https://evil.test' }).start), /another site/); await no(c.start({ ...a.start, eth: eth(2) }), /does not match/); await no(c.start({ ...a.start, wallet: x.publicKey.toBase58() }), /does not match/); await no(c.start(tab(w, { at: t, expires: t / 1000 - 1 }).start), /expired/); await no(c.start(tab(w, { at: t, expires: t / 1000 + 90_000 }).start), /expired/); await no(c.start(tab(w, { at: t, to: eth(9) }).start), /your own/); await no(c.start({ ...a.start, eth: a.start.eth.toLowerCase() }), /not valid/);
  await no(c.result(answer(a, cp, w)), /Sign with your wallet/); await c.start(a.start); await c.start(a.start);
  await no(c.result(answer(a, cp, w, { value: 'ab'.repeat(32) })), /does not match/); await no(c.result(answer(a, cp, x)), /tab signature/); const stolen = tab(x, { at: t }); await c.start(stolen.start); await no(c.result(answer(stolen, cp, x, { value: answer(a, cp, w).value })), /does not match/); await no(c.result({ ...answer(a, cp, w), tabKey: stolen.tabKey }), /tab signature/);
  await no(c.result(answer(a, cp, w, { root: flip(cp.root) })), /does not match/); await no(c.result({ ...answer(a, cp, w), slot: '1' }), /malformed/); await no(c.result({ ...answer(a, cp, w), value: { $ne: 1 } }), /malformed/); await no(c.result({ tabKey: { $ne: 1 } }), /malformed/);
  const good = answer(a, cp, w); const all = await Promise.all([c.result(good), c.result(good), c.result(good)]); assert.equal(all.filter((r) => r.counted).length, 1); assert.equal((await c.result(good)).checkpoints, 1); const second = tab(w, { at: t }); await c.start(second.start); assert.equal((await c.result(answer(second, cp, w))).counted, false, 'another tab of the same wallet');
  t += 384_000; beacon.slot += 32; await c.tick(); const next = await c.latest(); t += 119_000; assert.equal((await c.result(answer(stolen, cp, x))).counted, true, 'inside the two minutes'); const y = Keypair.generate(); const late = tab(y, { at: t }); await c.start(late.start); t += 2000; await no(c.result(answer(late, cp, y)), /closed/); await no(c.result({ ...good, slot: next.slot }), /tab signature/); assert.equal((await c.result(answer(late, next, y))).counted, true);
  for (let i = 0; i < 5; i++) await no(c.result(answer(a, next, w, { value: 'cd'.repeat(32) })), /does not match/); await no(c.result(answer(a, next, w)), /Too many/);
  t += 86_400_000; beacon.slot += 32; await c.tick(); await no(c.result(answer(a, await c.latest(), w)), /expired/);
  beacon.slot += 32; const real = beacon.finality; beacon.finality = async () => { const u = await real(); u.finalized_header.execution.block_number = '7'; return u; }; await assert.rejects(c.tick(), /does not belong/, 'the service does not announce a bad update either');
}));

test('balance samples: moving tokens between wallets does not pay twice', { skip }, () => withDb(async (_db, store) => {
  let t = windowOf(Date.UTC(2026, 11, 22, 3)).start + 1000; const ca = Keypair.generate().publicKey.toBase58(); const held = new Map(); const b = new Balances({ store, sol: null, token: () => ca, now: () => t }); b.read = async (l) => new Map(l.map((w) => [w, held.get(w) ?? 0n])); const w = await b.window(); const count = (x) => store.results.insertOne({ _id: `${Math.random()}`, slot: Math.random(), wallet: x, window: w._id, rewarded: true });
  held.set('one', 500n); held.set('still', 500n); await count('one'); await count('still'); let moved = false;
  for (; t < w.end; t += 60_000) { if (!moved && t > w.start + 6 * HOUR) { moved = true; held.set('two', held.get('one')); held.set('one', 0n); await count('two'); } if (t > w.end - 1000_000 && !(await store.results.findOne({ wallet: 'last' }))) { held.set('last', 500n); await count('last'); } await new Balances({ store, sol: null, token: () => ca, now: () => t, log() {} }).tick.call(b); }
  const rows = await new Payouts({ store, key: Keypair.generate(), limits: {} }).rows({ _id: w._id, min: '100', max: '1000' }); const by = Object.fromEntries(rows.map((r) => [r.wallet, r])); assert.equal(by.one.weight, 0n); assert.equal(by.two.weight, 500n); assert.equal(by.still.weight, 500n); assert.equal(by.still.samples.length, 72); assert.equal(by.last.weight, 0n, 'joined too late for three samples');
}));
test('the treasury key is made once, backed up, and never replaced', { skip }, () => withDb(async (_db, store) => {
  const all = await Promise.all([treasuryKey(store), treasuryKey(store), treasuryKey(store)]); assert.equal(new Set(all.map((k) => k.publicKey.toBase58())).size, 1); await store.keys.deleteMany({}); assert.ok((await treasuryKey(store)).publicKey.equals(all[0].publicKey)); assert.equal(await store.keys.countDocuments(), 1);
  await store.keys.updateOne({}, { $set: { secret: 'x' } }); await assert.rejects(treasuryKey(store), /differ/); assert.equal((await store.keys.findOne()).secret, 'x', 'nothing was overwritten');
}));

/** A closed window with n settlers of random weight, ready to be shared out. */
async function world(db, store, { n = 3, pool = 1, net = chain(), hour = 3 } = {}) {
  const w = windowOf(Date.UTC(2026, 11, 22, hour)); const key = await treasuryKey(store); const deposits = db.collection('deposits'); const x = { net, key, deposits, w, t: w.end + 600_000, ready: true, wallets: [] };
  if (pool) net.fund(key.publicKey, pool * 1e9 + RESERVE); await store.checkpoints.insertOne({ _id: hour, window: w.id, closesAt: w.end + 60_000, seenAt: w.end - 1000 }); await store.windows.insertOne({ _id: w.id, start: w.start, end: w.end, status: 'open', moments: [], done: [] });
  for (let i = 0; i < n; i++) { const kp = Keypair.generate(); const wallet = kp.publicKey.toBase58(); x.wallets.push(wallet); (x.owners ??= {})[wallet] = kp; await store.sessions.insertOne({ _id: 's' + wallet, wallet, eth: eth(i + 1), at: w.start }); const c = 1 + (i % 5); await store.results.insertMany(Array.from({ length: c }, (_, k) => ({ _id: `${k}:${wallet}:${hour}`, slot: k + hour * 1000, wallet, window: w.id, rewarded: true }))); await store.samples.insertMany([0, 1, 2].map((m) => ({ _id: `${w.id}:${m}:${wallet}`, window: w.id, wallet, moment: m, balance: String(200_000 + i) }))); }
  x.make = (o = {}) => new Payouts({ store, sol: net.sol, key, program: () => net.program, deposits, ready: () => x.ready, limits: { maxPayout: 5e9, tokens: async () => ({ min: 100_000n, max: 10_000_000n }) }, enabled: true, microLamports: 5000, now: () => x.t, ...o });
  x.state = () => readState(net.bench.data(net.program.state)); x.vault = () => net.bench.s.balance(net.program.vault); return x;
}
/** Everything the chain and the records must agree on after a round. */
async function settled(store, x, n, lamports, before) {
  const rows = await store.payouts.find().sort({ index: 1 }).toArray(); assert.equal(rows.length, n); assert.ok(rows.every((r) => r.status === 'paid')); assert.deepEqual(rows.map((r) => r.index), rows.map((_, i) => i)); assert.equal(rows.reduce((a, r) => a + r.lamports, 0), lamports); const s = x.state(); assert.equal(s.depositCount, n); assert.equal(s.deposited, BigInt(lamports)); assert.equal(x.vault() - before, BigInt(lamports)); assert.equal(readOutbox(x.net.bench.data(x.net.program.outbox)).depositCount, n);
  for (const r of rows) { assert.ok(x.net.landed.has(r.signature)); assert.equal(r.eth, eth(x.wallets.indexOf(r.wallet) + 1)); }
}
test('a payout is a real deposit into the vault, many per transaction, tied to its deposit number', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 50 }); const v = x.vault(); const p = x.make(); await p.tick(); await p.tick(); await p.tick(); await p.tick(); await settled(store, x, 50, 1e9, v); assert.equal(x.net.landed.size, Math.ceil(50 / PER_TX)); assert.ok([...x.net.landed.values()].every((l) => !l.logs.some((s) => /truncated/i.test(s))), 'the bridge must see every deposit in the logs');
  assert.equal(await p.owedTotal(), 0); const sent = x.net.sent; await x.make().tick(); assert.equal(x.net.sent, sent); const w = await store.windows.findOne({ _id: x.w.id }); const again = split(w.pool, await p.rows(w)); for (const s of again.shares) assert.equal((await store.shares.findOne({ wallet: s.wallet })).lamports, s.lamports, 'anyone can recompute it');
}));
test('small shares are carried to the next window', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 3, pool: 0.003 }); await x.make().tick(); assert.equal(await store.payouts.countDocuments(), 0); assert.equal(await x.make().owedTotal(), 3_000_000);
  const y = await world(db, store, { n: 0, pool: 0, net: x.net, hour: 15 }); for (const [i, wallet] of x.wallets.entries()) { await store.results.insertOne({ _id: `z:${i}`, slot: 99_000 + i, wallet, window: y.w.id, rewarded: true }); await store.samples.insertMany([0, 1, 2].map((m) => ({ _id: `${y.w.id}:${m}:${wallet}`, window: y.w.id, wallet, moment: m, balance: '200000' }))); }
  x.net.fund(x.key.publicKey, 9_000_000); const q = y.make(); const v = x.vault(); for (let i = 0; i < 4; i++) await q.tick(); await settled(store, x, 3, 12_000_000, v); assert.equal((await store.windows.findOne({ _id: y.w.id })).pool, 9_000_000, 'what is owed is not shared out twice');
}));
test('nothing is paid, and nothing is lost, while the bridge cannot take it', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 4, net: chain({ cap: 999_999_999n }) }); const v = x.vault(); const p = x.make(); x.ready = false; await p.tick(); assert.match(p.hold, /not open/); x.ready = true; await p.tick(); assert.match(p.hold, /limit/); assert.equal(x.net.sent, 0); assert.equal(await store.rounds.countDocuments(), 0, 'never a part of it'); assert.equal(await p.owedTotal(), 1e9);
  const b = x.net.bench; assert.ok(b.s.send(b.p.setCap(b.me, 10n ** 12n, b.me)).ok); const d = b.data(b.p.state); d[1] = 1; const put = (y) => b.setAccount(b.p.state, y, b.p.id); put(d); await p.tick(); assert.match(p.hold, /paused/); assert.equal(x.net.sent, 0); d[1] = 0; put(d); for (let i = 0; i < 3; i++) await p.tick(); assert.equal(p.hold, null); await settled(store, x, 4, 1e9, v);
}));
test('switched off, it sends nothing and owes nothing', { skip }, () => withDb(async (db, store) => { const x = await world(db, store); const p = x.make({ enabled: false }); await p.tick(); assert.equal(x.net.sent, 0); assert.equal(await store.shares.countDocuments(), 0); assert.equal((await store.windows.findOne()).status, 'closed'); }));
test('the latest Ethereum address before the window ended is used', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 1 }); const wallet = x.wallets[0]; await store.sessions.insertMany([{ _id: 'b', wallet, eth: eth(7), at: x.w.end - 1 }, { _id: 'c', wallet, eth: eth(8), at: x.w.end }, { _id: 'd', wallet, eth: '', at: x.w.end - 0.5 }]); const p = x.make(); await p.tick(); await p.tick(); assert.equal((await store.payouts.findOne()).eth, eth(7));
}));
for (const [name, crash] of Object.entries({
  'before the transaction is sent': (x) => { x.net.before = () => { x.net.before = null; throw new Error('crash'); }; },
  'after it landed, before anything was recorded': (x) => { x.net.after = () => { x.net.after = null; throw new Error('crash'); }; },
  'between two transactions': (x) => { let n = 0; x.net.before = () => { if (++n === 2) { x.net.before = null; throw new Error('crash'); } }; },
})) test(`crash ${name}: restarts pay everybody exactly once`, { skip }, () => withDb(async (db, store) => { const x = await world(db, store, { n: 40 }); const v = x.vault(); crash(x); for (let i = 0; i < 12; i++) await x.make().tick().catch(() => {}); await settled(store, x, 40, 1e9, v); }));
test('crash at every single database write: restarts pay everybody exactly once', { skip }, () => withDb(async (db) => {
  for (let at = 1; ; at++) {
    await db.dropDatabase(); const store = await openStore(db); const x = await world(db, store, { n: 20 }); const v = x.vault(); let n = 0; const trap = (c) => new Proxy(c, { get: (o, k) => { const f = o[k]; if (typeof f !== 'function') return f; return (...a) => { if (/^(insertOne|updateOne|bulkWrite)$/.test(k) && ++n === at) throw new Error('crash'); return f.apply(o, a); }; } });
    const first = x.make({ store: Object.fromEntries(Object.entries(store).map(([k, c]) => [k, trap(c)])) }); let died = false; for (let i = 0; i < 6 && !died; i++) await first.tick().catch((e) => { assert.equal(e.message, 'crash'); died = true; }); for (let i = 0; i < 8; i++) await x.make().tick(); await settled(store, x, 20, 1e9, v); assert.equal(died || n < at, true); if (!died) { assert.ok(at > 10); break; }
  }
}));
test('a lost transaction is replaced only when it can no longer land', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 5 }); const v = x.vault(); x.net.drop = true; for (let i = 0; i < 3; i++) await x.make().tick(); const b = await store.batches.findOne(); assert.equal(b.attempt, 0); x.net.height = b.lastValidBlockHeight; await x.make().tick(); assert.equal((await store.batches.findOne()).attempt, 0, 'the last valid block still counts');
  x.net.height++; const { conns } = x.net.sol; const [a] = conns.values(); x.net.sol.conns = new Map([['a', a], ['b', { getSignatureStatuses: async () => { throw new Error('down'); } }]]); await x.make().tick(); assert.equal((await store.batches.findOne()).attempt, 0, 'one endpoint is not enough'); x.net.sol.conns = conns; x.net.drop = false; for (let i = 0; i < 3; i++) await x.make().tick(); assert.equal((await store.batches.findOne()).attempt, 1); await settled(store, x, 5, 1e9, v);
}));
test('two running copies pay once', { skip }, () => withDb(async (db, store) => { const x = await world(db, store, { n: 40 }); const v = x.vault(); for (let i = 0; i < 6; i++) await Promise.allSettled([x.make().tick(), x.make().tick(), x.make().tick()]); await settled(store, x, 40, 1e9, v); }));
test('the public record follows a payout: earned, arrived, brought home', { skip }, () => withDb(async (db, store) => {
  const x = await world(db, store, { n: 2 }); const p = x.make(); for (let i = 0; i < 3; i++) await p.tick(); const exits = db.collection('exits'); const view = createView({ store, payouts: p, checkpoints: null, deposits: x.deposits, exits, now: () => x.t, rewards: async () => null }); const get = async () => (await view.payouts({ limit: 10, skip: 0 })).items.find((r) => r.wallet === x.wallets[0]);
  let r = await get(); assert.equal(r.status, 'earned'); assert.ok(r.deposit); assert.equal(r.shares[0].samples.length, 3); await x.deposits.insertOne({ index: r.depositIndex, status: 'minted', ethTx: '0xmint', mintedAt: new Date(1000) }); r = await get(); assert.equal(r.status, 'arrived'); assert.equal(r.mint, '0xmint');
  await exits.insertOne({ exitId: 0, from: r.ethereumAddress, amount: r.lamports, status: 'waiting', ethTx: '0xburn', at: new Date(2000) }); assert.equal((await get()).status, 'leaving'); await exits.updateOne({ exitId: 0 }, { $set: { status: 'released', solanaTx: 'back' } }); r = await get(); assert.equal(r.status, 'home'); assert.equal(r.exit.release, 'back');
}));
test('the public routes: size, origin and rate limits, and no secrets before a checkpoint closes', { skip }, () => withDb(async (db, store) => {
  const express = (await import('express')).default; const { createRouter } = await import('../src/settlers/routes.js'); const checkpoints = new Checkpoints({ store, beacon: fake(), origins: [SITE] }); await checkpoints.tick(); const payouts = new Payouts({ store, key: Keypair.generate(), limits: {} }); const view = createView({ store, checkpoints, payouts, deposits: db.collection('deposits'), exits: db.collection('exits'), now: () => Date.now(), rewards: async () => null });
  const s = express().use('/api/settle', createRouter({ view, checkpoints })).listen(0); await new Promise((ok) => s.once('listening', ok)); const at = `http://127.0.0.1:${s.address().port}/api/settle`; const post = (path, body, headers = {}) => fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }).then(async (r) => [r.status, await r.json()]);
  try {
    const cur = await (await fetch(at + '/current')).json(); assert.equal(cur.open.length, 1); assert.equal(cur.open[0].aggregate, undefined); assert.equal(cur.rewards, null); const set = await (await fetch(`${at}/committee/${cur.open[0].period}`)).json(); assert.equal((await verifyUpdate(cur.open[0].update, new Committee(set, set.root))).slot, cur.open[0].slot);
    assert.equal((await fetch(at + '/committee/1')).status, 404); for (const p of ['checkpoints', 'payouts', 'windows']) assert.equal((await fetch(`${at}/${p}?limit=-5&offset=x`)).status, 200); assert.equal((await fetch(at + '/wallet?address=x')).status, 404); assert.equal((await fetch(at + '/windows/x')).status, 404); assert.ok(!(await (await fetch(at + '/checkpoints')).text()).includes('aggregate'));
    assert.equal((await post('/result', JSON.stringify({ x: 'y'.repeat(3000) })))[0], 413); for (const b of ['{', '[]', '{}', 'null', '{"tabKey":{"$gt":""}}']) assert.equal((await post('/result', b))[0], 400, b); assert.equal((await post('/start', '{}', { origin: 'https://evil.test' }))[0], 403); let last; for (let i = 0; i < 22; i++) [last] = await post('/start', '{}', { origin: SITE }); assert.equal(last, 429);
  } finally { s.closeAllConnections(); s.close(); }
}));

// ---------------------------------------------------------------- L2E payouts, real SPL Token program
const L2E = 1_000_000; const HELD = 200_000n * 1_000_000n;
/** The same closed window, with L2E in the treasury and an account with tokens for every settler. */
async function l2eWorld(db, store, { have = 1_000_000, sol = 0.1, n = 3, ...o } = {}) {
  await store.state.insertOne({ _id: 'l2e:since', at: 0 }); const x = await world(db, store, { n, pool: 0, ...o }); x.token = makeToken(x.net); x.net.fund(x.key.publicKey, Math.round(sol * 1e9)); if (have) x.token.give(x.key.publicKey, have * L2E); for (const w of x.wallets) x.token.give(w, HELD);
  x.lines = []; x.ca = x.token.mint; x.l2e = (more = {}) => new TokenPayouts({ store, sol: x.net.sol, key: x.key, token: () => x.ca, weights: async () => ({ min: 100_000n, max: 10_000_000n }), perWindow: 137_000, smallest: 1, exclude: () => [x.key.publicKey.toBase58(), x.launch], enabled: true, microLamports: 5000, now: () => x.t, log: (l) => x.lines.push(l), ...more }); return x;
}
/** Records, chain and arithmetic must say the same. */
async function paidL2e(store, x, total, before = BigInt(1_000_000 * L2E)) {
  const shares = await store.l2e_shares.find().toArray(); assert.equal(shares.reduce((a, s) => a + s.amount, 0), total); const rows = await store.l2e_payouts.find({ status: 'paid' }).toArray(); assert.equal(rows.reduce((a, r) => a + r.amount, 0), total);
  for (const s of shares) assert.equal(x.token.of(s.wallet) - HELD, BigInt(shares.filter((y) => y.wallet === s.wallet).reduce((a, y) => a + y.amount, 0)), 'paid exactly once'); assert.equal(before - x.token.of(x.key.publicKey), BigInt(total)); assert.equal(await x.l2e().owedTotal(), 0); for (const r of rows) assert.equal(x.net.landed.get(r.signature).err, null); return rows;
}
const runs = async (x, n = 8) => { for (let i = 0; i < n; i++) await x.l2e().tick(); };

test('L2E: a window pays its pool to the last unit, straight to the settlers, and can be recomputed', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { n: 45 }); await runs(x); await paidL2e(store, x, 137_000 * L2E); const txs = [...x.net.landed.values()]; assert.equal(txs.length, Math.ceil(45 / TOKENS_PER_TX)); console.log('  19 transfers:', txs[0].size, 'bytes,', txs[0].cu, 'CU'); assert.equal(x.state().depositCount, 0, 'the bridge has no part in it'); assert.ok(x.lines.some((l) => /holds 1000000 L2E, 137000 of it owed/.test(l)));
  const view = createView({ store, checkpoints: { count: async () => 1 }, payouts: x.make(), deposits: x.deposits, exits: db.collection('exits'), now: () => x.t, rewards: async () => null }); const w = await view.window(x.w.id); assert.equal(w.pool, undefined); assert.deepEqual(w.shares, []); const again = split(w.l2e.pool, w.l2e.shares.map((s) => ({ wallet: s.wallet, ...weigh({ ...s, min: w.l2e.minimum, max: w.l2e.maximum }) }))); assert.equal(String(again.total), w.l2e.totalWeight); for (const s of again.shares) assert.equal(w.l2e.shares.find((y) => y.wallet === s.wallet).amount, s.lamports);
  assert.equal((await view.windows({ limit: 5, skip: 0 })).items[0].l2e.pool, String(137_000 * L2E)); const all = await view.l2e({ limit: 100, skip: 0 }); assert.equal(all.total, 45); assert.equal(all.items.reduce((a, p) => a + BigInt(p.amount), 0n), BigInt(137_000 * L2E)); const me = await view.wallet(x.wallets[0]); assert.equal(me.l2e.earned, me.l2e.paid); assert.equal(me.l2e.payouts.length, 1); assert.equal(me.l2e.payouts[0].shares[0].samples.length, 3); assert.equal((await view.wallet(x.key.publicKey.toBase58())).l2e, null);
}));
test('L2E: the pool is what the treasury has free, the rest waits for later windows', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { have: 1000 }); await runs(x); await paidL2e(store, x, 1000 * L2E, BigInt(1000 * L2E));
  const y = await world(db, store, { n: 0, pool: 0, net: x.net, hour: 15 }); await store.results.insertOne({ _id: 'z', slot: 99, wallet: x.wallets[0], window: y.w.id, rewarded: true }); await store.samples.insertMany([0, 1, 2].map((m) => ({ _id: `z${m}`, window: y.w.id, wallet: x.wallets[0], moment: m, balance: '200000' }))); x.t = y.t; x.token.give(x.key.publicKey, 200_000 * L2E); await runs(x); await paidL2e(store, x, 138_000 * L2E, BigInt(201_000 * L2E)); assert.equal(x.token.of(x.key.publicKey), BigInt(63_000 * L2E));
}));
test('L2E: small shares and settlers without a token account are carried over, nobody else waits', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { have: 2, n: 3 }); await x.l2e({ smallest: 1000 }).tick(); assert.equal(await store.l2e_rounds.countDocuments(), 0); assert.equal(await x.l2e().owedTotal(), 2 * L2E); await db.dropDatabase(); const s2 = await openStore(db); const y = await l2eWorld(db, s2, { n: 4 });
  const close = (w) => { const k = y.owners[w]; const r = y.net.bench.s.send([createTransferInstruction(y.token.ata(w), y.token.ata(y.key.publicKey), k.publicKey, y.token.of(w)), createCloseAccountInstruction(y.token.ata(w), k.publicKey, k.publicKey)], [k]); assert.ok(r.ok, r.logs.join('\n')); }; const [gone, late] = y.wallets; close(gone);
  const p = y.l2e(); p.send = async () => {}; await p.tick(); assert.equal((await s2.l2e_rounds.findOne()).items.length, 3); close(late); await runs(y); assert.equal((await s2.l2e_payouts.countDocuments({ status: 'paid' })), 2); const owed = await y.l2e().owed(); for (const w of [gone, late]) { assert.equal(owed.get(w), (await s2.l2e_shares.findOne({ wallet: w })).amount); assert.equal(y.token.of(w), null, 'no account was made'); } assert.equal((await s2.l2e_rounds.findOne()).status, 'done');
  for (const w of [gone, late]) y.token.give(w, HELD); const z = await world(db, s2, { n: 0, pool: 0, net: y.net, hour: 15 }); await s2.results.insertOne({ _id: 'z', slot: 99, wallet: y.wallets[2], window: z.w.id, rewarded: true }); await s2.samples.insertMany([0, 1, 2].map((m) => ({ _id: `z${m}`, window: z.w.id, wallet: y.wallets[2], moment: m, balance: '200000' }))); y.t = z.t; await runs(y); await paidL2e(s2, y, 2 * 137_000 * L2E, BigInt(1_000_000 * L2E) + 2n * HELD);
}));
test('L2E: a batch whose recipients are all gone is empty, and the round still ends', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { n: 1 }); const [w] = x.wallets; const k = x.owners[w]; const p = x.l2e(); p.send = async () => {}; await p.tick(); assert.ok(x.net.bench.s.send([createTransferInstruction(x.token.ata(w), x.token.ata(x.key.publicKey), k.publicKey, x.token.of(w)), createCloseAccountInstruction(x.token.ata(w), k.publicKey, k.publicKey)], [k]).ok); await runs(x, 3); assert.equal(x.net.sent, 0); assert.equal((await store.l2e_rounds.findOne()).status, 'done'); assert.equal((await x.l2e().owed()).get(w), 137_000 * L2E);
}));
test('L2E: too little SOL holds everything and says once what to send', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { sol: 0.0015 }); const p = x.l2e(); await p.tick(); await p.tick(); assert.equal(x.net.sent, 0); const lines = x.lines.filter((l) => /Send/.test(l)); assert.deepEqual(lines, [`settlers: L2E payouts wait for fees. Send 0.0185 SOL to ${x.key.publicKey.toBase58()}`]); assert.equal(await p.owedTotal(), 137_000 * L2E); x.net.fund(x.key.publicKey, 18_500_000); await runs(x); await paidL2e(store, x, 137_000 * L2E);
}));
test('L2E: switched off it owes nothing, and switching it on does not reach back', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store); await x.l2e({ enabled: false }).tick(); assert.equal(await store.l2e_shares.countDocuments(), 0); assert.ok(x.lines.some((l) => /holds 1000000 L2E/.test(l))); await runs(x, 3); assert.equal(await store.l2e_shares.countDocuments(), 0); assert.equal(x.net.sent, 0);
  await store.l2e_windows.deleteMany({}); await store.state.updateOne({ _id: 'l2e:since' }, { $set: { at: x.t } }); await runs(x, 3); assert.equal(x.net.sent, 0, 'windows from before the first start of this version'); await db.dropDatabase(); const y = await l2eWorld(db, await openStore(db)); y.ca = ''; await y.l2e().tick(); assert.equal(await y.l2e().owedTotal(), 0);
}));
test('L2E: the treasury and the launch wallet never earn, and nothing moves when nobody qualifies', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { n: 3 }); x.launch = x.wallets[0]; await runs(x); await paidL2e(store, x, 137_000 * L2E); assert.equal(await store.l2e_shares.countDocuments({ wallet: x.launch }), 0); assert.equal(x.token.of(x.launch), HELD);
  await db.dropDatabase(); const s2 = await openStore(db); const y = await l2eWorld(db, s2, { n: 1 }); y.launch = y.wallets[0]; await runs(y, 3); assert.equal(y.net.sent, 0); assert.equal(await s2.l2e_shares.countDocuments(), 0); assert.equal(await s2.l2e_rounds.countDocuments(), 0);
}));
test('L2E: only a mint of the SPL Token program is paid', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store); const b = x.net.bench; b.setAccount(new PublicKey(x.ca), b.data(new PublicKey(x.ca)), TOKEN_2022_PROGRAM_ID); await assert.rejects(x.l2e().tick(), /not a mint of the SPL Token program/); x.ca = x.wallets[0]; await assert.rejects(x.l2e().tick(), /not on the chain/); assert.equal(x.net.sent, 0); assert.equal(await store.l2e_shares.countDocuments(), 0);
}));
test('SOL and L2E for the same window: both exact, and fees never touch SOL that is owed', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { n: 40, sol: 0.3 }); const v = x.vault(); const solOwed = () => x.make().owedTotal(); await x.make().closeWindows(); assert.equal(await solOwed(), 280_000_000); const s = x.net.bench.s; const all = () => s.balance(x.key.publicKey);
  for (let i = 0; i < 8; i++) { await x.l2e({ solOwed }).tick(); await x.make().tick(); } await paidL2e(store, x, 137_000 * L2E); const rows = await store.payouts.find().toArray(); assert.equal(rows.length, 40); assert.equal(rows.reduce((a, r) => a + r.lamports, 0), 280_000_000); assert.equal(x.vault() - v, 280_000_000n); assert.ok(all() < 20_000_000n && all() > 19_900_000n, 'only fees left the reserve');
  const w = await store.l2e_shares.find().toArray(); for (const r of await store.shares.find().toArray()) assert.equal(w.find((y) => y.wallet === r.wallet).weight, r.weight);
}));
test('L2E: SOL that is owed is not used for fees', { skip }, () => withDb(async (db, store) => { const x = await l2eWorld(db, store, { sol: 0.05 }); await x.l2e({ solOwed: async () => 49_000_000 }).tick(); assert.equal(x.net.sent, 0); assert.ok(x.lines.some((l) => /Send 0.019 SOL/.test(l)), x.lines.join('|')); }));
for (const [name, crash] of Object.entries({
  'before the transaction is sent': (x) => { x.net.before = () => { x.net.before = null; throw new Error('crash'); }; }, 'after it landed, before anything was recorded': (x) => { x.net.after = () => { x.net.after = null; throw new Error('crash'); }; }, 'between two transactions': (x) => { let n = 0; x.net.before = () => { if (++n === 2) { x.net.before = null; throw new Error('crash'); } }; },
})) test(`L2E: crash ${name}, everybody is paid exactly once`, { skip }, () => withDb(async (db, store) => { const x = await l2eWorld(db, store, { n: 40 }); crash(x); for (let i = 0; i < 12; i++) await x.l2e().tick().catch(() => {}); await paidL2e(store, x, 137_000 * L2E); }));
test('L2E: crash at every single database write, everybody is paid exactly once', { skip }, () => withDb(async (db) => {
  for (let at = 1; ; at++) {
    await db.dropDatabase(); const store = await openStore(db); const x = await l2eWorld(db, store, { n: 21 }); let n = 0; const trap = (c) => new Proxy(c, { get: (o, k) => { const f = o[k]; if (typeof f !== 'function') return f; return (...a) => { if (/^(insertOne|updateOne|bulkWrite)$/.test(k) && ++n === at) throw new Error('crash'); return f.apply(o, a); }; } });
    const first = x.l2e({ store: Object.fromEntries(Object.entries(store).map(([k, c]) => [k, trap(c)])) }); let died = false; for (let i = 0; i < 6 && !died; i++) await first.tick().catch((e) => { assert.equal(e.message, 'crash'); died = true; }); await runs(x); await paidL2e(store, x, 137_000 * L2E); if (!died) { assert.ok(at > 10); break; }
  }
}));
test('L2E: several running copies pay once, also when transactions get lost', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store, { n: 40 }); x.net.drop = true; const many = () => Promise.allSettled(Array.from({ length: 4 }, () => x.l2e().tick())); for (let i = 0; i < 3; i++) await many(); const b = await store.l2e_batches.findOne(); assert.equal(b.attempt, 0, 'no second try while the first can still land'); x.net.drop = false; x.net.height = b.lastValidBlockHeight + 1; for (let i = 0; i < 8; i++) await many(); assert.equal((await store.l2e_batches.findOne({ _id: b._id })).attempt, 1); await paidL2e(store, x, 137_000 * L2E);
}));
test('two copies working from the same past cannot open two rounds', { skip }, () => withDb(async (db, store) => {
  const x = await l2eWorld(db, store); const p = x.l2e(); await p.closeWindows(); const seq = await store.l2e_rounds.countDocuments(); const items = [{ wallet: x.wallets[0], amount: 5 * L2E }]; await p.open({ _id: 'a' }, seq, items); await p.open({ _id: 'b' }, seq, items); assert.equal(await store.l2e_rounds.countDocuments(), 1); const q = x.make({ blocked: null }); q.blocked = async () => null; await q.open({ _id: 'a' }, 0, [{ wallet: 'w', eth: eth(1), lamports: 5 }]); await q.open({ _id: 'b' }, 0, [{ wallet: 'w', eth: eth(1), lamports: 5 }]); assert.equal(await store.rounds.countDocuments(), 1);
}));
