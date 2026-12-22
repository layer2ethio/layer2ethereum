// Pays settlers in SOL, through the bridge. A payout is a deposit from the treasury wallet into the
// vault, naming the settler's Ethereum address, so it arrives there as wrapped SOL. How a round is
// paid exactly once: rounds.js.
import { PublicKey } from '@solana/web3.js';
import { readState } from '../solana/program.js';
import { parseEvents } from '../relayer/deposits.js';
import { split } from './windows.js';
import { Rounds } from './rounds.js';

/** 23 deposits fit in a transaction, but the bridge reads deposits from logs, and Solana cuts logs at 10,000 bytes, which is 20. */
export const PER_TX = 18;
export const RESERVE = 20_000_000; export const SMALLEST = 2_000_000; export const PROGRAM_MINIMUM = 1_000_000; export const KEEP = 2_000_000; // lamports

export class Payouts extends Rounds {
  /**
   * @param deposits the bridge's own deposit collection @param ready () => the bridge can lock and deliver right now
   * @param limits { min, max } in the token's smallest unit, async, and { maxPayout } in lamports
   */
  constructor(o) { const s = o.store; super({ shares: s.shares, rounds: s.rounds, batches: s.batches, payouts: s.payouts }, 'lamports', { program: () => null, ready: () => false, ...o }); this.perTx = PER_TX; }
  units(n) { return 20_000 * n + 10_000; }
  async tick() { await this.closeWindows(); if (!this.enabled) return; await this.openRound(); await this.send(); }

  async closeWindows() { for await (const w of this.closed({ status: { $in: ['open', 'allocating'] } })) await this.#allocate(w); }
  async #allocate(w) {
    if (w.status === 'open') {
      const some = await this.store.results.findOne({ window: w._id, rewarded: true }); if (!some || !this.enabled) { await this.store.windows.updateOne({ _id: w._id, status: 'open' }, { $set: { status: 'closed' } }); return; }
      const { min, max } = await this.limits.tokens(); const owed = await this.owedTotal(); const treasury = await this.#balance(); const pool = Math.max(0, Math.min(treasury - RESERVE - owed, this.limits.maxPayout)); // owed is read first: a payment in between can only make the pool smaller
      await this.store.windows.updateOne({ _id: w._id, status: 'open' }, { $set: { status: 'allocating', pool, treasury, owedBefore: owed, min: String(min), max: String(max) } }); w = await this.store.windows.findOne({ _id: w._id }); if (w.status !== 'allocating') return;
    }
    const rows = await this.rows(w); const { total, shares } = split(w.pool, rows); await this.saveShares(w, rows, shares);
    await this.store.windows.updateOne({ _id: w._id }, { $set: { status: 'allocated', totalWeight: String(total), settlers: rows.length } }); this.log(`settlers: window ${w._id} closed, ${rows.length} settlers share ${w.pool / 1e9} SOL`);
  }
  #balance() { return this.sol.run((c) => c.getBalance(this.key.publicKey, 'finalized')); }
  /** Why nothing can be paid now, or null. Checked against the chain, for the whole amount at once. */
  async blocked(total) {
    const p = this.program(); if (!p || !this.ready()) return 'the bridge is not open'; const a = await this.sol.run((c) => c.getAccountInfo(p.state, 'confirmed')); if (!a) return 'the bridge is not open';
    const s = readState(a.data); if (s.paused) return 'exits are paused'; if (s.deposited - s.released + BigInt(total) > s.cap) return 'the deposit limit has no room'; if ((await this.#balance()) < total + KEEP) return 'the treasury is short'; return null;
  }
  onHold(why, total) { this.log(`settlers: ${total / 1e9} SOL stays owed, ${why}`); }
  onDone(r) { this.log(`settlers: round ${r._id} paid, ${r.items.length} deposits, ${r.lamports / 1e9} SOL`); }

  async openRound() {
    const seq = await this.c.rounds.countDocuments(); if (await this.c.rounds.findOne({ status: 'open' })) return; const w = await this.store.windows.findOne({ status: 'allocated' }, { sort: { _id: -1 } }); if (!w || (await this.c.rounds.findOne({ _id: w._id }))) { this.hold = null; return; }
    const items = []; const floor = Math.max(SMALLEST, PROGRAM_MINIMUM);
    for (const [wallet, lamports] of [...(await this.owed())].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (lamports < floor) continue; const s = await this.store.sessions.findOne({ wallet, eth: { $ne: '' }, at: { $lt: w.end } }, { sort: { at: -1 } }); if (s) items.push({ wallet, eth: s.eth, lamports });
    }
    await this.open(w, seq, items);
  }
  instructions(b) { return b.items.map((x) => this.program().deposit(this.key.publicKey, x.lamports, x.eth)); }
  /** Ties every payout to its deposit number, read from the program's own events. */
  proof(b, _r, tx) {
    const seen = parseEvents(tx.meta.logMessages, this.program().id.toBase58()).filter((e) => e.type === 'deposit').map(({ fields: [i, amount, to, from] }) => ({ index: Number(i.readBigUInt64LE()), lamports: Number(amount.readBigUInt64LE()), to: '0x' + to.toString('hex'), from: new PublicKey(from).toBase58() }));
    if (seen.length !== b.items.length || seen.some((d, i) => d.lamports !== b.items[i].lamports || d.to !== b.items[i].eth.toLowerCase() || d.from !== this.address)) throw new Error(`payout ${b.signature} does not show the expected deposits`);
    return seen.map((d) => ({ index: d.index }));
  }
}
