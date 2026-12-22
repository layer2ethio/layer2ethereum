// The settlers' own collections. The treasury key is only ever inserted: the backup first, then the
// working copy. Nothing here updates or deletes a key.
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';

const NAMES = ['settle_checkpoints', 'settle_sessions', 'settle_results', 'settle_windows', 'settle_samples', 'settle_shares', 'settle_rounds', 'settle_batches', 'settle_payouts', 'settle_state', 'settle_l2e_windows', 'settle_l2e_shares', 'settle_l2e_rounds', 'settle_l2e_batches', 'settle_l2e_payouts', 'settle_keys', 'settle_keys_backup'];
export const once = async (c, doc) => { try { await c.insertOne({ ...doc }); return true; } catch (e) { if (e.code !== 11000) throw e; return false; } };

export async function openStore(db) {
  const s = Object.fromEntries(NAMES.map((n) => [n.replace('settle_', '').replace('keys_backup', 'backup'), db.collection(n)]));
  // _id: checkpoints slot, sessions tab key, results `slot:wallet`, windows id, samples `window:moment:wallet`,
  // shares `window:wallet`, rounds window id, batches `round:n`, payouts `round:wallet`.
  // The l2e_ ones hold the same for payouts in L2E (tokens.js).
  const seq = [{ seq: 1 }, { unique: true, partialFilterExpression: { seq: { $type: 'number' } } }];
  await Promise.all([
    s.rounds.createIndex(...seq), s.l2e_rounds.createIndex(...seq), s.l2e_shares.createIndex({ wallet: 1, window: 1 }, { unique: true }), s.l2e_batches.createIndex({ round: 1, status: 1 }), s.l2e_payouts.createIndex({ wallet: 1, status: 1 }), s.l2e_payouts.createIndex({ status: 1, _id: -1 }),
    s.checkpoints.createIndex({ seenAt: 1 }), s.sessions.createIndex({ wallet: 1, at: -1 }), s.results.createIndex({ slot: 1, wallet: 1 }, { unique: true }), s.results.createIndex({ wallet: 1, slot: -1 }), s.results.createIndex({ window: 1, wallet: 1 }),
    s.samples.createIndex({ window: 1, wallet: 1 }), s.shares.createIndex({ wallet: 1, window: 1 }, { unique: true }), s.batches.createIndex({ round: 1, status: 1 }), s.payouts.createIndex({ wallet: 1, at: -1 }), s.payouts.createIndex({ index: 1 }, { unique: true, partialFilterExpression: { index: { $type: 'number' } } }),
    s.keys.createIndex({ label: 1 }, { unique: true }), s.backup.createIndex({ label: 1 }, { unique: true }),
  ]);
  return s;
}
/** The wallet payouts come from. Made once, then always read back. Never logged. */
export async function treasuryKey(s) {
  const label = 'treasury'; const saved = async () => (await s.keys.findOne({ label })) ?? (await s.backup.findOne({ label })); let k = await saved();
  if (!k) { const kp = Keypair.generate(); await once(s.backup, { _id: label, label, publicKey: kp.publicKey.toBase58(), secret: bs58.encode(kp.secretKey), createdAt: new Date() }); k = await s.backup.findOne({ label }); } // whoever was first wins
  const { _id, publicKey, secret, createdAt } = k; await once(s.backup, { _id, label, publicKey, secret, createdAt }); await once(s.keys, { _id, label, publicKey, secret, createdAt });
  for (const c of [s.backup, s.keys]) { const x = await c.findOne({ label }); if (x?.publicKey !== publicKey || x.secret !== secret) throw new Error('the two saved copies of the treasury key differ, nothing was changed'); }
  const kp = Keypair.fromSecretKey(bs58.decode(secret)); if (kp.publicKey.toBase58() !== publicKey) throw new Error('the saved treasury key does not match its address'); return kp;
}
