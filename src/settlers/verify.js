// The check itself. The same file runs in the settler's browser tab and in the service.
//
// Given a light client finality update and the 512 public keys of the sync committee, it proves to
// whoever runs it that at least two thirds of that committee signed a header which names the
// finalized block. Nothing here trusts the sender of the data, except for the committee root,
// which the caller must know from somewhere else.
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { branchRoot, committeeRoot, executionLeaves, headerRoot, hex, merkleize, signingRoot } from '../lib/ssz.js';

export const FORK = '0x06000000'; // Fulu, as in solana/program.js
export const GENESIS_ROOT = '0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95';
export const GENESIS = 1606824023; export const SLOT = 12; export const EPOCH = 32;
export const SIGNERS = 512; export const QUORUM = 342; export const PERIOD = 8192;
const DST = 'BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_'; const G1 = bls.G1.Point; const Sig = bls.longSignatures;
export const FINALIZED = { depth: 7, index: 41 }; export const EXECUTION = { depth: 4, index: 9 }; // generalized indices 169 and 25

export class CheckError extends Error { constructor(step, m) { super(m); this.step = step; } }
const need = (ok, step, m) => { if (!ok) throw new CheckError(step, m); };
const is = (v, bytes) => typeof v === 'string' && new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v);
const hx = (b) => '0x' + hex(b).toString('hex'); const same = (a, b) => a.toString('hex') === b.toString('hex');
const int = (v) => { const n = /^\d{1,15}$/.test(String(v)) ? Number(v) : NaN; need(Number.isSafeInteger(n), 'shape', 'a number is malformed'); return n; };
export const periodOf = (slot) => Math.floor(Number(slot) / PERIOD);
export const bitsOf = (h) => [...hex(h)].flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> i) & 1));

/**
 * Turns the 512 keys into curve points, once per committee, after their hash matched `root`.
 * Points are checked against the known root, so their subgroup does not have to be checked again.
 */
export class Committee {
  constructor(json, root) {
    need(Array.isArray(json?.pubkeys) && json.pubkeys.length === SIGNERS && json.pubkeys.every((k) => is(k, 48)) && is(json.aggregate_pubkey, 48), 'committee', 'the committee is malformed');
    need(is(root, 32) && '0x' + committeeRoot(json).toString('hex') === root.toLowerCase(), 'committee', 'these keys are not the known committee');
    this.root = root.toLowerCase(); this.keys = json.pubkeys; this.points = [];
  }
  point(i) { return (this.points[i] ??= G1.fromBytes(Uint8Array.from(hex(this.keys[i])))); }
}
/**
 * @param onSigners (indices) after those signers' keys were really added up
 * @param pause awaited between groups, so a page can follow along
 * @returns what was proven, with the signers' aggregate public key
 */
export async function verifyUpdate(update, committee, { onSigners, pause, group = 8 } = {}) {
  const att = update?.attested_header?.beacon; const fin = update?.finalized_header?.beacon; const ex = update?.finalized_header?.execution; const agg = update?.sync_aggregate;
  need(att && fin && ex && agg, 'shape', 'the update is incomplete'); for (const h of [att, fin]) { int(h.slot); int(h.proposer_index); need(is(h.parent_root, 32) && is(h.state_root, 32) && is(h.body_root, 32), 'shape', 'a header is malformed'); }
  need(is(agg.sync_committee_bits, 64) && is(agg.sync_committee_signature, 96), 'shape', 'the signature is malformed');
  need(Array.isArray(update.finality_branch) && update.finality_branch.length === FINALIZED.depth && update.finality_branch.every((x) => is(x, 32)), 'finality', 'the finality branch is malformed');
  const xb = update.finalized_header.execution_branch; need(Array.isArray(xb) && xb.length === EXECUTION.depth && xb.every((x) => is(x, 32)), 'execution', 'the execution branch is malformed');
  need(int(update.signature_slot) > int(att.slot) && int(att.slot) >= int(fin.slot), 'shape', 'the slots are out of order');

  const bits = bitsOf(agg.sync_committee_bits); const signers = bits.flatMap((b, i) => (b ? [i] : [])); need(signers.length >= QUORUM, 'quorum', `only ${signers.length} of ${SIGNERS} signed`);
  let sum = G1.ZERO; for (let i = 0; i < signers.length; i += group) { const part = signers.slice(i, i + group); for (const k of part) sum = sum.add(committee.point(k)); onSigners?.(part); if (pause) await pause(); }

  let ok = false; const message = signingRoot(att, FORK, GENESIS_ROOT);
  try { const s = Sig.Signature.fromBytes(Uint8Array.from(hex(agg.sync_committee_signature))); s.assertValidity(); ok = Sig.verify(s, bls.G2.hashToCurve(Uint8Array.from(message), { DST }), sum); } catch { ok = false; } need(ok, 'signature', 'the signature does not match');

  const finalized = headerRoot(fin); need(same(branchRoot(finalized, update.finality_branch, FINALIZED.index), hex(att.state_root)), 'finality', 'the finalized block is not the one that was signed for');
  let leaf; try { leaf = merkleize(executionLeaves(ex), 32); } catch { need(false, 'execution', 'the block header is malformed'); }
  need(same(branchRoot(leaf, xb, EXECUTION.index), hex(fin.body_root)), 'execution', 'the block does not belong to the finalized header');
  return { slot: int(fin.slot), block: int(ex.block_number), blockHash: hx(ex.block_hash), stateRoot: hx(ex.state_root), root: '0x' + finalized.toString('hex'), period: periodOf(update.signature_slot), participants: signers.length, aggregate: Uint8Array.from(sum.toBytes(true)) };
}

/** The part of the Solana program's state account this check needs. Layout: solana/program.js readState. */
export function readProgramState(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength); const q = (o) => Number(v.getBigUint64(o, true)); const x = (a) => '0x' + [...d.subarray(a, a + 32)].map((b) => b.toString(16).padStart(2, '0')).join(''); const period = q(40); const roots = [];
  for (let i = 0; i < Math.min(q(160), 64); i++) { const o = 1304 + 136 * i; roots.push({ slot: q(o), blockNumber: q(o + 8), stateRoot: x(o + 16), blockHash: x(o + 48) }); }
  return { finalizedSlot: q(32), committees: { [period]: x(48), [period + 1]: x(80) }, roots };
}
/** 'same', 'missing' while Solana has not stored this block, or a CheckError when it holds another one. */
export function compareWithSolana(state, seen) {
  const r = state.roots.find((x) => x.slot === seen.slot); if (!r) return 'missing';
  need(r.stateRoot === seen.stateRoot && r.blockHash === seen.blockHash && r.blockNumber === seen.block, 'solana', 'Solana holds another block for this checkpoint'); return 'same';
}
/** When the checkpoint after this one can be seen: two epochs behind the chain's head. */
export const nextCheckpointAt = (slot) => (GENESIS + (Number(slot) + 3 * EPOCH + 2) * SLOT) * 1000;
