// The deposit list must be complete whatever a depositor does: many deposits in one transaction,
// deposits made through another program, failed transactions, any transaction version.
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { DepositIndex, depositsIn, parseEvents } from '../src/relayer/deposits.js';
import { DepositTree } from '../src/lib/deposits.js';
import { readOutbox } from '../src/solana/program.js';
import { Bench } from './helpers/deploy.js';
import { Committee, bootstrap } from './helpers/beacon.js';

const ONE = 1_000_000_000n; const addr = (i) => '0x' + Buffer.alloc(20, i + 1).toString('hex'); const slot = 1950 * 8192;
const bench = () => { const b = new Bench(); b.time(1606824023 + 12 * (slot + 9000)); assert.ok(b.init(bootstrap(slot + 32, new Committee('deposits'))).ok); return b; };
/** A transaction as the RPC returns it. `inner`: { outer instruction index: [instructions] } */
function json(ixs, payer, { inner = {}, err = null, logs = [], version = 'legacy' } = {}) {
  const t = new Transaction(); t.add(...ixs, ...Object.values(inner).flat()); t.feePayer = payer; t.recentBlockhash = '1'.repeat(32); const keys = t.compileMessage().accountKeys.map(String); const one = (i) => ({ programIdIndex: keys.indexOf(String(i.programId)), accounts: i.keys.map((k) => keys.indexOf(String(k.pubkey))), data: bs58.encode(i.data) });
  return { version, transaction: { message: { accountKeys: keys, instructions: ixs.map(one) } }, meta: { err, logMessages: logs, innerInstructions: Object.entries(inner).map(([index, l]) => ({ index: Number(index), instructions: l.map(one) })) } };
}
/** Database and RPC in memory. `chain`: [{ signature, tx }] oldest first, `outbox`: account bytes. */
function setup(b, chain, outbox) {
  const state = new Map(); const rows = new Map(); const w = { chain, outbox, state, rows, asked: 0, log: [] };
  const conn = { getAccountInfo: async () => ({ data: w.outbox }), getSignaturesForAddress: async (_a, { until, before, limit }) => { let l = [...w.chain].reverse().map((x) => ({ signature: x.signature, err: x.tx.meta.err, slot: 5, blockTime: 1 })); if (before) l = l.slice(l.findIndex((x) => x.signature === before) + 1); if (until) l = l.slice(0, l.findIndex((x) => x.signature === until)); return l.slice(0, limit); } };
  const sol = { run: (fn) => fn(conn), rpc: async (m, [sig, o]) => { w.asked++; const tx = w.chain.find((x) => x.signature === sig).tx; if (tx.version === 1 && o.maxSupportedTransactionVersion < 1) throw new Error('version'); return tx; } };
  const db = { get: async (k) => state.get(k), set: async (k, v) => state.set(k, v), events: { insertOne: async () => {} }, deposits: { find: (q) => ({ sort: () => ({ toArray: async () => [...rows.values()].filter((r) => !q?.index || r.index < q.index.$lt).sort((x, y) => x.index - y.index) }) }), updateOne: async ({ index }, u) => { const old = rows.get(index); rows.set(index, old ? { ...old, ...u.$set } : { ...u.$setOnInsert, ...u.$set }); return { upsertedCount: old ? 0 : 1 }; } } };
  w.index = new DepositIndex({ db, sol, program: b.p, log: (l) => w.log.push(l) }); return w;
}
const box = (b) => b.data(b.p.outbox);
/** Runs deposits through the real program, one by one, to get the state it ends in. */
const real = (b, list) => { for (const [amount, to] of list) { const r = b.s.send(b.p.deposit(b.me, amount, to)); assert.ok(r.ok, r.logs.join('\n')); } };

