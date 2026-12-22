// The token's fees inside the service: moves them on every few minutes and tells the site what the program holds.
import { PublicKey } from '@solana/web3.js';
import { SolanaSender } from '../solana/sender.js';
import { memo } from '../memo.js';
import { Fees } from './crank.js';

const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const POOL_CONFIG = '2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB'; // Raydium's settings for the pool after the launch curve
/** Sends for the fee program only: claim and split, which anyone may send, and token accounts to receive into. */
export class FeeSender extends SolanaSender {
  constructor(o, id) { super(o); this.fees = new PublicKey(id); }
  allowed(ix) { return (ix.programId.equals(this.fees) && (ix.data[0] === 1 || ix.data[0] === 2 || ix.data[0] === 3)) || (ix.programId.toBase58() === ATA && ix.data.length === 1 && ix.data[0] === 1) || super.allowed(ix); }
}
export function createFees({ cfg, sol, sender, log }) {
  const crank = new Fees({ id: cfg.feesProgram, poolConfig: POOL_CONFIG, payer: sender?.payer.publicKey, run: (f) => sol.run(f), send: (ixs, o) => sender.send(ixs, o), log });
  const view = memo(async () => { const c = await crank.config(); return c && { program: cfg.feesProgram, vault: crank.program.owner.toBase58(), held: String(c.booked), earned: String(c.earned), pulled: String(c.pulled), paidToSettlers: String(c.settlersGot) }; }, { fresh: 15_000, keep: 600_000, wait: 2500, otherwise: null });
  return { crank, program: crank.program, tick: () => (cfg.tokenCa ? crank.tick(new PublicKey(cfg.tokenCa)) : crank.split()), view: async () => (cfg.tokenCa ? view() : null) };
}
