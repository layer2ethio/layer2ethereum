// Rebuilds the statement an execution proof commits to from public beacon chain data.
// NewPayloadRequest root = tree of [execution payload, blob versioned hashes, parent beacon block
// root, execution requests]. The guest uses progressive SSZ lists (EIP-7916), so its payload root
// differs from the consensus one. The block hash is a leaf of it: Solana checks a 10 step branch
// from the block hash the light client finalized to the root the proof commits to.
import { sha256 } from '@noble/hashes/sha2.js';
import { executionLeaves, hex, merkleize, u64le } from '../lib/ssz.js';

const h2 = (a, b) => Buffer.from(sha256(Buffer.concat([a, b])));
const mix = (root, n) => h2(root, Buffer.concat([u64le(n), Buffer.alloc(24)]));
const chunk = (b) => { const o = []; for (let i = 0; i < b.length; i += 32) o.push(Buffer.concat([b.subarray(i, i + 32), Buffer.alloc(Math.max(0, i + 32 - b.length))])); return o; };
const list = (roots, limit) => mix(roots.length ? merkleize(roots, limit) : merkleize([Buffer.alloc(32)], limit), roots.length);
const progressive = (c, n = 1) => (c.length ? h2(merkleize(c.slice(0, n), n), progressive(c.slice(n), n * 4)) : Buffer.alloc(32));
const plist = (roots) => mix(progressive(roots), roots.length);
const pbytes = (b) => mix(progressive(chunk(b)), b.length);
const active = (n) => { const b = Buffer.alloc(32); for (let i = 0; i < n; i++) b[i >> 3] |= 1 << (i & 7); return b; };
const container = (fields) => h2(progressive(fields), active(fields.length));
const L64 = (v) => Buffer.concat([u64le(v), Buffer.alloc(24)]);
const bytesN = (b) => { const c = chunk(b); let w = 1; while (w < c.length) w *= 2; return merkleize(c, w); };

export const transactionsRoot = (txs) => plist(txs.map((t) => pbytes(hex(t))));
export const withdrawalsRoot = (ws) => plist(ws.map((w) => merkleize([L64(w.index), L64(w.validator_index), Buffer.concat([hex(w.address), Buffer.alloc(12)]), L64(w.amount)], 4)));
const deposit = (d) => merkleize([bytesN(hex(d.pubkey)), hex(d.withdrawal_credentials), L64(d.amount), bytesN(hex(d.signature)), L64(d.index)], 8);
const withdrawal = (w) => merkleize([Buffer.concat([hex(w.source_address), Buffer.alloc(12)]), bytesN(hex(w.validator_pubkey)), L64(w.amount)], 4);
const consolidation = (c) => merkleize([Buffer.concat([hex(c.source_address), Buffer.alloc(12)]), bytesN(hex(c.source_pubkey)), bytesN(hex(c.target_pubkey))], 4);
export const requestsRoot = (r) => container([plist(r.deposits.map(deposit)), plist(r.withdrawals.map(withdrawal)), plist(r.consolidations.map(consolidation))]);

/** `message` = beacon block message (beacon API v2 JSON, Electra or Fulu). */
export function payloadStatement(message) {
  const p = message.body.execution_payload;
  const leaves = executionLeaves({ ...p, transactions_root: '0x' + transactionsRoot(p.transactions).toString('hex'), withdrawals_root: '0x' + withdrawalsRoot(p.withdrawals).toString('hex') });
  const hashes = message.body.blob_kzg_commitments.map((c) => { const h = Buffer.from(sha256(hex(c))); h[0] = 1; return h; });
  const siblings = [list(hashes, 4096), hex(message.parent_root), requestsRoot(message.body.execution_requests)];
  const execution = container(leaves);
  // Path of field 12 (block hash). Progressive tree: field 0 | fields 1-4 | fields 5-20 | rest.
  const branch = []; let l = leaves.slice(5); let i = 7; let z = Buffer.alloc(32);
  for (let d = 0; d < 4; d++) { branch.push(l[i ^ 1] ?? z); const n = []; for (let j = 0; j < l.length; j += 2) n.push(h2(l[j], l[j + 1] ?? z)); l = n; z = h2(z, z); i >>= 1; }
  branch.push(Buffer.alloc(32), merkleize(leaves.slice(1, 5), 4), leaves[0], active(leaves.length), progressive(siblings, 4), active(4));
  return { blockNumber: Number(p.block_number), blockHash: p.block_hash, versionedHashes: hashes, branch, root: container([execution, ...siblings]) };
}
/** Directions of that path, lowest bit first. */
export const BLOCK_HASH_INDEX = 103;
/** Public output of the stateless validator guest for a valid mainnet block: 43 bytes. */
export const expectedOutput = (root, schema = Buffer.from([1, 0x14])) => Buffer.concat([root, Buffer.from([1]), u64le(1), schema]);
