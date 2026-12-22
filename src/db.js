// MongoDB. One database for this app, only collections created here are touched.
import { MongoClient } from 'mongodb';

export async function openDb(url, name) {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 15_000 }); await client.connect(); const db = client.db(name);
  const c = Object.fromEntries(['wallet', 'spending', 'accounts', 'state', 'deposits', 'exits', 'exit_proofs', 'eth_updates', 'solana_blocks', 'validator_sets', 'jobs', 'rentals', 'events'].map((n) => [n, db.collection(n)]));
  await Promise.all([
    c.deposits.createIndex({ index: 1 }, { unique: true }), c.exits.createIndex({ exitId: 1 }, { unique: true }), c.eth_updates.createIndex({ slot: 1 }, { unique: true }),
    c.jobs.createIndex({ status: 1, createdAt: 1 }), c.jobs.createIndex({ key: 1 }, { unique: true }), c.rentals.createIndex({ instanceId: 1 }, { unique: true }), c.events.createIndex({ at: -1 }), c.exit_proofs.createIndex({ exitId: 1, blockHash: 1 }), c.validator_sets.createIndex({ epoch: 1 }, { unique: true }),
  ]);
  return { client, db, ...c, get: async (k) => (await c.state.findOne({ _id: k }))?.value, set: (k, value) => c.state.updateOne({ _id: k }, { $set: { value, at: new Date() } }, { upsert: true }) };
}
/** Public activity feed of the service. */
export const record = (db, type, data) => db.events.insertOne({ type, at: new Date(), ...data }).catch(() => {});

/** The prover manager's store on Mongo. Proof inputs are rebuilt on demand, not stored. */
export class MongoProverStore {
  constructor(db, inputs) { this.db = db; this.inputs = inputs; }
  active() { return this.db.rentals.findOne({ endedAt: { $exists: false } }); }
  add(r) { return this.db.rentals.insertOne({ ...r }); } all() { return this.db.rentals.find().toArray(); }
  update(id, set) { return this.db.rentals.updateOne({ instanceId: id }, { $set: set }); }
  async nextJob() { const j = await this.db.jobs.findOne({ status: 'queued' }, { sort: { priority: -1, createdAt: 1 } }); return j && { id: j.key, program: j.program, attempts: j.attempts, input: () => this.inputs(j) }; }
  async job(id) { return this.db.jobs.findOne({ key: id }); }
  updateJob(id, set) { return this.db.jobs.updateOne({ key: id }, { $set: set }); }
}