test('the real program, 24 deposits in one transaction: the logs are cut, the index is complete', async () => {
  const b = bench(); const ixs = Array.from({ length: 24 }, (_, i) => b.p.deposit(b.me, ONE + BigInt(i), addr(i))); b.s.svm.withLogBytesLimit?.(10_000n); const t = new Transaction().add(...ixs); t.feePayer = b.me; t.recentBlockhash = b.s.svm.latestBlockhash(); t.sign(b.s.payer);
  const { getTransactionDecoder } = await import('@solana/kit'); b.s.svm.withTransactionHistory?.(0n); const r = b.s.svm.sendTransaction(getTransactionDecoder().decode(t.serialize())); assert.ok(typeof r.err !== 'function', String(r.err?.())); const logs = r.logs(); assert.equal(readOutbox(box(b)).depositCount, 24);
  console.log(`  events left in the logs: ${parseEvents(logs, b.p.id.toBase58()).length} of 24`); const w = setup(b, [{ signature: 'a', tx: json(ixs, b.me, { logs }) }], box(b)); await w.index.tick(); assert.equal(w.rows.size, 24); assert.equal((await w.index.tree()).tree.root(24), readOutbox(box(b)).depositRoot); assert.equal(w.rows.get(23).amount, String(ONE + 23n));
});
test('30 deposits in one version 1 transaction', async () => { const b = bench(); const l = Array.from({ length: 30 }, (_, i) => [ONE + BigInt(i), addr(i)]); real(b, l); const w = setup(b, [{ signature: 'a', tx: json(l.map(([n, to]) => b.p.deposit(b.me, n, to)), b.me, { version: 1 }) }], box(b)); await w.index.tick(); assert.equal(w.rows.size, 30); assert.equal((await w.index.tree()).tree.root(30), readOutbox(box(b)).depositRoot); });
test('deposits through another program, mixed with direct ones, touches and failed transactions', async () => {
  const b = bench(); const caller = Keypair.generate().publicKey; const call = b.p.touch(); call.programId = caller; const d = (i) => b.p.deposit(b.me, ONE + BigInt(i), addr(i)); real(b, Array.from({ length: 6 }, (_, i) => [ONE + BigInt(i), addr(i)]));
  // order the program sees: 0 direct, 1 and 2 inside the caller, 3 direct | failed | 4 inside, 5 direct
  const chain = [{ signature: 'a', tx: json([d(0), call, d(3)], b.me, { inner: { 1: [d(1), d(2)] } }) }, { signature: 'bad', tx: json([d(9), call], b.me, { inner: { 1: [d(8)] }, err: { InstructionError: [1, 'Custom'] } }) }, { signature: 't', tx: json([b.p.touch()], b.me) }, { signature: 'b', tx: json([call, d(5)], b.me, { inner: { 0: [d(4)] } }) }];
  const w = setup(b, chain, box(b)); await w.index.tick(); assert.deepEqual([...w.rows.values()].map((r) => [r.index, r.amount, r.signature]), [0, 1, 2, 3, 4, 5].map((i) => [i, String(ONE + BigInt(i)), i < 4 ? 'a' : 'b'])); assert.equal((await w.index.tree()).tree.root(6), readOutbox(box(b)).depositRoot);
  const n = w.asked; await w.index.tick(); assert.equal(w.asked, n, 'nothing is fetched twice'); w.rows.get(0).status = 'minted'; real(b, [[ONE + 6n, addr(6)]]); w.outbox = box(b); w.chain.push({ signature: 'c', tx: json([d(6)], b.me) }); await w.index.tick(); assert.equal(w.rows.size, 7); assert.equal(w.rows.get(0).status, 'minted');
});
test('look-alikes are not deposits: another program, another instruction, another length', () => { const b = bench(); const d = b.p.deposit(b.me, ONE, addr(0)); const other = b.p.deposit(b.me, ONE, addr(1)); other.programId = Keypair.generate().publicKey; const long = b.p.deposit(b.me, ONE, addr(2)); long.data = Buffer.concat([long.data, Buffer.alloc(1)]); assert.equal(depositsIn(json([other, long, b.p.touch(), d], b.me), b.p.id.toBase58()).length, 1); const t = json([d], b.me); t.meta.innerInstructions = null; assert.throws(() => depositsIn(t, b.p.id.toBase58()), /inner/); });
test('accounts from lookup tables are resolved', () => { const b = bench(); const t = json([b.p.deposit(b.me, ONE, addr(0))], b.me); const id = b.p.id.toBase58(); const m = t.transaction.message; const at = m.accountKeys.indexOf(id); assert.equal(at, m.accountKeys.length - 1); m.accountKeys.pop(); t.meta.loadedAddresses = { writable: [], readonly: [id] }; assert.equal(depositsIn(t, id).length, 1); });
test('nothing is stored while the rpc is behind or wrong, and it recovers by itself', async () => {
  const b = bench(); real(b, [[ONE, addr(0)], [2n * ONE, addr(1)]]); const t0 = { signature: 'a', tx: json([b.p.deposit(b.me, ONE, addr(0))], b.me) }; const t1 = { signature: 'b', tx: json([b.p.deposit(b.me, 2n * ONE, addr(1))], b.me) };
  const w = setup(b, [t0], box(b)); await assert.rejects(w.index.tick(), /the rpc shows 1/); assert.equal(w.rows.size, 0); w.chain = [t1, t0]; await assert.rejects(w.index.tick(), /do not match/); assert.equal(w.rows.size, 0); w.chain = [t0, t1]; await w.index.tick(); assert.equal(w.rows.size, 2);
});
test('a gap left by the old log based index is repaired, statuses stay', async () => {
  const b = bench(); real(b, [[ONE, addr(0)], [ONE, addr(1)], [ONE, addr(2)]]); const w = setup(b, [{ signature: 'a', tx: json([0, 1, 2].map((i) => b.p.deposit(b.me, ONE, addr(i))), b.me) }], box(b)); w.state.set('deposits:signature', 'a'); w.rows.set(0, { index: 0, amount: String(ONE), to: addr(0), status: 'minted' }); await w.index.tick(); assert.equal(w.rows.size, 3); assert.equal(w.rows.get(0).status, 'minted'); assert.equal((await w.index.tree()).tree.root(3), readOutbox(box(b)).depositRoot);
});
test('large deposits are claimed before a flood of tiny ones', async () => { const { claimOrder } = await import('../src/relayer/solana-to-eth.js'); assert.deepEqual(claimOrder([{ index: 0, amount: '1000000' }, { index: 1, amount: '1000000' }, { index: 2, amount: '20000000000' }, { index: 3, amount: '9000000000' }]).map((x) => x.index), [2, 3, 0, 1]); });
