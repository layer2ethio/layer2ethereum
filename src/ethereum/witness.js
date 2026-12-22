// Input of the execution program for one finalized block, built from public data:
//   - the beacon block (transactions, withdrawals, execution requests), checked against the header
//     Solana finalized before anything is proven,
//   - an execution witness (trie nodes, code, parent header) from an Ethereum RPC that offers
//     debug_executionWitness. The witness is not trusted: the program recomputes every hash.
// Format: tests-zkevm stateless input, `length u64 LE | schema u16 BE | SSZ(StatelessInput)`.
import { keccak256, toRlp } from 'viem';
import { hex, u64le } from '../lib/ssz.js';
import { payloadStatement } from './payload.js';
import { Pool } from '../net.js';

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u256le = (v) => Buffer.from(BigInt(v).toString(16).padStart(64, '0'), 'hex').reverse();
const listOf = (items) => { let o = 4 * items.length; const head = items.map((x) => { const r = u32(o); o += x.length; return r; }); return Buffer.concat([...head, ...items]); }; // items of variable size
/** Container: Buffers are fixed parts, { v: Buffer } a part of variable size. */
const container = (...f) => { let o = f.reduce((a, x) => a + (x.v ? 4 : x.length), 0); const head = f.map((x) => { if (!x.v) return x; const r = u32(o); o += x.v.length; return r; }); return Buffer.concat([...head, ...f.filter((x) => x.v).map((x) => x.v)]); };
const v = (b) => ({ v: b }); const cat = (l, f) => v(Buffer.concat(l.map(f)));

/** SCHEMA: fork 0x14 (blob parameter only fork 2, active since January 2026), revision 1. */
export const SCHEMA = Buffer.from([0x14, 0x01]);
export function encodePayloadRequest(message) {
  const p = message.body.execution_payload; const r = message.body.execution_requests; const s = payloadStatement(message);
  const payload = container(hex(p.parent_hash), hex(p.fee_recipient), hex(p.state_root), hex(p.receipts_root), hex(p.logs_bloom), hex(p.prev_randao), u64le(p.block_number), u64le(p.gas_limit), u64le(p.gas_used), u64le(p.timestamp), v(hex(p.extra_data)), u256le(p.base_fee_per_gas), hex(p.block_hash),
    v(listOf(p.transactions.map(hex))), cat(p.withdrawals, (w) => Buffer.concat([u64le(w.index), u64le(w.validator_index), hex(w.address), u64le(w.amount)])), u64le(p.blob_gas_used), u64le(p.excess_blob_gas));
  const requests = container(cat(r.deposits, (d) => Buffer.concat([hex(d.pubkey), hex(d.withdrawal_credentials), u64le(d.amount), hex(d.signature), u64le(d.index)])), cat(r.withdrawals, (w) => Buffer.concat([hex(w.source_address), hex(w.validator_pubkey), u64le(w.amount)])), cat(r.consolidations, (c) => Buffer.concat([hex(c.source_address), hex(c.source_pubkey), hex(c.target_pubkey)])));
  return container(v(payload), v(Buffer.concat(s.versionedHashes)), hex(message.parent_root), v(requests));
}
const n = (x) => (x === undefined || x === null || BigInt(x) === 0n ? '0x' : (([h]) => (h.length % 2 ? '0x0' + h.slice(2) : h))(['0x' + BigInt(x).toString(16)]));
/** Some nodes return witness headers as JSON objects instead of RLP. */
export function headerRlp(h) {
  if (typeof h === 'string') return h; const f = [h.parentHash, h.sha3Uncles, h.miner, h.stateRoot, h.transactionsRoot, h.receiptsRoot, h.logsBloom, n(h.difficulty), n(h.number), n(h.gasLimit), n(h.gasUsed), n(h.timestamp), h.extraData, h.mixHash, h.nonce];
  if (h.baseFeePerGas !== undefined && h.baseFeePerGas !== null) f.push(n(h.baseFeePerGas)); if (h.withdrawalsRoot) f.push(h.withdrawalsRoot); if (h.blobGasUsed !== undefined && h.blobGasUsed !== null) f.push(n(h.blobGasUsed), n(h.excessBlobGas), h.parentBeaconBlockRoot); if (h.requestsHash) f.push(h.requestsHash); return toRlp(f);
}
/** Ancestor headers oldest first, each the parent of the next, ending with the block's own parent. */
export function orderHeaders(headers, parentHash) {
  const by = new Map(headers.map((h) => { const r = headerRlp(h); return [keccak256(r), r]; })); const out = []; let want = parentHash;
  while (by.has(want)) { const r = by.get(want); by.delete(want); out.unshift(r); want = '0x' + r.slice(r.startsWith('0xf9') ? 10 : 8, (r.startsWith('0xf9') ? 10 : 8) + 64); }
  if (!out.length) throw new Error('the witness lacks the parent header'); return out;
}
export function encodeInput(message, w, chainId = 1) {
  const headers = orderHeaders(w.headers ?? [], message.body.execution_payload.parent_hash);
  const body = container(v(encodePayloadRequest(message)), v(container(v(listOf(w.state.map(hex))), v(listOf(w.codes.map(hex))), v(listOf(headers.map(hex))))), u64le(chainId));
  const x = Buffer.concat([SCHEMA, body]); return Buffer.concat([u64le(x.length), x, Buffer.alloc((8 - (x.length % 8)) % 8)]);
}
export class Witness {
  constructor(urls, chainId = 1) { this.pool = new Pool([urls].flat(), 'witness rpc', 120_000); this.chainId = chainId; }
  /** @param message the beacon block whose execution payload is to be proven */
  async input(message) {
    const p = message.body.execution_payload; const number = '0x' + BigInt(p.block_number).toString(16);
    const w = await this.pool.run(async (url, signal) => {
      const r = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'debug_executionWitness', params: [number] }) }); if (!r.ok) throw new Error(`http ${r.status}`); const j = await r.json(); if (j.error) throw new Error(String(j.error.message).slice(0, 120));
      if (!Array.isArray(j.result?.state) || !Array.isArray(j.result.codes)) throw new Error('unknown witness format'); orderHeaders(j.result.headers ?? [], p.parent_hash); return j.result;
    });
    return encodeInput(message, w, this.chainId);
  }
}
