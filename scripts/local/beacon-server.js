// A beacon API for tests. Its 512 member sync committee is made of throwaway keys and signs for
// whatever block the local Ethereum node has. The Solana program checks these signatures exactly
// as it checks mainnet's; only the keys are ours.
import http from 'node:http';
import { sha256 } from '@noble/hashes/sha2.js';
import { hex, merkleize } from '../../src/lib/ssz.js';
import { Committee, bootstrap, headerOf, update } from '../../test/helpers/beacon.js';

const h2 = (a, b) => Buffer.from(sha256(Buffer.concat([a, b]))); const num = (v) => { const z = Buffer.alloc(32); z.writeUInt32LE(v); return z; };
const chunks = (t) => { const o = []; for (let i = 0; i < t.length; i += 32) o.push(Buffer.concat([t.subarray(i, i + 32), Buffer.alloc(Math.max(0, i + 32 - t.length))])); return o; };
const list = (roots, limit) => '0x' + h2(merkleize(roots.length ? roots : [Buffer.alloc(32)], limit), num(roots.length)).toString('hex'); // SSZ list root
const txsRoot = (txs) => list(txs.map(hex).map((t) => h2(merkleize(chunks(t), 2 ** 25), num(t.length))), 2 ** 20);

export function serveBeacon({ port, ethRpc }) {
  const now = () => Math.floor((Date.now() / 1000 - 1606824023) / 12); const base = now(); const period = Math.floor((base - 200) / 8192); const committees = new Map(); const com = (p) => { if (!committees.has(p)) committees.set(p, new Committee('local ' + p)); return committees.get(p); };
  const rpc = async (method, params) => (await (await fetch(ethRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const exec = async () => { const b = await rpc('eth_getBlockByNumber', ['latest', false]); const txs = []; for (const h of b.transactions) txs.push(await rpc('eth_getRawTransactionByHash', [h])); return { state_root: b.stateRoot, block_hash: b.hash, block_number: String(BigInt(b.number)), timestamp: String(BigInt(b.timestamp)), transactions_root: txsRoot(txs), withdrawals_root: list([], 16), txs }; };
  const blocks = new Map(); // slot -> payload, for the block endpoint
  const keep = async (slot) => { const { txs, ...e } = await exec(); blocks.set(slot, { block_number: e.block_number, block_hash: e.block_hash, transactions: txs, withdrawals: [] }); return e; };
  const boot = bootstrap(Math.max(period * 8192 + 1, base - 200), com(period)); let last = null;
  let pinned = null; // a real beacon block to finalize instead of the local node's
  const finality = async () => {
    if (pinned) { if (!pinned.u) { pinned.slot = Math.max(now() - 70, (last?.slot ?? 0) + 1); blocks.set(pinned.slot, pinned.message); pinned.u = update({ signer: com(Math.floor((pinned.slot + 65) / 8192)), finalizedSlot: pinned.slot, exec: headerOf(pinned.message.body.execution_payload) }); last = { n: null, slot: pinned.slot, u: pinned.u }; } return pinned.u; }
    const { txs, ...e } = await exec(); if (last && last.n === e.block_number) return last.u; const slot = Math.max(now() - 70, (last?.slot ?? 0) + 1); if (last?.u && slot > now() - 67) return last.u; /* never ahead of the clock */ blocks.set(slot, { block_number: e.block_number, block_hash: e.block_hash, transactions: txs, withdrawals: [] }); const u = update({ signer: com(Math.floor((slot + 65) / 8192)), finalizedSlot: slot, exec: e }); last = { n: e.block_number, u, slot }; return u; };
  const s = http.createServer(async (q, r) => {
    const send = (c, x) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(x)); }; const u = new URL(q.url, 'http://x');
    try {
      if (u.pathname.endsWith('/finality_update')) return send(200, { data: await finality() });
      if (u.pathname.endsWith('/updates')) { const p = Number(u.searchParams.get('start_period')); const from = Math.max(p * 8192 + 40, base - 190); if (p !== period && p !== period - 1) return send(200, []); if (p === period - 1) return send(200, [{ data: { ...update({ signer: com(p), finalizedSlot: p * 8192 + 40, exec: await keep(p * 8192 + 40), next: com(period) }) } }]); return send(200, [{ data: update({ signer: com(p), finalizedSlot: from, exec: await keep(from), next: com(p + 1) }) }]); }
      const at = /\/eth\/v2\/beacon\/blocks\/(\d+)$/.exec(u.pathname); if (at && blocks.has(Number(at[1]))) return send(200, { data: { message: blocks.get(Number(at[1])).body ? blocks.get(Number(at[1])) : { body: { execution_payload: blocks.get(Number(at[1])) } } } });
      if (u.pathname.includes('/bootstrap/')) return send(200, { data: boot }); if (/\/headers\/(finalized|\d+)$/.test(u.pathname)) return send(200, { data: { root: '0x' + '11'.repeat(32) } }); send(404, {});
    } catch (e) { send(500, { message: e.message }); }
  }); return new Promise((ok) => s.listen(port, '127.0.0.1', () => ok({ server: s, boot, period, pin: (message) => { pinned = message && { message }; } })));
}
