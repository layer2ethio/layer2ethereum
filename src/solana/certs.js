// Alpenglow certificates and validator sets: parsing, checking off-chain, and encoding for the
// Ethereum contract. The contract re-checks everything.
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeAbiParameters } from 'viem';
export { parseFooterCertificate } from './footer.js';

export const SIG_DST = 'BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_';
export const POP_DST = 'BLS_POP_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_';
export const DEPTH = 11;
const G1 = bls.G1.Point; const G2 = bls.G2.Point;
const k256 = (...p) => Buffer.from(keccak_256(Buffer.concat(p)));
const u64be = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const u64le = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const u16le = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const be = (x, n) => Buffer.from(x.toString(16).padStart(2 * n, '0'), 'hex');
const hx = (b) => '0x' + Buffer.from(b).toString('hex');
export const node = (l, r) => k256(Buffer.from([1]), l, r);

export const g1Bytes = (p) => { const { x, y } = p.toAffine(); return Buffer.concat([be(x, 48), be(y, 48)]); };
export const g2Eip = (p) => { const { x, y } = p.toAffine(); return Buffer.concat([x.c0, x.c1, y.c0, y.c1].map((v) => be(v, 64))); };
export const g1FromCompressed = (b) => G1.fromHex(Buffer.from(b).toString('hex'));
export const g2FromCompressed = (b) => G2.fromHex(Buffer.from(b).toString('hex'));

/** solana-signer-store base 2 bitmap: 0 | bit count u16 | bits (LSB first) -> signer ranks. */
export function decodeBitmap(b) {
  if (b[0] !== 0) throw new Error('unsupported bitmap encoding');
  const n = b.readUInt16LE(1); const o = [];
  for (let i = 0; i < n; i++) if ((b[3 + (i >> 3)] >> (i & 7)) & 1) o.push(i);
  return o;
}
export const notarPayload = (slot, blockId, version) => Buffer.concat([Buffer.from([1]), u64le(slot), Buffer.from(blockId), u16le(version)]);
export const finalizePayload = (slot, version) => Buffer.concat([Buffer.from([2]), u64le(slot), u16le(version)]);

/**
 * A set as the judge program records it. `members` are { vote: Buffer32, key: G1 point, stake } in
 * ascending vote address order. `frozen` (optional, from the RPC rank map) lists the keys the
 * runtime froze, by rank, to turn bitmaps into members and to spot rotated keys.
 */
