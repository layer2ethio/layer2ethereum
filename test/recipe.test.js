// The whole Ethereum -> Solana side done by strangers with fresh keys and public data only: no
// service, no deployer, no upgrade key. Exits require a proven block with posted data, or a wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { address } from '@solana/kit';
import { Bench, code, fixture } from './helpers/deploy.js';
import { Keypair } from './helpers/svm.js';
import { Committee, bootstrap, headerOf, update } from './helpers/beacon.js';
import { BUF_HEAD, COMMITTEE_LEN, JOB_LEN, ZK_OPS, encodeProof, encodeUpdate, readState } from '../src/solana/program.js';
import { planBlockData } from '../src/ethereum/blockdata.js';
import { payloadStatement } from '../src/ethereum/payload.js';
import { hex } from '../src/lib/ssz.js';

const ex = fixture('ethereum/exits.json'); const period = 1950; const S0 = period * 8192; const A = new Committee('a'); const B = new Committee('b'); const ONE = 1_000_000_000n; const T0 = 1606824023 + 12 * (S0 + 3 * 8192); const WAIT = 24 * 3600;
const real = (n) => ({ block: JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL(`../fixtures/ethereum/beacon-block-${n}.json.gz`, import.meta.url)))), proof: fixture(`proofs/ethereum-${n}.json`) }); const { block, proof } = real(24628607);
const st = (b) => readState(b.data(b.p.state));
/** Everything a person needs to act alone: a funded fresh key and the program's address. */
class Stranger {
  constructor(b) { this.b = b; this.k = Keypair.generate(); b.s.svm.airdrop(address(this.k.publicKey.toBase58()), 50_000_000_000n); this.old = b.s.payer; }
  get me() { return this.k.publicKey; }
  send(ix, signers = []) { this.b.s.payer = this.k; try { return this.b.s.send(ix, signers); } finally { this.b.s.payer = this.old; } }
  ok(ix, signers) { const r = this.send(ix, signers); assert.ok(r.ok, r.logs.join('\n')); return r; }
  make(space) { const a = Keypair.generate(); this.ok(SystemProgram.createAccount({ fromPubkey: this.me, newAccountPubkey: a.publicKey, lamports: 2_000_000_000, space, programId: this.b.p.id }), [a]); return a.publicKey; }
  buffer(x) { const a = this.make(BUF_HEAD + x.length); for (let o = 0; o < x.length; o += 900) this.ok(this.b.p.writeBuffer(a, this.me, o, x.subarray(o, o + 900))); return a; }
  committee(c, p) { const a = this.make(COMMITTEE_LEN); for (let i = 0; i < 512; i += 19) this.ok(this.b.p.loadCommittee(a, this.me, p, i, c.pubkeys.slice(i, i + 19))); this.ok(this.b.p.verifyCommittee(a)); return a; }
  update(acc, u) { return this.send(this.b.p.update(acc, this.buffer(encodeUpdate(u)))); }
  exit(i, { ring = 0, waited = false, request = false } = {}) { const e = ex.exits[i]; const o = { buf: this.buffer(Buffer.concat([encodeProof(ex.accountProof), encodeProof(ex.mintedProof), encodeProof(e.proof)])), payer: this.me, ring, id: e.id, amount: e.amount, recipient: new PublicKey(e.recipient), waited }; return this.send(request ? this.b.p.requestExit(o) : this.b.p.exit(o)); }
}
const exec = { state_root: ex.stateRoot, block_hash: ex.blockHash, block_number: String(ex.blockNumber) };
function world({ wait = WAIT, final = exec, deposit = 2n * ONE } = {}) {
  const b = new Bench(); b.time(T0); b.exitWait = wait; assert.ok(b.init(bootstrap(S0 + 32, A), { bridge: ex.bridge }).ok); if (deposit) assert.ok(b.s.send(b.p.deposit(b.me, deposit, '0x' + 'aa'.repeat(20))).ok);
  const x = new Stranger(b); const cA = x.committee(A.json, period); const r = x.update(cA, update({ signer: A, finalizedSlot: S0 + 64, exec: final })); assert.ok(r.ok, r.logs.join('\n')); return { b, x, cA };
}
/** Test shortcut: sets the two flags of a root directly in the account. */
function flags(b, ring, proven, data) { const d = b.data(b.p.state); d.writeBigUInt64LE(BigInt(proven), 1304 + 136 * ring + 88); d.writeBigUInt64LE(BigInt(data), 1304 + 136 * ring + 96); b.setAccount(b.p.state, d, b.p.id.toBase58()); }

