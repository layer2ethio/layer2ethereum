// Turns the raw data of one Solana block into the input of the bank proof guest
// (zk/bankproof). Everything here is untrusted: the guest re-checks every byte.
import { sha256 } from '@noble/hashes/sha2.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const LEAF = Buffer.from('\x00SOLANA_MERKLE_SHREDS_LEAF', 'latin1');
const NODE = Buffer.from('\x01SOLANA_MERKLE_SHREDS_NODE', 'latin1');
const sha = (...p) => Buffer.from(sha256(Buffer.concat(p)));
const join = (a, b) => sha(NODE, a.subarray(0, 20), b.subarray(0, 20));
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const pad8 = (n) => Buffer.alloc((8 - (n % 8)) % 8);

export function parseShred(p) {
  const resigned = (p[64] & 0xf0) === 0xb0;
  const end = 1203 - (resigned ? 64 : 0); const proofAt = end - 120;
  const index = p.readUInt32LE(73); const fec = p.readUInt32LE(79);
  const leaf = p.subarray(64, proofAt); let h = sha(LEAF, leaf); let i = index - fec; const path = [];
  for (let k = 0; k < 6; k++, i >>= 1) {
    const s = p.subarray(proofAt + 20 * k, proofAt + 20 * k + 20);
    path.push({ s, right: i & 1 }); h = i & 1 ? join(s, h) : join(h, s);
  }
  return { slot: p.readBigUInt64LE(65), index, fec, version: p.readUInt16LE(77), parentOffset: p.readUInt16LE(83), flags: p[85], body: p.subarray(88, p.readUInt16LE(86)), leaf, path, root: h };
}
/** Levels of Solana's shred Merkle tree (odd nodes are paired with themselves). */
export function treeLevels(leaves) {
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const l = levels.at(-1); const n = [];
    for (let i = 0; i < l.length; i += 2) n.push(join(l[i], l[i + 1] ?? l[i]));
    levels.push(n);
  }
  return levels;
}
/** Block id from the FEC set roots and the parent. */
export function blockTree(fecRoots, parentSlot, parentBlockId) {
  const c = Buffer.alloc(4); c.writeUInt32LE(fecRoots.length);
  const levels = treeLevels([...fecRoots, sha(u64(parentSlot), parentBlockId, c)]);
  return { levels, id: levels.at(-1)[0] };
}
function treePath(levels, i) {
  const o = [];
  for (const l of levels.slice(0, -1)) { o.push({ s: (l[i ^ 1] ?? l[i]).subarray(0, 20), right: i & 1 }); i >>= 1; }
  return o;
}
/** Finds the footer: a data shred right after a DATA_COMPLETE shred whose body is a footer marker. */
export function findFooter(shreds) {
  for (let i = shreds.length - 1; i > 0; i--) {
    const b = shreds[i].body;
    if ((shreds[i - 1].flags & 0x40) && b.length >= 46 && b.subarray(0, 8).equals(Buffer.alloc(8)) && b[8] === 1 && b[9] === 0 && b[10] === 0 && b[13] === 1) {
      return { index: i, bankHash: b.subarray(14, 46), component: b };
    }
  }
  throw new Error('no block footer');
}
/** Preimage of an account's lattice hash. */
export const accountMessage = (a) => Buffer.concat([u64(a.lamports), a.data, Buffer.from([a.executable ? 1 : 0]), a.owner, a.pubkey]);
export function ltMix(acc, message, sign) {
  const x = blake3(message, { dkLen: 2048 }); const w = new Uint16Array(x.buffer.slice(x.byteOffset, x.byteOffset + 2048));
  for (let i = 0; i < 1024; i++) acc[i] = (acc[i] + sign * w[i]) & 0xffff;
}
export const ltBytes = (l) => { const b = Buffer.alloc(2048); l.forEach((v, i) => b.writeUInt16LE(v, 2 * i)); return b; };
export const bankHash = (parent, sigs, blockhash, lt) => sha(sha(parent, u64(sigs), blockhash), ltBytes(lt));

/**
 * bundle = { slot, blockId, parentSlot, parentBlockId, shreds[], grandparentHash, parent:{sigs,blockhash,lt}, bank:{sigs,blockhash},
 *            written: accounts after, replaced: their old versions, target }
 * Accounts: { pubkey, owner, lamports, executable, data } with Buffers.
 */
export function encodeInput(b) {
  const sh = b.shreds.map(parseShred);
  const roots = sh.filter((s) => s.index === s.fec).map((s) => s.root);
  const { levels, id } = blockTree(roots, b.parentSlot, b.parentBlockId);
  if (!id.equals(b.blockId)) throw new Error('block id mismatch');
  const f = findFooter(sh);
  const enc = (s) => {
    const p = [...s.path, ...treePath(levels, s.fec / 32)];
    let dir = 0n; p.forEach((x, i) => { if (x.right) dir |= 1n << BigInt(i); });
    return [u64(s.leaf.length), s.leaf, pad8(s.leaf.length), u64(p.length), u64(dir), ...p.map((x) => x.s), pad8(20 * p.length)];
  };
  const list = (accs) => {
    const s = accs.filter((a) => BigInt(a.lamports) > 0n).sort((x, y) => Buffer.compare(x.pubkey, y.pubkey));
    return { s, bytes: [u64(s.length), ...s.flatMap((a) => { const m = accountMessage(a); return [u64(m.length), m, pad8(m.length)]; })] };
  };
  const w = list(b.written); const r = list(b.replaced);
  const target = w.s.findIndex((a) => a.pubkey.equals(b.target));
  if (target < 0) throw new Error('target account was not written in this block');
  const t = w.s[target];
  const input = Buffer.concat([
    u64(b.slot), u64(target), b.blockId, ...enc(sh[f.index - 1]), ...enc(sh[f.index]),
    b.grandparentHash, u64(b.parent.sigs), b.parent.blockhash, ltBytes(b.parent.lt), u64(b.bank.sigs), b.bank.blockhash, ...w.bytes, ...r.bytes,
  ]);
  const be = Buffer.alloc(8); be.writeBigUInt64BE(BigInt(b.slot));
  const publics = Buffer.concat([be, b.blockId, t.owner, t.pubkey, t.data]);
  return { input, publics, digest: Buffer.from(keccak_256(publics)), footer: f, shredVersion: sh[0].version };
}
/** Does the exported state reproduce the bank hash the block's producer put in its footer? */
export function checkBundle(b) {
  const lt = Uint16Array.from(b.parent.lt); for (const a of b.replaced) if (BigInt(a.lamports) > 0n) ltMix(lt, accountMessage(a), -1); for (const a of b.written) if (BigInt(a.lamports) > 0n) ltMix(lt, accountMessage(a), 1);
  const { bankHash: want } = findFooter(b.shreds.map(parseShred)); return bankHash(bankHash(b.grandparentHash, b.parent.sigs, b.parent.blockhash, b.parent.lt), b.bank.sigs, b.bank.blockhash, lt).equals(Buffer.from(want));
}
