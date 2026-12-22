// Moves the token's fees on: claims what waits on Raydium into the fee program, then has the program split it.
// Anyone could do this, the service just does it every few minutes. It cannot choose where the money goes.
import { PublicKey } from '@solana/web3.js';
import { FeeProgram, LOCK, RESERVE, TOKEN, WSOL, lockAddress, poolAddress, readConfig, readPool, tokenAccount } from './program.js';

const amountOf = (a) => (a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : 0n);
const max0 = (n) => (n > 0n ? n : 0n);
export class Fees {
  /** @param run (fn) => fn(connection) @param send (instructions, { cu }) => sends one transaction @param poolConfig Raydium's config the token moves to */
  constructor({ id, poolConfig, payer, run, send, log = console.log, worth = 20_000_000n, lockEvery = 30 * 60_000, now = Date.now }) {
    Object.assign(this, { program: new FeeProgram(id), poolConfig: new PublicKey(poolConfig), payer, run, send, log, worth, lockEvery, now }); this.nfts = []; this.lastLock = 0;
  }
  async config() { const a = await this.run((c) => c.getAccountInfo(this.program.config)); return a && a.owner.equals(this.program.id) ? readConfig(a.data) : null; }
  /** The fee keys of this pool. Others can send the program any tokens they like, so the accounts are looked up together and a found key is remembered. */
  async #keys(pool) {
    if (this.nfts.length) return this.nfts; const l = await this.run((c) => c.getTokenAccountsByOwner(this.program.owner, { programId: TOKEN }));
    const nfts = l.value.filter(({ account: { data } }) => data.readBigUInt64LE(64) === 1n).map(({ account: { data } }) => new PublicKey(data.subarray(0, 32)));
    for (let i = 0; i < nfts.length; i += 100) { const part = nfts.slice(i, i + 100); const a = await this.run((c) => c.getMultipleAccountsInfo(part.map(lockAddress))); part.forEach((n, j) => { if (a[j]?.owner.equals(LOCK) && a[j].data.indexOf(pool.id.toBuffer()) >= 0) this.nfts.push(n); }); }
    return this.nfts;
  }
  /** What waits where, in lamports. */
  async waiting(mint) {
    const cfg = await this.config(); const booked = cfg?.booked ?? 0n;
    const p = this.program; const poolId = poolAddress(mint, this.poolConfig);
    const [infos, owner] = await Promise.all([this.run((c) => c.getMultipleAccountsInfo([poolId, p.wsol, tokenAccount(p.owner, mint), p.curveVault])), this.run((c) => c.getBalance(p.owner))]);
    const pool = infos[0] ? readPool(poolId, infos[0].data) : null; const solIsA = pool?.mintA.equals(WSOL);
    return { curve: amountOf(infos[3]), pool, creatorFee: pool ? (solIsA ? pool.creatorFeesA : pool.creatorFeesB) : 0n, held: booked, fresh: amountOf(infos[1]) + max0(BigInt(owner) - BigInt(RESERVE) - booked), tokens: amountOf(infos[2]) };
  }
  /** Without a token yet: only splits what is in the program already. */
  async split() {
    const cfg = await this.config(); if (!cfg) return []; const p = this.program; const have = await this.run((c) => c.getBalance(p.owner)); const fresh = BigInt(have) - BigInt(RESERVE) - cfg.booked; if (fresh < 10_000_000n) return [];
    const r = await this.send([p.split(cfg)], { cu: 60_000 }); this.log(`fees: split ${Number(fresh) / 1e9} SOL`); return [r?.signature ?? r];
  }
  /** @returns signatures */
  async tick(mint, { all = false } = {}) {
    const cfg = await this.config(); if (!cfg) return []; const p = this.program; const w = await this.waiting(mint); const done = []; const worth = all ? 1n : this.worth;
    const step = async (what, ixs, cu) => { try { const r = await this.send(ixs, { cu }); done.push(r?.signature ?? r); this.log(`fees: ${what}`); return true; } catch (e) { this.log(`fees: ${what} did not go through: ${e.message}`); return false; } };
    const wsol = p.makeTokenAccount(this.payer, p.owner, WSOL); if (w.curve >= worth) await step(`claimed ${Number(w.curve) / 1e9} SOL from the launch curve`, [wsol, p.claimCurve()], 120_000);
    if (w.pool) {
      const own = [wsol, p.makeTokenAccount(this.payer, p.owner, mint)];
      if (w.creatorFee >= worth) await step(`claimed ${Number(w.creatorFee) / 1e9} SOL from the pool`, [...own, p.claimPool(w.pool)], 200_000);
      if (all || this.now() - this.lastLock >= this.lockEvery) { this.lastLock = this.now(); for (const nft of await this.#keys(w.pool).catch((e) => { this.log(`fees: fee key not readable: ${e.message}`); return []; })) await step('claimed the fees of the locked liquidity', [...own, p.claimLock(w.pool, nft)], 300_000); }
    }
    const left = await this.waiting(mint);
    if (left.fresh >= (worth > 10_000_000n ? worth : 10_000_000n)) await step(`split ${Number(left.fresh) / 1e9} SOL`, [p.split(cfg)], 60_000);
    if (left.tokens > 0n) await step('sent the settlers their tokens', [p.makeTokenAccount(this.payer, cfg.settlers, mint), p.splitToken(cfg, mint)], 80_000);
    return done;
  }
}
