// One service: relayer, prover orchestration, indexer and API.
import fs from 'node:fs';
import { loadConfig, missing, APP } from './config.js';
import { BRAND } from './brand.js';
import { openDb, MongoProverStore } from './db.js';
import { addressesOf, deployKeypair, loadWallet, pinAddresses } from './wallet.js';
import { Spending } from './spend.js';
import { costs, fundingLines } from './costs.js';
import { Beacon, Eth, Sol } from './net.js';
import { Program, readState, readUpgradeAuthority } from './solana/program.js';
import { SolanaSender } from './solana/sender.js';
import { SolanaData } from './solana/data.js';
import { EthSender } from './ethereum/sender.js';
import { Witness } from './ethereum/witness.js';
import { LightClientRelay } from './relayer/lightclient.js';
import { ExitRelay } from './relayer/exits.js';
import { DepositIndex } from './relayer/deposits.js';
import { SolanaToEth } from './relayer/solana-to-eth.js';
import { ExecutionRelay } from './relayer/execution.js';
import { CheckpointRelay } from './relayer/checkpoints.js';
import { ProverManager } from './prover/manager.js';
import { Vast } from './prover/vast.js';
import { createSettlers } from './settlers/index.js';
import { createApi } from './api.js';
import { Turn } from './turn.js';
import { FeeSender, createFees } from './fees/index.js';
import { memo } from './memo.js';

const elf = (n) => () => fs.readFileSync(new URL(`../prover/elf/${n}.elf`, import.meta.url));

