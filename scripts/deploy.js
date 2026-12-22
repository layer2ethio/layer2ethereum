#!/usr/bin/env node
// Deployment, step by step. Reads DEV_PRIVATE_KEY from the environment, like the service.
// Every step only PRINTS what it would do unless --send is given.
//
//   node scripts/deploy.js plan        addresses, balances, costs
//   node scripts/deploy.js fund-eth --sol <SOL>   0. ETH for the wallet's own Ethereum address, bought with its SOL
//                                         through relay.link. At most once, at most 1 SOL. Needs MONGO_URL
//   node scripts/deploy.js solana      1. the judge program
//   node scripts/deploy.js check-data  before 2. does the data node (SOLANA_DATA_URL) deliver provable blocks?
//                                         With --send, and only if it has none yet, one empty write to the outbox
//   node scripts/deploy.js ethereum    2. proof verifier and wrapped SOL contract
//                                         --governor <address>  may queue a new verifier with 14 days notice
//                                                               (default: the wallet's Ethereum address; 0x0 = nobody)
//                                         --snark <address> --verifier <address>  continue an interrupted run
//   node scripts/deploy.js init        3. connects the program to the contract
//                                         --bridge <address> --cap <SOL>  [--exit-wait <seconds>]
//                                         --bridge later: before step 2. Reserves the contract's future address,
//                                         step 2 then deploys to exactly that one
//   node scripts/deploy.js set-cap --cap <SOL>   opens deposits or changes their limit (cap key only)
//   node scripts/deploy.js fees        the program that owns the token's fees, before the token is launched
//                                         --project <address that can pull> --settlers <address> --share <percent> --limit <SOL>
//   node scripts/deploy.js fees-upgrade   uploads a new version of it, the project's key switches it on
//   node scripts/deploy.js revoke-upgrade   last, optional, cannot be undone: nobody can change the program any more
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { encodeDeployData, getAddress, getContractAddress, toHex } from 'viem';
import bs58 from 'bs58';
import { loadConfig } from '../src/config.js';
import { addressesOf, deployKeypair, loadWallet, pinAddresses } from '../src/wallet.js';
import { Beacon, Eth, Sol } from '../src/net.js';
import { DEFAULT_EXIT_WAIT, Program, readState, readUpgradeAuthority } from '../src/solana/program.js';
import { ValidatorSet, g1FromCompressed } from '../src/solana/certs.js';
import { committeeRoot } from '../src/lib/ssz.js';
import { DeploySender, LOADER, deployProgram, offerUpgrade, authorityInstruction, revokeInstruction } from '../src/deploy/loader.js';
import { costs, fundingLines } from '../src/costs.js';
import { NoLimits } from '../src/spend.js';
import { RULES, fundEth, prices, solFor } from '../src/deploy/fund.js';
import { openDb } from '../src/db.js';
import { SolanaData } from '../src/solana/data.js';
import { checkData } from '../src/deploy/check-data.js';

