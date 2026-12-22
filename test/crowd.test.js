// What keeps the service up on a busy day: answers from memory, real visitors behind Cloudflare, no endless calls.
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { memo, memoBy } from '../src/memo.js'; import { visitor } from '../src/visitor.js'; import { Pool } from '../src/net.js'; import { Limiter } from '../src/settlers/routes.js'; import { start } from '../src/index.js'; import { loadConfig } from '../src/config.js';
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

test('a crowd makes one call, old answers are handed out while a new one is fetched', async () => {
  let t = 0; let n = 0; let slow = 5; const g = memo(async () => { const k = ++n; await nap(slow); return k; }, { fresh: 100, keep: 1000, now: () => t });
  assert.deepEqual(new Set(await Promise.all(Array.from({ length: 500 }, g))), new Set([1])); assert.equal(n, 1); t = 150; slow = 30; assert.equal(await g(), 1); assert.equal(await g(), 1); await nap(60); assert.equal(await g(), 2); assert.equal(n, 2); t = 5000; assert.equal(await g(), 3);
});
test('a source that hangs or fails never hangs a page', async () => {
  let t = 0; let mode = 'hang'; const f = () => (mode === 'hang' ? new Promise(() => {}) : mode === 'fail' ? Promise.reject(new Error('down')) : Promise.resolve('ok')); const a = memo(f, { fresh: 10, keep: 1000, wait: 30, otherwise: null, now: () => t }); assert.equal(await a(), null);
  mode = 'ok'; const b = memo(f, { fresh: 10, keep: 1000, wait: 30, now: () => t }); assert.equal(await b(), 'ok'); mode = 'fail'; t = 50; assert.equal(await b(), 'ok'); await nap(1); mode = 'hang'; assert.equal(await b(), 'ok'); await assert.rejects(memo(f, { wait: 20 })(), /try again/);
});
test('the last good answer stays when the source is gone', async () => { let t = 0; let mode = 'ok'; const g = memo(() => (mode === 'ok' ? 'page' : mode === 'fail' ? Promise.reject(new Error('x')) : new Promise(() => {})), { fresh: 10, keep: 20, rescue: 30, now: () => t }); assert.equal(await g(), 'page'); t = 1e7; mode = 'fail'; assert.equal(await g(), 'page'); mode = 'hang'; assert.equal(await g(), 'page'); });
test('keys stay apart and are forgotten', async () => { let n = 0; const g = memoBy(async (k) => `${k}${++n}`, { fresh: 1e6, max: 2 }); assert.equal(await g('a'), 'a1'); assert.equal(await g('b'), 'b2'); assert.equal(await g('a'), 'a1'); await g('c'); assert.equal(await g('a'), 'a1'); assert.equal(await g('b'), 'b4'); });
const q = (h, remoteAddress = '10.0.0.1') => ({ headers: h, socket: { remoteAddress } });
test('visitors behind Cloudflare count one by one, and nobody else can choose an address', () => {
  assert.equal(visitor(q({ 'x-real-ip': '104.23.1.9', 'cf-connecting-ip': '198.51.100.7' })), '198.51.100.7'); assert.equal(visitor(q({ 'x-real-ip': '2606:4700::1', 'cf-connecting-ip': '2001:db8:5:6:7::8' })), '2001:db8:5:6'); assert.equal(visitor(q({ 'x-real-ip': '9.9.9.9', 'cf-connecting-ip': '198.51.100.7' })), '9.9.9.9'); assert.equal(visitor(q({ 'x-real-ip': '104.23.1.9', 'cf-connecting-ip': 'nonsense' })), '104.23.1.9'); assert.equal(visitor(q({}, '::ffff:1.2.3.4')), '1.2.3.4');
  const l = new Limiter(20, 6000); let ok = 0; for (let i = 0; i < 1000; i++) ok += l.take(q({ 'x-real-ip': '104.23.1.9', 'cf-connecting-ip': `198.18.${i >> 8}.${i & 255}` })); assert.equal(ok, 1000); ok = 0; for (let i = 0; i < 50; i++) ok += l.take(q({ 'x-real-ip': '104.23.1.9', 'cf-connecting-ip': '1.1.1.1' })); assert.equal(ok, 20);
});
test('an endpoint that never answers is given up and the next one is asked', async () => { const p = new Pool(['a', 'b'], 'x', 40); assert.equal(await p.run((u) => (u === 'a' ? new Promise(() => {}) : 'fine')), 'fine'); assert.equal(p.i, 1); });
test('every page answers while all chains hang', { timeout: 60_000 }, async () => {
  const hole = http.createServer(() => {}); await new Promise((ok) => hole.listen(0, ok)); const u = `http://localhost:${hole.address().port}`; const cfg = loadConfig({ PORT: '43931', SOLANA_RPC_URLS: u, ETH_RPC_URLS: u, BEACON_URLS: u, JUDGE_PROGRAM_ID: 'wdiiphdbUyTf2PhmShqbAR9BMqnzQ7hd9U5LAbnseJg' });
  const app = await start({ cfg, wallet: null, log: () => {} }); try { await Promise.all(['/', '/bridge', '/explorer', '/docs', '/how-it-works', '/api/info', '/api/status'].map(async (p) => { const t = Date.now(); const r = await fetch(`http://localhost:43931${p}`); await r.text(); assert.equal(r.status, 200, p); assert.ok(Date.now() - t < 8000, `${p} took ${Date.now() - t} ms`); })); } finally { await app.stop(); hole.closeAllConnections(); hole.close(); }
});
