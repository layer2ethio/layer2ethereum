// The service without configuration: it answers, says what is missing, and runs nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/index.js';
import { loadConfig } from '../src/config.js';

test('an unconfigured service sends nothing and says what is missing', async () => {
  const log = []; const app = await start({ cfg: loadConfig({ PORT: '0', ETH_RPC_URLS: 'http://127.0.0.1:1', BEACON_URLS: 'http://127.0.0.1:1', SOLANA_RPC_URLS: 'http://127.0.0.1:1' }), wallet: null, log: (...a) => log.push(a.join(' ')) });
  try {
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${app.port}${p}`); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }; };
    assert.ok(log.some((l) => /sending nothing until set: MONGO_URL, JUDGE_PROGRAM_ID, BRIDGE_ADDRESS, DEV_PRIVATE_KEY/.test(l))); assert.deepEqual(app.loops, {}); assert.equal(app.sender, undefined); const h = await get('/api/health'); assert.equal(h.status, 200); assert.equal(h.body.configured, false); assert.equal(h.cache, 'no-store');
    for (const p of ['info', 'status', 'ethereum/roots', 'ethereum/updates', 'solana/blocks', 'solana/validators', 'deposits', 'exits', 'proofs', 'activity']) assert.equal((await get('/api/' + p)).status, 200, p); assert.equal((await get('/api/status')).body.wallet, null); assert.equal((await get('/api/info')).body.ticker, 'L2E'); for (const p of ['deposits/0', 'exits/0', 'deposit/accounts', 'nothing']) assert.equal((await get('/api/' + p)).status, 404, p);
  } finally { await app.stop(); }
});
