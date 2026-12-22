// Finds every new finalized checkpoint, works out the expected answer once, and counts settlers.
import { PublicKey } from '@solana/web3.js';
import { committeeRoot } from '../lib/ssz.js';
import { Committee, periodOf, readProgramState, verifyUpdate, nextCheckpointAt } from './verify.js';
import { SESSION_SECONDS, SOLANA, ethAddress, resultMessage, startMessage, toHex, verify, workValue } from './message.js';
import { windowOf } from './windows.js';
import { once } from './store.js';

export const GRACE = 120_000; // an answer is late this long after the next checkpoint was seen
/** A refusal the browser may show. */
export class Refused extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
const refuse = (m, s) => { throw new Refused(m, s); };
const key32 = (v) => { try { if (typeof v !== 'string' || v.length < 32 || v.length > 44) return null; const k = new PublicKey(v); return k.toBase58() === v ? k : null; } catch { return null; } };

export class Checkpoints {
  /** @param token () => the token address or '' @param program () => the program's state account bytes, or null */
  constructor({ store, beacon, token = () => '', program = async () => null, origins, bridge = () => '', now = () => Date.now(), log = () => {} }) { Object.assign(this, { store, beacon, token, program, origins, bridge, now, log }); this.cache = new Map(); this.tries = new Map(); }

