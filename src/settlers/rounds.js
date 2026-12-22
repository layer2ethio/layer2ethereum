// Paying a round exactly once. Shared by the SOL payouts (payouts.js) and the L2E payouts (tokens.js).
//
// Order of writing, so that a crash at any point can neither lose nor repeat a payment:
//   window   the pool is fixed -> shares inserted -> 'allocated'
//   round    one document with every amount and recipient, inserted once per window
//   batch    'planned' -> 'signed' (the signed bytes are saved BEFORE they are sent) -> 'paid'
// A signed batch is only signed again when every endpoint that answers says, after the blockhash
// ran out in finalized blocks, that the old transaction does not exist.
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { weigh } from './windows.js';
import { once } from './store.js';

/** Upper bound of what one transaction costs the treasury, in lamports. */
export const feeOf = (units, microLamports) => 5000 + Math.ceil((units * microLamports) / 1e6);

export class Rounds {
  /** @param c the collections { shares, rounds, batches, payouts } of this kind of payout @param unit the field that holds an amount */
  constructor(c, unit, options) { Object.assign(this, { deposits: null, microLamports: 0, now: () => Date.now(), log: () => {}, enabled: false }, options, { c, unit }); this.hold = null; }
  get address() { return this.key.publicKey.toBase58(); }
  sum(items) { return items.reduce((a, x) => a + x[this.unit], 0); }

