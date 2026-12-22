// Settlers: browser tabs that check every finalized Ethereum checkpoint. See docs/SETTLERS.md.
import { PublicKey } from '@solana/web3.js';
import { openStore, treasuryKey } from './store.js';
import { Checkpoints } from './checkpoints.js';
import { Balances } from './balances.js';
import { Payouts } from './payouts.js';
import { TokenPayouts } from './tokens.js';
import { createRouter, createView } from './routes.js';
import { windowOf } from './windows.js';

/** Sites a settler may sign for: the public one with and without www, and the host's own domain. */
export function originsOf(cfg, env = process.env) { const o = new Set(); try { const u = new URL(cfg.site.SITE_URL); o.add(u.origin); u.hostname = u.hostname.startsWith('www.') ? u.hostname.slice(4) : /^[\d.]+$|^localhost$/.test(u.hostname) ? u.hostname : 'www.' + u.hostname; o.add(u.origin); } catch { /* no public address set */ } if (env.RAILWAY_PUBLIC_DOMAIN) o.add('https://' + env.RAILWAY_PUBLIC_DOMAIN); return [...o]; }
const units = (whole, decimals) => BigInt(Math.floor(whole)) * 10n ** BigInt(decimals);

export async function createSettlers({ app, log, now = () => Date.now() }) {
  const { cfg, db, sol, beacon } = app; const store = await openStore(db.db); const key = await treasuryKey(store); const token = () => cfg.tokenCa || ''; const program = () => app.program;
  const checkpoints = new Checkpoints({ store, beacon, token, origins: originsOf(cfg), bridge: () => cfg.bridge, now, log, program: async () => (app.program ? sol.run((c) => c.getAccountInfo(app.program.state, 'confirmed')).then((a) => a && new Uint8Array(a.data)) : null) });
  const balances = new Balances({ store, sol, token, now, log }); const ready = () => Boolean(app.ready && app.toEth && cfg.solanaDataUrl && cfg.relayerEnabled);
  const limits = { maxPayout: Math.round(cfg.settle.maxPayoutSol * 1e9), tokens: async () => { const { decimals } = await balances.mint(); return { min: units(cfg.settle.min, decimals), max: units(cfg.settle.max, decimals) }; } };
  const payouts = new Payouts({ store, sol, key, program, deposits: db.deposits, ready, limits, enabled: cfg.settle.payouts, microLamports: cfg.solanaPriorityFee, now, log });
  // the launch wallet and the treasury hold L2E too, but they never earn any
  const tokens = new TokenPayouts({ store, sol, key, token, weights: limits.tokens, perWindow: cfg.settle.l2ePerWindow, smallest: cfg.settle.l2eSmallest, exclude: () => [payouts.address, app.addresses?.solana], solOwed: () => payouts.owedTotal(), enabled: cfg.settle.l2ePayouts, microLamports: cfg.solanaPriorityFee, now, log });
  log(`settlers: payouts come from ${payouts.address}, SOL ${cfg.settle.payouts ? 'on' : 'off'}, L2E ${cfg.settle.l2ePayouts ? 'on' : 'off'}`);
  /** null until the token exists and one of the payouts is switched on. L2E is named only while the treasury has some to give. Nothing is promised before that. */
  const rewards = async () => {
    const l2e = cfg.settle.l2ePayouts && tokens.free > 0n; if (!token() || (!cfg.settle.payouts && !l2e)) return null; const st = await app.judge().catch(() => null); const solOpen = Boolean(cfg.settle.payouts && ready() && st && !st.paused && !payouts.hold);
    return { token: token(), minimum: cfg.settle.min, maximum: cfg.settle.max, treasury: payouts.address, window: windowOf(now()).id, endsAt: windowOf(now()).end, open: solOpen || Boolean(l2e && !tokens.hold), sol: cfg.settle.payouts, l2e: l2e ? { perWindow: cfg.settle.l2ePerWindow, lock: cfg.settle.lockUrl || null } : null };
  };
  const view = createView({ store, checkpoints, payouts, deposits: db.deposits, exits: db.exits, now, rewards });
  return {
    store, checkpoints, balances, payouts, tokens, view, router: createRouter({ view, checkpoints, now, cacheMs: cfg.cacheMs }), treasury: new PublicKey(payouts.address),
    /** @param loop see src/index.js */
    run(loop) { loop('checkpoints', Math.min(cfg.pollMs, 12_000), () => checkpoints.tick()); loop('settler balances', 20_000, () => balances.tick()); loop('settler payouts', 15_000, () => payouts.tick()); loop('settler L2E payouts', 30_000, () => tokens.tick()); },
  };
}
