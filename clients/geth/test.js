// Runs a patched geth binary for real: GETH_BIN=/path/to/geth node clients/geth/test.js
// A stub plays Solana's RPC and serves an account in the judge program's layout.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Program, STATE_LEN } from '../../src/solana/program.js';

const bin = process.env.GETH_BIN; if (!bin) { console.error('set GETH_BIN to the patched geth'); process.exit(1); }
const ID = '23mFEW4bbYTdwskqSzD36bJnvQgWEPcwJ5qy7ejKCDQi'; const program = new Program(ID); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geth-')); const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const HTTP = 18545;
let account = null; let asked = 0;
const stub = http.createServer(async (q, r) => { let b = ''; for await (const c of q) b += c; const j = JSON.parse(b); asked++; const right = j.method === 'getAccountInfo' && j.params[0] === program.state.toBase58(); r.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { context: { slot: 1 }, value: right && account ? { owner: ID, data: [account.toString('base64'), 'base64'] } : null } })); }).listen(18899, '127.0.0.1');
const rpc = async (method, params) => (await (await fetch(`http://127.0.0.1:${HTTP}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
function geth(data, ...extra) {
  const p = spawn(bin, ['--dev', '--dev.period', '1', '--datadir', data, '--http', '--http.port', String(HTTP), '--authrpc.port', '18551', '--port', '0', '--nodiscover', '--ipcdisable', ...extra], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: dir } }); let log = ''; p.stderr.on('data', (c) => { log += c; }); p.stdout.on('data', (c) => { log += c; });
  const done = new Promise((ok) => p.once('exit', (code) => ok(code))); return { p, done, log: () => log, up: async () => { for (let i = 0; i < 40; i++) { try { if (await rpc('eth_blockNumber', [])) return true; } catch { /* not yet */ } if (p.exitCode !== null) return false; await sleep(250); } return false; }, stop: () => { p.kill('SIGINT'); return done; } };
}
const state = (blocks) => { const d = Buffer.alloc(STATE_LEN); d[0] = 1; d.writeBigUInt64LE(BigInt(blocks.length), 160); blocks.forEach((b, i) => { const o = 1304 + 136 * i; d.writeBigUInt64LE(BigInt(b.number), o + 8); Buffer.from(b.stateRoot.slice(2), 'hex').copy(d, o + 16); Buffer.from(b.hash.slice(2), 'hex').copy(d, o + 48); }); return d; };
let bad = 0; const check = (n, ok, more = '') => { console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : more); if (!ok) bad++; };
const flags = (url = 'http://127.0.0.1:18899') => ['--solana.program', ID, '--solana.rpc', url];
try {
  const data = path.join(dir, 'a'); let g = geth(data); check('plain start still works, and asks Solana nothing', (await g.up()) && asked === 0, g.log().slice(-600)); await sleep(4000); const two = await rpc('eth_getBlockByNumber', ['0x2', false]); const three = await rpc('eth_getBlockByNumber', ['0x3', false]); await g.stop();
  account = state([two, three]); g = geth(data, ...flags()); check('match: the node starts and serves', (await g.up()) && /State root matches the one held on Solana/.test(g.log()), g.log().slice(-600)); await g.stop();
  const refuse = async (name, re, url) => { g = geth(data, ...flags(url)); const up = await g.up(); const code = up ? (await g.stop(), 'served') : await g.done; check(`${name}: the node refuses to start (exit code ${code})`, !up && code === 1 && re.test(g.log()), g.log().slice(-600)); };
  account = state([two, { ...three, stateRoot: '0x' + '22'.repeat(32) }]); await refuse('wrong state root', /disagrees with the Ethereum state root held on Solana/); account = state([{ ...two, hash: '0x' + '22'.repeat(32) }, three]); await refuse('same state root, another block', /disagrees/);
  account = null; await refuse('the program has no state', /has no state account/); await refuse('Solana unreachable', /cannot read the state root from Solana/, 'http://127.0.0.1:1');
  account = state([{ ...three, number: '0xffffff' }]); g = geth(path.join(dir, 'b'), ...flags()); check('a node that is behind starts, with a warning that it is not verified', (await g.up()) && /NOT verified yet/.test(g.log()), g.log().slice(-600)); await g.stop();
  account = state([{ ...three, number: '0x5' }]); g = geth(path.join(dir, 'c'), ...flags()); await g.up(); console.log('waiting for the repeated check (one minute)'); const code = await Promise.race([g.done, sleep(90_000).then(() => 'still running')]); check('a node that reaches a wrong block later is shut down', code === 1 && /Shutting down/.test(g.log()), `${code} ${g.log().slice(-600)}`); if (code === 'still running') await g.stop();
} finally { stub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(bad ? `${bad} failed` : 'all passed'); process.exit(bad ? 1 : 0);