  /** Windows whose answers are all in, oldest first. */
  async *closed(filter) {
    for (const w of await this.store.windows.find({ ...filter, end: { $lte: this.now() - 5000 } }).sort({ _id: 1 }).toArray()) {
      if (await this.store.checkpoints.findOne({ window: w._id, $or: [{ closesAt: null }, { closesAt: { $gt: this.now() - 5000 } }] })) return; // still taking answers
      yield w;
    }
  }
  /** The inputs of one window. They no longer change once it is closed. */
  async rows(w) {
    const counts = await this.store.results.aggregate([{ $match: { window: w._id, rewarded: true } }, { $group: { _id: '$wallet', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(); const samples = new Map();
    for (const s of await this.store.samples.find({ window: w._id }).sort({ moment: 1 }).toArray()) { if (!samples.has(s.wallet)) samples.set(s.wallet, []); samples.get(s.wallet).push(s.balance); }
    return counts.map((c) => { const x = samples.get(c._id) ?? []; return { wallet: c._id, checkpoints: c.n, samples: x, ...weigh({ checkpoints: c.n, samples: x, min: w.min, max: w.max }) }; });
  }
  async saveShares(w, rows, shares) {
    const by = new Map(shares.map((s) => [s.wallet, s.lamports]));
    if (rows.length) await this.c.shares.bulkWrite(rows.map((r) => ({ updateOne: { filter: { _id: `${w._id}:${r.wallet}` }, update: { $setOnInsert: { window: w._id, wallet: r.wallet, checkpoints: r.checkpoints, samples: r.samples, lowest: String(r.lowest), counted: String(r.counted), weight: String(r.weight), [this.unit]: by.get(r.wallet) } }, upsert: true } })));
  }

  // ------------------------------------------------------------------ what is still owed
  /** wallet => amount earned and not yet put into a round. What a batch had to leave out is owed again. */
  async owed(wallet) {
    const only = wallet ? [{ $match: { wallet } }] : []; const by = [...only, { $group: { _id: '$wallet', n: { $sum: `$${this.unit}` } } }]; const inside = (k) => [{ $unwind: `$${k}` }, { $replaceRoot: { newRoot: `$${k}` } }, ...by];
    // read in this order, a payment that is made meanwhile can only make the result too small
    const left = await this.c.batches.aggregate(inside('left')).toArray(); const shares = await this.c.shares.aggregate(by).toArray(); const items = await this.c.rounds.aggregate(inside('items')).toArray();
    const m = new Map(shares.map((x) => [x._id, x.n])); for (const x of left) m.set(x._id, (m.get(x._id) ?? 0) + x.n); for (const x of items) m.set(x._id, (m.get(x._id) ?? 0) - x.n); return m;
  }
  /** Everything earned that has not provably left the treasury. */
  async owedTotal() {
    const sum = async (c, match) => (await c.aggregate([{ $match: match }, { $group: { _id: null, n: { $sum: `$${this.unit}` } } }]).toArray())[0]?.n ?? 0;
    const paid = await sum(this.c.batches, { status: 'paid' }); return (await sum(this.c.shares, {})) - paid;
  }

  // ------------------------------------------------------------------ rounds
  /**
   * Everybody in `items` is paid in this round, or the whole round waits. `seq` is the number of rounds
   * from before `items` was worked out. It is unique, so of two copies working from the same past only one can open a round.
   */
  async open(w, seq, items, extra = {}) {
    if (!items.length) { this.hold = null; return; } const total = this.sum(items); if (await this.held(total, items.length)) return;
    await once(this.c.rounds, { _id: w._id, seq, status: 'open', items, [this.unit]: total, at: this.now(), ...extra });
  }
  async held(total, people) { const why = await this.blocked(total, people); if (why && why !== this.hold) this.onHold(why, total); this.hold = why; return Boolean(why); }
  async #plan(r) {
    for (let i = 0, n = 0; i < r.items.length; i += this.perTx, n++) {
      const items = r.items.slice(i, i + this.perTx); const _id = `${r._id}:${n}`; await once(this.c.batches, { _id, round: r._id, n, items, [this.unit]: this.sum(items), status: 'planned', attempt: 0, old: [] });
      await this.c.payouts.bulkWrite(items.map((x) => ({ updateOne: { filter: { _id: `${r._id}:${x.wallet}` }, update: { $setOnInsert: { round: r._id, batch: _id, ...x, status: 'planned', at: r.at } }, upsert: true } })));
    }
  }
  async send() {
    const r = await this.c.rounds.findOne({ status: 'open' }, { sort: { _id: 1 } }); if (!r) return; await this.#plan(r);
    for (;;) {
      const left = await this.c.batches.find({ round: r._id, status: { $in: ['planned', 'signed'] } }).sort({ n: 1 }).toArray(); if (!left.length) { await this.c.rounds.updateOne({ _id: r._id }, { $set: { status: 'done', doneAt: this.now() } }); this.onDone(r); return; }
      const b = left[0];
      if (b.status === 'signed') { if (!(await this.#follow(b, r))) return; continue; }
      const open = left.filter((x) => x.status === 'planned'); if (await this.held(open.reduce((a, x) => a + x[this.unit], 0), open.reduce((a, x) => a + x.items.length, 0))) return;
      if (await this.trim(b, r)) continue; await this.#sign(b, r);
    }
  }
  /** Leaves out recipients that cannot be paid. @returns true when the batch changed */
  async trim() { return false; }
  async #sign(b, r) {
    const { blockhash, lastValidBlockHeight } = await this.sol.run((c) => c.getLatestBlockhash('confirmed'));
    const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: this.units(b.items.length) }), ...(this.microLamports ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.microLamports })] : []), ...await this.instructions(b, r)];
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: this.key.publicKey, recentBlockhash: blockhash, instructions }).compileToV0Message()); tx.sign([this.key]);
    const sim = await this.sol.run((c) => c.simulateTransaction(tx, { commitment: 'confirmed' })); if (sim.value.err) throw new Error(`payout not sent, the trial run failed: ${JSON.stringify(sim.value.err)}`);
    const signature = bs58.encode(tx.signatures[0]); // only one process can take this step, and nothing is sent before it is saved
    const took = await this.c.batches.updateOne({ _id: b._id, status: 'planned', attempt: b.attempt, [this.unit]: b[this.unit] }, { $set: { status: 'signed', raw: Buffer.from(tx.serialize()).toString('base64'), signature, blockhash, lastValidBlockHeight, signedAt: this.now() } }); if (took.modifiedCount) await this.#broadcast(await this.c.batches.findOne({ _id: b._id }));
  }
  #broadcast(b) { return this.sol.run((c) => c.sendRawTransaction(Buffer.from(b.raw, 'base64'), { skipPreflight: true, maxRetries: 0 })).catch(() => {}); }
  /** @returns true when the batch moved on */
  async #follow(b, r) {
    const f = await this.#fate(b);
    if (f === 'paid') {
      const tx = await this.sol.rpc('getTransaction', [b.signature, { encoding: 'json', maxSupportedTransactionVersion: 255, commitment: 'finalized' }]); if (!tx || tx.meta.err) throw new Error('payout transaction not readable yet');
      const seen = this.proof(b, r, tx); await this.c.payouts.bulkWrite(b.items.map((x, i) => ({ updateOne: { filter: { _id: `${b.round}:${x.wallet}` }, update: { $set: { status: 'paid', signature: b.signature, slot: tx.slot, paidAt: (tx.blockTime ?? Math.floor(this.now() / 1000)) * 1000, ...seen[i] } } } })));
      await this.c.batches.updateOne({ _id: b._id }, { $set: { status: 'paid', slot: tx.slot }, $unset: { raw: '' } }); return true;
    }
    if (f === 'pending') { await this.#broadcast(b); return false; }
    await this.c.batches.updateOne({ _id: b._id, status: 'signed', signature: b.signature }, { $set: { status: 'planned' }, $inc: { attempt: 1 }, $push: { old: { signature: b.signature, blockhash: b.blockhash, lastValidBlockHeight: b.lastValidBlockHeight, why: f } } }); this.log(`settlers: payout transaction ${b.signature} ${f === 'failed' ? 'failed on the chain' : 'ran out'}, nothing was paid by it`); return true;
  }
  /** 'paid' | 'failed' | 'gone' | 'pending'. Anything unclear is pending. */
  async #fate(b) {
    if (await this.deposits?.findOne({ signature: b.signature })) return 'paid'; const all = this.sol.conns ? [...this.sol.conns.values()] : null; const ask = all ? all.map((c) => (fn) => fn(c)) : [(fn) => this.sol.run(fn)]; let answered = 0; let gone = 0;
    for (const on of ask) {
      try {
        const look = async () => (await on((c) => c.getSignatureStatuses([b.signature], { searchTransactionHistory: true }))).value[0]; let s = await look();
        if (s?.confirmationStatus === 'finalized') return s.err ? 'failed' : 'paid'; if (s) return 'pending';
        const height = await on((c) => c.getBlockHeight('finalized')); if (height <= b.lastValidBlockHeight) { answered++; continue; } // it can still land
        const listed = await on((c) => c.getSignaturesForAddress(this.key.publicKey, { limit: 1000 }, 'finalized')); s = await look(); answered++; if (!s && !listed.some((x) => x.signature === b.signature)) gone++; else return 'pending';
      } catch { /* this endpoint does not count */ }
    }
    return answered >= Math.min(2, ask.length) && gone === answered ? 'gone' : 'pending';
  }
}
