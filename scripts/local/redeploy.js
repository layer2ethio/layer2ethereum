// Does a restart with the DEPLOY variable still set repeat anything? Runs the real entry point several
// times against local chains and compares balances, nonces and transaction counts.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { privateKeyToAccount } from 'viem/accounts';
import { LocalSolana } from './chain.js';
import { serveBeacon } from './beacon-server.js';
import { deriveEthereumKey } from '../../src/wallet.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redeploy-')); const root = new URL('../../', import.meta.url); const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const ethRpc = 'http://127.0.0.1:8622'; const dev = Keypair.generate(); const address = privateKeyToAccount(deriveEthereumKey(dev.secretKey.subarray(0, 32))).address;
const rpc = async (method, params) => (await (await fetch(ethRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result; const anvil = spawn('anvil', ['--port', '8622', '--hardfork', 'osaka', '--silent', '--block-time', '1'], { stdio: 'ignore' }); const local = new LocalSolana({ dir: path.join(dir, 'ledger'), port: 8919, slotsPerEpoch: 8192 }); let bad = 0; const check = (n, ok, more = '') => { console.log(ok ? 'PASS' : 'FAIL', n, more); if (!ok) bad++; };
try {
  await sleep(2000); const { server } = await serveBeacon({ port: 8623, ethRpc }); server.unref(); await local.start(); await local.airdrop(dev.publicKey, 20); await rpc('anvil_setBalance', [address, '0xde0b6b3a7640000']);
  const run = (DEPLOY) => new Promise((ok) => { let log = ''; const p = spawn(process.execPath, [new URL('src/index.js', root).pathname], { env: { PATH: process.env.PATH, PORT: '8624', DEPLOY, DEV_PRIVATE_KEY: bs58.encode(dev.secretKey), ETH_RPC_URLS: ethRpc, ETH_CHAIN_ID: '31337', BEACON_URLS: 'http://127.0.0.1:8623', SOLANA_RPC_URLS: local.url, SOLANA_SLOTS_PER_EPOCH: '8192', MAX_GAS_GWEI: '50' } }); const on = (d) => { log += d; const m = /=== deploy steps (.*)\. Remove/.exec(log); if (m) { p.kill(); ok({ log, state: m[1] }); } }; p.stdout.on('data', on); p.stderr.on('data', on); p.once('exit', () => ok({ log, state: 'exited' })); });
  const now = async () => ({ sol: await local.conn.getBalance(dev.publicKey, 'confirmed'), solTx: (await local.conn.getSignaturesForAddress(dev.publicKey, { limit: 1000 }, 'confirmed')).length, eth: await rpc('eth_getBalance', [address, 'latest']), nonce: await rpc('eth_getTransactionCount', [address, 'latest']) }); const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const first = 'solana --send; init --bridge later --cap 0 --send'; let r = await run(first); await sleep(1500); const a = await now(); check('first run deploys and connects', r.state === 'done' && /connected: /.test(r.log), r.state === 'done' ? '' : r.log.slice(-600));
  for (const n of [2, 3]) { r = await run(first); await sleep(1500); const b = await now(); check(`run ${n} of the same steps finishes and spends nothing`, r.state === 'done' && same(a, b), same(a, b) ? '' : JSON.stringify([a, b])); }
  const second = 'ethereum --late --send'; r = await run(second); await sleep(1500); const c = await now(); check('contract is deployed to its reserved address', r.state === 'done' && /BRIDGE_ADDRESS=0x/.test(r.log), r.state === 'done' ? '' : r.log.slice(-600));
  r = await run(second); await sleep(1500); const d = await now(); check('the same step again changes nothing', same(c, d), `${r.state}`); r = await run(first); await sleep(1500); check('the first steps again, later, change nothing', r.state === 'done' && same(d, await now()));
} finally { await local.stop(); anvil.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(bad ? `${bad} failed` : 'all passed'); process.exit(bad ? 1 : 0);
