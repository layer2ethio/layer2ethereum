// Instruction builders and account readers for the judge program.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { hashToG2Hints } from '../lib/bls-hints.js';
import { executionLeaves, headerBytes, hex, signingRoot, u64le, committeeRoot } from '../lib/ssz.js';

export const FULU = '0x06000000';
export const GVR = '0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95';
export const COMMITTEE_LEN = 176 + 512 * 96;
export const BUF_HEAD = 40;
export const STATE_LEN = 280 + 1024 + 64 * 136;
export const DEFAULT_EXIT_WAIT = 24 * 3600; // seconds an exit waits when its root has no execution proof
export const DATA_HEAD = 96;
export const LANE = 1328;
export const ZK_OPS = 2058;
export const JOB_LEN = 360 + 40 * 241;
export const UPDATE_LEN = 8 + 112 * 2 + 224 + 128 + 544 + 64 + 96 + 578 + 1 + 32 + 192;
export const SLOTS_PER_PERIOD = 8192;

const u16le = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

export const ERRORS = {
  1: 'BadInstruction', 2: 'NotSigner', 3: 'BadAccount', 4: 'AlreadyInitialised', 5: 'NotUpgradeAuthority', 6: 'BadLength',
  10: 'BadCommittee', 11: 'CommitteeIncomplete', 12: 'WrongPeriod', 13: 'LowParticipation', 14: 'BadSignature', 15: 'BadBranch',
  16: 'NotNewer', 17: 'BadSlotOrder', 18: 'FutureSlot', 20: 'BadProof', 21: 'ValueMismatch', 22: 'UnknownRoot', 23: 'Replayed',
  24: 'Paused', 25: 'Insolvent', 26: 'CapExceeded', 27: 'AmountTooSmall', 28: 'BadRecipient', 29: 'Overflow', 30: 'WrongEpoch',
  31: 'NotSorted', 32: 'BadVoteAccount', 33: 'NotBetter', 34: 'NotProven', 35: 'TooEarly', 36: 'OutOfOrder', 37: 'KeyNotSet', 100: 'CurveError', 101: 'BadHint',
};

/** Bytes the program expects for one light client update (beacon API JSON in, see lc.rs `up`). */
export function encodeUpdate(u) {
  const bits = hex(u.sync_aggregate.sync_committee_bits);
  const next = u.next_sync_committee;
  return Buffer.concat([
    u64le(u.signature_slot), headerBytes(u.attested_header.beacon), headerBytes(u.finalized_header.beacon),
    ...u.finality_branch.map(hex), ...u.finalized_header.execution_branch.map(hex), ...executionLeaves(u.finalized_header.execution),
    bits, hex(u.sync_aggregate.sync_committee_signature), hashToG2Hints(signingRoot(u.attested_header.beacon, FULU, GVR)),
    Buffer.from([next ? 1 : 0]), next ? committeeRoot(next) : Buffer.alloc(32),
    ...(next ? u.next_sync_committee_branch.map(hex) : [Buffer.alloc(192)]),
  ]);
}
/** Proof lists: count u8 | (len u16 | node)* */
export function encodeProof(nodes) {
  return Buffer.concat([Buffer.from([nodes.length]), ...nodes.flatMap((n) => { const b = hex(n); return [u16le(b.length), b]; })]);
}

