// A test beacon chain: 512 throwaway keys sign headers that commit to any execution state we
// like. The program under test is the production one; only the committee is ours.
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { committeeRoot, executionLeaves, headerRoot, merkleize, signingRoot, hex } from '../../src/lib/ssz.js';
import { FULU, GVR } from '../../src/solana/program.js';

const G1 = bls.G1.Point; const N = bls.fields.Fr.ORDER;
const h2 = (a, b) => Buffer.from(sha256(Buffer.concat([a, b])));
const hx = (b) => '0x' + Buffer.from(b).toString('hex');
const DST = 'BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_';
const fill = (g) => Buffer.from(sha256(Buffer.from('node ' + g)));

/** Root and branches of a sparse tree given leaves by generalized index. */
export function sparse(leaves) {
  const get = (g) => { if (leaves.has(g)) return leaves.get(g); const under = [...leaves.keys()].some((k) => { while (k > g) k >>= 1; return k === g; }); return under ? h2(get(2 * g), get(2 * g + 1)) : fill(g); };
  return { root: get(1), branch: (g) => { const o = []; for (; g > 1; g >>= 1) o.push(hx(get(g ^ 1))); return o; } };
}
export class Committee {
  constructor(seed) {
    // consecutive scalars: cheap to derive, and still 512 different keys
    this.base = BigInt(hx(sha256(Buffer.from('committee ' + seed)))) % N; this.keys = []; let p = G1.BASE.multiply(this.base); let agg = G1.ZERO;
    for (let i = 0; i < 512; i++) { this.keys.push(p); agg = agg.add(p); p = p.add(G1.BASE); }
    this.pubkeys = this.keys.map((k) => hx(k.toBytes(true))); this.json = { pubkeys: this.pubkeys, aggregate_pubkey: hx(agg.toBytes(true)) }; this.root = committeeRoot(this.json);
  }
  sign(msg, absent = []) {
    let s = 0n; for (let i = 0; i < 512; i++) if (!absent.includes(i)) s += this.base + BigInt(i);
    const bits = Buffer.alloc(64, 0xff); for (const i of absent) bits[i >> 3] &= ~(1 << (i & 7));
    return { sync_committee_bits: hx(bits), sync_committee_signature: hx(bls.G2.hashToCurve(msg, { DST }).multiply(s % N).toBytes(true)) };
  }
}
const Z = '0x' + '00'.repeat(32);
export function execution(e) {
  return { parent_hash: Z, fee_recipient: '0x' + '00'.repeat(20), receipts_root: Z, logs_bloom: '0x' + '00'.repeat(256), prev_randao: Z, gas_limit: '60000000', gas_used: '0', timestamp: '0', extra_data: '0x', base_fee_per_gas: '7', transactions_root: Z, withdrawals_root: Z, blob_gas_used: '0', excess_blob_gas: '0', ...e };
}
export function bootstrap(slot, current) {
  const t = sparse(new Map([[86, current.root]]));
  return { header: { beacon: { slot: String(slot), proposer_index: '1', parent_root: Z, state_root: hx(t.root), body_root: Z } }, current_sync_committee: current.json, current_sync_committee_branch: t.branch(86) };
}
/** One light client update. `signer` signs, `exec` is the finalized execution payload header. */
export function update({ signer, finalizedSlot, attestedSlot = finalizedSlot + 64, signatureSlot = attestedSlot + 1, exec, next, absent }) {
  const ex = execution(exec); const body = sparse(new Map([[25, merkleize(executionLeaves(ex), 32)]]));
  const fin = { slot: String(finalizedSlot), proposer_index: '2', parent_root: Z, state_root: Z, body_root: hx(body.root) };
  const leaves = new Map([[169, headerRoot(fin)]]); if (next) leaves.set(87, next.root);
  const st = sparse(leaves);
  const att = { slot: String(attestedSlot), proposer_index: '3', parent_root: Z, state_root: hx(st.root), body_root: Z };
  return {
    attested_header: { beacon: att }, finalized_header: { beacon: fin, execution: ex, execution_branch: body.branch(25) }, finality_branch: st.branch(169),
    ...(next ? { next_sync_committee: next.json, next_sync_committee_branch: st.branch(87) } : {}),
    sync_aggregate: signer.sign(signingRoot(att, FULU, GVR), absent), signature_slot: String(signatureSlot),
  };
}
export { hex };
/** Consensus SSZ roots of a payload's lists, as the beacon chain computes them. */
const num = (v) => { const b = Buffer.alloc(32); b.writeBigUInt64LE(BigInt(v)); return b; };
const chunksOf = (t) => { const o = []; for (let i = 0; i < t.length; i += 32) o.push(Buffer.concat([t.subarray(i, i + 32), Buffer.alloc(Math.max(0, i + 32 - t.length))])); return o; };
export const transactionsRoot = (txs) => hx(h2(merkleize(txs.length ? txs.map((t) => h2(merkleize(chunksOf(hex(t)), 2 ** 25), num(hex(t).length))) : [Buffer.alloc(32)], 2 ** 20), num(txs.length)));
export const withdrawalsRoot = (ws) => hx(h2(merkleize(ws.length ? ws.map((w) => merkleize([num(w.index), num(w.validator_index), Buffer.concat([hex(w.address), Buffer.alloc(12)]), num(w.amount)], 4)) : [Buffer.alloc(32)], 16), num(ws.length)));
/** The execution payload header of a real beacon block. */
export const headerOf = (p) => { const { transactions, withdrawals, ...h } = p; return { ...h, transactions_root: transactionsRoot(transactions), withdrawals_root: withdrawalsRoot(withdrawals) }; };
