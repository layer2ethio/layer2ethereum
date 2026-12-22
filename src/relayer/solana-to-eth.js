// Solana -> Ethereum: records the next validator set, proves blocks that contain our outbox,
// hands them to the bridge contract and mints the deposits they prove.
import { PublicKey } from '@solana/web3.js';
import { decodeAbiParameters } from 'viem';
import { encodeInput } from '../solana/bundle.js';
import { readOutbox } from '../solana/program.js';
import { ValidatorSet, g1FromCompressed } from '../solana/certs.js';
import { BRIDGE_ABI } from '../ethereum/abi.js';
import { record } from '../db.js';
import bs58 from 'bs58';

export const frame = (b) => { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(b.length)); return Buffer.concat([n, b, Buffer.alloc((8 - (b.length % 8)) % 8)]); };
const TOUCH_AFTER = 450; // slots, one and a half to three minutes
const u32w = (hex, i) => hex.slice(2 + 16 * i, 10 + 16 * i);

export const claimOrder = (l) => [...l].sort((a, b) => (BigInt(a.amount) === BigInt(b.amount) ? a.index - b.index : BigInt(a.amount) < BigInt(b.amount) ? 1 : -1));

export class SolanaToEth {
  /** @param data block data source: { bundle(slot), certificate(slot) } or null when none is configured */
  constructor({ cfg, db, sol, sender, ethSender, program, bridge, deposits, data, log }) { Object.assign(this, { cfg, db, sol, sender, eth: ethSender, program, bridge, deposits, data, log }); }