/** Work that uses a wallet or rents a machine. While a host swaps an old copy for a new one, only one of them does it. */
const SPENDS = new Set(['ethereum to solana', 'solana to ethereum', 'cleanup', 'block data', 'execution proofs', 'prover', 'settler payouts', 'settler L2E payouts', 'token fees']);
export async function start({ cfg = loadConfig(), wallet = loadWallet(), log = (...a) => console.log(new Date().toISOString(), ...a), prover } = {}) {
  const app = { cfg, db: null, program: null, loops: {}, startedAt: Date.now() }; const need = missing(cfg);
  const eth = new Eth(cfg.ethRpc); const beacon = new Beacon(cfg.beacon); const sol = new Sol(cfg.solanaRpc); Object.assign(app, { eth, beacon, sol });
  if (cfg.mongoUrl) app.db = await openDb(cfg.mongoUrl, cfg.mongoDb);
  if (cfg.judgeProgram) app.program = new Program(cfg.judgeProgram);
  // Pages use these two. They answer from memory and never make a visitor wait for a chain that hangs.
  const bounded = { keep: 600_000, wait: 2500 };
  // who can replace the program's code, read from the chain itself; null means nobody
  app.upgradeAuthority = memo(async () => { if (!app.program) return undefined; const a = await sol.run((c) => c.getAccountInfo(app.program.programData, 'confirmed')); return a && readUpgradeAuthority(a.data); }, { ...bounded, fresh: 60_000 });
  app.judge = memo(async () => { if (!app.program) return null; const a = await sol.run((c) => c.getAccountInfo(app.program.state, 'confirmed')); return a && readState(a.data); }, { ...bounded, fresh: 5000, otherwise: null });
  app.ready = need.length === 0; let stopped = false; const timers = [];
  let turn = null; const busy = new Set();
  const loop = (name, ms, fn) => { const st = { ok: null, last: null, error: null }; app.loops[name] = st; const run = async () => { if (stopped) return; if (SPENDS.has(name) && turn && !(await turn.mine())) { timers.push(setTimeout(run, 2000)); return; } if (stopped) return; let end; const job = new Promise((ok) => { end = ok; }); busy.add(job); try { await fn(); st.ok = true; st.error = null; } catch (e) { st.ok = false; if (st.error !== e.message) log(`${name}: ${e.message}`); st.error = String(e.message).slice(0, 200); } st.last = Date.now(); busy.delete(job); end(); if (!stopped) timers.push(setTimeout(run, ms)); }; run(); };

  if (app.db) app.turn = turn = new Turn(app.db.state, { log });
  if (app.db) {
    if (wallet) {
      app.addresses = addressesOf(wallet); await pinAddresses(app.db, app.addresses); log(`wallet: Solana ${app.addresses.solana}, Ethereum ${app.addresses.ethereum}`);
      const old = await app.db.db.listCollections({ name: 'keys' }).hasNext(); if (old) log('note: this database also holds relayer keys made by an earlier version. They are not used and were left untouched.');
      const balances = { sol: () => sol.run((c) => c.getBalance(wallet.solana.publicKey, 'confirmed')), eth: async () => Number(BigInt(await eth.call('eth_getBalance', [app.addresses.ethereum, 'latest'])) / 10n ** 9n) }; app.spending = new Spending({ db: app.db, limits: cfg.limits, balances });
      const rents = new Map(); const rent = async (n) => { if (!rents.has(n)) rents.set(n, await sol.run((c) => c.getMinimumBalanceForRentExemption(n))); return rents.get(n); };
      app.funding = async () => { const [s, e, head, state] = await Promise.all([balances.sol(), balances.eth(), eth.block('latest'), app.judge()]); app.balances = { solana: s / 1e9, ethereum: e / 1e9 }; app.cost = await costs({ rent, gasWei: BigInt(head.baseFeePerGas) + 50_000_000n, microLamports: cfg.solanaPriorityFee, every: cfg.checkpointEvery, postData: cfg.postBlockData, prove: cfg.prover.execution }); return fundingLines({ reserve: cfg.limits.launchReserve, cost: app.cost, addresses: app.addresses, balances: { sol: s / 1e9, eth: e / 1e9 }, minimum: { sol: cfg.limits.minSol, eth: cfg.limits.minEth }, deployed: Boolean(state) }); };
      await app.funding().then((lines) => lines.forEach((l) => log('wallet:', l)), (e) => log('wallet: balances not readable right now:', e.message));
    }
    if (app.ready && wallet) {
      const { db, program } = app; const sender = new SolanaSender({ sol, payer: wallet.solana, program, microLamports: cfg.solanaPriorityFee, spending: app.spending }); const ethSender = new EthSender({ eth, account: wallet.ethereum, chainId: cfg.ethChainId, maxGasGwei: cfg.maxGasGwei, bridge: cfg.bridge, spending: app.spending });
      const data = cfg.solanaDataUrl ? new SolanaData(cfg.solanaDataUrl, cfg.solanaDataToken || deployKeypair(wallet.solana, 'data-access')) : null; const witness = cfg.witnessRpc.length ? new Witness(cfg.witnessRpc, cfg.ethChainId) : null; const lightClient = new LightClientRelay({ db, beacon, sender, program, log });
      const exits = new ExitRelay({ db, eth, bridge: cfg.bridge, sender, program, lightClient, log, patience: cfg.exitPatience }); const deposits = new DepositIndex({ db, sol, program, log });
      const toEth = new SolanaToEth({ cfg, db, sol, sender, ethSender, program, bridge: cfg.bridge, deposits, data, log }); const proofs = Boolean(cfg.prover.execution && witness && (prover || (cfg.prover.key && cfg.prover.enabled))); app.provesExecution = proofs;
      const checkpoints = new CheckpointRelay({ db, beacon, sender, program, lightClient, log, proofs, postData: cfg.postBlockData, every: cfg.checkpointEvery, giveUpMinutes: cfg.giveUpMinutes }); const execution = new ExecutionRelay({ db, beacon, sender, program, lightClient, checkpoints, witness: proofs ? witness : null, log });
      Object.assign(app, { sender, ethSender, lightClient, exits, deposits, toEth, execution, checkpoints });
      if (cfg.bridgeStartBlock && !(await db.get('bridge:block'))) await db.set('bridge:block', cfg.bridgeStartBlock);
      loop('deposits', cfg.pollMs, () => deposits.tick());
      if (cfg.relayerEnabled) {
        // what a restart left behind goes first, and never while this copy is uploading something new
        let sweeping = null; const left = () => (sweeping ??= sender.sweep().catch((e) => log('deposits left behind:', e.message)));
        loop('ethereum to solana', cfg.pollMs * 2, async () => { await left(); await lightClient.tick(); await exits.tick(); });
        loop('solana to ethereum', cfg.pollMs, async () => { await left(); await toEth.tick(); });
        loop('cleanup', 3600_000, async () => { await left(); await sender.sweep(3600_000); }); loop('balances', 600_000, () => app.funding());
        loop('block data', cfg.pollMs * 2, async () => { await left(); await checkpoints.tick(); });
        loop('execution proofs', cfg.pollMs * 2, async () => { await left(); await execution.tick(); });
      }
      const inputs = (job) => (job.kind === 'solana-account' ? toEth.input(job) : execution.input(job));
      if (cfg.prover.key || prover) {
        app.prover = prover?.(new MongoProverStore(db, inputs)) ?? new ProverManager({ vast: new Vast(cfg.prover.key), store: new MongoProverStore(db, inputs), programs: { 'solana-account': elf('solana-account'), 'ethereum-execution': elf('ethereum-execution') }, enabled: cfg.prover.enabled, label: `${APP}-prover`, log, limits: { budgetUsd: cfg.prover.budgetUsd, maxHourly: cfg.prover.maxHourly, maxInstances: cfg.prover.maxInstances, keepWarm: cfg.prover.keepWarm } });
        // runs even when switched off, so a box left over from before is destroyed
        loop('prover', 15_000, async () => { await app.prover.tick(); if (app.prover.lastError) throw new Error(app.prover.lastError); });
      }
    }
  }
  // The token's fees. They belong to a program, anyone can move them on, this service does it by itself.
  if (cfg.feesProgram) { const s = app.sender && new FeeSender({ sol, payer: wallet.solana, program: app.program, microLamports: cfg.solanaPriorityFee, spending: app.spending }, cfg.feesProgram); app.fees = createFees({ cfg, sol, sender: s, log }); if (s && cfg.relayerEnabled) loop('token fees', 300_000, () => app.fees.tick()); }
  // Settling needs the database only. It must not stop the bridge when it fails to open.
  if (app.db) { app.settlers = await createSettlers({ app, log }).catch((e) => { log('settlers not available:', e.message); return null; }); app.settlers?.run(loop); }
  if (wallet) { const p = new Program(deployKeypair(wallet.solana, 'program-key').publicKey); app.plan = { program: p.id.toBase58(), outbox: p.outbox.toBase58(), access: deployKeypair(wallet.solana, 'data-access').publicKey.toBase58() }; log(`for the data server: OUTBOX=${app.plan.outbox} ACCESS=${app.plan.access}`); if (!cfg.judgeProgram) log(`this wallet's program address: ${app.plan.program}`); }
  if (!app.ready) log(`configuration incomplete, sending nothing until set: ${need.join(', ')}`);
  app.health = async () => { let mongo = null; if (app.db) { let late; mongo = await Promise.race([app.db.db.command({ ping: 1 }).then(() => true, () => false), new Promise((ok) => { late = setTimeout(ok, 3000, false); })]); clearTimeout(late); } const loops = Object.fromEntries(Object.entries(app.loops).map(([k, v]) => [k, { ok: v.ok, lastRun: v.last && new Date(v.last).toISOString(), error: v.error }])); return { ok: mongo !== false, configured: app.ready, uptime: Math.round((Date.now() - app.startedAt) / 1000), database: mongo, loops }; };
  app.status = async () => {
    const st = await app.judge(); const authority = await app.upgradeAuthority().catch(() => undefined); // not known right now is not the same as nobody
    const backed = st?.roots.find((r) => r.executionProven && r.dataAvailable); const n = app.db ? await Promise.all([app.db.deposits.countDocuments({ status: 'minted' }), app.db.exits.countDocuments({ status: 'released' }), app.db.jobs.countDocuments({ status: 'submitted' })]) : [0, 0, 0];
    return {
      vault: st && { locked: String(st.deposited - st.released), deposited: String(st.deposited), released: String(st.released), cap: String(st.cap), deposits: st.depositCount, exitsPaused: st.paused, mintedSeen: String(st.mintedSeen) },
      ethereumOnSolana: st && { finalizedSlot: st.finalizedSlot, latest: st.roots[0] ? { blockNumber: st.roots[0].blockNumber, stateRoot: st.roots[0].stateRoot, blockHash: st.roots[0].blockHash } : null, updates: st.updates, executionProofs: st.executionCount, executionProvenBlock: st.executionBlock || null, blocksPosted: st.dataCount, blockPosted: st.dataBlock || null, fullyBackedBlock: backed?.blockNumber ?? null, bootRoot: st.bootRoot },
      exits: st && { needs: 'a finalized root with an accepted execution proof and its block data on Solana', withoutProofWaitSeconds: st.exitWait },
      cadence: { blocksPerCheckpoint: 1, everyNthCheckpoint: cfg.checkpointEvery, postsBlockData: cfg.postBlockData, provesExecution: Boolean(app.provesExecution) },
      admin: st && { programUpgradeAuthority: authority ?? null, programIsImmutable: authority === null, depositCapAuthority: st.capAuthority.toBase58() },
      counts: { minted: n[0], released: n[1], proofsAccepted: n[2] }, prover: app.prover ? await app.prover.status() : null,
      sources: { solanaBlockData: Boolean(cfg.solanaDataUrl), ethereumWitness: cfg.witnessRpc.length > 0 }, wallet: app.addresses ? { ...app.addresses, balances: app.balances ?? null, spending: await app.spending.status() } : null,
    };
  };
  const web = createApi(app); app.warm = () => web.locals.warm?.(); const server = await new Promise((ok) => { const s = web.listen(cfg.port, () => ok(s)); }); app.port = server.address().port; log(`${BRAND.name} service on port ${app.port}`);
  app.stop = async () => { stopped = true; timers.forEach(clearTimeout); server.close(); if (turn) { const idle = await Promise.race([Promise.allSettled([...busy]).then(() => true), new Promise((ok) => setTimeout(ok, 8000, false).unref())]); if (idle) await turn.give().catch(() => {}); turn.end(); } await app.db?.client.close(); }; return app;
}
/**
 * DEPLOY="plan" or "solana --send; init --bridge later --cap 0 --send": runs these deploy steps, for hosts
 * without a shell. The website stays up meanwhile, but nothing is relayed, proven or launched, so the steps
 * have the wallet to themselves. The service itself continues when the variable is removed, so a restart
 * loop cannot repeat them; every step also refuses or skips what is done already.
 */
