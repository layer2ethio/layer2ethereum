// Reads settlers' token balances at moments nobody can know beforehand.
import crypto from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { sampleMoments, windowOf } from './windows.js';
import { once } from './store.js';

const random = () => crypto.randomInt(0, 2 ** 40) / 2 ** 40; const LATE = 600_000;
export class Balances {
  /** @param sol { run(fn) } see net.js @param token () => token address or '' */
  constructor({ store, sol, token, now = () => Date.now(), log = () => {} }) { Object.assign(this, { store, sol, token, now, log }); this.mints = new Map(); }
  async mint() {
    const ca = this.token(); if (!ca) return null; if (this.mints.has(ca)) return this.mints.get(ca); const a = await this.sol.run((c) => c.getAccountInfo(new PublicKey(ca), 'confirmed')); if (!a) throw new Error('the token is not on the chain yet');
    if (![TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some((p) => p.equals(a.owner)) || a.data.length < 82) throw new Error('the token address is not a token'); const m = { ca, program: a.owner, decimals: a.data[44] }; this.mints.set(ca, m); return m;
  }
  /** Balance of each wallet's own token account, all wallets close together. Missing accounts are zero. */
  async read(wallets) {
    const m = await this.mint(); const mint = new PublicKey(m.ca); const out = new Map();
    for (let i = 0; i < wallets.length; i += 100) {
      const part = wallets.slice(i, i + 100); const a = await this.sol.run((c) => c.getMultipleAccountsInfo(part.map((w) => getAssociatedTokenAddressSync(mint, new PublicKey(w), true, m.program)), 'confirmed'));
      part.forEach((w, k) => { const d = a[k]?.data; const ok = d && a[k].owner.equals(m.program) && d.length >= 165 && mint.equals(new PublicKey(d.subarray(0, 32))) && new PublicKey(d.subarray(32, 64)).toBase58() === w; out.set(w, ok ? Buffer.from(d).readBigUInt64LE(64) : 0n); });
    }
    return out;
  }
  /** The window's moments, drawn when it starts and kept, so a restart cannot draw better ones. */
  async window(t = this.now()) { const w = windowOf(t); await once(this.store.windows, { _id: w.id, start: w.start, end: w.end, status: 'open', moments: sampleMoments(w, random), done: [] }); return this.store.windows.findOne({ _id: w.id }); }
  async tick() {
    if (!this.token()) return; const t = this.now(); const w = await this.window(t); const i = w.moments.findIndex((m, k) => m <= t && t - m < LATE && !w.done.includes(k)); if (i < 0) return;
    const wallets = await this.store.results.distinct('wallet', { window: w._id, rewarded: true }); // once somebody counted, they are read until the window ends
    if (wallets.length) { const b = await this.read(wallets); if (this.now() >= w.end) return; await this.store.samples.bulkWrite(wallets.map((x) => ({ updateOne: { filter: { _id: `${w._id}:${i}:${x}` }, update: { $setOnInsert: { window: w._id, wallet: x, moment: i, at: t, balance: String(b.get(x)) } }, upsert: true } }))); }
    await this.store.windows.updateOne({ _id: w._id }, { $addToSet: { done: i } });
  }
}
