// Ethereum burns -> Solana releases. Permissionless: this relayer only saves users the work.
//
// An exit is paid against a finalized Ethereum root that has BOTH an accepted execution proof and
// its block data on Solana. If no such root turns up (the prover is off), the relayer starts the
// program's waiting period for the exit and pays it out when that is over.
import { PublicKey } from '@solana/web3.js';
import { decodeEventLog, encodeAbiParameters, keccak256, pad, toHex } from 'viem';
import { encodeProof } from '../solana/program.js';
import { record } from '../db.js';
import { BRIDGE_ABI, TOPICS } from '../ethereum/abi.js';

export const exitSlot = (id) => keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [BigInt(id), 1n]));
export const backed = (r) => r.executionProven && r.dataAvailable;
/** Storage proofs for burns `ids` at one finalized root, each as the bytes the program reads. */
export async function burnProofs(eth, bridge, root, ids) {
  const p = await eth.call('eth_getProof', [bridge, [pad('0x0'), ...ids.map(exitSlot)], toHex(root.blockNumber)]); if (keccak256(p.accountProof[0]) !== root.stateRoot) throw new Error('rpc returned a proof for another state root');
  return ids.map((_, i) => Buffer.concat([encodeProof(p.accountProof), encodeProof(p.storageProof[0].proof), encodeProof(p.storageProof[i + 1].proof)]));
}
export class ExitRelay {
  /** @param patience seconds to look for a fully backed root before the waiting period is started */
  constructor({ db, eth, bridge, sender, program, lightClient, log, patience = 1800 }) { Object.assign(this, { db, eth, bridge, sender, program, lightClient, log, patience }); }
  /** Reads new burn events up to the finalized head. */
  async index() {
    const head = Number(BigInt((await this.eth.block('finalized')).number)); let from = (await this.db.get('exits:block')) ?? (await this.db.get('bridge:block')) ?? head;
    while (from <= head) {
      const to = Math.min(from + 999, head); const logs = await this.eth.call('eth_getLogs', [{ address: this.bridge, topics: [TOPICS.ExitRequested], fromBlock: toHex(from), toBlock: toHex(to) }]);
      for (const l of logs) { const { args } = decodeEventLog({ abi: BRIDGE_ABI, data: l.data, topics: l.topics }); await this.db.exits.updateOne({ exitId: Number(args.id) }, { $setOnInsert: { exitId: Number(args.id), from: args.from, recipient: new PublicKey(Buffer.from(args.solanaRecipient.slice(2), 'hex')).toBase58(), amount: String(args.amount), ethBlock: Number(BigInt(l.blockNumber)), ethTx: l.transactionHash, status: 'waiting', at: new Date() } }, { upsert: true }); }
      from = to + 1; await this.db.set('exits:block', from);
    }
  }
  async tick() {
    await this.index(); const s = await this.lightClient.state(); if (!s?.roots.length) return; const open = await this.db.exits.find({ status: 'waiting' }).sort({ exitId: 1 }).limit(20).toArray(); if (!open.length) return;
    await this.#collect(s, open); const now = Math.floor(Date.now() / 1000);
    for (const e of open) {
      const proofs = await this.db.exit_proofs.find({ exitId: e.exitId }).sort({ block: -1 }).toArray(); const have = proofs.map((p) => ({ p, root: s.roots.find((r) => r.blockHash === p.blockHash) })).filter((x) => x.root); if (!have.length) continue;
      const strong = have.find((x) => backed(x.root)); const free = s.exitWait === 0;
      try {
        if (strong || free) await this.#release(e, strong ?? have[0], false);
        else if (e.waitSince) { if (now >= e.waitSince + s.exitWait) await this.#release(e, have[0], true); }
        else if (now - proofs.at(-1).at.getTime() / 1000 >= this.patience) await this.#wait(e, have[0]);
      } catch (x) {
        if (x.code === 23) await this.db.exits.updateOne({ exitId: e.exitId }, { $set: { status: 'released', note: 'released by somebody else' } }); else await this.db.exits.updateOne({ exitId: e.exitId }, { $set: { lastError: x.message } });
      }
    }
  }
  /** Public nodes keep only about 128 blocks of state, so proofs are fetched while a root is new. */
  async #collect(s, open) {
    const root = s.roots[0]; const due = open.filter((e) => e.ethBlock <= root.blockNumber); const done = new Set((await this.db.exit_proofs.find({ blockHash: root.blockHash }).project({ exitId: 1 }).toArray()).map((x) => x.exitId)); const need = due.filter((e) => !done.has(e.exitId)); if (!need.length) return;
    const p = await burnProofs(this.eth, this.bridge, root, need.map((e) => e.exitId)); await this.db.exit_proofs.insertMany(need.map((e, i) => ({ exitId: e.exitId, block: root.blockNumber, blockHash: root.blockHash, data: p[i].toString('base64'), at: new Date() })));
    // keep the first (it dates the exit) and the ones still in the program's window
    await this.db.exit_proofs.deleteMany({ exitId: { $in: due.map((e) => e.exitId) }, blockHash: { $nin: s.roots.map((r) => r.blockHash) }, at: { $lt: new Date(Date.now() - 48 * 3600_000) } });
  }
  async #with(e, x, fn) { const buf = await this.sender.buffer(Buffer.from(x.p.data, 'base64')); try { return await fn({ buf, payer: this.sender.payer.publicKey, ring: x.root.ring, id: e.exitId, amount: e.amount, recipient: new PublicKey(e.recipient) }); } finally { await this.sender.close(buf); } }
  /** Deposit for the replay protection page, when this exit is the first on it. */
  async #page(id) { const a = await this.sender.sol.run((c) => c.getAccountInfo(this.program.nullifier(id), 'confirmed')); return a ? 0 : this.sender.rent(1040); }
  async #paused(what) { const a = await this.lightClient.state(); if (!a.paused) return false; if (!(await this.db.get('paused'))) { await this.db.set('paused', true); await record(this.db, 'paused', { minted: String(a.mintedSeen), deposited: String(a.deposited) }); } this.log(`exits: PAUSED during ${what}, more was minted than deposited`); return true; }
  async #wait(e, x) {
    try { await this.#with(e, x, (o) => this.sender.rent(24).then((rent) => this.sender.send(this.program.requestExit(o), { cu: 120_000, rent }))); } catch (err) { if (err.code !== 4) throw err; } if (await this.#paused('a request')) return;
    const a = await this.sender.sol.run((c) => c.getAccountInfo(this.program.waiting(e.exitId), 'confirmed')); if (!a) return; const since = Number(Buffer.from(a.data).readBigUInt64LE(8)); await this.db.exits.updateOne({ exitId: e.exitId }, { $set: { waitSince: since } });
    await record(this.db, 'exit-waiting', { exitId: e.exitId, since }); this.log(`exits: no proven root for exit ${e.exitId}, waiting period started`);
  }
  async #release(e, x, waited) {
    const r = await this.#with(e, x, (o) => this.#page(e.exitId).then((rent) => this.sender.send(this.program.exit({ ...o, waited }), { cu: 160_000, rent }))); if (await this.#paused('a release')) return; const way = waited ? 'after the wait' : 'fully backed root';
    await this.db.exits.updateOne({ exitId: e.exitId }, { $set: { status: 'released', way, solanaTx: r.signature, releasedAt: new Date() }, $unset: { lastError: '' } }); await this.db.exit_proofs.deleteMany({ exitId: e.exitId });
    await record(this.db, 'exit', { exitId: e.exitId, amount: e.amount, recipient: e.recipient, way, signature: r.signature }); this.log(`exits: released ${Number(e.amount) / 1e9} SOL for exit ${e.exitId} (${way})`);
  }
}
