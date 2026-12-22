// Public JSON API and the website, which uses the same functions. Shapes: docs/API.md. Read only.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { BRAND, WRAPPED_ASSET } from './brand.js';
import { mountSite } from '../web/site.mjs';
import { memo, memoBy } from './memo.js';

const row = ({ _id, ...x }) => x;
export function createApi(app) {
  const { cfg, db } = app; const s = express(); s.disable('x-powered-by'); s.set('etag', false);
  s.use((_q, r, next) => { r.set({ 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' }); next(); });
  // a crowd asking the same thing costs one look into the database every second or two
  const ms = cfg.cacheMs; const same = memoBy((_key, fn, q) => fn(q), { fresh: ms * 0.75, keep: ms * 7, wait: 12_000, rescue: ms });
  const get = (path, fn, live) => s.get(path, async (q, r) => { try { const x = await (live ? fn(q) : same(`${q.path}|${['limit', 'offset', 'address'].map((k) => String(q.query[k] ?? '').slice(0, 64)).join('|')}`, fn, q)); if (x === null) return r.status(404).json({ error: 'not found' }); r.json(x); } catch (e) { r.status(503).json({ error: String(e.message).slice(0, 200) }); } });
  const page = (q) => ({ limit: Math.min(Math.max(Number(q.query.limit) || 25, 1), 100), skip: Math.min(Math.max(Math.floor(Number(q.query.offset)) || 0, 0), 100_000) });
  const list = (c, sort, filter = () => ({})) => async (q) => { if (!db) return { items: [], total: 0 }; const { limit, skip } = page(q); const f = filter(q); const [items, total] = await Promise.all([db[c].find(f).sort(sort).skip(skip).limit(limit).toArray(), db[c].countDocuments(f)]); return { items: items.map(row), total }; };
  const addr = (q, ...k) => { const a = String(q.query.address ?? ''); if (!a) return {}; if (!/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(a)) return { _id: null }; return { $or: k.map((x) => ({ [x]: a.startsWith('0x') ? new RegExp(`^${a}$`, 'i') : a })) }; };

  get('/api/health', async () => app.health(), true);
  const canDeposit = (j) => !j || (!j.paused && BigInt(j.deposited) - BigInt(j.released) < BigInt(j.cap)); // the program refuses a deposit above its limit
  const info = async () => ({
    name: BRAND.name, ticker: BRAND.ticker, token: cfg.tokenCa || null, wrapped: { ...WRAPPED_ASSET, address: cfg.bridge || null, chainId: cfg.ethChainId },
    solana: { program: cfg.judgeProgram || null, vault: app.program?.vault.toBase58() ?? null, outbox: app.program?.outbox.toBase58() ?? null }, ethereum: { bridge: cfg.bridge || null },
    limits: { minDeposit: '1000000', minExit: '1000000' }, depositsOpen: Boolean(app.ready && cfg.solanaDataUrl && canDeposit(await app.judge().catch(() => null))),
  });
  get('/api/info', info);
  // budgets, balances and rented machines are the operator's business, only a local chain's test loop reads them here
  const local = cfg.solanaRpc.some((u) => /localhost|127\.0\.0\.1/.test(u)); const open = async () => { const { prover, wallet, ...x } = await app.status(); return local ? { ...x, prover, wallet } : { ...x, prover: prover && { gpu: prover.box?.gpu ?? null, working: Boolean(prover.box?.working) }, wallet: wallet && { solana: wallet.solana, ethereum: wallet.ethereum } }; };
  get('/api/status', open);
  get('/api/ethereum/roots', async () => { const st = await app.judge(); const seen = db && st ? new Map((await db.eth_updates.find({ slot: { $in: st.roots.map((r) => r.slot) }, data: { $exists: true } }).toArray()).map((x) => [x.slot, x.data])) : new Map(); return { finalizedSlot: st?.finalizedSlot ?? null, period: st?.period ?? null, roots: (st?.roots ?? []).map(({ ring, ...x }) => ({ ...x, data: seen.get(x.slot) ?? null })) }; });
  get('/api/ethereum/updates', list('eth_updates', { slot: -1 }));
  get('/api/solana/blocks', list('solana_blocks', { slot: -1 }));
  get('/api/solana/validators', async () => { if (!db) return { items: [] }; const d = await db.validator_sets.find().sort({ epoch: -1 }).limit(5).toArray(); return { items: d.map((x) => ({ epoch: x.epoch, validators: x.members.length, total: x.onchain.total, recorded: x.onchain.recorded, root: x.onchain.root, at: x.at })) }; });
  const lists = { updates: list('eth_updates', { slot: -1 }), deposits: list('deposits', { index: -1 }, (q) => addr(q, 'from', 'to')), exits: list('exits', { exitId: -1 }, (q) => addr(q, 'from', 'recipient')) }; get('/api/deposits', lists.deposits); lists.proofs = list('jobs', { finishedAt: -1 }, () => ({ status: 'submitted', tx: { $exists: true } }));
  get('/api/deposits/:index', async (q) => { const d = db && await db.deposits.findOne({ index: Number(q.params.index) }); return d ? row(d) : null; });
  get('/api/exits', lists.exits);
  get('/api/exits/:id', async (q) => { const d = db && await db.exits.findOne({ exitId: Number(q.params.id) }); return d ? row(d) : null; });
  get('/api/proofs', async (q) => { const x = await list('jobs', { createdAt: -1 })(q); x.items = x.items.map(({ proof, ...j }) => ({ ...j, proven: Boolean(proof) })); return x; });
  get('/api/activity', list('events', { at: -1 }));
  // what a wallet page needs to build a deposit transaction itself
  const accounts = async () => (app.program ? { program: app.program.id.toBase58(), state: app.program.state.toBase58(), outbox: app.program.outbox.toBase58(), vault: app.program.vault.toBase58(), data: '07 | amount u64 LE | ethereum address 20 bytes' } : null); get('/api/deposit/accounts', accounts);
  const fees = async () => (app.fees ? app.fees.view() : null); get('/api/fees', fees);
  if (app.settlers) s.use('/api/settle', app.settlers.router);
  s.use('/api', (_q, r) => r.status(404).json({ error: 'not found' }));
  // the patched validator, for the block data machine's first start (data-node/first-boot.sh checks its checksum)
  const validator = new URL('../data-node/bin/agave-validator.xz', import.meta.url); if (fs.existsSync(validator)) s.get('/files/agave-validator.xz', (_q, r) => r.type('application/x-xz').sendFile(fileURLToPath(validator)));
  mountSite(s, { settle: app.settlers?.view, info, accounts, fees, status: open, list: (k) => lists[k]({ query: { limit: 10 } }), blockhash: memo(async () => (await app.sol.run((c) => c.getLatestBlockhash('confirmed'))).blockhash, { fresh: 2000, keep: 15_000, wait: 9000 }), cacheMs: ms, ethRpc: cfg.ethRpc, beacon: cfg.beacon, env: cfg.site });
  s.use((_q, r) => r.status(404).type('html').send('<!DOCTYPE html><meta charset="utf-8"><title>Not found</title><meta http-equiv="refresh" content="0;url=/">')); return s;
}
