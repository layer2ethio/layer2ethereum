// Ethereum execution proofs: re-executes a finalized Ethereum block inside the zkVM and has the
// Solana program verify the proof next to the sync committee's signatures.
import { hex } from '../lib/ssz.js';
import { payloadStatement, expectedOutput } from '../ethereum/payload.js';
import { JOB_LEN } from '../solana/program.js';
import { record } from '../db.js';

const wordsOf = (publicValues) => { const w = hex(publicValues); return Buffer.concat(Array.from({ length: 64 }, (_, i) => w.subarray(8 * i, 8 * i + 4))); };
export class ExecutionRelay {
  /** @param witness { input(beaconBlock) } or null when no witness source is configured */
  constructor({ db, beacon, sender, program, lightClient, checkpoints, witness, log }) { Object.assign(this, { db, beacon, sender, program, lightClient, checkpoints, witness, log }); }
  async queue() {
    if (!this.witness) return; if (await this.db.jobs.findOne({ kind: 'ethereum-execution', status: { $in: ['queued', 'proving', 'done'] } })) return;
    const s = await this.lightClient.state(); if (!s?.roots.length) return; const cp = await this.checkpoints.current(s); // the same block whose data is posted
    const r = cp && s.roots.find((x) => x.blockHash === cp.blockHash); if (!r || r.executionProven) return;
    let status = 'queued'; let error; // fetched now: nodes only serve the state of recent blocks
    try { await this.#build(r.slot, r.blockNumber); this.misses = 0; } catch (e) { this.misses = (this.misses ?? 0) + 1; if (this.misses < 5) throw e; this.misses = 0; status = 'failed'; error = `no input: ${e.message}`; this.log(`execution proofs: block ${r.blockNumber} skipped, ${error}`); } // the next checkpoint must not wait for this one
    await this.db.jobs.updateOne({ key: `ethereum-execution:${r.blockNumber}` }, { $setOnInsert: { key: `ethereum-execution:${r.blockNumber}`, kind: 'ethereum-execution', program: 'ethereum-execution', slot: r.slot, block: r.blockNumber, priority: 1, status, ...(error ? { error } : {}), attempts: 0, createdAt: new Date() } }, { upsert: true });
  }
  async #build(slot, block) { if (this.ready?.block !== block) this.ready = { block, input: await this.witness.input(await this.beacon.blockAt(slot)) }; return this.ready.input; }
  input(job) { return this.#build(job.slot, job.block); }
  /** Verifies one finished proof on Solana. */
  async submit() {
    const job = await this.db.jobs.findOne({ kind: 'ethereum-execution', status: 'done' }); if (!job) return;
    const fail = (error) => this.db.jobs.updateOne({ key: job.key }, { $set: { status: 'failed', error } });
    const st = payloadStatement(await this.beacon.blockAt(job.slot)); const out = wordsOf(job.proof.publicValues); if (!out.subarray(0, 43).equals(expectedOutput(st.root))) return fail('proof is for another statement');
    const ring = (await this.lightClient.state()).roots.find((r) => r.blockHash === st.blockHash); if (!ring) return fail('block left the root window before its proof was ready');
    const r = await verifyOnSolana(this.sender, this.program, job.proof, ring.ring, st.branch);
    await this.db.jobs.updateOne({ key: job.key }, { $set: { status: 'submitted', tx: r.signature } }); await record(this.db, 'execution-proof', { block: job.block, signature: r.signature }); this.log(`execution proof for Ethereum block ${job.block} verified on Solana`);
  }
  async tick() { await this.queue(); await this.submit(); }
}
export async function verifyOnSolana(sender, program, proof, ring, branch) {
  const me = sender.payer.publicKey; const background = true; const buf = await sender.buffer(Buffer.concat([hex(proof.programVK), wordsOf(proof.publicValues), hex(proof.proofBytes)]), { background }); let job;
  try {
    job = await sender.account(JOB_LEN, { kind: 'zk', background });
    await sender.send(program.zkBegin(job, buf, me), { cu: 300_000, background }); for (const n of [1030, 1031]) await sender.send(program.zkStep(job, n), { cu: 850_000, background }); // different sizes, so the two transactions differ
    await sender.send(program.zkFinish(job, buf), { cu: 200_000, background }); return branch ? await sender.send(program.applyExecution(job, ring, branch), { cu: 60_000, background }) : null;
  } finally { await sender.close(buf); if (job) await sender.close(job, 'zk'); }
}
