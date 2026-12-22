// Public records of settling, and the two calls a browser tab makes. Shapes: docs/API.md.
import express from 'express';
import { Refused } from './checkpoints.js';
import { PublicKey } from '@solana/web3.js';
import { text } from './tokens.js';
import { memo, memoBy } from '../memo.js';
import { visitor } from '../visitor.js';

const row = ({ _id, ...x }) => x; const iso = (t) => (t ? new Date(t).toISOString() : null);
const page = (q) => ({ limit: Math.min(Math.max(Number(q.query.limit) || 25, 1), 100), skip: Math.min(Math.max(Math.floor(Number(q.query.offset)) || 0, 0), 1e6) });
const wallet = (v) => { try { const s = String(v ?? ''); return s.length <= 44 && new PublicKey(s).toBase58() === s ? s : null; } catch { return null; } };

/** Calls per minute and caller, held in memory. */
export class Limiter {
  constructor(perMinute, all, now = () => Date.now()) { Object.assign(this, { perMinute, all, now }); this.start = 0; this.seen = new Map(); this.total = 0; }
  take(q) { const t = this.now(); if (t - this.start >= 60_000) { this.start = t; this.seen.clear(); this.total = 0; } if (this.total >= this.all) return false; const ip = visitor(q); const n = (this.seen.get(ip) ?? 0) + 1; this.seen.set(ip, n); if (n > this.perMinute) return false; this.total++; return true; }
}
export const publicCheckpoint = (c, now, settlers) => ({ slot: c.slot, block: c.block, blockHash: c.blockHash, stateRoot: c.stateRoot, root: c.root, period: c.period, signers: c.participants, seenAt: iso(c.seenAt), closesAt: iso(c.closesAt), window: c.window, settlers, ...(c.closesAt && c.closesAt <= now ? { aggregate: '0x' + c.aggregate } : {}) }); // the signers' sum is public once answers are closed

