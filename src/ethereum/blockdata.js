// Splits an execution payload's transactions into the chunks the judge program hashes.
// Lane format: length u32 LE | transaction bytes, repeated. A lane holds 2^depth transactions.
import { hex } from '../lib/ssz.js';
import { DATA_HEAD, LANE } from '../solana/program.js';

export const CHUNK = 960; // data bytes per Solana transaction, next to the fixed parts

export function planBlockData(transactions, chunk = CHUNK) {
  const txs = transactions.map(hex); let depth = 5; while (Math.ceil(txs.length / 2 ** depth) > 16) depth++;
  const lanes = []; for (let i = 0; i < txs.length || !lanes.length; i += 2 ** depth) lanes.push(Buffer.concat(txs.slice(i, i + 2 ** depth).flatMap((t) => { const n = Buffer.alloc(4); n.writeUInt32LE(t.length); return [n, t]; })));
  const posts = []; lanes.forEach((b, lane) => { for (let o = 0; o < b.length; o += chunk) posts.push({ lane, offset: o, bytes: b.subarray(o, o + chunk) }); });
  return { depth, lanes: lanes.length, posts, space: DATA_HEAD + LANE * lanes.length, bytes: lanes.reduce((a, b) => a + b.length, 0), transactions: txs.length };
}
/** Inverse: rebuilds the transactions from posted chunks (what a reader of the ledger does). */
export function readBlockData(posts) {
  const lanes = new Map(); for (const p of [...posts].sort((a, b) => a.lane - b.lane || a.offset - b.offset)) lanes.set(p.lane, Buffer.concat([lanes.get(p.lane) ?? Buffer.alloc(0), p.bytes]));
  const out = []; for (const b of lanes.values()) for (let o = 0; o < b.length;) { const n = b.readUInt32LE(o); out.push('0x' + b.subarray(o + 4, o + 4 + n).toString('hex')); o += 4 + n; } return out;
}
