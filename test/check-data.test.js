import test from 'node:test';
import assert from 'node:assert/strict';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { SIG_DST, finalizePayload, notarPayload } from '../src/solana/certs.js';
import { checkCertificate, checkData } from '../src/deploy/check-data.js';

const G1 = bls.G1.Point; const G2 = bls.G2.Point; const blockId = Buffer.alloc(32, 7); const slot = 1000; const V = 50093;
const secrets = Array.from({ length: 10 }, (_, i) => BigInt(1000 + i)); const ranked = secrets.map((s) => ({ key: G1.BASE.multiply(s), stake: 10n }));
const agg = (who, payload) => { const h = bls.G2.hashToCurve(payload, { DST: SIG_DST }); const sum = who.reduce((a, i) => a.add(G2.fromAffine(h.toAffine()).multiply(secrets[i])), G2.ZERO); const bits = Buffer.alloc(5); bits.writeUInt16LE(10, 1); for (const i of who) bits[3 + (i >> 3)] |= 1 << (i & 7); return { signature: Buffer.from(sum.toBytes(true)), bitmap: bits }; };
const first = (n) => Array.from({ length: n }, (_, i) => i); const bundle = { slot, blockId };
const fast = (n, p = notarPayload(slot, blockId, V)) => ({ fast: true, slot, blockId, notar: agg(first(n), p) }); const slow = (n, m) => ({ fast: false, slot, blockId, notar: agg(first(n), notarPayload(slot, blockId, V)), finalize: agg(first(m), finalizePayload(slot, V)) });

test('a certificate counts only with enough stake and right signatures', () => {
  assert.equal(checkCertificate(fast(8), bundle, V, ranked), 80); assert.equal(checkCertificate(slow(7, 6), bundle, V, ranked), 60);
  assert.throws(() => checkCertificate(fast(7), bundle, V, ranked), /only 70 %/); assert.throws(() => checkCertificate(slow(7, 5), bundle, V, ranked), /only 50 %/);
  assert.throws(() => checkCertificate(fast(9), bundle, V + 1, ranked), /signature/); assert.throws(() => checkCertificate(fast(9), { slot, blockId: Buffer.alloc(32, 8) }, V, ranked), /another block/);
  const lied = fast(8); lied.notar.bitmap[4] |= 1; assert.throws(() => checkCertificate(lied, bundle, V, ranked), /signature/); assert.throws(() => checkCertificate(fast(8), bundle, V, ranked.slice(0, 5)), /outside the set/);
});
test('nothing is sent without --send, and one write at most', async () => {
  let writes = 0; const base = { target: blockId, slotsPerEpoch: 432000, set: async () => assert.fail('not reached'), touch: async () => (writes++, { signature: 's' }), say: () => {}, wait: async () => {}, tries: 3, data: { latest: async () => null } };
  assert.equal(await checkData({ ...base, send: false }), null); assert.equal(writes, 0); await assert.rejects(checkData({ ...base, send: true }), /did not export/); assert.equal(writes, 1);
});