const args = process.argv.slice(2); const step = args[0]; const opt = (n) => { const i = args.indexOf('--' + n); return i < 0 ? undefined : args[i + 1]; }; const send = args.includes('--send'); const root = new URL('../', import.meta.url); const say = (...x) => console.log(...x);
const cfg = loadConfig(); const wallet = loadWallet(); if (!wallet) { console.error('DEV_PRIVATE_KEY is not set'); process.exit(1); }
const sol = new Sol(cfg.solanaRpc); const eth = new Eth(cfg.ethRpc); const beacon = new Beacon(cfg.beacon); const programKey = deployKeypair(wallet.solana, 'program-key'); const bufferKey = deployKeypair(wallet.solana, 'program-buffer'); const program = new Program(programKey.publicKey); const me = wallet.solana.publicKey; const addresses = addressesOf(wallet);
const solBalance = () => sol.run((c) => c.getBalance(me)); const ethBalance = async () => BigInt(await eth.call('eth_getBalance', [addresses.ethereum, 'latest'])); const gasWei = async () => BigInt((await eth.block('latest')).baseFeePerGas) + 50_000_000n;
// the untouched minimum also applies here; daily limits do not
class MinOnly extends NoLimits { async book(_k, cost, { deposit = 0 } = {}) { if ((await solBalance()) - cost - deposit < cfg.limits.minSol * 1e9) throw new Error(`stopped: the balance would fall below MIN_SOL_BALANCE (${cfg.limits.minSol} SOL)`); } }
const sender = new DeploySender({ sol, payer: wallet.solana, program, microLamports: cfg.solanaPriorityFee, spending: new MinOnly() });
class FeeSetupSender extends DeploySender { allowed(x) { return (x.programId.equals(this.setup) && x.data[0] === 0) || super.allowed(x); } }
const so = () => fs.readFileSync(new URL('artifacts/judge.so', root)); const art = (n) => JSON.parse(fs.readFileSync(new URL(`artifacts/${n}.json`, root))); const dry = () => { if (!send) say('\nNothing was sent. Add --send to do it.'); return !send; };

