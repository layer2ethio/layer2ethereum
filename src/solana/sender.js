// Sends transactions to Solana and waits for the result, over whichever endpoint answers.
import { ComputeBudgetProgram, Keypair, SystemInstruction, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { BUF_HEAD, ERRORS } from './program.js';
import { NoLimits } from '../spend.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class SolanaSender {
  /** @param spending see spend.js; every transaction is booked there before it is sent */
  constructor({ sol, payer, program, microLamports = 0, spending = new NoLimits() }) { Object.assign(this, { sol, payer, program, microLamports, spending }); this.rents = new Map(); this.watched = new Map(); this.hash = { at: 0 }; this.seen = 0; }
  /** The wallet may only be used for the bridge: its own program, and accounts owned by it. */
  allowed(ix) {
    if (ix.programId.equals(this.program.id) || ix.programId.equals(ComputeBudgetProgram.programId)) return true;
    if (!ix.programId.equals(SystemProgram.programId)) return false; try { return SystemInstruction.decodeCreateAccount(ix).programId.equals(this.program.id); } catch { return false; }
  }
  /** @param rent lamports this transaction puts into accounts @param trial false skips the trial run, for plain uploads @param background may only use the block data share of the daily limit */
  async send(ixs, { signers = [], cu = 200_000, rent = 0, background = false, trial = true } = {}) {
    const own = [ixs].flat(); if (!own.every((ix) => this.allowed(ix))) throw new Error('refused: not one of the bridge\'s own instructions');
    const all = [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...(this.microLamports ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.microLamports })] : []), ...own];
    // An endpoint is many machines: the one asked to simulate may not know the newest blockhash yet.
    // Nothing has been sent at this point, so asking again, then with a new blockhash, is safe.
    let tx; let lastValidBlockHeight;
    for (let tries = 0; ; tries++) {
      if (tries % 4 === 0) {
        const b = await this.#blockhash(tries > 0); lastValidBlockHeight = b.lastValidBlockHeight;
        tx = new VersionedTransaction(new TransactionMessage({ payerKey: this.payer.publicKey, recentBlockhash: b.blockhash, instructions: all }).compileToV0Message()); tx.sign([this.payer, ...signers]);
      }
      if (!trial) break;
      // judged only by an endpoint that has seen our own last transaction, never on older state
      const sim = await this.sol.run((c) => c.simulateTransaction(tx, { commitment: 'confirmed', ...(this.seen ? { minContextSlot: this.seen } : {}) }).catch((e) => { if (/minimum context slot/i.test(e.message)) return null; throw e; }));
      if (!sim) { if (tries >= 40) throw new Error('no endpoint has caught up with our last transaction'); await sleep(400); continue; } if (!sim.value.err) break;
      if (sim.value.err !== 'BlockhashNotFound' || tries >= 15) throw this.#error(sim.value.err, sim.value.logs); await sleep(500);
    }
    await this.spending.book('sol', 5000 * (1 + signers.length) + Math.ceil((cu * this.microLamports) / 1e6), { deposit: rent, background });
    const raw = tx.serialize(); const push = () => (this.sol.broadcast ? this.sol.broadcast(raw) : this.sol.run((c) => c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }))); const signature = bs58.encode(tx.signatures[0]); let refused = await push().then(() => null, (e) => e);
    return new Promise((ok, fail) => { this.watched.set(signature, { ok, fail, push: () => push().then(() => { refused = null; }, (e) => { refused = e; }), why: () => refused, until: lastValidBlockHeight, pushed: Date.now() }); this.#watch(); });
  }
  /** One blockhash serves all transactions built within two seconds. */
  async #blockhash(fresh) {
    if (fresh || Date.now() - this.hash.at > 2000) { const h = { at: Date.now() }; h.value = this.sol.run((c) => c.getLatestBlockhash('confirmed')); h.value.catch(() => { if (this.hash === h) this.hash = { at: 0 }; }); this.hash = h; } return this.hash.value;
  }
  /** Asks for the state of all waiting transactions together, once a second, and repeats those not seen yet. */
  async #watch() {
    if (this.watching) return; this.watching = true; let failures = 0;
    while (this.watched.size) {
      try {
        const ids = [...this.watched.keys()].slice(0, 256); const height = await this.sol.run((c) => c.getBlockHeight('confirmed')); const states = (await this.sol.run((c) => c.getSignatureStatuses(ids))).value; failures = 0;
        ids.forEach((id, i) => {
          const w = this.watched.get(id); const v = states[i]; const end = (f) => { this.watched.delete(id); f(); };
          if (v?.err) end(() => w.fail(this.#error(v.err))); else if (v && ['confirmed', 'finalized'].includes(v.confirmationStatus)) { this.seen = Math.max(this.seen, v.slot); end(() => w.ok({ signature: id, slot: v.slot })); }
          else if (height > w.until) end(() => w.fail(new Error(`transaction expired${w.why() ? `, last refusal: ${String(w.why().message).slice(0, 120)}` : ''}`)));
          else if (Date.now() - w.pushed > 2500) { w.pushed = Date.now(); w.push(); }
        });
      } catch (e) { if (++failures > 5) { for (const w of this.watched.values()) w.fail(e); this.watched.clear(); } }
      if (this.watched.size) await sleep(1000);
    }
    this.watching = false;
  }
  #error(err, logs) {
    const n = err?.InstructionError?.[1]?.Custom; const e = new Error(n !== undefined ? `program error ${ERRORS[n] ?? n}` : `solana ${JSON.stringify(err)}`); e.code = n; e.logs = logs; return e;
  }
  async rent(space) { if (!this.rents.has(space)) this.rents.set(space, await this.sol.run((c) => c.getMinimumBalanceForRentExemption(space))); return this.rents.get(space); }
  /** A fresh account owned by the program. Its deposit is noted until the account is closed. */
  async account(space, { kind, background = false }) {
    const k = Keypair.generate(); const id = k.publicKey.toBase58(); const lamports = await this.rent(space);
    const ix = SystemProgram.createAccount({ fromPubkey: this.payer.publicKey, newAccountPubkey: k.publicKey, lamports, space, programId: this.program.id });
    await this.spending.opened(id, kind, 0); // noted first with no amount, so a crash cannot lose track of it
    try { await this.send(ix, { signers: [k], cu: 5_000, rent: lamports, background }); } catch (e) { if (e.limit || e.code !== undefined) await this.spending.closed(id); throw e; }
    await this.spending.holds(id, lamports); return k.publicKey;
  }
  /** Uploads bytes into a fresh buffer account, several transactions at a time. */
  async buffer(bytes, { background = false } = {}) {
    const b = await this.account(BUF_HEAD + bytes.length, { kind: 'buffer', background }); const parts = []; for (let o = 0; o < bytes.length; o += 900) parts.push(this.program.writeBuffer(b, this.payer.publicKey, o, bytes.subarray(o, o + 900)));
    try { await this.all(parts.map((ix) => () => this.send(ix, { cu: 20_000, background, trial: false }))); } catch (e) { await this.close(b); throw e; } return b;
  }
  async all(tasks, width = 6) { let i = 0; await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, async () => { while (i < tasks.length) { const t = tasks[i++]; for (let n = 0; ; n++) { try { await t(); break; } catch (e) { if (!/expired/.test(e.message) || n >= 4) throw e; } } } })); }
  /** Closes an account and takes its deposit back. Whatever fails here is retried by sweep(). */
  async close(key, kind = 'buffer') {
    const me = this.payer.publicKey; const ix = { buffer: () => this.program.closeBuffer(key, me), zk: () => this.program.zkClose(key, me), data: () => this.program.dataClose(key, me), committee: () => this.program.closeCommittee(key, me) }[kind]();
    try { await this.send(ix, { cu: 20_000 }); await this.spending.closed(key.toBase58()); return true; } catch { return false; }
  }
  /** Takes back deposits that a crash or a failed close left behind. */
  async sweep(olderThanMs = 0) {
    const { PublicKey } = await import('@solana/web3.js');
    for (const a of await this.spending.leftovers()) { if (Date.now() - a.at < olderThanMs) continue; const k = new PublicKey(a._id); const x = await this.sol.run((c) => c.getAccountInfo(k, 'confirmed')); if (!x) { await this.spending.closed(a._id); continue; } await this.#fresh(k, a.kind, x); }
  }
  /** An account that was created but never initialised has no writer yet; give it one, then close it. */
  async #fresh(k, kind, x) { if (x.data[0] === 0) { const me = this.payer.publicKey; await this.send(this.program.writeBuffer(k, me, 0, Buffer.alloc(1)), { cu: 20_000 }).catch(() => {}); kind = 'buffer'; } await this.close(k, kind); }
}