export class Program {
  constructor(id) {
    this.id = new PublicKey(id);
    const pda = (...s) => PublicKey.findProgramAddressSync(s.map((x) => (typeof x === 'string' ? Buffer.from(x) : x)), this.id)[0];
    this.pda = pda;
    this.state = pda('state'); this.outbox = pda('outbox'); this.vault = pda('vault');
    this.programData = PublicKey.findProgramAddressSync([this.id.toBuffer()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0];
  }
  recorder(writer) { return this.pda('rec', writer.toBuffer()); }
  nullifier(id) { return this.pda('null', u64le(BigInt(id) / 8192n)); }
  ix(n, keys, ...data) { return new TransactionInstruction({ programId: this.id, keys, data: Buffer.concat([Buffer.from([n]), ...data]) }); }

  init({ payer, bridge, cap, capAuthority, exitWait = DEFAULT_EXIT_WAIT, header, committeeRoot: root, branch }) {
    return this.ix(0, [w(payer, true), w(this.state), w(this.outbox), w(this.vault), r(this.programData), r(SystemProgram.programId)],
      hex(bridge), u64le(cap), capAuthority.toBuffer(), u64le(exitWait), headerBytes(header), root, ...branch.map(hex));
  }
  writeBuffer(buf, writer, offset, bytes) { return this.ix(1, [w(buf), r(writer, true)], u16le(offset), bytes); }
  closeBuffer(buf, writer) { return this.ix(2, [w(buf), w(writer, true)]); }
  loadCommittee(acc, writer, period, start, keys) { return this.ix(3, [w(acc), r(writer, true)], u64le(period), u16le(start), ...keys.map(hex)); }
  verifyCommittee(acc) { return this.ix(4, [w(acc), r(this.state)]); }
  closeCommittee(acc, writer) { return this.ix(5, [w(acc), r(this.state), w(writer)]); }
  update(acc, buf) { return this.ix(6, [w(this.state), r(acc), r(buf)]); }
  deposit(from, amount, ethRecipient) {
    return this.ix(7, [w(from, true), w(this.state), w(this.outbox), w(this.vault), r(SystemProgram.programId)], u64le(amount), hex(ethRecipient));
  }
  waiting(id) { return this.pda('wait', u64le(id)); }
  requestExit({ buf, payer, ring, id, amount, recipient }) {
    return this.ix(21, [w(this.state), r(recipient), w(this.waiting(id)), r(buf), w(payer, true), r(SystemProgram.programId)], u16le(ring), u64le(id), u64le(amount));
  }
  exit({ buf, payer, ring, id, amount, recipient, waited = false }) {
    return this.ix(8, [w(this.state), w(this.vault), w(recipient), w(this.nullifier(id)), r(buf), w(payer, true), r(SystemProgram.programId), ...(waited ? [w(this.waiting(id))] : [])],
      u16le(ring), u64le(id), u64le(amount));
  }
  checkSolvency(buf, ring) { return this.ix(9, [w(this.state), r(buf)], u16le(ring)); }
  setCap(authority, cap, newAuthority) { return this.ix(10, [w(this.state), r(authority, true)], u64le(cap), newAuthority.toBuffer()); }
  donate(from, amount) { return this.ix(11, [w(from, true), w(this.state), w(this.vault), r(SystemProgram.programId)], u64le(amount)); }
  touch() { return this.ix(12, [w(this.outbox)]); }
  recBegin(writer) { return this.ix(13, [w(this.recorder(writer)), w(writer, true), r(SystemProgram.programId)]); }
  recAppend(writer, votes) { return this.ix(14, [w(this.recorder(writer)), r(writer, true), ...votes.map((v) => r(v))]); }
  zkBegin(job, buf, writer) { return this.ix(16, [w(job), r(buf), r(writer, true)]); }
  zkStep(job, n) { return this.ix(17, [w(job)], u16le(n)); }
  zkFinish(job, buf) { return this.ix(18, [w(job), r(buf)]); }
  applyExecution(job, ring, branch) { return this.ix(19, [w(this.state), r(job)], u16le(ring), ...branch); }
  zkClose(job, writer) { return this.ix(20, [w(job), w(writer, true)]); }
  dataBegin(job, writer, depth, lanes) { return this.ix(22, [w(job), r(writer, true)], Buffer.from([depth, lanes])); }
  dataPost(job, writer, lane, offset, bytes) { const o = Buffer.alloc(4); o.writeUInt32LE(offset); return this.ix(23, [w(job), r(writer, true)], Buffer.from([lane]), o, bytes); }
  dataFinish(job, ring, withdrawals) { return this.ix(24, [w(this.state), r(job)], u16le(ring), ...withdrawals.flatMap((x) => [u64le(x.index), u64le(x.validator_index), hex(x.address), u64le(x.amount)])); }
  dataClose(job, writer) { return this.ix(25, [w(job), w(writer, true)]); }
  recFinish(writer) { return this.ix(15, [r(this.recorder(writer)), w(this.outbox)]); }
}

export function readState(d) {
  d = Buffer.from(d); const q = (o) => d.readBigUInt64LE(o); const x = (a, b) => '0x' + d.subarray(a, b).toString('hex');
  const count = Number(q(160)); const roots = [];
  for (let i = 0; i < Math.min(count, 64); i++) {
    const o = 1304 + 136 * i;
    roots.push({ ring: i, slot: Number(q(o)), blockNumber: Number(q(o + 8)), stateRoot: x(o + 16, o + 48), blockHash: x(o + 48, o + 80), timestamp: Number(q(o + 80)), executionProven: q(o + 88) === 1n, dataAvailable: q(o + 96) === 1n });
  }
  roots.sort((a, b) => b.slot - a.slot);
  return {
    paused: d[1] === 1, bridge: x(8, 28), finalizedSlot: Number(q(32)), period: Number(q(40)), currentCommitteeRoot: x(48, 80), nextCommitteeRoot: x(80, 112),
    depositCount: Number(q(112)), deposited: q(120), released: q(128), cap: q(136), mintedSeen: q(144), mintedBlock: Number(q(152)), updates: count,
    capAuthority: new PublicKey(d.subarray(168, 200)), bootRoot: x(200, 232), bootSlot: Number(q(232)), executionBlock: Number(q(240)), executionCount: Number(q(248)), exitWait: Number(q(256)), dataCount: Number(q(264)), dataBlock: Number(q(272)), roots,
  };
}
/** Upgrade authority from the loader's program data account; null when the program is immutable. */
export function readUpgradeAuthority(d) { d = Buffer.from(d); if (d.readUInt32LE(0) !== 3) throw new Error('not a program data account'); return d[12] === 1 ? new PublicKey(d.subarray(13, 45)).toBase58() : null; }
export function readOutbox(d) {
  d = Buffer.from(d); const q = (o) => d.readBigUInt64LE(o); const x = (a, b) => '0x' + d.subarray(a, b).toString('hex');
  return {
    lastSlot: Number(q(8)), depositCount: Number(q(16)), deposited: q(24), depositRoot: x(32, 64),
    set: { epoch: Number(q(64)), count: Number(q(72)), total: q(80), recorded: q(88), root: x(96, 128), aggregate: x(128, 224) },
  };
}
