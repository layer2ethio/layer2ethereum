// A node that lags behind its neighbours must not stop an upload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { SolanaSender } from '../src/solana/sender.js';
import { Program } from '../src/solana/program.js';

function rig({ lag = 0, always = null } = {}) {
  const n = { hashes: 0, sims: 0, sent: 0 }; const conn = {
    getLatestBlockhash: async () => { n.hashes++; return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }; },
    simulateTransaction: async () => ({ value: { err: always ?? (n.sims++ < lag ? 'BlockhashNotFound' : null) } }),
    sendRawTransaction: async () => { n.sent++; return 'sig'; }, getSignatureStatuses: async (ids) => ({ value: ids.map(() => ({ confirmationStatus: 'confirmed', slot: 1, err: null })) }), getBlockHeight: async () => 1,
  };
  const payer = Keypair.generate(); const program = new Program(Keypair.generate().publicKey); const s = new SolanaSender({ sol: { run: (f) => f(conn) }, payer, program });
  return { n, go: () => s.send(program.writeBuffer(Keypair.generate().publicKey, payer.publicKey, 0, Buffer.alloc(8))) };
}
test('an unknown blockhash is retried, then replaced, and sent once', async () => { const r = rig({ lag: 5 }); await r.go(); assert.deepEqual([r.n.sent, r.n.hashes], [1, 2]); });
test('a real refusal is not retried', async () => { const r = rig({ always: { InstructionError: [0, { Custom: 1 }] } }); await assert.rejects(r.go()); assert.equal(r.n.sent, 0); assert.equal(r.n.hashes, 1); });
test('many uploads share one blockhash and one status question', async () => {
  const c = { hash: 0, status: 0, sim: 0 }; const sent = new Set(); const conn = { getLatestBlockhash: async () => { c.hash++; return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }; }, simulateTransaction: async () => { c.sim++; return { value: { err: null } }; }, sendRawTransaction: async (r) => { sent.add(Buffer.from(r).toString('hex')); }, getSignatureStatuses: async (ids) => { c.status++; return { value: ids.map(() => ({ confirmationStatus: 'confirmed', slot: 1, err: null })) }; }, getBlockHeight: async () => 1 };
  const payer = Keypair.generate(); const program = new Program(Keypair.generate().publicKey); const s = new SolanaSender({ sol: { run: (f) => f(conn) }, payer, program }); const to = Keypair.generate().publicKey;
  await s.all(Array.from({ length: 40 }, (_, i) => () => s.send(program.writeBuffer(to, payer.publicKey, i, Buffer.alloc(8)), { trial: false })), 40); assert.equal(sent.size, 40); assert.equal(c.sim, 0); assert.ok(c.hash <= 2 && c.status <= 3, JSON.stringify(c));
});
test('too many requests is waited out', async () => {
  const { Sol } = await import('../src/net.js'); const s = new Sol(['http://127.0.0.1:1', 'http://127.0.0.1:2']); let n = 0; assert.equal(await s.run(async () => { if (n++ < 5) throw new Error('429 Too Many Requests'); return 'ok'; }), 'ok');
});
test('a node that is behind our last transaction may not judge the next one', async () => {
  let sims = 0; const asked = []; const conn = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }), simulateTransaction: async (_t, o) => { asked.push(o.minContextSlot); if (asked.length === 2) throw new Error('Minimum context slot has not been reached'); sims++; return { value: { err: null } }; }, sendRawTransaction: async () => 'x', getSignatureStatuses: async (ids) => ({ value: ids.map(() => ({ confirmationStatus: 'confirmed', slot: 77, err: null })) }), getBlockHeight: async () => 1 };
  const payer = Keypair.generate(); const program = new Program(Keypair.generate().publicKey); const s = new SolanaSender({ sol: { run: (f) => f(conn) }, payer, program }); const w = () => s.send(program.writeBuffer(Keypair.generate().publicKey, payer.publicKey, 0, Buffer.alloc(8)));
  await w(); await w(); assert.deepEqual(asked, [undefined, 77, 77]); assert.equal(sims, 2);
});
