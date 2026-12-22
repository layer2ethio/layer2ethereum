// The node add-on against stub RPC endpoints: right chain, wrong chain, unsynced node, wrapper mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Bench, fixture } from './helpers/deploy.js';
import { encodeUpdate } from '../src/solana/program.js';

const bin = fileURLToPath(new URL('../bin/state-guard.js', import.meta.url)); const boot = fixture('ethereum/bootstrap.json').data; const [prev, cur] = fixture('ethereum/updates.json').map((x) => x.data); const e = cur.finalized_header.execution;
// state account produced by the real program from a real mainnet update
const b = new Bench(); b.time(1606824023 + 12 * Number(cur.signature_slot) + 5); b.init(boot); const P = Math.floor(Number(boot.header.beacon.slot) / 8192); const c = b.committee(boot.current_sync_committee, P);
assert.ok(b.s.send(b.p.update(c.a, b.buffer(encodeUpdate(prev)))).ok); assert.ok(b.s.send(b.p.update(b.committee(prev.next_sync_committee, P + 1).a, b.buffer(encodeUpdate(cur)))).ok); const data = b.data(b.p.state).toString('base64');
const serve = (fn) => new Promise((ok) => { const s = http.createServer(async (q, r) => { let t = ''; for await (const x of q) t += x; const j = JSON.parse(t); r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: fn(j) })); }); s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() })); });
const sol = await serve((j) => ({ context: { slot: 1 }, value: j.params[0] === b.p.state.toBase58() ? { data: [data, 'base64'], owner: b.p.id.toBase58(), lamports: 1, executable: false, rentEpoch: 0 } : null }));
const node = (o) => serve((j) => (o.missing || BigInt(j.params[0]) !== BigInt(e.block_number) ? null : { number: j.params[0], stateRoot: e.state_root, hash: e.block_hash, ...o }));
const run = (eth, ...x) => new Promise((ok) => { const p = spawn(process.execPath, [bin, '--program', b.p.id.toBase58(), ...(x.includes('--solana') ? [] : ['--solana', sol.url]), '--eth', eth, ...x]); let err = ''; p.stderr.on('data', (d) => { err += d; }); const t0 = Date.now(); p.on('exit', (code) => ok({ code, err, ms: Date.now() - t0 })); });
test.after(() => sol.close());

test('exit 0 on the same chain, 2 on another one, 3 when it cannot tell', async () => {
  const good = await node({}); const bad = await node({ stateRoot: '0x' + '9'.repeat(64) }); const behind = await node({ missing: true });
  let r = await run(good.url); assert.equal(r.code, 0, r.err); assert.match(r.err, /MATCH/); r = await run(bad.url); assert.equal(r.code, 2); assert.match(r.err, /MISMATCH/); r = await run(behind.url); assert.equal(r.code, 3); r = await run('http://127.0.0.1:1'); assert.equal(r.code, 3);
  [good, bad, behind].forEach((x) => x.close());
});
test('wrapper stops a node on the wrong chain and leaves a good one alone', async () => {
  const good = await node({}); const bad = await node({ hash: '0x' + '9'.repeat(64) });
  let r = await run(bad.url, '--start', '--', 'sleep', '60'); assert.equal(r.code, 2); assert.ok(r.ms < 20_000); r = await run(good.url, '--start', '--', 'sh', '-c', 'sleep 3; exit 7'); assert.equal(r.code, 7, 'passes on the node exit code'); [good, bad].forEach((x) => x.close());
});
test('refuses to call it fine when Solana is unreachable or the program has no state', async () => {
  const good = await node({}); const empty = await serve(() => ({ context: { slot: 1 }, value: null }));
  let r = await run(good.url, '--solana', empty.url); assert.equal(r.code, 3); assert.match(r.err, /has no state/); r = await run(good.url, '--solana', 'http://127.0.0.1:1'); assert.equal(r.code, 3); assert.doesNotMatch(r.err, /MATCH/); [good, empty].forEach((x) => x.close());
});