// 26682864 was proven from public endpoints alone, minutes after Ethereum finalized it
for (const n of [24628607, 26682864]) test(`a stranger posts real block ${n}, verifies its real execution proof, and the root becomes fully backed`, () => {
  const { block, proof } = real(n);
  const { b, x } = world({ final: headerOf(block.body.execution_payload), deposit: 0n }); const s = payloadStatement(block); const plan = planBlockData(block.body.execution_payload.transactions); let sent = 0; const cu = [];
  const data = x.make(plan.space); x.ok(b.p.dataBegin(data, x.me, plan.depth, plan.lanes)); for (const p of plan.posts) { x.ok(b.p.dataPost(data, x.me, p.lane, p.offset, p.bytes)); sent++; } x.ok(b.p.dataFinish(data, 0, block.body.execution_payload.withdrawals)); assert.equal(st(b).roots[0].dataAvailable, true); assert.equal(st(b).roots[0].executionProven, false);
  const wide = hex(proof.publicValues); const pub = Buffer.concat(Array.from({ length: 64 }, (_, i) => wide.subarray(8 * i, 8 * i + 4))); const buf = x.buffer(Buffer.concat([hex(proof.programVK), pub, hex(proof.proofBytes)])); const job = x.make(JOB_LEN);
  cu.push(x.ok(b.p.zkBegin(job, buf, x.me)).cu); assert.equal(code(x.send(b.p.applyExecution(job, 0, s.branch))), 20, 'an unfinished proof changes nothing');
  for (const k of [1030, ZK_OPS - 1030]) cu.push(x.ok(b.p.zkStep(job, k)).cu); cu.push(x.ok(b.p.zkFinish(job, buf)).cu); const bad = s.branch.map((y) => Buffer.from(y)); bad[4][0] ^= 1; assert.equal(code(x.send(b.p.applyExecution(job, 0, bad))), 15);
  cu.push(x.ok(b.p.applyExecution(job, 0, s.branch)).cu); const r = st(b); assert.equal(r.roots[0].executionProven, true); assert.equal(r.executionBlock, n); assert.equal(r.executionCount, 1); console.log(`  Ethereum block ${r.executionBlock}: data in ${sent} transactions, proof checked in ${cu.length} transactions, CU ${cu.join(' ')}`);
});
test('an execution proof cannot be attached to another finalized block', () => {
  const { b, x } = world(); const s = payloadStatement(block); const wide = hex(proof.publicValues); const pub = Buffer.concat(Array.from({ length: 64 }, (_, i) => wide.subarray(8 * i, 8 * i + 4)));
  const buf = x.buffer(Buffer.concat([hex(proof.programVK), pub, hex(proof.proofBytes)])); const job = x.make(JOB_LEN); x.ok(b.p.zkBegin(job, buf, x.me)); for (const k of [1030, 1031]) x.ok(b.p.zkStep(job, k)); x.ok(b.p.zkFinish(job, buf)); assert.equal(code(x.send(b.p.applyExecution(job, 0, s.branch))), 15); assert.equal(st(b).roots[0].executionProven, false);
});
test('a valid proof of any other program is not an execution proof', () => {
  const { b, x } = world(); const f = fixture('proofs/solana-local-block.json'); const wide = hex(f.publicValues); const pub = Buffer.concat(Array.from({ length: 64 }, (_, i) => wide.subarray(8 * i, 8 * i + 4)));
  const buf = x.buffer(Buffer.concat([hex(f.programVK), pub, hex(f.proofBytes)])); const job = x.make(JOB_LEN); x.ok(b.p.zkBegin(job, buf, x.me)); for (const k of [1030, 1031]) x.ok(b.p.zkStep(job, k)); x.ok(b.p.zkFinish(job, buf)); assert.equal(code(x.send(b.p.applyExecution(job, 0, payloadStatement(block).branch))), 20);
});
test('exits need an execution proof AND block data for their root', () => {
  const { b, x } = world(); assert.equal(code(x.exit(0)), 34); flags(b, 0, 1, 0); assert.equal(code(x.exit(0)), 34); flags(b, 0, 0, 1); assert.equal(code(x.exit(0)), 34); assert.equal(st(b).released, 0n);
  flags(b, 0, 1, 1); const r = x.exit(0); assert.ok(r.ok, r.logs.join('\n')); assert.equal(b.s.balance(new PublicKey(ex.exits[0].recipient)), 300_000_000n);
});
test('without a prover an exit waits, and nobody can stop, shorten or restart the wait', () => {
  const { b, x } = world(); assert.ok(x.exit(0, { request: true }).ok); assert.equal(code(x.exit(0, { waited: true })), 35); b.time(T0 + WAIT - 1); assert.equal(code(x.exit(0, { waited: true })), 35);
  const y = new Stranger(b); assert.equal(code(y.exit(0, { request: true })), 4, 'a running clock cannot be restarted'); b.time(T0 + WAIT); assert.equal(code(x.exit(1, { waited: true })), 3, 'another exit has not waited');
  const r = y.exit(0, { waited: true }); assert.ok(r.ok, r.logs.join('\n')); assert.equal(b.s.balance(new PublicKey(ex.exits[0].recipient)), 300_000_000n); assert.equal(b.s.account(b.p.waiting(0)), null); assert.ok(!y.exit(0, { waited: true }).ok); assert.equal(st(b).released, 300_000_000n);
});
test('a wait cannot be opened for a burn that does not exist, and insolvency still pauses', () => {
  const { b, x } = world(); const e = ex.exits[0]; const buf = x.buffer(Buffer.concat([encodeProof(ex.accountProof), encodeProof(ex.mintedProof), encodeProof(e.proof)])); const o = { buf, payer: x.me, ring: 0, id: e.id, recipient: new PublicKey(e.recipient) };
  assert.equal(code(x.send(b.p.requestExit({ ...o, amount: 1 }))), 21); const poor = world({ deposit: ONE - 1n }); assert.ok(poor.x.exit(0, { request: true }).ok); assert.equal(st(poor.b).paused, true); assert.equal(poor.b.s.account(poor.b.p.waiting(0)), null);
});
test('a stranger carries the light client over a committee handover and exits afterwards', () => {
  const { b, x, cA } = world(); assert.ok(x.update(cA, update({ signer: A, finalizedSlot: S0 + 128, exec, next: B })).ok); const y = new Stranger(b); const cB = y.committee(B.json, period + 1); assert.ok(y.update(cB, update({ signer: B, finalizedSlot: S0 + 8192 + 64, exec })).ok); assert.equal(st(b).period, period + 1);
  const ring = st(b).roots[0].ring; assert.ok(y.exit(0, { ring, request: true }).ok); b.time(T0 + WAIT); assert.ok(y.exit(0, { ring, waited: true }).ok); const z = b.data(b.p.state); assert.equal(z[1], 0);
});
