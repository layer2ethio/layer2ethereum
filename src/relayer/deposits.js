// Rebuilds the deposit list from the judge program's instructions, direct ones and those made by other
// programs. Not from its logs: Solana cuts a transaction's logs at 10,000 bytes, so a transaction
// with many deposits shows only the first ones there. Nothing is stored before the rebuilt tree has
// the same count, sum and root as the program's own account.
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { DepositTree, depositLeaf } from '../lib/deposits.js';
import { readOutbox } from '../solana/program.js';
import { record } from '../db.js';

/** Program events, for display and hints only, they can be cut: `Program data: <base64> <base64> ...` lines emitted by the judge program itself. */
export function parseEvents(logs, programId) {
  const out = []; const stack = [];
  for (const l of logs ?? []) {
    const inv = /^Program (\w+) invoke/.exec(l); if (inv) { stack.push(inv[1]); continue; } if (/^Program \w+ (success|failed)/.test(l)) { stack.pop(); continue; }
    if (l.startsWith('Program data: ') && stack.at(-1) === programId) { const [t, ...f] = l.slice(14).split(' ').map((x) => Buffer.from(x, 'base64')); out.push({ type: t.toString(), fields: f }); }
  }
  return out;
}
const DEPOSIT = 7; // instruction: 07 | amount u64 LE | ethereum address 20 bytes; account 0 pays
/** Every deposit of one successful transaction (RPC encoding "json"), in the order the program ran them. */
export function depositsIn(tx, programId) {
  if (tx.meta.err) return []; const m = tx.transaction.message; const keys = [...m.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])]; const out = [];
  if (!Array.isArray(tx.meta.innerInstructions)) throw new Error('the rpc leaves out inner instructions'); const inner = new Map(tx.meta.innerInstructions.map((x) => [x.index, x.instructions]));
  const look = (ix) => { if (keys[ix.programIdIndex] !== programId) return; const d = Buffer.from(bs58.decode(ix.data)); if (d[0] !== DEPOSIT || d.length !== 29) return; out.push({ amount: d.readBigUInt64LE(1), to: '0x' + d.subarray(9).toString('hex'), from: keys[ix.accounts[0]] }); };
  m.instructions.forEach((ix, i) => { look(ix); (inner.get(i) ?? []).forEach(look); }); return out; // inner ones are listed in the order they were called
}
export class DepositIndex {
  constructor({ db, sol, program, log }) { Object.assign(this, { db, sol, program, log }); this.seen = new Map(); }
  async tick() {
    // what the program says, read first: everything up to `box.depositCount` must be found below
    const a = await this.sol.run((c) => c.getAccountInfo(this.program.outbox, 'finalized')); if (!a) return; const box = readOutbox(a.data);
    const at = (await this.db.get('deposits:verified')) ?? { signature: null, count: 0 }; let before; const list = new Map(); // newest first, back to the last verified transaction
    for (;;) { const s = await this.sol.run((c) => c.getSignaturesForAddress(this.program.outbox, { until: at.signature ?? undefined, before, limit: 1000 }, 'finalized')); s.forEach((x) => list.set(x.signature, x)); if (s.length < 1000) break; before = s.at(-1).signature; }
    if (!list.size) { if (box.depositCount > at.count) throw new Error(`the rpc does not list deposit ${at.count} yet`); return; }
    const fresh = []; let count = at.count; let cursor = at.signature;
    for (const s of [...list.values()].reverse()) {
      if (!s.err) {
        if (!this.seen.has(s.signature)) { const tx = await this.sol.rpc('getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 255, commitment: 'finalized' }]); if (!tx) throw new Error('transaction not available yet'); this.seen.set(s.signature, depositsIn(tx, this.program.id.toBase58())); }
        const d = this.seen.get(s.signature); if (count + d.length > box.depositCount) break; // newer than the state read above, next time
        for (const x of d) fresh.push({ index: count++, amount: String(x.amount), to: x.to, from: x.from, slot: s.slot, signature: s.signature, status: 'locked', at: new Date((s.blockTime ?? 0) * 1000) });
      }
      cursor = s.signature;
    }
    if (count !== box.depositCount) throw new Error(`the program has ${box.depositCount} deposits, the rpc shows ${count}`);
    if (fresh.length) await this.#store(fresh, at.count, box); await this.db.set('deposits:verified', { signature: cursor, count }); this.seen.clear();
  }
  /** Compares with the program's root and sum, then writes. Known rows keep their status. */
  async #store(fresh, base, box) {
    const known = await this.db.deposits.find({ index: { $lt: base } }).sort({ index: 1 }).toArray(); if (known.length !== base || known.some((x, i) => x.index !== i)) { await this.db.set('deposits:verified', { signature: null, count: 0 }); throw new Error('stored deposits have a gap, reading all of them again'); }
    const all = [...known, ...fresh]; const root = new DepositTree(all.map((x) => depositLeaf(x.index, x.amount, x.to))).root(); const sum = all.reduce((s, x) => s + BigInt(x.amount), 0n);
    if (root !== box.depositRoot || sum !== BigInt(box.deposited)) { this.seen.clear(); await this.db.set('deposits:verified', { signature: null, count: 0 }); throw new Error('rebuilt deposits do not match the program\'s root, reading all of them again'); }
    for (const row of fresh) {
      const { status, ...facts } = row; const r = await this.db.deposits.updateOne({ index: row.index }, { $set: facts, $setOnInsert: { status } }, { upsert: true }); if (r.upsertedCount) { await record(this.db, 'deposit', { index: row.index, amount: row.amount, to: row.to, signature: row.signature }); this.log(`deposits: #${row.index} ${Number(row.amount) / 1e9} SOL`); }
    }
  }
  async tree() { const d = await this.db.deposits.find().sort({ index: 1 }).toArray(); d.forEach((x, i) => { if (x.index !== i) throw new Error('missing deposit ' + i); }); return { deposits: d, tree: new DepositTree(d.map((x) => depositLeaf(x.index, x.amount, x.to))) }; }
  async outbox() { const a = await this.sol.run((c) => c.getAccountInfo(this.program.outbox, 'confirmed')); return a && readOutbox(a.data); }
}