export async function deployOnly(text, { env = process.env, script = new URL('../scripts/deploy.js', import.meta.url).pathname, log = (...a) => console.log(new Date().toISOString(), ...a) } = {}) {
  const { spawn } = await import('node:child_process'); const own = { ...env }; let state = 'running'; // the steps get the key, the website does not
  delete env.DEV_PRIVATE_KEY; delete env.ETH_PRIVATE_KEY; const cfg = { ...loadConfig({ ...env, DEV_PRIVATE_KEY: 'set for the deploy steps only' }), relayerEnabled: false };
  const site = await start({ cfg, wallet: null, log }).catch(async (e) => { // the steps matter more than the site
    log('website not available during the deploy steps:', e.message); const http = await import('node:http'); const s = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); r.end('Back in a few minutes.'); }).listen(cfg.port); return { stop: async () => s.close() };
  });
  for (const end = Date.now() + 150_000; site.turn && !(await site.turn.mine()) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 1000)); // the copy before this one finishes first
  for (const step of text.split(';').map((x) => x.trim().split(/\s+/)).filter((x) => x[0])) {
    console.log(`\n=== deploy ${step.join(' ')}`); const code = await new Promise((ok) => spawn(process.execPath, [script, ...step], { stdio: 'inherit', env: own }).once('exit', ok)); if (code !== 0) { state = `stopped at: ${step[0]}, see the log`; break; }
  }
  if (state === 'running') state = 'done'; console.log(`\n=== deploy steps ${state}. The website is up. Remove the DEPLOY variable to continue relaying.`); return { state, site };
}
const main = () => (process.env.DEPLOY ? deployOnly(process.env.DEPLOY) : start().then((app) => { app.warm(); let once = false; for (const x of ['SIGTERM', 'SIGINT']) process.on(x, () => { if (once) return; once = true; app.stop().finally(() => process.exit(0)); }); }));
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch((e) => { console.error(e.message); process.exit(1); });
