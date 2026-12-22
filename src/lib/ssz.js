// The few SSZ containers a light client needs.
import { sha256 } from '@noble/hashes/sha2.js';

export const hex = (s) => Buffer.from(String(s).replace(/^0x/, ''), 'hex');
const h2 = (a, b) => Buffer.from(sha256(Buffer.concat([a, b])));
const ZERO = Buffer.alloc(32);
export const u64le = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const leaf64 = (v) => Buffer.concat([u64le(v), Buffer.alloc(24)]);
const u256le = (v) => { const b = Buffer.alloc(32); let x = BigInt(v); for (let i = 0; i < 32; i++) { b[i] = Number(x & 255n); x >>= 8n; } return b; };

export function merkleize(leaves, width) {
  let z = ZERO; let l = leaves.slice(); let n = width;
  while (n > 1) {
    const o = [];
    for (let i = 0; i < l.length; i += 2) o.push(h2(l[i], l[i + 1] ?? z));
    if (!o.length) o.push(h2(z, z));
    l = o; z = h2(z, z); n /= 2;
  }
  return l[0];
}
export function headerBytes(h) {
  return Buffer.concat([u64le(h.slot), u64le(h.proposer_index), hex(h.parent_root), hex(h.state_root), hex(h.body_root)]);
}
export function headerRoot(h) {
  return merkleize([leaf64(h.slot), leaf64(h.proposer_index), hex(h.parent_root), hex(h.state_root), hex(h.body_root)], 8);
}
export function branchRoot(leaf, branch, index) {
  let h = leaf;
  for (const s of branch) { h = index & 1 ? h2(hex(s), h) : h2(h, hex(s)); index >>= 1; }
  return h;
}
const chunks = (b) => { const o = []; for (let i = 0; i < b.length; i += 32) o.push(Buffer.concat([b.subarray(i, i + 32), Buffer.alloc(Math.max(0, 32 - (b.length - i)))])); return o; };

/** The 17 field roots of an ExecutionPayloadHeader (Deneb to Fulu). */
export function executionLeaves(e) {
  const extra = hex(e.extra_data);
  return [
    hex(e.parent_hash), Buffer.concat([hex(e.fee_recipient), Buffer.alloc(12)]), hex(e.state_root), hex(e.receipts_root),
    merkleize(chunks(hex(e.logs_bloom)), 8), hex(e.prev_randao), leaf64(e.block_number), leaf64(e.gas_limit), leaf64(e.gas_used),
    leaf64(e.timestamp), h2(extra.length ? chunks(extra)[0] : ZERO, leaf64(extra.length)), u256le(e.base_fee_per_gas), hex(e.block_hash),
    hex(e.transactions_root), hex(e.withdrawals_root), leaf64(e.blob_gas_used), leaf64(e.excess_blob_gas),
  ];
}
export function committeeRoot(c) {
  const key = (k) => Buffer.from(sha256(Buffer.concat([hex(k), Buffer.alloc(16)])));
  return h2(merkleize(c.pubkeys.map(key), 512), key(c.aggregate_pubkey));
}
/** What the sync committee signs for an attested header. */
export function signingRoot(header, forkVersion, genesisValidatorsRoot) {
  const fork = h2(Buffer.concat([hex(forkVersion), Buffer.alloc(28)]), hex(genesisValidatorsRoot));
  return h2(headerRoot(header), Buffer.concat([Buffer.from([7, 0, 0, 0]), fork.subarray(0, 28)]));
}