const RESERVE = 6; // spare transaction numbers between now and the reserved contract address
const ethNonce = async () => Number(BigInt(await eth.call('eth_getTransactionCount', [addresses.ethereum, 'pending']))); const addressAt = (nonce) => getContractAddress({ from: addresses.ethereum, nonce: BigInt(nonce) });
/** Uses up transaction numbers with empty payments to ourselves until `want` is next. */
async function skipTo(want) {
  for (let n = await ethNonce(); n < want; n++) { const tip = 50_000_000n; const max = BigInt((await eth.block('latest')).baseFeePerGas) * 2n + tip; const hash = await eth.call('eth_sendRawTransaction', [await wallet.ethereum.signTransaction({ type: 'eip1559', chainId: cfg.ethChainId, nonce: n, to: addresses.ethereum, value: 0n, gas: 21_000n, maxFeePerGas: max, maxPriorityFeePerGas: tip })]); for (let i = 0; !(await eth.call('eth_getTransactionReceipt', [hash])); i++) { if (i > 200) throw new Error(`not mined yet: ${hash}`); await new Promise((k) => setTimeout(k, 3000)); } }
}
async function create(name, a) {
  const { abi, bytecode } = art(name); const data = encodeDeployData({ abi, bytecode: bytecode.object, args: a }); const from = addresses.ethereum; const nonce = Number(BigInt(await eth.call('eth_getTransactionCount', [from, 'pending'])));
  const gas = (BigInt(await eth.call('eth_estimateGas', [{ from, data }])) * 11n) / 10n; const tip = 50_000_000n; const max = BigInt((await eth.block('latest')).baseFeePerGas) * 2n + tip; if (max > BigInt(Math.round(cfg.maxGasGwei * 1e9))) throw new Error('gas price above MAX_GAS_GWEI, try later'); if ((await ethBalance()) - gas * max < BigInt(Math.round(cfg.limits.minEth * 1e9)) * 10n ** 9n) throw new Error(`stopped: the balance could fall below MIN_ETH_BALANCE (${cfg.limits.minEth} ETH)`);
  const hash = await eth.call('eth_sendRawTransaction', [await wallet.ethereum.signTransaction({ type: 'eip1559', chainId: cfg.ethChainId, nonce, data, gas, maxFeePerGas: max, maxPriorityFeePerGas: tip })]);
  for (let i = 0; i < 200; i++) { const r = await eth.call('eth_getTransactionReceipt', [hash]); if (r) { if (r.status !== '0x1') throw new Error(`${name} failed in ${hash}`); const at = getAddress(r.contractAddress ?? getContractAddress({ from, nonce: BigInt(nonce) })); say(`${name} ${at}  gas ${Number(BigInt(r.gasUsed))}  ${hash}`); return at; } await new Promise((k) => setTimeout(k, 3000)); } throw new Error(`${name} not mined yet: ${hash}`);
}
/** Seconds per slot right now. It has changed over time (0.4, then 0.2), so it is measured. */
async function slotSeconds() { const s = await sol.run((c) => c.getRecentPerformanceSamples(60)).catch(() => []); const n = s.reduce((a, x) => a + x.numSlots, 0); return n ? s.reduce((a, x) => a + x.samplePeriodSecs, 0) / n : 0.4; }
/** The validator set of the running epoch: the one trusted input of the Ethereum contract. */
async function firstSet() {
  const info = await sol.run((c) => c.getEpochInfo('confirmed')); const m = (await sol.rpc('getVatActiveSetRankMap', [info.absoluteSlot]).catch(() => null))?.value; let rows; let total;
  if (m) { rows = m.validators.map((v) => ({ vote: v.votePubkey, key: Buffer.from(bs58.decode(v.blsPubkeyCompressed)), stake: v.stake })); total = m.totalStake; }
  else { const v = (await sol.run((c) => c.getVoteAccounts('confirmed'))).current; const a = await sol.run((c) => c.getMultipleAccountsInfo(v.map((x) => new PublicKey(x.votePubkey)))); rows = v.map((x, i) => ({ vote: x.votePubkey, key: a[i].data.subarray(145, 193), stake: x.activatedStake })); total = rows.reduce((s, r) => s + r.stake, 0); }
  const members = rows.map((r) => ({ vote: new PublicKey(r.vote).toBuffer(), key: g1FromCompressed(r.key), stake: r.stake })).sort((a, b) => Buffer.compare(a.vote, b.vote)); return { set: new ValidatorSet(info.epoch, members, total), ranked: m ? rows.map((r) => ({ key: g1FromCompressed(r.key), stake: r.stake })) : ValidatorSet.ranks(members), epoch: info.epoch, hoursLeft: ((info.slotsInEpoch - info.slotIndex) * (await slotSeconds())) / 3600 };
}
const steps = {
  async plan() {
    const cost = await costs({ rent: (n) => sender.rent(n), gasWei: await gasWei(), microLamports: cfg.solanaPriorityFee, every: cfg.checkpointEvery, postData: cfg.postBlockData, prove: cfg.prover.execution }); const deployed = Boolean(await sol.run((c) => c.getAccountInfo(program.state)));
    say(`Solana program (fixed by the key): ${program.id.toBase58()}`); say(`for the data server: OUTBOX=${program.outbox.toBase58()} ACCESS=${deployKeypair(wallet.solana, 'data-access').publicKey.toBase58()}`); const have = await ethBalance(); const m = have < RULES.enoughWei ? await prices().catch((e) => { say(`ETH price not readable right now: ${e.message}`); return null; }) : null; const buy = m ? solFor(RULES.targetEth, m) : 0;
    for (const l of fundingLines({ reserve: cfg.limits.launchReserve, ethFromSol: buy, cost, addresses, balances: { sol: (await solBalance()) / 1e9, eth: Number(await ethBalance()) / 1e18 }, minimum: { sol: cfg.limits.minSol, eth: cfg.limits.minEth }, deployed })) say(l);
    if (have >= RULES.enoughWei) say('Ethereum address: holds enough ETH, fund-eth is not needed'); else if (m) say(`The amount for buying ETH is counted above, so no ETH has to be sent: fund-eth --sol ${buy} --send gives about ${RULES.targetEth} ETH (SOL $${m.sol}, ETH $${m.eth}).`);
  },
  async 'fund-eth'() {
    let db = null; if (send && !cfg.mongoUrl) throw new Error('MONGO_URL is needed: the record that makes this run only once is kept there'); if (cfg.mongoUrl) { db = await openDb(cfg.mongoUrl, cfg.mongoDb); if (send) await pinAddresses(db, addresses); }
    try {
      const c = db?.db.collection('fund_eth'); const _id = 'fund-eth'; // one fixed id: a second insert is refused by the database itself
      const store = c && { get: () => c.findOne({ _id }), add: (d) => c.insertOne({ _id, ...d }, { writeConcern: { w: 'majority', j: true } }), update: (set) => c.updateOne({ _id }, { $set: set }) };
      await fundEth({ sol, wallet: wallet.solana, recipient: addresses.ethereum, amount: opt('sol'), ethBalance, minSol: cfg.limits.minSol, store, send, say });
    } finally { await db?.client.close(); }
  },
  async solana() { say(`program ${program.id.toBase58()}, ${so().length} bytes, rent ${(await sender.rent(45 + so().length)) / 1e9} SOL, upgrade authority ${me.toBase58()}`); if (!dry()) await deployProgram({ sender, so: so(), programKey, bufferKey, log: say }); },
  async 'check-data'() {
    if (!cfg.solanaDataUrl) throw new Error('SOLANA_DATA_URL is not set');
    await checkData({ data: new SolanaData(cfg.solanaDataUrl, cfg.solanaDataToken || deployKeypair(wallet.solana, 'data-access')), target: program.outbox.toBuffer(), set: firstSet, slotsPerEpoch: cfg.slotsPerEpoch, send, touch: () => sender.send(program.touch(), { cu: 20_000 }), say }); dry();
  },
  async ethereum() {
    const g = opt('governor'); const governor = g === '0x0' ? '0x' + '0'.repeat(40) : getAddress(g ?? addresses.ethereum); const { set, epoch, hoursLeft } = await firstSet(); const nodes = await sol.run((c) => c.getClusterNodes()); const n = new Map(); nodes.forEach((x) => x.shredVersion && n.set(x.shredVersion, (n.get(x.shredVersion) ?? 0) + 1)); const shredVersion = Number(opt('shred-version') ?? [...n].sort((a, b) => b[1] - a[1])[0][0]); const c = set.toContract();
    say(`first validator set: epoch ${epoch}, ${c.count} validators, root ${c.root}\n${hoursLeft.toFixed(1)} hours left in this epoch, shred version ${shredVersion}, governor ${governor}`);
    // a program that was connected first already names the contract's address
    const st = await sol.run((c) => c.getAccountInfo(program.state)); const fixed = st && getAddress(readState(st.data).bridge); let target = null;
    if (!fixed && process.env.DEPLOY) throw new Error('run init --bridge later first: from the DEPLOY variable the contract is only deployed to its reserved address, so a restart can never deploy it twice');
    if (fixed) { const now = await ethNonce(); const need = now + (opt('snark') || opt('verifier') ? 0 : 1) + (opt('verifier') ? 0 : 1); for (let n = need; n <= now + 50 && target === null; n++) if (addressAt(n) === fixed) target = n; if (target === null) throw new Error(`the program expects its contract at ${fixed}, which this wallet can no longer deploy to`); say(`the contract will get its reserved address ${fixed}`); }
    if (hoursLeft < 4 && !args.includes('--late')) throw new Error('too close to the end of the epoch: the next set must be recorded and proven before it ends. Wait for the new epoch, or add --late'); if (dry()) return;
    const keys = JSON.parse(fs.readFileSync(new URL('prover/keys.json', root))); const snark = opt('snark') ?? (opt('verifier') ? null : await create('PilfflonkVerifier', [])); const verifier = opt('verifier') ?? await create('ZiskProofVerifier', [snark, keys.recursionRoot]);
    if (target !== null) await skipTo(target);
    const at = await create('WrappedSolBridge', [{ name: opt('name') ?? 'Wrapped SOL', symbol: opt('symbol') ?? 'wSOL', solanaProgram: toHex(program.id.toBuffer()), outbox: toHex(program.outbox.toBuffer()), shredVersion, slotsPerEpoch: BigInt(cfg.slotsPerEpoch), verifier, programKey: keys['solana-account'], governor, firstEpoch: BigInt(epoch), firstSet: c }]); if (fixed && getAddress(at) !== fixed) throw new Error(`deployed to ${at}, but the program expects ${fixed}`); say(`BRIDGE_ADDRESS=${at}`);
  },
  async init() {
    const later = opt('bridge') === 'later'; const bridge = later ? addressAt((await ethNonce()) + 2 + RESERVE) : getAddress(opt('bridge') ?? cfg.bridge); const cap = Number(opt('cap')); const exitWait = Number(opt('exit-wait') ?? DEFAULT_EXIT_WAIT); if (!(cap >= 0)) throw new Error('--cap <SOL> is required: the most SOL the vault may hold. 0 keeps deposits closed until set-cap');
    if (later) say(`the contract is not deployed yet. Its reserved address: ${bridge}. Do not send other Ethereum transactions from ${addresses.ethereum} until it is`); else {
    if ((await eth.call('eth_getCode', [bridge, 'latest'])).length < 10) throw new Error('there is no contract at that address'); const read = async (sig) => eth.call('eth_call', [{ to: bridge, data: sig }, 'latest']); const { toFunctionSelector } = await import('viem'); if ((await read(toFunctionSelector('solanaProgram()'))) !== toHex(program.id.toBuffer())) throw new Error('that contract belongs to another Solana program');
    }
    // the one trusted input on this side: a finalized beacon block. All endpoints that answer must agree.
    const at = await beacon.finalizedRoot(); const boot = await beacon.bootstrap(at); const slot = Number(boot.header.beacon.slot); const seen = []; for (const u of cfg.beacon) { const r = await new Beacon([u]).get(`/eth/v1/beacon/headers/${slot}`).then((x) => x.data.root, () => null); if (r) seen.push(r); } if (!seen.length || seen.some((r) => r !== at)) throw new Error('beacon endpoints do not agree about the starting block');
    say(`starting Ethereum block: beacon slot ${slot}, root ${at} (${seen.length} endpoints agree)\nbridge ${bridge}, cap ${cap} SOL, exits without a proof wait ${exitWait} seconds`); if (await sol.run((c) => c.getAccountInfo(program.state))) { say('connected already, nothing to do'); return; } if (dry()) return;
    const rent = (await sender.rent(10_008)) + (await sender.rent(224)) + (await sender.rent(0)); const r = await sender.send(program.init({ payer: me, bridge, cap: BigInt(Math.round(cap * 1e9)), capAuthority: me, exitWait, header: boot.header.beacon, committeeRoot: committeeRoot(boot.current_sync_committee), branch: boot.current_sync_committee_branch }), { cu: 200_000, rent }); say(`connected: ${r.signature}\nJUDGE_PROGRAM_ID=${program.id.toBase58()}\nBRIDGE_ADDRESS=${bridge}`);
  },
  async fees() {
    const { FeeProgram, readConfig } = await import('../src/fees/program.js'); const { platformIx } = await import('../src/fees/platform.js'); const key = deployKeypair(wallet.solana, 'fees-key'); const buffer = deployKeypair(wallet.solana, 'fees-buffer'); const f = new FeeProgram(key.publicKey); const bytes = fs.readFileSync(new URL('artifacts/fees.so', root));
    const project = new PublicKey(opt('project')); const settlers = new PublicKey(opt('settlers')); /* room for later versions */ const ROOM = 48_000; const share = Math.round(Number(opt('share')) * 100); const limit = Math.round(Number(opt('limit')) * 1e9); if (!(share >= 0 && share <= 10_000) || !(limit >= 0)) throw new Error('--share <percent> and --limit <SOL> are required');
    for (const [n, a] of [['project', project], ['settlers', settlers]]) if (!PublicKey.isOnCurve(a.toBytes())) throw new Error(`--${n} is not a wallet address`); if (project.equals(me)) throw new Error('--project must not be the deploying wallet');
    say(`fee program ${f.id.toBase58()}, ${bytes.length} bytes, rent ${(await sender.rent(45 + ROOM)) / 1e9} SOL\nits own address ${f.owner.toBase58()}\npull: only ${project.toBase58()}\nsettlers ${settlers.toBase58()}, ${share / 100}% until ${limit / 1e9} SOL`);
    const image = `${cfg.site.SITE_URL}/token.png`; const r = await fetch(image, { method: 'GET' }); if (!r.ok || !String(r.headers.get('content-type')).startsWith('image/')) throw new Error(`${image} does not show the image`); if (dry()) return;
    await deployProgram({ sender, so: bytes, programKey: key, bufferKey: buffer, log: say, room: ROOM }); const read = async () => { const a = await sol.run((c) => c.getAccountInfo(f.config, 'confirmed')); return a && readConfig(a.data); };
    if (!(await read())) { const s = new FeeSetupSender({ sol, payer: wallet.solana, program, microLamports: cfg.solanaPriorityFee, spending: new MinOnly() }); s.setup = f.id; const x = await s.send(f.init({ payer: me, project, settlers, share, limit, platform: await platformIx(f.owner, image, cfg.site.SITE_URL) }), { cu: 200_000, rent: 45_000_000 }); say(`set up: ${x.signature}`); }
    // the deploying wallet's key lives on the host, so it must not stay able to change a program that holds money
    const held = readUpgradeAuthority((await sol.run((c) => c.getAccountInfo(f.programData, 'confirmed'))).data); if (held === me.toBase58()) { await sender.send(authorityInstruction(f.programData, me, project), { cu: 10_000 }); say(`only ${project.toBase58()} can change the program now`); }
    const c = await read(); if (!c.project.equals(project) || !c.settlers.equals(settlers) || c.share !== share || Number(c.limit) !== limit) throw new Error('the fee program is set up with other values than asked for'); say(`FEES_PROGRAM_ID=${f.id.toBase58()}`);
  },
  /** A new version of the fee program: uploaded here, switched on by the project's key on the safe page. */
  async 'fees-upgrade'() {
    const bytes = fs.readFileSync(new URL('artifacts/fees.so', root)); const key = deployKeypair(wallet.solana, 'fees-key'); const pd = await sol.run((c) => c.getAccountInfo(PublicKey.findProgramAddressSync([key.publicKey.toBuffer()], LOADER)[0], 'confirmed')); const holder = pd && readUpgradeAuthority(pd.data); if (!holder) throw new Error('the fee program cannot be changed');
    if (bytes.length > pd.data.length - 45) throw new Error('this version is larger than the room on chain'); const sum = crypto.createHash('sha256').update(bytes).digest('hex'); say(`${bytes.length} bytes, sha256 ${sum}\nonly ${holder} can switch it on`); if (dry()) return;
    say(`offered: buffer ${(await offerUpgrade({ sender, so: bytes, bufferKey: deployKeypair(wallet.solana, `fees-buffer-${sum.slice(0, 16)}`), authority: new PublicKey(holder), log: say })).toBase58()}`);
  },
  async 'set-cap'() { const cap = Number(opt('cap')); if (!(cap >= 0)) throw new Error('--cap <SOL> is required'); say(`deposit limit: ${cap} SOL`); if (dry()) return; await sender.send(program.setCap(me, BigInt(Math.round(cap * 1e9)), me), { cu: 10_000 }); say('changed'); },
  async 'revoke-upgrade'() { const a = await sol.run((c) => c.getAccountInfo(program.programData)); if (!a) throw new Error('not deployed'); const now = readUpgradeAuthority(a.data); say(`upgrade authority now: ${now ?? 'nobody'}`); if (!now || dry()) return; if (!args.includes('--forever')) throw new Error('this cannot be undone; add --forever as well'); await sender.send(revokeInstruction(program.programData, me), { cu: 10_000 }); say('the program can no longer be changed by anyone'); },
};
if (!steps[step]) { say(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 27).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); }
steps[step]().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
