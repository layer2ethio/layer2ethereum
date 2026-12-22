// The one transaction that may leave the wallet for something else than the bridge: SOL to Relay for
// ETH to our own address. The quote is a real answer of Relay's API, recorded for a throwaway wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { fundEth, orderId, quoteRequest, solFor, verifyQuote, verifySimulation, verifyTransaction } from '../src/deploy/fund.js';
import { addressesOf, loadWallet } from '../src/wallet.js';
import { SolanaSender } from '../src/solana/sender.js';
import { Program } from '../src/solana/program.js';

const wallet = loadWallet({ DEV_PRIVATE_KEY: JSON.stringify(Array.from({ length: 32 }, (_, i) => i)) }); const user = wallet.solana.publicKey; const recipient = addressesOf(wallet).ethereum; const lamports = 550_000_000n; const market = { sol: 58.02, eth: 1506.3 }; const now = 1797910779272;
const quote = () => JSON.parse(fs.readFileSync(new URL('../fixtures/relay-quote.json', import.meta.url))); const o = (q) => q.protocol.v2.orderData; const ix = (q) => q.steps[0].items[0].data.instructions; const other = '0x' + '99'.repeat(20);
const check = (q, x = {}) => verifyQuote(q, { user, recipient, lamports, market, now, ...x });
/** An attacker who also recomputes every hash, so only the content can give it away. */
const consistent = (q) => { const id = orderId(o(q)); q.protocol.v2.orderId = id; ix(q)[0].data = ix(q)[0].data.slice(0, 32) + id.slice(2); return q; };

test('a real quote passes and its order id is recomputed', () => { const v = check(quote()); assert.equal(v.id, quote().protocol.v2.orderId); assert.equal(v.least, 20747392026379463n); assert.deepEqual(quoteRequest({ user, recipient, lamports }).recipient, recipient); });
for (const [name, change, why] of [
  ['an order that is not the one its id stands for', (q) => { o(q).output.payments[0].minimumAmount = '21000000000000000'; }, /order id/], ['another recipient with matching hashes', (q) => { o(q).output.payments[0].recipient = other; consistent(q); }, /another address/],
  ['a refund to somebody else', (q) => { o(q).inputs[0].refunds[0].recipient = Keypair.generate().publicKey.toBase58(); consistent(q); }, /refund/], ['an Ethereum refund to somebody else', (q) => { o(q).inputs[0].refunds[1].recipient = other; consistent(q); }, /refund/],
  ['a second payment', (q) => { o(q).output.payments.push({ ...o(q).output.payments[0], recipient: other }); consistent(q); }, /plain ETH/], ['an extra call', (q) => { o(q).output.calls.push('0x1234'); consistent(q); }, /calls or fees/], ['another token', (q) => { o(q).output.payments[0].currency = other; consistent(q); }, /plain ETH/], ['another chain', (q) => { o(q).output.chainId = 'base'; }, /Ethereum/],
  ['a larger amount in the order', (q) => { o(q).inputs[0].payment.amount = '900000000'; consistent(q); }, /another amount/], ['a larger amount in the instruction', (q) => { ix(q)[0].data = ix(q)[0].data.replace('8055c82000000000', '00ca9a3b00000000'); }, /plain deposit/],
  ['an extra instruction', (q) => { ix(q).push({ programId: SystemProgram.programId.toBase58(), keys: [], data: '02' }); }, /other instructions/], ['another program', (q) => { ix(q)[0].programId = SystemProgram.programId.toBase58(); }, /plain deposit/], ['another vault', (q) => { ix(q)[0].keys[3].pubkey = Keypair.generate().publicKey.toBase58(); }, /plain deposit/], ['an extra signer', (q) => { ix(q)[0].keys[0].isSigner = true; }, /plain deposit/],
  ['a second step', (q) => { q.steps.push(q.steps[0]); }, /more than one/], ['a bad price', (q) => { o(q).output.payments[0].minimumAmount = '19000000000000000'; consistent(q); }, /below market/], ['no order', (q) => { delete q.protocol; }, /no order/],
]) test('refuses ' + name, () => { const q = quote(); change(q); assert.throws(() => check(q), why); });
test('refuses an expired order, and a quote made for another amount or wallet', () => { assert.throws(() => check(quote(), { now: 1798515579000 }), /expired/); assert.throws(() => check(quote(), { lamports: 1n }), /another amount/); assert.throws(() => check(quote(), { user: Keypair.generate().publicKey }), /refund/); assert.throws(() => check(quote(), { recipient: other }), /refund/); });

