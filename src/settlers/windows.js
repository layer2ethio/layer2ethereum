// Time windows and the arithmetic of a payout. Pure functions, so anyone can run them on the public
// records and get the same numbers.
export const HOURS = 12; const MS = HOURS * 3600_000;
/** Windows end at 00:00 and 12:00 UTC. The id is the end, for example 2026-12-22T12:00Z. */
export function windowOf(t) { const start = Math.floor(Number(t) / MS) * MS; const end = start + MS; return { id: new Date(end).toISOString().slice(0, 16) + 'Z', start, end }; }

/** One random moment in every ten minutes, so nobody can know when balances are read. */
export const SAMPLE_EVERY = 600_000; export const MIN_SAMPLES = 3;
export const sampleMoments = (w, random) => Array.from({ length: MS / SAMPLE_EVERY }, (_, i) => w.start + i * SAMPLE_EVERY + Math.floor(random() * (SAMPLE_EVERY - 60_000)));

/** Balances in the token's smallest unit. The lowest sample counts, up to max, and only from min. */
export function weigh({ checkpoints, samples, min, max }) {
  const s = samples.map(BigInt); const lowest = s.length ? s.reduce((a, b) => (b < a ? b : a)) : 0n; const counted = s.length < MIN_SAMPLES || lowest < BigInt(min) ? 0n : lowest > BigInt(max) ? BigInt(max) : lowest;
  return { lowest, counted, weight: counted * BigInt(checkpoints) };
}
/**
 * Splits `pool` lamports by weight. Every share is rounded down, then the lamports left over go one
 * each to the largest remainders, ties to the smaller wallet address. The shares sum to the pool.
 */
export function split(pool, rows) {
  const total = rows.reduce((a, r) => a + r.weight, 0n); if (total === 0n || BigInt(pool) <= 0n) return { total, shares: rows.map((r) => ({ wallet: r.wallet, lamports: 0 })) };
  const x = rows.map((r) => { const n = BigInt(pool) * r.weight; return { wallet: r.wallet, lamports: n / total, rest: n % total }; }); let left = BigInt(pool) - x.reduce((a, r) => a + r.lamports, 0n);
  for (const r of [...x].sort((a, b) => (a.rest === b.rest ? (a.wallet < b.wallet ? -1 : 1) : a.rest > b.rest ? -1 : 1))) { if (left === 0n) break; r.lamports += 1n; left -= 1n; }
  return { total, shares: x.map((r) => ({ wallet: r.wallet, lamports: Number(r.lamports) })) };
}
