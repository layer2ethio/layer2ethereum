// One Ethereum block per checkpoint. Ethereum finalizes a checkpoint about every 6.4 minutes; for
// that one block this relay posts the block's data to Solana and (execution.js) has its execution
// proven and verified there. One checkpoint is worked on at a time: it is finished, or given up,
// before the next one starts, and the next one is always the newest.
import { planBlockData } from '../ethereum/blockdata.js';
import { record } from '../db.js';

export const EPOCH = 32; // Ethereum slots between two checkpoints
export class CheckpointRelay {
  /** @param every work on one checkpoint in `every` (1 = each of them) @param giveUpMinutes how long one checkpoint may hold up the next */
  constructor({ db, beacon, sender, program, lightClient, log, proofs = false, postData = true, every = 1, giveUpMinutes = 45 }) { Object.assign(this, { db, beacon, sender, program, lightClient, log, proofs, postData, every, giveUpMinutes }); }

  /** The checkpoint being worked on: { slot, block, blockHash, since } or null when there is nothing to do. */
  async current(state) {
    const now = await this.db.get('checkpoint'); const root = now && state.roots.find((r) => r.blockHash === now.blockHash);
    if (root) {
      const job = this.proofs ? await this.db.jobs.findOne({ key: `ethereum-execution:${now.block}` }) : null;
      const late = Date.now() - now.since > this.giveUpMinutes * 60_000; const proofOver = !this.proofs || root.executionProven || job?.status === 'failed';
      if (!late && !((root.dataAvailable || !this.postData) && proofOver)) return now;
    }
    const next = state.roots[0]; if (!next || (now && next.slot < now.slot + (this.every - 1) * EPOCH + 1)) return null;
    const row = { slot: next.slot, block: next.blockNumber, blockHash: next.blockHash, since: Date.now() }; await this.db.set('checkpoint', row); return row;
  }
  async tick() {
    if (!this.postData) return; const s = await this.lightClient.state(); if (!s?.roots.length) return; const cp = await this.current(s); if (!cp) return;
    const root = s.roots.find((r) => r.blockHash === cp.blockHash); if (root.dataAvailable) return;
    const r = await postBlockData(this.sender, this.program, (await this.beacon.blockAt(cp.slot)).body.execution_payload, root);
    await this.db.eth_updates.updateOne({ slot: cp.slot }, { $set: { data: { account: r.account, transactions: r.transactions, bytes: r.bytes, solanaTransactions: r.sent, signature: r.signature } } }, { upsert: true });
    await record(this.db, 'block-data', { block: cp.block, transactions: r.transactions, bytes: r.bytes, solanaTransactions: r.sent, account: r.account, signature: r.signature }); this.log(`block data: Ethereum block ${cp.block} on Solana, ${r.transactions} transactions, ${r.bytes} bytes in ${r.sent} Solana transactions`);
  }
}

/**
 * Posts one block's transactions and withdrawals. The program hashes them as they arrive and only
 * accepts the result if it matches the finalized header, so the poster is not trusted. The bytes
 * stay in Solana's transaction history (every one names `account`); the account itself is closed.
 */
export async function postBlockData(sender, program, payload, root) {
  const plan = planBlockData(payload.transactions); const me = sender.payer.publicKey; const background = true; const account = await sender.account(plan.space, { kind: 'data', background });
  try {
    await sender.send(program.dataBegin(account, me, plan.depth, plan.lanes), { cu: 40_000, background });
    // chunks of one lane go in order, lanes run side by side
    const lanes = Array.from({ length: plan.lanes }, (_, l) => plan.posts.filter((p) => p.lane === l)); let i = 0;
    const one = async (p) => {
      const ix = program.dataPost(account, me, p.lane, p.offset, p.bytes); const opt = { cu: 60_000, background, trial: p.offset === 0 }; // the chunk before is confirmed, so the order is certain
      try { await sender.send(ix, opt); } catch (e) { if (!/expired/.test(e.message)) throw e; try { await sender.send(ix, opt); } catch (x) { if (x.code !== 36) throw x; } } // 36: the first attempt landed after all
    };
    const runs = await Promise.allSettled(Array.from({ length: Math.min(8, lanes.length) }, async () => { while (i < lanes.length) for (const p of lanes[i++]) await one(p); })); const bad = runs.find((r) => r.status === 'rejected'); if (bad) throw bad.reason;
    const r = await sender.send(program.dataFinish(account, root.ring, payload.withdrawals), { cu: 200_000, background });
    return { account: account.toBase58(), transactions: plan.transactions, bytes: plan.bytes, sent: plan.posts.length + 4, signature: r.signature };
  } finally { await sender.close(account, 'data'); }
}