export class ValidatorSet {
  constructor(epoch, members, total) {
    this.epoch = epoch; this.total = BigInt(total); this.members = members;
    this.recorded = members.reduce((a, m) => a + BigInt(m.stake), 0n);
    this.leaves = members.map((m) => k256(Buffer.from([0]), g1Bytes(m.key), u64be(m.stake)));
    this.levels = [this.leaves]; let z = Buffer.alloc(32); this.zero = [z];
    for (let d = 0; d < DEPTH; d++) {
      const l = this.levels[d]; const n = [];
      for (let i = 0; i < l.length; i += 2) n.push(node(l[i], l[i + 1] ?? z));
      z = node(z, z); this.zero.push(z); this.levels.push(n);
    }
    this.root = this.levels[DEPTH][0];
    this.aggregate = members.reduce((a, m) => a.add(m.key), G1.ZERO);
  }
  toContract() {
    return { root: hx(this.root), total: this.total, recorded: this.recorded, count: this.members.length, aggregate: hx(g1Bytes(this.aggregate)) };
  }
  /** Rank order: stake descending, then compressed key ascending. */
  static ranks(entries) {
    return entries.map((e, i) => ({ ...e, i })).sort((a, b) => (BigInt(b.stake) > BigInt(a.stake) ? 1 : BigInt(b.stake) < BigInt(a.stake) ? -1 : Buffer.compare(Buffer.from(a.key.toBytes(true)), Buffer.from(b.key.toBytes(true)))));
  }
  multiproof(indices) {
    const sib = []; let at = indices;
    for (let d = 0; d < DEPTH; d++) {
      const next = [];
      for (let i = 0; i < at.length; i++) {
        const k = at[i];
        if (k & 1) sib.push(this.levels[d][k - 1]);
        else if (at[i + 1] === k + 1) i++;
        else sib.push(this.levels[d][k + 1] ?? this.zero[d]);
        next.push(k >> 1);
      }
      at = next;
    }
    return sib;
  }
  /**
   * @param ranked frozen entries in rank order: { vote, key }
   * @param pops map "vote hex" -> { prefix, pop: G2 point } for validators that rotated their key
   */
  encodeAggregate(agg, ranked = null, pops = new Map()) {
    const order = ranked ?? ValidatorSet.ranks(this.members);
    const byVote = new Map(this.members.map((m, i) => [Buffer.from(m.vote).toString('hex'), i]));
    const signed = new Set(); const extra = [];
    for (const r of decodeBitmap(agg.bitmap)) {
      const e = order[r]; const v = Buffer.from(e.vote).toString('hex'); const i = byVote.get(v);
      if (i !== undefined && this.members[i].key.equals(e.key)) signed.add(i);
      else {
        const p = pops.get(v); if (!p) throw new Error(`no proof of possession for rotated key of ${v}`);
        extra.push({ key: hx(g1Bytes(e.key)), popPrefix: hx(p.prefix), pop: hx(g2Eip(p.pop)) });
      }
    }
    const absent = this.members.map((_, i) => i).filter((i) => !signed.has(i));
    return {
      signature: hx(g2Eip(g2FromCompressed(agg.signature))),
      absent: absent.map((i) => ({ index: BigInt(i), key: hx(g1Bytes(this.members[i].key)), stake: BigInt(this.members[i].stake) })),
      siblings: absent.length ? this.multiproof(absent).map(hx) : [], extra,
    };
  }
  encodeCertificate(c, ranked, pops) {
    const empty = { signature: '0x', absent: [], siblings: [], extra: [] };
    return { fast: c.fast, notar: this.encodeAggregate(c.notar, ranked, pops), finalize: c.fast ? empty : this.encodeAggregate(c.finalize, ranked, pops) };
  }
}

/** Off-chain signature check with independent code, used before paying gas. */
export function verifyAggregate(payload, signature, keys) {
  const apk = keys.reduce((a, k) => a.add(k), G1.ZERO);
  const h = bls.G2.hashToCurve(payload, { DST: SIG_DST });
  const e = bls.pairingBatch([{ g1: apk, g2: h }, { g1: G1.BASE.negate(), g2: g2FromCompressed(signature) }]);
  return bls.fields.Fp12.eql(e, bls.fields.Fp12.ONE);
}

const validator = { type: 'tuple[]', name: 'absent', components: [{ name: 'index', type: 'uint256' }, { name: 'key', type: 'bytes' }, { name: 'stake', type: 'uint64' }] };
const extraT = { type: 'tuple[]', name: 'extra', components: [{ name: 'key', type: 'bytes' }, { name: 'popPrefix', type: 'bytes' }, { name: 'pop', type: 'bytes' }] };
const aggT = (name) => ({ type: 'tuple', name, components: [{ name: 'signature', type: 'bytes' }, validator, { name: 'siblings', type: 'bytes32[]' }, extraT] });
export const CERT_ABI = [{ type: 'tuple', components: [{ name: 'fast', type: 'bool' }, aggT('notar'), aggT('finalize')] }];
export const SET_ABI = [{ type: 'tuple', components: [{ name: 'root', type: 'bytes32' }, { name: 'total', type: 'uint64' }, { name: 'recorded', type: 'uint64' }, { name: 'count', type: 'uint32' }, { name: 'aggregate', type: 'bytes' }] }];
export const abiCert = (c) => encodeAbiParameters(CERT_ABI, [c]);
export const abiSet = (s) => encodeAbiParameters(SET_ABI, [s]);
