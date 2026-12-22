// Ethereum -> Solana: keeps the program's view of finalized Ethereum up to date.
import { COMMITTEE_LEN, SLOTS_PER_PERIOD, encodeUpdate, readState } from '../solana/program.js';
import { committeeRoot } from '../lib/ssz.js';
import { PublicKey } from '@solana/web3.js';
import { record } from '../db.js';

export class LightClientRelay {
  constructor({ db, beacon, sender, program, log }) { Object.assign(this, { db, beacon, sender, program, log }); }
  async state() { const a = await this.sender.sol.run((c) => c.getAccountInfo(this.program.state, 'confirmed')); return a && readState(a.data); }

  async tick() {
    const s = await this.state(); if (!s) throw new Error('the judge program is not initialised');
    const u = await this.beacon.finality(); const sigPeriod = Math.floor(Number(u.signature_slot) / SLOTS_PER_PERIOD); const zero = '0x' + '0'.repeat(64);
    // Learn the next committee, or catch up period by period, before anything else.
    if (s.nextCommitteeRoot === zero || sigPeriod > s.period + 1) {
      const [x] = await this.beacon.updates(s.period); const same = x && Math.floor(Number(x.attested_header.beacon.slot) / SLOTS_PER_PERIOD) === s.period;
      const final = same && Math.floor(Number(x.finalized_header.beacon.slot) / SLOTS_PER_PERIOD) === s.period;
      if (s.nextCommitteeRoot === zero && final) { await this.#submit(x, s.period, 'handover'); return true; }
      if (s.nextCommitteeRoot !== zero) { const [y] = await this.beacon.updates(s.period + 1); await this.#submit(y, s.period + 1, 'catch up'); return true; }
      if (sigPeriod > s.period) return false;
    }
    if (Number(u.finalized_header.beacon.slot) <= s.finalizedSlot) return false;
    await this.#submit(u, sigPeriod, 'finality'); return true;
  }
  async #submit(u, period, why) {
    const committee = await this.#committee(period); const buf = await this.sender.buffer(encodeUpdate(u));
    try {
      const r = await this.sender.send(this.program.update(committee, buf), { cu: 800_000 }); const e = u.finalized_header.execution;
      const row = { slot: Number(u.finalized_header.beacon.slot), block: Number(e.block_number), blockHash: e.block_hash, stateRoot: e.state_root, participants: [...Buffer.from(u.sync_aggregate.sync_committee_bits.slice(2), 'hex')].reduce((a, b) => a + b.toString(2).replaceAll('0', '').length, 0), signature: r.signature, why, at: new Date() };
      await this.db.eth_updates.updateOne({ slot: row.slot }, { $set: row }, { upsert: true }); await record(this.db, 'ethereum-finalized', { slot: row.slot, block: row.block, signature: r.signature }); this.log(`light client: ${why}, finalized Ethereum block ${row.block}`);
    } finally { await this.sender.close(buf); }
  }
  /** Address of a verified committee account for `period`, uploading the keys if needed. */
  async #committee(period) {
    const known = await this.db.get(`committee:${period}`);
    if (known) { const a = await this.sender.sol.run((c) => c.getAccountInfo(new PublicKey(known), 'confirmed')); if (a && a.data[1] === 1) return new PublicKey(known); }
    const s = await this.state(); const want = period === s.period ? s.currentCommitteeRoot : s.nextCommitteeRoot; const c = await this.#keys(period, want);
    this.log(`light client: uploading sync committee ${period}`); const acc = await this.sender.account(COMMITTEE_LEN, { kind: 'committee' }); const me = this.sender.payer.publicKey;
    // the program takes the keys in order, so these cannot run in parallel
    try {
      for (let i = 0; i < 512; i += 19) await this.sender.send(this.program.loadCommittee(acc, me, period, i, c.pubkeys.slice(i, i + 19)), { cu: 80_000 });
      await this.sender.send(this.program.verifyCommittee(acc), { cu: 500_000 });
    } catch (e) { await this.sender.close(acc, 'committee'); throw e; } await this.db.set(`committee:${period}`, acc.toBase58());
    const old = await this.db.get(`committee:${period - 2}`); if (old && await this.sender.close(new PublicKey(old), 'committee')) await this.db.set(`committee:${period - 2}`, null);
    return acc;
  }
  async #keys(period, want) {
    const match = (c) => c && '0x' + committeeRoot(c).toString('hex') === want;
    const [prev] = await this.beacon.updates(period - 1).catch(() => []); if (match(prev?.next_sync_committee)) return prev.next_sync_committee;
    const boot = await this.beacon.bootstrap(await this.beacon.finalizedRoot()); if (match(boot.current_sync_committee)) return boot.current_sync_committee;
    throw new Error(`no beacon endpoint returned sync committee ${period}`);
  }
}