export function createView({ store, checkpoints, payouts, deposits, exits, now, rewards }) {
  const counts = async (slots) => new Map((await store.results.aggregate([{ $match: { slot: { $in: slots } } }, { $group: { _id: '$slot', n: { $sum: 1 } } }]).toArray()).map((x) => [x._id, x.n]));
  const v = {
    async current() {
      const open = await checkpoints.open(); const latest = open[0] ?? null; const r = await rewards();
      return { now: now(), next: checkpoints.nextAt(latest), open: open.map((c) => ({ ...publicCheckpoint(c, now()), update: c.update })), rewards: r };
    },
    async checkpoints({ limit, skip }) { const [items, total] = await Promise.all([store.checkpoints.find({}, { projection: { update: 0 } }).sort({ _id: -1 }).skip(skip).limit(limit).toArray(), store.checkpoints.estimatedDocumentCount()]); const n = await counts(items.map((c) => c._id)); return { items: items.map((c) => publicCheckpoint(c, now(), n.get(c._id) ?? 0)), total }; },
    /** Each payout with its inputs, and how far it got: earned, arrived, brought home. */
    async payouts({ limit, skip }, filter = {}) {
      const [items, total] = await Promise.all([store.payouts.find(filter).sort({ _id: -1 }).skip(skip).limit(limit).toArray(), store.payouts.countDocuments(filter)]); const home = await homecomings(items);
      return { items: await Promise.all(items.map(async (p) => {
        const before = await store.payouts.findOne({ wallet: p.wallet, round: { $lt: p.round } }, { sort: { round: -1 } }); const [shares, d] = await Promise.all([store.shares.find({ wallet: p.wallet, window: { $lte: p.round, ...(before ? { $gt: before.round } : {}) } }).sort({ window: 1 }).toArray(), Number.isInteger(p.index) ? deposits.findOne({ index: p.index }) : null]); const x = home.get(p._id);
        return { window: p.round, wallet: p.wallet, ethereumAddress: p.eth, lamports: String(p.lamports), status: x?.status === 'released' ? 'home' : x ? 'leaving' : d?.status === 'minted' ? 'arrived' : p.status === 'paid' ? 'earned' : 'planned', depositIndex: p.index ?? null, deposit: p.signature ?? null, paidAt: iso(p.paidAt), mint: d?.ethTx ?? null, exit: x ? { id: x.exitId, burn: x.ethTx, release: x.solanaTx ?? null } : null, shares: shares.map(({ _id, wallet: w, ...s }) => ({ ...s, lamports: String(s.lamports) })) };
      })), total };
    },
    /** L2E payouts that were made, each with the shares it is the sum of. */
    async l2e({ limit, skip }, filter = {}) {
      const f = { ...filter, status: 'paid' }; const [items, total] = await Promise.all([store.l2e_payouts.find(f).sort({ _id: -1 }).skip(skip).limit(limit).toArray(), store.l2e_payouts.countDocuments(f)]);
      return { items: await Promise.all(items.map(async (p) => {
        const before = await store.l2e_payouts.findOne({ wallet: p.wallet, status: 'paid', round: { $lt: p.round } }, { sort: { round: -1 } }); const [shares, w] = await Promise.all([store.l2e_shares.find({ wallet: p.wallet, window: { $lte: p.round, ...(before ? { $gt: before.round } : {}) } }).sort({ window: 1 }).toArray(), store.l2e_windows.findOne({ _id: p.round })]);
        return { window: p.round, wallet: p.wallet, amount: String(p.amount), l2e: text(p.amount, w.decimals), mint: w.mint, transaction: p.signature, paidAt: iso(p.paidAt), shares: shares.map(({ _id, wallet: x, ...s }) => ({ ...s, amount: String(s.amount) })) };
      })), total };
    },
    async windows({ limit, skip }) {
      const f = { $or: [{ status: 'allocated' }, { _id: { $in: await store.l2e_windows.distinct('_id', { status: 'allocated' }) } }] }; const [items, total] = await Promise.all([store.windows.find(f).sort({ _id: -1 }).skip(skip).limit(limit).toArray(), store.windows.countDocuments(f)]);
      const by = new Map((await store.l2e_windows.find({ _id: { $in: items.map((w) => w._id) }, status: 'allocated' }).toArray()).map((w) => [w._id, w])); return { items: items.map((w) => windowRow(w, by.get(w._id))), total };
    },
    async window(id) {
      const [w, x] = await Promise.all([store.windows.findOne({ _id: String(id) }), store.l2e_windows.findOne({ _id: String(id), status: 'allocated' })]); if (w?.status !== 'allocated' && !x) return null; const shares = (c) => c.find({ window: w._id }).sort({ wallet: 1 }).toArray().then((l) => l.map(row));
      const r = windowRow(w, x); if (r.l2e) r.l2e.shares = await shares(store.l2e_shares); return { ...r, shares: w.status === 'allocated' ? await shares(store.shares) : [] };
    },
    async wallet(address) {
      const w = wallet(address); if (!w) return null; const id = (await store.windows.findOne({ status: 'open' }, { sort: { _id: -1 } }))?._id; const first = { limit: 10, skip: 0 }; const [total, inWindow, slots, owed, p, l2e] = await Promise.all([checkpoints.count(w), id ? store.results.countDocuments({ wallet: w, window: id, rewarded: true }) : 0, store.results.find({ wallet: w }).sort({ slot: -1 }).limit(10).toArray(), payouts.owed(w), v.payouts(first, { wallet: w }), earned(w, first)]);
      return { wallet: w, checkpoints: total, thisWindow: inWindow, recent: slots.map((s) => s.slot), owed: String(owed.get(w) ?? 0), payouts: p.items, l2e };
    },
    /** Who signed one checkpoint, as this service verified it. */
    async signed(slot) { const c = await store.checkpoints.findOne({ _id: slot }); return c && { signers: c.participants, bits: c.update.sync_aggregate.sync_committee_bits }; },
    total: () => store.results.estimatedDocumentCount(), latest: () => checkpoints.latest(), rewards,
  };
  const windowRow = (w, x) => ({ window: w._id, from: iso(w.start), to: iso(w.end), ...(w.status === 'allocated' ? { pool: String(w.pool), treasury: String(w.treasury), owedBefore: String(w.owedBefore), minimum: w.min, maximum: w.max, totalWeight: w.totalWeight, settlers: w.settlers } : {}), l2e: x ? { mint: x.mint, decimals: x.decimals, pool: String(x.pool), treasury: x.treasury, owedBefore: String(x.owedBefore), minimum: x.min, maximum: x.max, totalWeight: x.totalWeight, settlers: x.settlers } : null });
  /** One wallet's L2E: everything it earned, and what of it was paid. null before it earned any. */
  async function earned(w, first) {
    const sum = async (c, match) => (await c.aggregate([{ $match: { wallet: w, ...match } }, { $group: { _id: null, n: { $sum: '$amount' } } }]).toArray())[0]?.n ?? 0; const paid = await sum(store.l2e_payouts, { status: 'paid' }); const all = await sum(store.l2e_shares, {}); if (!all) return null;
    const { decimals } = await store.l2e_windows.findOne({ status: { $ne: 'closed' } }, { sort: { _id: -1 } }); return { earned: String(all), paid: String(paid), earnedL2e: text(all, decimals), paidL2e: text(paid, decimals), payouts: (await v.l2e(first, { wallet: w })).items };
  }
  /** Wrapped SOL carries no label, so exits of a settler's Ethereum address are matched to its payouts in order, by amount. */
  async function homecomings(items) {
    const out = new Map();
    for (const eth of new Set(items.map((p) => p.eth))) {
      const all = await store.payouts.find({ eth, status: 'paid' }).sort({ index: 1 }).toArray(); const back = await exits.find({ from: new RegExp(`^${eth}$`, 'i') }).sort({ exitId: 1 }).toArray(); if (!back.length) continue; let need = 0n; let have = 0n; let i = 0;
      const first = all[0] && await deposits.findOne({ index: all[0].index }); const late = back.filter((x) => first?.mintedAt && x.at >= first.mintedAt);
      for (const p of all) { need += BigInt(p.lamports); while (have < need && i < late.length) have += BigInt(late[i++].amount); if (have < need) break; const part = late.slice(0, i); out.set(p._id, { ...part.at(-1), status: part.every((x) => x.status === 'released') ? 'released' : 'waiting' }); }
    }
    return out;
  }
  return v;
}
export function createRouter({ view, checkpoints, now = () => Date.now(), cacheMs = 0 }) {
  const r = express.Router({ caseSensitive: true }); const get = (path, fn) => r.get(path, async (q, s) => { try { const x = await fn(q); if (!x) return s.status(404).json({ error: 'not found' }); s.json(x); } catch (e) { s.status(503).json({ error: String(e.message).slice(0, 200) }); } });
  const o = { fresh: cacheMs * 0.75, keep: cacheMs * 3, wait: 12_000, rescue: cacheMs }; const pages = (f) => { const g = memoBy((_k, p) => f(p), o); return (q) => { const p = page(q); return g(`${p.limit}|${p.skip}`, p); }; };
  // every open tab asks for this at the same moment. The clock in it is always the real one
  const current = memo(() => view.current(), { fresh: cacheMs / 2, keep: cacheMs * 2, wait: 12_000, rescue: cacheMs }); get('/current', async () => ({ ...await current(), now: now() }));
  get('/checkpoints', pages((p) => view.checkpoints(p))); get('/payouts', pages(async (p) => ({ ...await view.payouts(p), l2e: await view.l2e(p) }))); get('/windows', pages((p) => view.windows(p))); get('/windows/:id', (q) => view.window(q.params.id));
  const one = memoBy((address) => view.wallet(address), { fresh: cacheMs * 0.75, keep: cacheMs * 0.75, max: 5000 }); get('/wallet', (q) => { const w = wallet(q.query.address); return w && one(w); });
  const known = async (p) => { const c = await checkpoints.latest(); return c && (p === c.period || p === c.period - 1); }; get('/committee/:period', async (q) => { const p = Number(q.params.period); return (await known(p)) ? checkpoints.committee(p) : null; });
  const body = express.json({ limit: '2kb', strict: true, type: 'application/json' });
  const post = (path, limiter, fn) => r.post(path, (q, s, next) => { if (q.headers.origin && !checkpoints.origins.includes(q.headers.origin)) return s.status(403).json({ error: 'Open this page on the project site.' }); if (!limiter.take(q)) return s.status(429).json({ error: 'Too many tries. Wait a minute.' }); body(q, s, (e) => (e ? s.status(e.status === 413 ? 413 : 400).json({ error: 'That request is malformed.' }) : next())); }, async (q, s) => {
    if (!q.body || typeof q.body !== 'object' || Array.isArray(q.body)) return s.status(400).json({ error: 'That request is malformed.' });
    try { s.json(await fn(q.body)); } catch (e) { if (e instanceof Refused) return s.status(e.status).json({ error: e.message }); s.status(503).json({ error: 'Try again in a moment.' }); }
  });
  post('/start', new Limiter(20, 6000, now), (b) => checkpoints.start(b)); post('/result', new Limiter(120, 40_000, now), (b) => checkpoints.result(b)); return r;
}