  // ------------------------------------------------------------------ new checkpoints
  async latest() { return this.store.checkpoints.findOne({}, { sort: { _id: -1 } }); }
  /** Moment the token was first known. Checkpoints before it never count for a payout. */
  async tokenSince() { const ca = this.token(); if (!ca) return null; await once(this.store.state, { _id: `token:${ca}`, at: this.now() }); return (await this.store.state.findOne({ _id: `token:${ca}` })).at; }
  async tick() {
    await this.#close(); const u = await this.beacon.finality(); const last = await this.latest(); const slot = Number(u?.finalized_header?.beacon?.slot); if (!Number.isSafeInteger(slot) || (last && slot <= last._id)) return false;
    const period = periodOf(u.signature_slot); const committee = await this.committee(period); this.keys = this.keys?.root === committee.root ? this.keys : new Committee(committee, committee.root); const v = await verifyUpdate(u, this.keys);
    const at = this.now(); const since = await this.tokenSince();
    const made = await once(this.store.checkpoints, { _id: v.slot, slot: v.slot, block: v.block, blockHash: v.blockHash, stateRoot: v.stateRoot, root: v.root, period, participants: v.participants, aggregate: toHex(v.aggregate), update: u, window: windowOf(at).id, rewarded: since !== null && at >= since, seenAt: at, closesAt: null });
    await this.#close(); if (made) this.log(`settlers: checkpoint ${v.slot}, Ethereum block ${v.block}, ${v.participants} signers`); return made;
  }
  /** A checkpoint closes two minutes after the next one was seen. Runs again safely after a crash. */
  async #close() {
    const last = await this.latest(); if (!last) return;
    for (const c of await this.store.checkpoints.find({ closesAt: null, _id: { $lt: last._id } }).toArray()) { const next = await this.store.checkpoints.findOne({ _id: { $gt: c._id } }, { sort: { _id: 1 } }); await this.store.checkpoints.updateOne({ _id: c._id, closesAt: null }, { $set: { closesAt: next.seenAt + GRACE } }); }
  }
  /** Public keys of one committee. With the program live they must match what Solana holds. */
  async committee(period) {
    const _id = `committee:${period}`; let c = this.cache.get(period) ?? (await this.store.state.findOne({ _id }));
    if (!c) {
      const data = await this.program().catch(() => null); const known = data && readProgramState(data).committees[period]; const match = (x) => x && (!known || /^0x0+$/.test(known) || '0x' + committeeRoot(x).toString('hex') === known); let json;
      const [prev] = await this.beacon.updates(period - 1).catch(() => []); if (prev && periodOf(prev.attested_header.beacon.slot) === period - 1 && match(prev.next_sync_committee)) json = prev.next_sync_committee;
      if (!json) { const b = await this.beacon.bootstrap(await this.beacon.finalizedRoot()); if (periodOf(b.header.beacon.slot) === period && match(b.current_sync_committee)) json = b.current_sync_committee; } if (!json) throw new Error(`no source returned sync committee ${period}`);
      c = { _id, period, root: '0x' + committeeRoot(json).toString('hex'), pubkeys: json.pubkeys, aggregate_pubkey: json.aggregate_pubkey }; new Committee(c, c.root); await once(this.store.state, c);
    }
    this.cache.set(period, c); for (const k of this.cache.keys()) if (k < period - 1) this.cache.delete(k); return { period, root: c.root, pubkeys: c.pubkeys, aggregate_pubkey: c.aggregate_pubkey };
  }
  /** Checkpoints that still take answers, newest first. */
  async open() { const t = this.now(); return (await this.store.checkpoints.find({ $or: [{ closesAt: null }, { closesAt: { $gt: t } }] }).sort({ _id: -1 }).limit(3).toArray()); }
  nextAt(c) { return c ? nextCheckpointAt(c._id) : null; }

  // ------------------------------------------------------------------ settlers
  #origin(o) { return typeof o === 'string' && this.origins.includes(o); }
  /** Stores the wallet's one signed message. A second copy of the same message changes nothing. */
  async start(b) {
    const wallet = key32(b?.wallet); const tab = key32(b?.tabKey); if (!wallet || !tab || wallet.equals(tab)) refuse('That wallet address is not valid.'); if (!this.#origin(b.origin)) refuse('This message was signed for another site.');
    const eth = b.eth ? ethAddress(b.eth) : ''; if (eth === null || (b.eth && eth !== b.eth)) refuse('That Ethereum address is not valid.'); if (eth && eth.toLowerCase() === String(this.bridge()).toLowerCase()) refuse('Use your own Ethereum address.');
    const now = this.now(); const left = Number.isSafeInteger(b.expires) ? b.expires - now / 1000 : NaN; if (!(left > 0 && left <= SESSION_SECONDS + 300)) refuse('That signature has expired. Sign again.');
    if (!/^[0-9a-f]{128}$/.test(b.signature ?? '') || !verify(startMessage({ wallet: b.wallet, tabKey: b.tabKey, eth, origin: b.origin, expires: b.expires }), b.signature, wallet.toBytes())) refuse('The wallet signature does not match.', 401);
    await once(this.store.sessions, { _id: b.tabKey, wallet: b.wallet, eth, origin: b.origin, expires: b.expires, signature: b.signature, at: now });
    const s = await this.store.sessions.findOne({ _id: b.tabKey }); if (s.wallet !== b.wallet || s.signature !== b.signature) refuse('Start again in this tab.', 409); return { wallet: b.wallet, eth, expires: b.expires };
  }
  /** Counts one checkpoint for one wallet, once. */
  async result(b) {
    if (!key32(b?.tabKey) || !Number.isSafeInteger(b.slot) || b.slot < 0 || !/^[0-9a-f]{64}$/.test(b.value ?? '') || !/^0x[0-9a-f]{64}$/.test(b.root ?? '') || !SOLANA.includes(b.solana) || !/^[0-9a-f]{128}$/.test(b.signature ?? '')) refuse('That result is malformed.');
    const s = await this.store.sessions.findOne({ _id: b.tabKey }); const now = this.now(); if (!s) refuse('Sign with your wallet first.', 401); if (s.expires * 1000 <= now) refuse('Your signature has expired. Sign again.', 401);
    const wallet = new PublicKey(s.wallet).toBytes(); if (!verify(resultMessage({ wallet: s.wallet, ...b }), b.signature, new PublicKey(b.tabKey).toBytes())) refuse('The tab signature does not match.', 401);
    const c = await this.store.checkpoints.findOne({ _id: b.slot }); if (!c) refuse('This checkpoint is not known.', 404); if (c.closesAt !== null && c.closesAt <= now) refuse('This checkpoint is closed.', 409);
    // a few honest retries are fine, guessing is not
    const t = `${b.tabKey}:${b.slot}`; if ((this.tries.get(t) ?? 0) >= 5) refuse('Too many wrong answers for this checkpoint.', 429);
    if (b.root !== c.root || b.value !== workValue(new Uint8Array(Buffer.from(c.aggregate, 'hex')), wallet, c._id)) { if (this.tries.size > 50_000) this.tries.clear(); this.tries.set(t, (this.tries.get(t) ?? 0) + 1); refuse('The result does not match.', 422); }
    const fresh = await once(this.store.results, { _id: `${c._id}:${s.wallet}`, slot: c._id, wallet: s.wallet, window: c.window, rewarded: c.rewarded, solana: b.solana, tabKey: b.tabKey, at: now });
    return { counted: fresh, checkpoints: await this.count(s.wallet) };
  }
  count(wallet) { return this.store.results.countDocuments({ wallet }); }
}
