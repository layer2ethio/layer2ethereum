// Pays settlers in L2E as well. These are plain token transfers on Solana, from the treasury wallet to
// the settler's own wallet. The bridge carries SOL only and has no part in this. Same windows, counts
// and weights as the SOL payouts, but a switch, a pool and records of its own. How a round is paid
// exactly once: rounds.js.
import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { split } from './windows.js';
import { Rounds, feeOf } from './rounds.js';
import { KEEP, RESERVE } from './payouts.js';
import { once } from './store.js';

/** 19 transfers to 19 different accounts are the most that fit into 1232 bytes. */
export const TOKENS_PER_TX = 19;
const sol = (lamports) => String(Math.ceil(lamports / 1e5) / 1e4);
export const text = (amount, decimals) => { const b = BigInt(amount); const f = String(b % 10n ** BigInt(decimals)).padStart(decimals, '0').replace(/0+$/, ''); return `${b / 10n ** BigInt(decimals)}${f && decimals ? '.' + f : ''}`; };

export class TokenPayouts extends Rounds {
  /**
   * @param token () => token address or '' @param weights async () => { min, max } in the token's smallest unit
   * @param perWindow, smallest whole tokens @param exclude () => wallets that never earn
   * @param solOwed async () => lamports the treasury owes for SOL payouts; fees never eat into them
   */
  constructor(o) { const s = o.store; super({ shares: s.l2e_shares, rounds: s.l2e_rounds, batches: s.l2e_batches, payouts: s.l2e_payouts }, 'amount', { exclude: () => [], solOwed: async () => 0, ...o }); this.windows = s.l2e_windows; this.perTx = TOKENS_PER_TX; this.told = null; this.free = 0n; }
  units(n) { return 8_000 * n + 5_000; }
  account(owner, mint) { return getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, TOKEN_PROGRAM_ID); }

  /** The configured token, read from the chain. Anything but a plain SPL token is refused. */
  async mint() {
    const ca = this.token(); if (!ca) return null; if (this.known?.ca === ca) return this.known; const a = await this.sol.run((c) => c.getAccountInfo(new PublicKey(ca), 'confirmed')); if (!a) throw new Error('the token is not on the chain yet');
    if (!a.owner.equals(TOKEN_PROGRAM_ID) || a.data.length !== 82 || a.data[45] !== 1) throw new Error('TOKEN_CA is not a mint of the SPL Token program, no L2E is paid'); this.known = { ca, decimals: a.data[44] }; return this.known;
  }
  /** Balances of these wallets' own token accounts. null when there is none that can receive. */
  async #read(owners, mint, commitment = 'confirmed', minContextSlot) {
    const out = new Map(); for (let i = 0; i < owners.length; i += 100) {
      const part = owners.slice(i, i + 100); const a = await this.sol.run((c) => c.getMultipleAccountsInfo(part.map((w) => this.account(w, mint)), { commitment, ...(minContextSlot ? { minContextSlot } : {}) }));
      part.forEach((w, k) => { const d = a[k] && Buffer.from(a[k].data); const ok = d && a[k].owner.equals(TOKEN_PROGRAM_ID) && d.length === 165 && new PublicKey(d.subarray(0, 32)).toBase58() === mint && new PublicKey(d.subarray(32, 64)).toBase58() === w && d[108] === 1; out.set(w, ok ? d.readBigUInt64LE(64) : null); });
    } return out;
  }
  /** The treasury's tokens, never from an endpoint that is behind our last payment. */
  async holds(m) { const last = await this.c.batches.findOne({ status: 'paid' }, { sort: { slot: -1 } }); return (await this.#read([this.address], m.ca, 'finalized', last?.slot)).get(this.address) ?? 0n; }

  async tick() {
    await this.closeWindows(); if (!this.token() || (!this.enabled && this.told === this.token())) return; const m = await this.mint(); const owed = BigInt(await this.owedTotal()); const have = await this.holds(m); this.free = have > owed ? have - owed : 0n;
    if (this.told !== m.ca) { this.told = m.ca; this.log(`settlers: the treasury ${this.address} holds ${text(have, m.decimals)} L2E, ${text(owed, m.decimals)} of it owed`); }
    if (!this.enabled) return; await this.openRound(m); await this.send();
  }

  // ------------------------------------------------------------------ who earned what
  async closeWindows() {
    await once(this.store.state, { _id: 'l2e:since', at: this.now() }); const since = (await this.store.state.findOne({ _id: 'l2e:since' })).at; const done = await this.windows.distinct('_id', { status: { $ne: 'allocating' } });
    for await (const w of this.closed({ _id: { $nin: done } })) await this.#allocate(w, w.end > since); // windows from before this existed never earn
  }
  async #allocate(w, counts) {
    let x = await this.windows.findOne({ _id: w._id });
    if (!x) {
      const m = counts && this.enabled ? await this.mint() : null; const { min, max } = m ? (w.min ? w : await this.weights()) : {}; const some = m && (await this.#rows({ _id: w._id, min, max })).rows.some((r) => r.weight > 0n);
      if (!some) { await once(this.windows, { _id: w._id, status: 'closed' }); return; } // off, no token, or nobody qualifies: nothing moves
      const owed = await this.owedTotal(); const treasury = await this.holds(m); const free = treasury - BigInt(owed); const most = BigInt(Math.floor(this.perWindow * 1000)) * 10n ** BigInt(m.decimals) / 1000n; const pool = free <= 0n ? 0n : free < most ? free : most;
      await once(this.windows, { _id: w._id, status: 'allocating', start: w.start, end: w.end, mint: m.ca, decimals: m.decimals, pool: Number(pool), treasury: String(treasury), owedBefore: owed, min: String(min), max: String(max), exclude: this.exclude().filter(Boolean) }); x = await this.windows.findOne({ _id: w._id }); if (x.status !== 'allocating') return;
    }
    const { rows } = await this.#rows(x); const { total, shares } = split(x.pool, rows); await this.saveShares(x, rows, shares);
    const did = await this.windows.updateOne({ _id: x._id, status: 'allocating' }, { $set: { status: 'allocated', totalWeight: String(total), settlers: rows.length } }); if (did.modifiedCount) this.log(`settlers: window ${x._id} closed, ${rows.length} settlers share ${text(x.pool, x.decimals)} L2E`);
  }
  async #rows(w) { const out = new Set(w.exclude ?? this.exclude()); return { rows: (await this.rows(w)).filter((r) => !out.has(r.wallet)) }; }

  // ------------------------------------------------------------------ rounds
  async openRound(m) {
    const seq = await this.c.rounds.countDocuments(); if (await this.c.rounds.findOne({ status: 'open' })) return; const w = await this.windows.findOne({ status: 'allocated' }, { sort: { _id: -1 } }); if (!w || (await this.c.rounds.findOne({ _id: w._id }))) { this.hold = null; return; }
    if (w.mint !== m.ca) throw new Error('TOKEN_CA changed after L2E was earned, nothing is paid'); const least = this.smallest * 10 ** m.decimals; const due = [...(await this.owed())].filter(([, n]) => n > 0 && n >= least).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const can = await this.#read(due.map(([x]) => x), m.ca); await this.open(w, seq, due.filter(([x]) => can.get(x) !== null).map(([wallet, amount]) => ({ wallet, amount })), { mint: m.ca, decimals: m.decimals });
  }
  /** Why nothing can be paid now, or null. */
  async blocked(total, people) {
    const m = await this.mint(); if (!m) return 'the token is not set'; if ((await this.holds(m)) < BigInt(total)) return 'the treasury has too few tokens'; const have = await this.sol.run((c) => c.getBalance(this.key.publicKey, 'confirmed')); const owed = await this.solOwed();
    const need = owed + KEEP + Math.ceil(people / TOKENS_PER_TX + 1) * feeOf(this.units(TOKENS_PER_TX), this.microLamports); this.short = Math.max(need, owed + RESERVE) - have; return have < need ? 'the treasury needs SOL for fees' : null;
  }
  onHold(why, total) { this.log(why.includes('SOL') ? `settlers: L2E payouts wait for fees. Send ${sol(this.short)} SOL to ${this.address}` : `settlers: ${text(total, this.known?.decimals ?? 0)} L2E stays owed, ${why}`); }
  onDone(r) { this.log(`settlers: L2E round ${r._id} done`); }

  /** Somebody may have closed their token account since the round was opened. Their share is carried over, the others are paid. */
  async trim(b, r) {
    const can = await this.#read(b.items.map((x) => x.wallet), r.mint); const left = b.items.filter((x) => can.get(x.wallet) === null); if (!left.length) return false; const items = b.items.filter((x) => can.get(x.wallet) !== null);
    await this.c.batches.updateOne({ _id: b._id, status: 'planned', attempt: b.attempt, amount: b.amount }, { $set: { items, amount: this.sum(items), ...(items.length ? {} : { status: 'empty' }) }, $push: { left: { $each: left } } }); return true;
  }
  async instructions(b, r) {
    const m = await this.mint(); if (m.ca !== r.mint || m.decimals !== r.decimals) throw new Error('TOKEN_CA changed during a payout, nothing is paid'); const mint = new PublicKey(m.ca); const from = this.account(this.address, m.ca);
    return b.items.map((x) => createTransferCheckedInstruction(from, mint, this.account(x.wallet, m.ca), this.key.publicKey, BigInt(x.amount), m.decimals, [], TOKEN_PROGRAM_ID));
  }
  /** The transaction itself must show every recipient's balance going up by the exact amount. */
  proof(b, r, tx) {
    const at = (l, w) => BigInt((l ?? []).find((x) => x.mint === r.mint && x.owner === w)?.uiTokenAmount.amount ?? 0); const { preTokenBalances: pre, postTokenBalances: post } = tx.meta;
    if (b.items.some((x) => at(post, x.wallet) - at(pre, x.wallet) !== BigInt(x.amount))) throw new Error(`payout ${b.signature} does not show the expected transfers`); return b.items.map(() => ({}));
  }
}
