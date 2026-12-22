// The deposit tree the Solana program keeps (keccak, depth 32, domain separated).
import { keccak_256 } from '@noble/hashes/sha3.js';
const k = (...p) => Buffer.from(keccak_256(Buffer.concat(p)));
const be = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const node = (l, r) => k(Buffer.from([1]), l, r);
export const depositLeaf = (index, amount, to) => k(Buffer.from([0]), be(index), be(amount), Buffer.from(to.slice(2), 'hex'));
const ZERO = [Buffer.alloc(32)]; for (let i = 0; i < 32; i++) ZERO.push(node(ZERO[i], ZERO[i]));

export class DepositTree {
  constructor(leaves = []) { this.leaves = leaves; }
  add(amount, to) { this.leaves.push(depositLeaf(this.leaves.length, amount, to)); }
  /** Root over the first `count` leaves, and the branch of `index` in that tree. */
  build(count = this.leaves.length, index = null) {
    let l = this.leaves.slice(0, count); const branch = []; let i = index;
    for (let d = 0; d < 32; d++) {
      if (i !== null) { branch.push('0x' + (l[i ^ 1] ?? ZERO[d]).toString('hex')); i >>= 1; }
      const n = []; for (let j = 0; j < l.length; j += 2) n.push(node(l[j], l[j + 1] ?? ZERO[d])); l = n;
    }
    return { root: '0x' + (l[0] ?? ZERO[32]).toString('hex'), branch };
  }
  root(count) { return this.build(count).root; }
  branch(index, count) { return this.build(count, index).branch; }
}
