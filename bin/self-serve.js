#!/usr/bin/env node
// Everything our service does on the Ethereum -> Solana side, for one person with their own key and
// public data. Nothing here needs our service, our keys or our permission.
//
//   self-serve status
//   self-serve relay                        bring Solana's view of finalized Ethereum up to date (one step)
//   self-serve post-data                    post the newest finalized block's data
//   self-serve submit-proof <file> <slot>   have an execution proof (worker JSON) verified, for the beacon slot of its block
//   self-serve request-exit <burn tx>       start the waiting period of an exit
//   self-serve exit <burn tx>               pay an exit out (proven root, or waiting period over)
//
// --program <id> --bridge <0x..> --keypair <file>; ETH_RPC_URLS, BEACON_URLS, SOLANA_RPC_URLS override endpoints.
import fs from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { decodeEventLog } from 'viem';
import { loadConfig } from '../src/config.js';
import { Beacon, Eth, Sol } from '../src/net.js';
import { Program } from '../src/solana/program.js';
import { SolanaSender } from '../src/solana/sender.js';
import { LightClientRelay } from '../src/relayer/lightclient.js';
import { postBlockData } from '../src/relayer/checkpoints.js';
import { verifyOnSolana } from '../src/relayer/execution.js';
import { backed, burnProofs } from '../src/relayer/exits.js';
import { payloadStatement } from '../src/ethereum/payload.js';
import { BRIDGE_ABI, TOPICS } from '../src/ethereum/abi.js';

const args = process.argv.slice(2); const opt = (n) => { const i = args.indexOf('--' + n); return i < 0 ? undefined : args.splice(i, 2)[1]; }; const cfg = loadConfig(); const id = opt('program') ?? cfg.judgeProgram; const bridge = opt('bridge') ?? cfg.bridge; const file = opt('keypair'); const [cmd, a1, a2] = args;
const usage = () => { console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); };
if (!cmd || !id) usage();
const sol = new Sol(cfg.solanaRpc); const eth = new Eth(cfg.ethRpc); const beacon = new Beacon(cfg.beacon); const program = new Program(id); const payer = file ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file)))) : null; const log = (...x) => console.log(...x);
const sender = payer && new SolanaSender({ sol, payer, program, microLamports: cfg.solanaPriorityFee }); const mem = new Map(); const none = { updateOne: async () => {}, insertOne: async () => {} };
const relay = new LightClientRelay({ db: { get: async (k) => mem.get(k), set: async (k, v) => mem.set(k, v), eth_updates: none, events: none }, beacon, sender: sender ?? { sol }, program, log });
const need = (x) => { if (!x) usage(); return x; };

async function burn(tx) {
  const r = await eth.call('eth_getTransactionReceipt', [need(tx)]); const l = r?.logs.find((x) => x.address.toLowerCase() === need(bridge).toLowerCase() && x.topics[0] === TOPICS.ExitRequested); if (!l) throw new Error('no exit in that transaction');
  const { args: e } = decodeEventLog({ abi: BRIDGE_ABI, data: l.data, topics: l.topics }); return { id: Number(e.id), amount: e.amount, recipient: new PublicKey(Buffer.from(e.solanaRecipient.slice(2), 'hex')), block: Number(BigInt(r.blockNumber)) };
}
async function withBurn(tx, pick, fn) {
  const e = await burn(tx); const s = await relay.state(); const roots = s.roots.filter((r) => r.blockNumber >= e.block); if (!roots.length) throw new Error('that burn is not finalized on Solana yet: run relay first'); let err;
  for (const root of pick(roots)) { let p; try { [p] = await burnProofs(eth, bridge, root, [e.id]); } catch (x) { err = x; continue; } const buf = await sender.buffer(p); try { return await fn(e, s, root, { buf, payer: payer.publicKey, ring: root.ring, id: e.id, amount: e.amount, recipient: e.recipient }); } finally { await sender.close(buf); } }
  throw err ?? new Error('no usable root');
}
const run = {
  async status() { const s = await relay.state(); log(JSON.stringify({ paused: s.paused, exitWaitSeconds: s.exitWait, roots: s.roots.slice(0, 5).map(({ slot, blockNumber, executionProven, dataAvailable }) => ({ slot, blockNumber, executionProven, dataAvailable })) }, null, 1)); },
  async relay() { log((await relay.tick()) ? 'updated' : 'already up to date'); },
  async 'post-data'() { const root = (await relay.state()).roots[0]; if (root.dataAvailable) return log('already posted'); const r = await postBlockData(sender, program, (await beacon.blockAt(root.slot)).body.execution_payload, root); log(`posted block ${root.blockNumber} in ${r.sent} transactions`); },
  async 'submit-proof'() { const proof = JSON.parse(fs.readFileSync(need(a1))); const st = payloadStatement(await beacon.blockAt(Number(need(a2)))); const root = (await relay.state()).roots.find((r) => r.blockHash === st.blockHash); if (!root) throw new Error('Solana does not hold that block'); await verifyOnSolana(sender, program, proof, root.ring, st.branch); log(`execution of block ${st.blockNumber} verified`); },
  async 'request-exit'() { await withBurn(a1, (r) => r, async (e, s, _r, o) => { await sender.send(program.requestExit(o), { cu: 120_000 }); log(`exit ${e.id}: waiting period of ${s.exitWait} seconds started`); }); },
  async exit() { await withBurn(a1, (r) => [...r.filter(backed), ...r.filter((x) => !backed(x))], async (e, s, root, o) => { const waited = !backed(root) && s.exitWait > 0; await sender.send(program.exit({ ...o, waited }), { cu: 160_000 }); if ((await relay.state()).paused) throw new Error('the program paused: more was minted than deposited'); log(`exit ${e.id}: ${Number(e.amount) / 1e9} SOL paid to ${e.recipient.toBase58()}`); }); },
};
if (!run[cmd]) usage(); if (cmd !== 'status' && !payer) usage();
run[cmd]().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
