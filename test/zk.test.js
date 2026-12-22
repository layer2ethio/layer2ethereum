// A real ZisK proof (BLS12-381) checked by the Solana program.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Bench, code, fixture } from './helpers/deploy.js';
import { JOB_LEN, ZK_OPS } from '../src/solana/program.js';
import { hex } from '../src/lib/ssz.js';

const f = fixture('zisk-sample-proof.json'); const wide = hex(f.publicValues);
const publics = Buffer.concat(Array.from({ length: 64 }, (_, i) => wide.subarray(8 * i, 8 * i + 4)));
const input = (o = {}) => Buffer.concat([o.key ?? hex(f.programVK), o.publics ?? publics, o.proof ?? hex(f.proofBytes)]);
function run(bytes, { chunk = 700, log } = {}) {
  const b = new Bench(); const buf = b.buffer(bytes); const job = b.make(JOB_LEN); const cu = [];
  const go = (ix) => { const r = b.s.send(ix); cu.push(r.cu); return r; };
  let r = go(b.p.zkBegin(job, buf, b.me)); if (!r.ok) return { r, b, job };
  for (let i = 0; i < ZK_OPS; i += chunk) { r = go(b.p.zkStep(job, chunk)); if (!r.ok) return { r, b, job }; }
  r = go(b.p.zkFinish(job, buf)); if (log) console.log('  CU per transaction', cu.join(' '), 'total', cu.reduce((x, y) => x + y)); return { r, b, job, buf };
}
const flip = (b, i) => { const c = Buffer.from(b); c[i] ^= 1; return c; };
test('accepts a real proof', () => { const { r, b, job } = run(input(), { log: true }); assert.ok(r.ok, r.logs.join('\n')); assert.equal(b.data(job)[1], 2); });
test('rejects another statement, program or a tampered proof', () => {
  const bad = (x) => { const { r, b, job } = run(x); assert.ok(!r.ok); assert.notEqual(b.data(job)[1], 2); };
  bad(input({ publics: flip(publics, 0) })); bad(input({ publics: flip(publics, 255) })); bad(input({ key: flip(hex(f.programVK), 5) }));
  const p = hex(f.proofBytes); for (const i of [40, 700, 800, 900, 1000 + 31, 4000 + 31, 7300, 7359]) bad(input({ proof: flip(p, i) }));
  bad(input({ proof: Buffer.concat([Buffer.alloc(96), p.subarray(96)]) }));
});
test('cannot finish early or with another proof buffer', () => {
  const b = new Bench(); const buf = b.buffer(input()); const job = b.make(JOB_LEN);
  assert.ok(b.s.send(b.p.zkBegin(job, buf, b.me)).ok); assert.equal(code(b.s.send(b.p.zkFinish(job, buf))), 11);
  for (let i = 0; i < ZK_OPS; i += 700) assert.ok(b.s.send(b.p.zkStep(job, 700)).ok);
  assert.equal(code(b.s.send(b.p.zkFinish(job, b.buffer(input({ proof: flip(hex(f.proofBytes), 900) }))))), 21);
});
