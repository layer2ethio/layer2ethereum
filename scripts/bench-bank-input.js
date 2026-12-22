// Synthetic mainnet sized Solana block for timing the account proof: 3000 written accounts,
// about 36 MB of old and new account data. The hashes are consistent, the block is made up.
import fs from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { accountMessage, bankHash, blockTree, encodeInput, ltMix, parseShred, treeLevels } from '../src/solana/bundle.js';
const out = process.argv[2]; const N = Number(process.argv[3] ?? 3000); const SIZE = Math.floor(17_700_000 / N); const LEAF = Buffer.from('\x00SOLANA_MERKLE_SHREDS_LEAF', 'latin1'); // low entropy on purpose, so the file compresses to a few kilobytes and can travel to a box
let n0 = 1; const rnd = (n) => { const b = Buffer.alloc(n, 7); b.writeUInt32BE(n0++, 0); return b; }; const lots = (i) => Buffer.alloc(SIZE, i & 255); const slot = 500_000_000;
const acc = (pubkey, data) => ({ pubkey, owner: Buffer.alloc(32, 5), lamports: 1_000_000_000n, executable: false, data });
const old = Array.from({ length: N }, () => acc(rnd(32), lots(3))); const now = old.map((a) => ({ ...a, lamports: a.lamports + 1n, data: lots(9) })); now[0].data = Buffer.concat([Buffer.from('SOLOUTB1'), rnd(216)]);
const before = new Uint16Array(1024); before.forEach((_, i) => { before[i] = (i * 40503) & 65535; }); for (const a of old) ltMix(before, accountMessage(a), 1);
const after = Uint16Array.from(before); for (const a of old) ltMix(after, accountMessage(a), -1); for (const a of now) ltMix(after, accountMessage(a), 1);
const gp = rnd(32); const parent = { sigs: 1500, blockhash: rnd(32), lt: before }; const bank = { sigs: 1600, blockhash: rnd(32) };
const hash = bankHash(bankHash(gp, parent.sigs, parent.blockhash, before), bank.sigs, bank.blockhash, after);
const shreds = [];
for (let f = 0; f < 40; f++) {
  const set = Array.from({ length: 32 }, (_, i) => { const p = rnd(1203); p[64] = 0x96; p.writeBigUInt64LE(BigInt(slot), 65); p.writeUInt32LE(32 * f + i, 73); p.writeUInt16LE(50093, 77); p.writeUInt32LE(32 * f, 79); p.writeUInt16LE(1, 83); p[85] = i === 31 ? 0x40 : 0; p.writeUInt16LE(1051, 86); if (f === 38 && i === 0) Buffer.concat([Buffer.alloc(8), Buffer.from([1, 0, 0, 0x80, 0, 1]), hash]).copy(p, 88); return p; });
  const leaves = [...set.map((p) => Buffer.from(sha256(Buffer.concat([LEAF, p.subarray(64, 1083)])))), ...Array.from({ length: 32 }, () => rnd(32))]; const lv = treeLevels(leaves);
  set.forEach((p, i) => { let k = i; for (let d = 0; d < 6; d++, k >>= 1) lv[d][k ^ 1].copy(p, 1083 + 20 * d, 0, 20); }); shreds.push(...set);
}
const parentBlockId = rnd(32); const roots = shreds.map(parseShred).filter((s) => s.index === s.fec).map((s) => s.root); const blockId = blockTree(roots, slot - 1, parentBlockId).id;
const e = encodeInput({ slot, blockId, parentSlot: slot - 1, parentBlockId, shreds, grandparentHash: gp, parent, bank, written: now, replaced: old, target: now[0].pubkey });
const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(e.input.length)); fs.writeFileSync(out, Buffer.concat([n, e.input, Buffer.alloc((8 - (e.input.length % 8)) % 8)])); console.log('bytes', e.input.length, 'digest', e.digest.toString('hex'));