  /** Once per epoch: record the validator set of the NEXT epoch from the runtime. */
  async recordSet() {
    const info = await this.sol.run((c) => c.getEpochInfo('confirmed')); const target = info.epoch + 1; const box = await this.deposits.outbox(); if (box?.set.epoch >= target) return;
    const map = (await this.sol.rpc('getVatActiveSetRankMap', [info.absoluteSlot + info.slotsInEpoch]).catch(() => null))?.value;
    const votes = (map ? map.validators.map((v) => v.votePubkey) : (await this.sol.run((c) => c.getVoteAccounts('confirmed'))).current.map((v) => v.votePubkey)).map((v) => new PublicKey(v)).sort((a, b) => Buffer.compare(a.toBuffer(), b.toBuffer()));
    const me = this.sender.payer.publicKey; const p = this.program; await this.sender.send(p.recBegin(me), { cu: 60_000, rent: (await this.sol.run((c) => c.getAccountInfo(p.recorder(me)))) ? 0 : await this.sender.rent(544) });
    // 648 validators on mainnet: 24 per transaction, in order
    for (let i = 0; i < votes.length; i += 24) await this.sender.send(p.recAppend(me, votes.slice(i, i + 24)), { cu: 300_000 });
    await this.sender.send(p.recFinish(me), { cu: 60_000 }); const members = [];
    for (let i = 0; i < votes.length; i += 100) (await this.sol.run((c) => c.getMultipleAccountsInfo(votes.slice(i, i + 100), 'confirmed'))).forEach((a, k) => members.push({ vote: votes[i + k].toBase58(), key: a.data.subarray(145, 193).toString('hex') }));
    const after = await this.deposits.outbox(); const frozen = map?.validators.map((v) => ({ vote: v.votePubkey, key: Buffer.from(bs58.decode(v.blsPubkeyCompressed)).toString('hex'), stake: String(v.stake) })) ?? null;
    await this.db.validator_sets.updateOne({ epoch: target }, { $setOnInsert: { epoch: target, members, frozen, onchain: { ...after.set, total: String(after.set.total), recorded: String(after.set.recorded) }, at: new Date() } }, { upsert: true });
    await record(this.db, 'validator-set', { epoch: target, validators: votes.length }); this.log(`validators: recorded ${votes.length} for epoch ${target}`);
  }
  async #set(epoch) {
    const d = (await this.db.validator_sets.findOne({ epoch })) ?? (await this.#rebuild(epoch));
    const stakes = new Map((d.frozen ?? []).map((f) => [f.vote, f.stake])); const single = d.members.length === 1 ? d.onchain.total : null;
    const members = d.members.map((m) => ({ vote: new PublicKey(m.vote).toBuffer(), key: g1FromCompressed(Buffer.from(m.key, 'hex')), stake: stakes.get(m.vote) ?? single })); const set = new ValidatorSet(epoch, members, d.onchain.total);
    if ('0x' + set.root.toString('hex') !== d.onchain.root) throw new Error('rebuilt validator set differs from the on-chain recording');
    const ranked = d.frozen?.map((f) => ({ vote: new PublicKey(f.vote).toBuffer(), key: g1FromCompressed(Buffer.from(f.key, 'hex')) })) ?? null; return { set, ranked };
  }
  /**
   * A set this service did not record itself: the starting one, or one recorded by somebody else.
   * Rebuilt from the chain and only used if it hashes to the root the Ethereum contract holds.
   */
  async #rebuild(epoch) {
    const info = await this.sol.run((c) => c.getEpochInfo('confirmed')); const want = await this.view('validatorSet', [BigInt(epoch)]); if (/^0x0+$/.test(want.root)) throw new Error(`Ethereum does not know validator set ${epoch}`);
    const map = (await this.sol.rpc('getVatActiveSetRankMap', [epoch * info.slotsInEpoch]).catch(() => null))?.value; let rows = map?.validators.map((v) => ({ vote: v.votePubkey, key: Buffer.from(bs58.decode(v.blsPubkeyCompressed)).toString('hex'), stake: String(v.stake) }));
    if (!rows) { if (epoch !== info.epoch) throw new Error(`validator set ${epoch} is not available from this rpc`); const v = (await this.sol.run((c) => c.getVoteAccounts('confirmed'))).current; const a = await this.sol.run((c) => c.getMultipleAccountsInfo(v.map((x) => new PublicKey(x.votePubkey)))); rows = v.map((x, i) => ({ vote: x.votePubkey, key: a[i].data.subarray(145, 193).toString('hex'), stake: String(x.activatedStake) })); }
    const members = rows.slice().sort((a, b) => Buffer.compare(new PublicKey(a.vote).toBuffer(), new PublicKey(b.vote).toBuffer())).map(({ vote, key }) => ({ vote, key })); const total = String(rows.reduce((s, r) => s + BigInt(r.stake), 0n));
    const doc = { epoch, members, frozen: rows, onchain: { root: want.root, total: String(want.total), recorded: String(want.recorded), aggregate: want.aggregate }, rebuilt: true, at: new Date() }; if (total !== doc.onchain.recorded) throw new Error(`validator set ${epoch} rebuilt from the rpc has another stake than the one on Ethereum`);
    await this.db.validator_sets.updateOne({ epoch }, { $setOnInsert: doc }, { upsert: true }); return doc;
  }
  view(name, args = []) { return this.eth.read(this.bridge, name, args).then((r) => decodeAbiParameters(BRIDGE_ABI.find((x) => x.name === name).outputs, r)[0]); }

  /** Queues a proof when Ethereum is behind: new deposits, or a new validator set. */
  async queue() {
    if (!this.data) return; const box = await this.deposits.outbox(); const [count, epoch, last] = [Number(await this.view('depositCount')), Number(await this.view('latestSetEpoch')), Number(await this.view('lastSolanaSlot'))];
    if (box.depositCount <= count && box.set.epoch <= epoch) return; if (box.lastSlot <= last) return;
    if (await this.db.jobs.findOne({ kind: 'solana-account', status: { $in: ['queued', 'proving', 'done'] } })) return;
    const slot = await this.#source(box, { count, epoch, last }); if (!slot) return;
    await this.db.jobs.updateOne({ key: `solana-account:${slot}` }, { $setOnInsert: { key: `solana-account:${slot}`, kind: 'solana-account', program: 'solana-account', slot, priority: 10, status: 'queued', attempts: 0, createdAt: new Date() } }, { upsert: true });
  }
  /**
   * The block to prove: the last one that wrote the outbox, or an earlier exported one that still
   * brings something new. The data node skips blocks that follow each other closely, so when it has
   * neither for a while, touching the outbox (no effect but the write) gives it another one.
   */
  async #source(box, eth) {
    if (await this.data.has(box.lastSlot)) return box.lastSlot; const s = await this.data.latest();
    if (s && s > eth.last && !(await this.db.jobs.findOne({ key: `solana-account:${s}` }))) { const b = await this.data.bundle(s, this.program.outbox.toBuffer()); const w = b.written.find((a) => a.pubkey.equals(b.target)); const o = w && readOutbox(w.data); if (o && (o.depositCount > eth.count || o.set.epoch > eth.epoch)) return s; }
    const now = await this.sol.run((c) => c.getSlot('confirmed')); if (now - box.lastSlot > TOUCH_AFTER && Date.now() - (this.touched ?? 0) > 600_000) { this.touched = Date.now(); await this.sender.send(this.program.touch(), { cu: 20_000 }); this.log(`solana data: slot ${box.lastSlot} was not exported, touched the outbox`); }
    return null;
  }
  async input(job) { return frame(encodeInput(await this.data.bundle(job.slot, this.program.outbox.toBuffer())).input); }

  /** Submits finished proofs. */
  async submit() {
    const job = await this.db.jobs.findOne({ kind: 'solana-account', status: 'done' }, { sort: { slot: 1 } }); if (!job) return;
    const b = await this.data.bundle(job.slot, this.program.outbox.toBuffer()); const e = encodeInput(b); const digest = Array.from({ length: 8 }, (_, i) => u32w(job.proof.publicValues, i)).join('');
    if (digest !== e.digest.toString('hex')) { await this.db.jobs.updateOne({ key: job.key }, { $set: { status: 'failed', error: 'proof is for another statement' } }); return; }
    const cert = await this.data.certificate(job.slot); const { set, ranked } = await this.#set(Math.floor(job.slot / this.cfg.slotsPerEpoch));
    const r = await this.eth.write(this.bridge, 'acceptBlock', [BigInt(job.slot), '0x' + b.blockId.toString('hex'), set.encodeCertificate(cert, ranked), '0x' + e.publics.subarray(104).toString('hex'), job.proof.proofBytes]);
    await this.db.jobs.updateOne({ key: job.key }, { $set: { status: 'submitted', tx: r.hash, gasUsed: r.gasUsed } }); await this.db.solana_blocks.insertOne({ slot: job.slot, blockId: b.blockId.toString('hex'), tx: r.hash, gasUsed: r.gasUsed, at: new Date() });
    await record(this.db, 'solana-block', { slot: job.slot, tx: r.hash }); this.log(`solana block ${job.slot} accepted on Ethereum, gas ${r.gasUsed}`);
  }
  async claim() {
    if (!(await this.db.deposits.findOne({ status: 'locked' }))) return; const count = Number(await this.view('depositCount'));
    // largest first: every claim costs us gas, so a flood of tiny deposits must not push real ones back
    const ready = claimOrder(await this.db.deposits.find({ status: 'locked', index: { $lt: count } }).toArray()).slice(0, 10); if (!ready.length) return;
    const { tree } = await this.deposits.tree(); const want = await this.view('depositRoot'); if (tree.root(count) !== want) throw new Error('local deposit tree differs from the proven root');
    for (const d of ready) {
      if (await this.view('isClaimed', [BigInt(d.index)])) { await this.db.deposits.updateOne({ index: d.index }, { $set: { status: 'minted' } }); continue; }
      const r = await this.eth.write(this.bridge, 'claim', [BigInt(d.index), BigInt(d.amount), d.to, tree.branch(d.index, count)]); await this.db.deposits.updateOne({ index: d.index }, { $set: { status: 'minted', ethTx: r.hash, mintedAt: new Date() } }); await record(this.db, 'mint', { index: d.index, amount: d.amount, to: d.to, tx: r.hash }); this.log(`minted deposit #${d.index}`);
    }
  }
  async tick() { await this.recordSet(); await this.queue(); await this.submit(); await this.claim(); }
}
