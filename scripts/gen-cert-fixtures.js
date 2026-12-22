// Mainnet sized certificate fixtures: real stake distribution of Solana epoch 1122 (648
// validators) with throwaway test keys derived from a counter, because nobody has the real
// secret keys. Used for gas numbers and negative tests.
import fs from 'node:fs';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ValidatorSet, abiCert, abiSet, notarPayload, finalizePayload, SIG_DST, POP_DST } from '../src/solana/certs.js';

const G1 = bls.G1.Point; const N = bls.fields.Fr.ORDER;
const src = JSON.parse(fs.readFileSync(new URL('../fixtures/solana/mainnet-set-1122.json', import.meta.url))).epoch;
const sk = (s) => BigInt('0x' + Buffer.from(sha256(Buffer.from('test key ' + s))).toString('hex')) % N;
const votes = src.validators.map((v, i) => ({ vote: Buffer.from(sha256(Buffer.from(v.votePubkey))), stake: BigInt(v.stake), sk: sk(i) }));
votes.sort((a, b) => Buffer.compare(a.vote, b.vote));
const members = votes.map((v) => ({ ...v, key: G1.BASE.multiply(v.sk) }));
const set = new ValidatorSet(1122, members, src.totalStake);
const slot = 1122 * 432000 + 777; const version = 50093; const blockId = Buffer.from(sha256(Buffer.from('test block')));
const ranked = ValidatorSet.ranks(members);
const sign = (payload, ranks, keyOf = (e) => e.sk) => {
  const s = ranks.reduce((a, r) => (a + keyOf(ranked[r])) % N, 0n);
  const bits = Buffer.alloc(3 + Math.ceil(ranked.length / 8)); bits.writeUInt16LE(ranked.length, 1);
  for (const r of ranks) bits[3 + (r >> 3)] |= 1 << (r & 7);
  return { signature: Buffer.from(bls.G2.hashToCurve(payload, { DST: SIG_DST }).multiply(s).toBytes(true)), bitmap: bits };
};
const pick = (frac) => { const out = []; let s = 0n; for (let r = 0; r < ranked.length && Number(s) / Number(set.total) < frac; r++) { if (r % 9 === 4) continue; out.push(r); s += ranked[r].stake; } return out; };
const most = ranked.map((_, r) => r).filter((r) => r % 23 !== 5); // about 4 percent offline
const notar = notarPayload(slot, blockId, version); const fin = finalizePayload(slot, version);
const enc = (c, ...x) => abiCert(set.encodeCertificate(c, ranked, ...x));
const out = { note: 'Synthetic keys, real stake distribution.', slot, blockId: '0x' + blockId.toString('hex'), shredVersion: version, slotsPerEpoch: 432000, set: abiSet(set.toContract()) };
out.fastMost = enc({ fast: true, notar: sign(notar, most) });
out.fastAll = enc({ fast: true, notar: sign(notar, ranked.map((_, r) => r)) });
out.fastThin = enc({ fast: true, notar: sign(notar, pick(0.8)) });
out.slow = enc({ fast: false, notar: sign(notar, pick(0.62)), finalize: sign(fin, pick(0.61)) });
out.fast79 = enc({ fast: true, notar: sign(notar, pick(0.79).slice(0, -1)) });
out.slow59 = enc({ fast: false, notar: sign(notar, pick(0.62)), finalize: sign(fin, pick(0.59).slice(0, -1)) });
out.wrongBlock = enc({ fast: true, notar: sign(notarPayload(slot, Buffer.alloc(32, 7), version), most) });
out.wrongVersion = enc({ fast: true, notar: sign(notarPayload(slot, blockId, version + 1), most) });
out.wrongVoteType = enc({ fast: false, notar: sign(notar, most), finalize: sign(notar, most) });
// validator of rank 3 rotated its key: the runtime froze K', the recording holds K
{
  const k2 = sk('rotated'); const K2 = G1.BASE.multiply(k2); const v = ranked[3].vote.toString('hex');
  const prefix = Buffer.concat([Buffer.from('ALPENGLOW'), ranked[3].vote]);
  const pop = bls.G2.hashToCurve(Buffer.concat([prefix, Buffer.from(K2.toBytes(true))]), { DST: POP_DST }).multiply(k2);
  const frozen = ranked.map((e, i) => (i === 3 ? { ...e, key: K2 } : e));
  const agg = sign(notar, most, (e) => (e === ranked[3] ? k2 : e.sk));
  const c = set.encodeCertificate({ fast: true, notar: agg }, frozen, new Map([[v, { prefix, pop }]]));
  out.rotated = abiCert(c);
  // rogue key: attacker key chosen to cancel honest keys, with a proof it cannot make
  const rogue = structuredClone(c); const bad = G1.BASE.multiply(5n).add(set.aggregate.negate());
  const { g1Bytes } = await import('../src/solana/certs.js'); rogue.notar.extra[0].key = '0x' + g1Bytes(bad).toString('hex');
  out.rogue = abiCert(rogue);
}
{ const c = set.encodeCertificate({ fast: true, notar: sign(notar, most) }, ranked); c.notar.absent[0].stake -= 1n; out.fakeStake = abiCert(c); }
{ const c = set.encodeCertificate({ fast: true, notar: sign(notar, most) }, ranked); c.notar.absent.splice(1, 0, c.notar.absent[0]); out.duplicateAbsent = abiCert(c); }
{ const c = set.encodeCertificate({ fast: true, notar: sign(notar, most) }, ranked); c.notar.absent = []; c.notar.siblings = []; out.hiddenAbsent = abiCert(c); }
fs.writeFileSync(new URL('../fixtures/solana/certs.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log('validators', members.length, 'signers', most.length, 'thin', pick(0.8).length, 'slow', pick(0.62).length);
