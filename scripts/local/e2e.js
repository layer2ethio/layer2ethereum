// End to end: SOL locked on a real local Alpenglow chain -> wrapped SOL on a local Ethereum node
// -> burn -> SOL released, driven by the real service, program and contracts.
//
//   node scripts/local/e2e.js execute        the Solana block check is EXECUTED in the zkVM emulator,
//                                            not proven, and a test verifier accepts its digest
//   node scripts/local/e2e.js prove <dir>    writes <dir>/small.zisk, waits for <dir>/small.json made
//                                            on a GPU, and uses the real proof and the real verifier
//   PATCHED_VALIDATOR=<solana-test-validator built with data-node/agave-v4.5.1.patch> uses the real
//   data node instead of a ledger replay
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createWalletClient, createPublicClient, http, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LocalSolana } from './chain.js';
import { serveLedger } from './data-server.js';
import { serveBeacon } from './beacon-server.js';
import { Program, readState } from '../../src/solana/program.js';
import { loadConfig } from '../../src/config.js';
import { DataNode } from '../../data-node/server.js';
import { deployKeypair, deriveEthereumKey, loadWallet } from '../../src/wallet.js';
import bs58 from 'bs58';
import { start } from '../../src/index.js';

const [mode = 'execute', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'))] = process.argv.slice(2); fs.mkdirSync(dir, { recursive: true });
const real = mode === 'prove'; const root = new URL('../../', import.meta.url); const J = (p) => JSON.parse(fs.readFileSync(new URL(p, root))); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = { sol: 8899, eth: 8602, beacon: 8603, data: 8604, mongo: 27418 }; const procs = []; const t0 = Date.now(); const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const until = async (what, fn, sec = 180) => { const end = Date.now() + sec * 1000; for (;;) { const x = await fn().catch(() => null); if (x) return x; if (Date.now() > end) throw new Error('timeout: ' + what); await sleep(1000); } };
let lastJob = null; const SPE = 8192; const WAIT = 25; // seconds an exit waits without an execution proof; 24 h is the default on mainnet
 let app; let local; let nodeTimer; const checks = []; const check = (n, ok) => { checks.push([n, ok]); say(ok ? 'PASS' : 'FAIL', n); if (!ok) throw new Error('check failed: ' + n); };
try {
  const mdb = path.join(dir, 'mongo'); fs.mkdirSync(mdb, { recursive: true }); procs.push(spawn('mongod', ['--dbpath', mdb, '--port', String(P.mongo), '--bind_ip', '127.0.0.1', '--quiet', '--logpath', path.join(dir, 'mongo.log')], { stdio: 'ignore' }));
  procs.push(spawn('anvil', ['--port', String(P.eth), '--hardfork', 'osaka', '--silent', '--block-time', '2'], { stdio: 'ignore' })); await sleep(3000);
  const ethRpc = `http://127.0.0.1:${P.eth}`; const chain = { id: 31337, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [ethRpc] } } }; const pub = createPublicClient({ transport: http(ethRpc), pollingInterval: 300 });
  // anvil's published development keys
  const W = (k) => createWalletClient({ account: privateKeyToAccount(k), transport: http(ethRpc), chain }); const deployer = W('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'); const user = W('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
  const mined = async (hash) => { const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('reverted'); return r; };
  // one throwaway wallet pays everything on both chains, exactly like the real one
  const dev = Keypair.generate(); const devKey = bs58.encode(dev.secretKey); const devEth = deriveEthereumKey(dev.secretKey.subarray(0, 32)); const devAddr = privateKeyToAccount(devEth).address; const me = Keypair.generate(); const beaconServer = await serveBeacon({ port: P.beacon, ethRpc });
  local = new LocalSolana({ dir: path.join(dir, 'ledger'), port: P.sol, slotsPerEpoch: SPE }); const patched = process.env.PATCHED_VALIDATOR; const watch = path.join(dir, 'export'); const outbox = new Program(deployKeypair(dev, 'program-key').publicKey).outbox;
  await local.start(patched ? { validator: patched, env: { AGAVE_WATCH_ACCOUNTS: outbox.toBase58(), AGAVE_WATCH_DIR: watch } } : {}); await local.airdrop(me.publicKey, 500); await local.airdrop(dev.publicKey, 20); await mined(await deployer.sendTransaction({ to: devAddr, value: 10n ** 18n }));
  const urls = { ETH_RPC_URLS: ethRpc, ETH_CHAIN_ID: '31337', BEACON_URLS: `http://127.0.0.1:${P.beacon}`, SOLANA_RPC_URLS: local.url, SOLANA_SLOTS_PER_EPOCH: String(SPE), MAX_GAS_GWEI: '50', MIN_SOL_BALANCE: '0.5', MIN_ETH_BALANCE: '0.01' }; const heard = [];
  const toolWith = async (more, ...a) => { const { stdout } = await promisify(execFile)(process.execPath, [new URL('scripts/deploy.js', root).pathname, ...a], { env: { PATH: process.env.PATH, DEV_PRIVATE_KEY: devKey, ...urls, ...more } }).catch((e) => { throw new Error(e.stderr || e.message); }); heard.push(stdout); for (const l of stdout.trim().split('\n')) say('  deploy:', l); return stdout; }; const tool = (...a) => toolWith({}, ...a);
  const art = (c, f = c) => J(`ethereum/out/${f}.sol/${c}.json`); const abi = art('WrappedSolBridge').abi; let testVerifier; const extra = [];
  if (!real) { testVerifier = (await mined(await deployer.deployContract({ abi: art('TestOnlyDigestVerifier', 'Bridge.t').abi, bytecode: art('TestOnlyDigestVerifier', 'Bridge.t').bytecode.object }))).contractAddress; extra.push('--verifier', testVerifier); }
  await tool('plan'); check('deploy script sends nothing without --send', /Nothing was sent/.test(await tool('solana'))); await tool('solana', '--send'); const program = new Program(/JUDGE_PROGRAM_ID=(\w+)/.exec(await tool('init', '--bridge', 'later', '--cap', '0', '--exit-wait', String(WAIT), '--send'))[1]); const at = /BRIDGE_ADDRESS=(0x\w+)/.exec(await tool('ethereum', '--late', '--send', ...extra))[1];
  check('contract landed on the address reserved before it existed', readState((await local.conn.getAccountInfo(program.state)).data).bridge === at.toLowerCase());
  check('a deposit limit of 0 refuses deposits', await local.send(program.deposit(me.publicKey, 1_000_000_000n, user.account.address), [me]).then(() => false, (e) => /0x1a/.test(e.message + (e.logs ?? '')))); await tool('set-cap', '--cap', '100', '--send');
  check('program and contract deployed by the deploy script', true); const read = (functionName, args = []) => pub.readContract({ address: at, abi, functionName, args }); if (patched) { // the real data node next to a validator with the export patch
    const n = new DataNode({ watch, ledger: path.join(dir, 'ledger'), data: path.join(dir, 'blocks'), targets: [outbox.toBuffer()], slotsPerEpoch: SPE, log: (...a) => say('  data node:', ...a) }); await n.serve({ port: P.data, access: deployKeypair(dev, 'data-access').publicKey.toBase58() }); const tick = async () => { await n.tick().catch((e) => say('  data node:', e.message)); nodeTimer = setTimeout(tick, 2000); }; tick();
    check('data node refuses unsigned requests', (await fetch(`http://127.0.0.1:${P.data}/slots/latest`)).status === 401);
    const dataUrl = { SOLANA_DATA_URL: `http://127.0.0.1:${P.data}` }; const count = async () => (await local.conn.getSignaturesForAddress(outbox, { limit: 100 }, 'confirmed')).length; const n0 = await count(); const dryRun = await toolWith(dataUrl, 'check-data'); check('check-data sends nothing without --send', /Nothing was sent/.test(dryRun) && (await count()) === n0);
    const first = await toolWith(dataUrl, 'check-data', '--send'); await sleep(1500); const n1 = await count(); check('check-data: a real block from the data node is right and signed by the validators', /The data node is ready/.test(first)); await toolWith(dataUrl, 'check-data', '--send'); await sleep(1500); check('check-data again sends nothing', (await count()) === n1);
  } else await serveLedger(local, P.data);

  /** Stands where the GPU box would be. */
  const prover = (store) => ({ lastError: null, status: async () => ({ mode: real ? 'external gpu' : 'emulator, no proof' }), tick: async () => {
    const j = await store.nextJob(); if (!j) return;
    // local Ethereum blocks have no execution witness; the pinned mainnet block has a real proof, made earlier on a GPU
    if (j.program === 'ethereum-execution') return store.updateJob(j.id, j.id.endsWith(':24628607') ? { status: 'done', proof: J('fixtures/proofs/ethereum-24628607.json') } : { status: 'failed', error: 'no witness on the local chain' });
    // each Solana block needs its own proof: small.zisk is the open request, answered by small.json
    if (real && fs.existsSync(path.join(dir, 'small.json')) && lastJob !== j.id && lastJob) for (const f of ['small.zisk', 'small.json']) fs.rmSync(path.join(dir, f), { force: true }); lastJob = j.id; const input = path.join(dir, 'small.zisk'); if (!fs.existsSync(input)) { fs.writeFileSync(input + '.tmp', await j.input()); fs.renameSync(input + '.tmp', input); say('prover input written', input); }
    if (real) { const f = path.join(dir, 'small.json'); if (!fs.existsSync(f)) return; await store.updateJob(j.id, { status: 'done', proof: JSON.parse(fs.readFileSync(f)) }); return; }
    execFileSync('ziskemu', ['-e', new URL('prover/elf/solana-account.elf', root).pathname, '-i', input, '-o', path.join(dir, 'out.bin')], { stdio: 'ignore' }); const o = fs.readFileSync(path.join(dir, 'out.bin')); const wide = Buffer.alloc(512); for (let i = 0; i < 64; i++) o.copy(wide, 8 * i, 4 * i, 4 * i + 4);
    await mined(await deployer.writeContract({ address: testVerifier, abi: art('TestOnlyDigestVerifier', 'Bridge.t').abi, functionName: 'set', args: [toHex(o.subarray(0, 32))] })); fs.rmSync(input); await store.updateJob(j.id, { status: 'done', proof: { executedOnly: true, publicValues: toHex(wide), proofBytes: '0x' } });
  } });
  const env = { ...urls, PORT: '0', DEV_PRIVATE_KEY: devKey, MONGO_URL: `mongodb://127.0.0.1:${P.mongo}`, JUDGE_PROGRAM_ID: program.id.toBase58(), BRIDGE_ADDRESS: at, SOLANA_DATA_URL: `http://127.0.0.1:${P.data}`, POLL_MS: '2000', EXIT_PATIENCE_SECONDS: '1', WITNESS_RPC_URLS: 'http://127.0.0.1:1', DAILY_SOL_LIMIT: '2', DAILY_ETH_LIMIT: '0.5' }; const cfg = loadConfig(env);
  app = await start({ cfg, wallet: loadWallet(env), prover, log: (...a) => { heard.push(a.join(' ')); say('  service:', ...a); } }); app.execution.witness = { input: async (m) => { if (m.body.execution_payload.block_number !== '24628607') throw new Error('no witness on the local chain'); return Buffer.alloc(8); } }; check('the service uses the one wallet', app.addresses.solana === dev.publicKey.toBase58() && app.addresses.ethereum === devAddr);
  const api = async (p) => (await fetch(`http://127.0.0.1:${app.port}${p}`)).json();

  await local.send(program.deposit(me.publicKey, 3_000_000_000n, user.account.address), [me]); say('user: locked 3 SOL');
  await until('mint', async () => (await read('balanceOf', [user.account.address])) === 3_000_000_000n, real ? 5400 : 240); check(`3 wrapped SOL minted from ${real ? 'a real zero knowledge proof' : 'an executed (not proven) block check'}`, true); await until('validator set', async () => Number(await read('latestSetEpoch')) === 1, real ? 5400 : 420); check('next validator set handed over to Ethereum', true);
  const to = Keypair.generate().publicKey; await mined(await user.writeContract({ address: at, abi, functionName: 'exit', args: [1_250_000_000n, toHex(to.toBuffer())] })); say('user: burned 1.25 wrapped SOL');
  await until('release', async () => (await local.conn.getBalance(to)) === 1_250_000_000, 240); check('1.25 SOL released on Solana to the chosen address', true);
  const st = readState((await local.conn.getAccountInfo(program.state)).data); check('books match: 3 in, 1.25 out', st.deposited === 3_000_000_000n && st.released === 1_250_000_000n && !st.paused); check('supply equals locked SOL', (await read('totalSupply')) === st.deposited - st.released);
  await until('api shows both', async () => { const [d, e] = [await api('/api/deposits/0'), await api('/api/exits/0')]; return d.status === 'minted' && e.status === 'released'; }, 60); check('API reports the deposit as minted and the exit as released', true); const h = await api('/api/health'); check('service healthy', h.ok && h.configured);
  await until('block data', async () => (await api('/api/status')).ethereumOnSolana.blocksPosted > 0, 90); const roots = (await api('/api/ethereum/roots')).roots; check('service posted Ethereum block data to Solana', roots.some((r) => r.dataAvailable && r.data?.account)); const status = await api('/api/status');
  check('exit without an execution proof went through the waiting period', (await api('/api/exits/0')).way === 'after the wait'); check('API shows the real upgrade authority', status.admin.programUpgradeAuthority === dev.publicKey.toBase58()); fs.writeFileSync(path.join(dir, 'api-status.json'), JSON.stringify(status, null, 1));
  // a real mainnet block: the service posts its data and has its real execution proof verified
  beaconServer.pin(JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL('fixtures/ethereum/beacon-block-24628607.json.gz', root))))); const spent = async () => (await api('/api/status')).wallet.spending.today.sol; const s0 = await spent();
  const full = await until('fully backed mainnet block', async () => (await api('/api/ethereum/roots')).roots.find((r) => r.blockNumber === 24628607 && r.dataAvailable && r.executionProven && r.data), 180); check('service posted a real mainnet block and Solana verified its real execution proof', Boolean(full.data.account) && (await api('/api/status')).ethereumOnSolana.fullyBackedBlock === 24628607); say(`   that block: ${JSON.stringify(full.data)}, about ${((await spent()) - s0).toFixed(6)} SOL in fees`); beaconServer.pin(null);
  // the key may appear nowhere: logs, API, database
  const forms = [devKey, devEth.slice(2), Buffer.from(dev.secretKey.subarray(0, 32)).toString('hex'), bs58.encode(dev.secretKey.subarray(0, 32)), [...dev.secretKey].slice(0, 12).join(',')]; const all = [heard.join('\n')]; for (const p of ['health', 'info', 'status', 'ethereum/roots', 'ethereum/updates', 'proofs', 'activity', 'deposits', 'exits', 'solana/blocks', 'solana/validators']) all.push(JSON.stringify(await api('/api/' + p))); for (const c of await app.db.db.collections()) all.push(JSON.stringify(await c.find().toArray())); check('no form of the wallet key in logs, API or database', all.length > 15 && !forms.some((f) => all.some((t) => t.includes(f)))); say('   wallet:', JSON.stringify(status.wallet));
  // our service goes away: a stranger with a fresh key does every step
  const port = app.port; await app.stop(); app = null; check('service is off', await fetch(`http://127.0.0.1:${port}/api/health`).then(() => false, () => true)); const who = Keypair.generate(); await local.airdrop(who.publicKey, 5); const kf = path.join(dir, 'stranger.json'); fs.writeFileSync(kf, JSON.stringify([...who.secretKey]), { mode: 0o600 });
  const cli = async (...a) => { const { stdout } = await promisify(execFile)(process.execPath, [new URL('bin/self-serve.js', root).pathname, ...a, '--program', program.id.toBase58(), '--bridge', at, '--keypair', kf], { env: { PATH: process.env.PATH, ETH_RPC_URLS: ethRpc, BEACON_URLS: `http://127.0.0.1:${P.beacon}`, SOLANA_RPC_URLS: local.url } }).catch((e) => { throw new Error(e.stderr || e.message); }); say('stranger:', stdout.trim().split('\n').at(-1)); return stdout; };
  const to2 = Keypair.generate().publicKey; const burn2 = await mined(await user.writeContract({ address: at, abi, functionName: 'exit', args: [500_000_000n, toHex(to2.toBuffer())] })); await sleep(3000); await cli('relay'); await cli('post-data'); await cli('request-exit', burn2.transactionHash); const early = await cli('exit', burn2.transactionHash).then(() => null, (e) => e.message); check('stranger cannot skip the wait', /TooEarly/.test(early ?? '')); await sleep(WAIT * 1000 + 3000); await cli('relay'); await cli('exit', burn2.transactionHash); check('stranger got 0.5 SOL out with our service off', (await local.conn.getBalance(to2)) === 500_000_000);
  say(`DONE: ${checks.length} checks passed. Mode: ${real ? 'REAL PROOF' : 'execute only, no proof was made'}`);
} catch (e) { say('FAILED', e.stack); process.exitCode = 1; } finally { clearTimeout(nodeTimer); await app?.stop().catch(() => {}); await local?.stop().catch(() => {}); procs.forEach((p) => p.kill('SIGKILL')); setTimeout(() => process.exit(), 500); }
