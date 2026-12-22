// Spending rules for the wallet. It also holds money that is none of this service's business, so
// every transaction passes here first:
//   - a daily limit per chain on what is gone for good (fees),
//   - a ceiling on refundable account deposits that are out at the same time,
//   - a balance that is never touched.
// Block data and execution proofs stop at 80% of the daily limit, the rest is kept for exits,
// mints, light client updates and the validator set recording.
export class LimitError extends Error { constructor(m) { super(m); this.limit = true; } }
export const SHARE = 0.8;
const day = () => new Date().toISOString().slice(0, 10); // UTC

export class Spending {
  /** @param limits { dailySol, dailyEth, minSol, minEth, lockedSol } in SOL and ETH */
  constructor({ db, limits, balances, fresh = 10_000 }) { Object.assign(this, { db, balances, fresh }); this.l = { sol: Math.round(limits.dailySol * 1e9), eth: Math.round(limits.dailyEth * 1e9), minSol: Math.round(limits.minSol * 1e9), minEth: Math.round(limits.minEth * 1e9), locked: Math.round(limits.lockedSol * 1e9) }; this.seen = { sol: null, eth: null }; this.queue = Promise.resolve(); }
  /** Books a cost before the transaction is sent. sol in lamports, eth in gwei. Throws LimitError. */
  book(kind, cost, { deposit = 0, background = false } = {}) { const run = this.queue.then(() => this.#book(kind, Math.ceil(cost), deposit, background)); this.queue = run.catch(() => {}); return run; }
  async #book(kind, cost, deposit, background) {
    const name = kind === 'sol' ? 'SOL' : 'ETH'; const limit = Math.floor(this.l[kind] * (background ? SHARE : 1)); const min = kind === 'sol' ? this.l.minSol : this.l.minEth;
    let s = this.seen[kind]; if (!s || Date.now() - s.at > this.fresh) s = this.seen[kind] = { at: Date.now(), left: await this.balances[kind]() };
    if (s.left - cost - deposit < min) { this.seen[kind] = null; throw new LimitError(`not sent: the ${name} balance would fall below the untouched minimum of ${min / 1e9}`); }
    if (deposit && (await this.locked()) + deposit > this.l.locked) throw new LimitError(`not sent: more than ${this.l.locked / 1e9} SOL would be out as account deposits`);
    const _id = day(); await this.db.spending.updateOne({ _id }, { $setOnInsert: { sol: 0, eth: 0 } }, { upsert: true });
    const r = await this.db.spending.updateOne({ _id, [kind]: { $lte: limit - cost } }, { $inc: { [kind]: cost } }); if (!r.matchedCount) throw new LimitError(`not sent: today's ${name} limit of ${limit / 1e9}${background ? ' for block data and proofs' : ''} is reached`);
    s.left -= cost + deposit;
  }
  /** Corrects an Ethereum booking once the real cost is known. */
  settle(kind, booked, real) { return this.db.spending.updateOne({ _id: day() }, { $inc: { [kind]: Math.ceil(real) - Math.ceil(booked) } }); }
  async locked() { const r = await this.db.accounts.find().project({ lamports: 1 }).toArray(); return r.reduce((a, b) => a + b.lamports, 0); }
  opened(id, kind, lamports) { return this.db.accounts.insertOne({ _id: id, kind, lamports, at: new Date() }); }
  holds(id, lamports) { return this.db.accounts.updateOne({ _id: id }, { $set: { lamports } }); }
  closed(id) { return this.db.accounts.deleteOne({ _id: id }); }
  leftovers() { return this.db.accounts.find({ kind: { $ne: 'committee' } }).toArray(); }
  async status() { const d = (await this.db.spending.findOne({ _id: day() })) ?? { sol: 0, eth: 0 }; return { today: { sol: d.sol / 1e9, eth: d.eth / 1e9 }, dailyLimit: { sol: this.l.sol / 1e9, eth: this.l.eth / 1e9 }, untouchedMinimum: { sol: this.l.minSol / 1e9, eth: this.l.minEth / 1e9 }, refundableDepositsSol: (await this.locked()) / 1e9 }; }
}
/** For tools that run once under a person's eyes: only the minimum balance applies. */
export class NoLimits { book() {} settle() {} opened() {} holds() {} closed() {} async leftovers() { return []; } }
