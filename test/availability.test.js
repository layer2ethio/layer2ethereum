// Real mainnet block data against the root of a mainnet block the program finalized itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Bench, code, fixture } from './helpers/deploy.js';
import { Keypair } from './helpers/svm.js';
import { Committee, bootstrap, update } from './helpers/beacon.js';
import { encodeUpdate, readState } from '../src/solana/program.js';
import { planBlockData, readBlockData } from '../src/ethereum/blockdata.js';
import { hex, merkleize } from '../src/lib/ssz.js';
import { sha256 } from '@noble/hashes/sha2.js';

const real = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL('../fixtures/ethereum/mainnet-block.json.gz', import.meta.url)))); const NOW = 1606824023 + 12 * Number(real.update.signature_slot) + 5;
function live() {
  const boot = fixture('ethereum/bootstrap.json').data; const [prev] = fixture('ethereum/updates.json').map((x) => x.data); const P = Math.floor(Number(boot.header.beacon.slot) / 8192); const b = new Bench(); b.time(NOW);
  assert.ok(b.init(boot).ok); assert.ok(b.s.send(b.p.update(b.committee(boot.current_sync_committee, P).a, b.buffer(encodeUpdate(prev)))).ok); assert.ok(b.s.send(b.p.update(b.committee(prev.next_sync_committee, P + 1).a, b.buffer(encodeUpdate(real.update)))).ok); return b;
}
const st = (b) => readState(b.data(b.p.state));
function post(b, plan, { posts = plan.posts, withdrawals = real.withdrawals, writer, ring = st(b).roots[0].ring } = {}) {
  const job = b.make(plan.space); const cu = []; let r = b.s.send(b.p.dataBegin(job, b.me, plan.depth, plan.lanes)); assert.ok(r.ok, r.logs.join('\n'));
  for (const p of posts) { r = b.s.send(b.p.dataPost(job, (writer ?? b.s.payer).publicKey, p.lane, p.offset, p.bytes), writer ? [writer] : []); cu.push(r.cu); if (!r.ok) return { r, job, cu }; assert.ok(r.size <= 1232); }
  r = b.s.send(b.p.dataFinish(job, ring, withdrawals)); cu.push(r.cu); return { r, job, cu };
}
const plan = planBlockData(real.transactions);
test('a real mainnet block is posted, bound to its finalized header and marked available', () => {
  const b = live(); const { r, job, cu } = post(b, plan); assert.ok(r.ok, r.logs.join('\n')); const s = st(b); assert.equal(s.roots[0].dataAvailable, true); assert.equal(s.roots[0].executionProven, false); assert.equal(s.dataBlock, Number(real.update.finalized_header.execution.block_number)); assert.equal(s.dataCount, 1);
  const raw = Buffer.concat(real.transactions.map(hex)); const txs = cu.length + 3; const total = cu.reduce((x, y) => x + y, 0);
  console.log(`  block ${s.dataBlock}: ${plan.transactions} transactions, ${raw.length} bytes raw, ${zlib.brotliCompressSync(raw).length} brotli, ${zlib.gzipSync(raw).length} gzip`); console.log(`  ${txs} Solana transactions, ${total} CU total, max ${Math.max(...cu)} CU, base fee ${txs * 5000} lamports, refundable rent for ${plan.space} bytes`);
  assert.deepEqual(readBlockData(plan.posts), real.transactions, 'the block can be read back from the posted chunks'); assert.ok(b.s.send(b.p.dataClose(job, b.me)).ok);
});
const refuse = (name, posts, want, o = {}) => test('rejects ' + name, () => { const x = live(); const { r } = post(x, plan, { posts, ...o }); assert.ok(!r.ok); assert.ok([want].flat().includes(code(r)), `code ${code(r)}`); assert.equal(st(x).roots[0].dataAvailable, false); assert.equal(st(x).dataCount, 0); });
const P = plan.posts; const lane0 = P.filter((p) => p.lane === 0);
refuse('a missing chunk', P.filter((p) => p !== lane0[2]), 36); refuse('a missing last chunk', P.slice(0, -1), [6, 21]); refuse('reordered chunks', [P[1], P[0], ...P.slice(2)], 36);
refuse('an altered byte', P.map((p, i) => (i === 7 ? { ...p, bytes: Buffer.from(p.bytes).fill(p.bytes[500] ^ 1, 500, 501) } : p)), [21, 6, 29]); refuse('a repeated chunk', [P[0], P[0], ...P.slice(1)], 36);
refuse('changed withdrawals', P, 21, { withdrawals: [{ ...real.withdrawals[0], amount: '1' }, ...real.withdrawals.slice(1)] }); refuse('missing withdrawals', P, 21, { withdrawals: [] }); refuse('another writer', P.map((p) => ({ ...p, bytes: p.bytes.subarray(0, 500) })), 3, { writer: Keypair.generate() }); refuse('an unknown root', P, 22, { ring: 40 });
test('block sizes from empty to many transactions match an independent SSZ implementation', () => {
  const h2 = (x, y) => Buffer.from(sha256(Buffer.concat([x, y]))); const n = (v) => { const z = Buffer.alloc(32); z.writeUInt32LE(v); return z; }; const chunks = (t) => { const o = []; for (let i = 0; i < t.length; i += 32) o.push(Buffer.concat([t.subarray(i, i + 32), Buffer.alloc(Math.max(0, i + 32 - t.length))])); return o; };
  const root = (txs) => '0x' + h2(merkleize(txs.length ? txs.map((t) => h2(merkleize(chunks(t), 2 ** 25), n(t.length))) : [Buffer.alloc(32)], 2 ** 20), n(txs.length)).toString('hex'); const A = new Committee('data'); const slot = 1950 * 8192;
  for (const sizes of [[], [1], [31, 32, 33, 63, 64, 65, 127, 128, 129, 1000, 5000], Array.from({ length: 33 }, (_, i) => 100 + i), Array.from({ length: 64 }, () => 110), Array.from({ length: 600 }, (_, i) => 20 + (i % 9))]) {
    const txs = sizes.map((s, i) => Buffer.alloc(s, i + 1)); const x = new Bench(); x.time(1606824023 + 12 * (slot + 9000)); assert.ok(x.init(bootstrap(slot + 32, A)).ok); const exec = { state_root: '0x' + '01'.repeat(32), block_hash: '0x' + '02'.repeat(32), block_number: '5', transactions_root: root(txs), withdrawals_root: '0x' + h2(merkleize([Buffer.alloc(32)], 16), n(0)).toString('hex') };
    assert.ok(x.s.send(x.p.update(x.committee(A.json, 1950).a, x.buffer(encodeUpdate(update({ signer: A, finalizedSlot: slot + 64, exec }))))).ok); const { r } = post(x, planBlockData(txs.map((t) => '0x' + t.toString('hex'))), { withdrawals: [] }); assert.ok(r.ok, `${sizes.length} transactions: ${r.logs.join('\n')}`);
  }
});