const cb = () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })]; const compile = (list, payer = user) => new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: '1'.repeat(32), instructions: list }).compileToV0Message());
test('the finished transaction is decoded again: nothing may be added', () => {
  const v = check(quote()); const c = { user, lamports, id: v.id }; verifyTransaction(compile([...cb(), v.instruction]), c); const steal = SystemProgram.transfer({ fromPubkey: user, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  assert.throws(() => verifyTransaction(compile([...cb(), v.instruction, steal]), c), /another account/); assert.throws(() => verifyTransaction(compile([...cb(), v.instruction, v.instruction]), c), /not the checked/); assert.throws(() => verifyTransaction(compile([v.instruction]), c), /not the checked/); assert.throws(() => verifyTransaction(compile([...cb(), v.instruction]), { ...c, lamports: 1n }), /not the checked/); assert.throws(() => verifyTransaction(compile([...cb(), v.instruction], Keypair.generate().publicKey), c), /unexpected signer/);
});
test('the simulated result must match to the lamport', () => {
  const sys = SystemProgram.programId.toBase58(); const good = () => ({ err: null, lamports, before: { user: 5e9, vault: 1e9 }, after: { user: { lamports: 5e9 - 550_000_000 - 11_000, owner: sys, size: 0 }, vault: { lamports: 1_550_000_000 } } }); verifySimulation(good()); const bad = (fn, why) => { const s = good(); fn(s); assert.throws(() => verifySimulation(s), why); };
  bad((s) => { s.after.user.lamports -= 20_000; }, /would leave the wallet/); bad((s) => { s.after.user.owner = 'x'; }, /owner/); bad((s) => { s.after.user.size = 1; }, /owner/); bad((s) => { s.after.vault.lamports -= 1; }, /vault/); bad((s) => { s.err = { x: 1 }; }, /would fail/);
});
test('the normal wallet guard still refuses this very instruction', () => { const v = check(quote()); const s = new SolanaSender({ sol: {}, payer: wallet.solana, program: new Program(Keypair.generate().publicKey) }); assert.equal(s.allowed(v.instruction), false); });

/** Chain, exchanges and Relay as one fake; the module and its order of steps are real. */
function world({ relay = 'success', sendFails = false, eth = 0n, sol = 5e9, sim = {} } = {}) {
  const q = quote(); o(q).output.deadline = o(q).inputs[0].refunds[0].deadline = o(q).inputs[0].refunds[1].deadline = Math.floor(Date.now() / 1000) + 3600; consistent(q); const w = { sent: [], doc: null, said: [], log: [] };
  const conn = { getBalance: async () => sol, getLatestBlockhash: async () => ({ blockhash: '1'.repeat(32), lastValidBlockHeight: 9 }), getMultipleAccountsInfo: async () => [{ lamports: sol }, { lamports: 1e9 }], simulateTransaction: async () => ({ value: { err: null, accounts: [{ lamports: sol - 550_000_000 - 11_000, owner: SystemProgram.programId.toBase58(), data: ['', 'base64'] }, { lamports: 1_550_000_000 }], ...sim } }), sendRawTransaction: async (b) => { w.log.push('send'); w.sent.push(Buffer.from(b).toString('hex')); if (sendFails) throw new Error('gone'); }, getSignatureStatuses: async () => ({ value: [w.sent.length && !sendFails ? { err: null, confirmationStatus: 'confirmed' } : null] }) };
  const fetchImpl = async (u) => { const j = u.includes('coinbase') ? { data: { amount: u.includes('SOL') ? '58.02' : '1506.3' } } : u.includes('kraken') ? { result: { X: { c: [u.includes('SOL') ? '58.1' : '1505'] } } } : u.includes('/quote') ? q : { status: relay }; return new Response(JSON.stringify(j)); };
  w.run = (x = {}) => fundEth({ sol: { run: (fn) => fn(conn) }, wallet: wallet.solana, recipient, amount: '0.55', ethBalance: async () => eth, minSol: 1, store: { get: async () => w.doc, add: async (d) => { if (w.doc) throw new Error('duplicate key'); w.log.push('record'); w.doc = d; }, update: async (s) => Object.assign(w.doc, s) }, send: true, say: (t) => w.said.push(t), fetchImpl, wait: async () => {}, tries: 3, ...x }); return w;
}
test('sends once, writes the record first, and never sends again', async () => { const w = world(); assert.ok((await w.run()).done); assert.deepEqual(w.log, ['record', 'send']); assert.equal(w.doc.status, 'done'); for (let i = 0; i < 3; i++) await w.run(); assert.equal(w.sent.length, 1); assert.ok(w.said.some((l) => /never runs twice/.test(l))); });
test('an unknown result stops with both ids and is never repeated', async () => { const w = world({ relay: 'waiting', sendFails: true }); await assert.rejects(w.run(), (e) => e.message.includes(w.doc.requestId) && e.message.includes(w.doc.signature)); assert.equal(new Set(w.sent).size, 1, 'only the identical signed transaction is repeated'); const n = w.sent.length; await assert.rejects(w.run(), /not known yet/); assert.equal(w.sent.length, n); });
test('a refund or a crash after the record does not lead to a second payment', async () => { const w = world({ relay: 'refund' }); await assert.rejects(w.run(), /sent the SOL back/); const c = world(); c.doc = { signature: 's', requestId: '0x1', sol: '0.55', at: 1, status: 'sending' }; await c.run(); assert.equal(c.sent.length, 0); });
test('two runs at the same moment: the database lets only one send', async () => { const w = world(); const store = { get: async () => null, add: async () => { throw new Error('duplicate key'); }, update: async () => {} }; await assert.rejects(w.run({ store }), /duplicate/); assert.equal(w.sent.length, 0); });
test('limits: 1 SOL, the untouched minimum, enough ETH already, no send without --send', async () => {
  const none = async (w, x, why) => { if (why) await assert.rejects(w.run(x), why); else await w.run(x); assert.equal(w.sent.length, 0); assert.equal(w.doc, null); };
  await none(world(), { amount: '1.000000001' }, /at most 1 SOL/); await none(world(), { amount: undefined }, /--sol/); await none(world(), { amount: '-1' }, /--sol/); await none(world({ sol: 1.5e9 }), {}, /MIN_SOL_BALANCE/); await none(world({ eth: 15n * 10n ** 15n }), {}); await none(world(), { send: false }); await none(world({ sim: { err: 'x' } }), {}, /would fail/); assert.equal(solFor(0.02, market), 0.54);
});
