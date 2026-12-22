// Vault, exits, solvency and deposits against the real program.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { Bench, code, fixture } from './helpers/deploy.js';
import { Keypair } from './helpers/svm.js';
import { Committee, bootstrap, update } from './helpers/beacon.js';
import { encodeProof, encodeUpdate, readOutbox, readState } from '../src/solana/program.js';
import { DepositTree } from '../src/lib/deposits.js';

const ex = fixture('ethereum/exits.json'); const mainnet = fixture('ethereum/mainnet-proof.json'); const period = 1950; const S0 = period * 8192;
const A = new Committee('a'); const B = new Committee('b'); const C = new Committee('c');
const exec = (o = {}) => ({ state_root: ex.stateRoot, block_hash: ex.blockHash, block_number: String(ex.blockNumber), ...o });
const NOW = 1606824023 + 12 * (S0 + 3 * 8192);
const boot = bootstrap(S0 + 32, A);
const ONE = 1_000_000_000n;

function setup({ deposit = 2n * ONE, cap = 10n * ONE, root = {} } = {}) {
  const b = new Bench(); b.time(NOW);
  const r = b.init(boot, { bridge: ex.bridge, cap }); assert.ok(r.ok, r.logs.join('\n'));
  if (deposit) assert.ok(b.s.send(b.p.deposit(b.me, deposit, '0x' + 'aa'.repeat(20))).ok);
  b.cA = b.committee(A.json, period); assert.ok(b.cA.r.ok, b.cA.r.logs.join('\n'));
  const u = b.s.send(b.p.update(b.cA.a, b.buffer(encodeUpdate(update({ signer: A, finalizedSlot: S0 + 64, exec: exec(root), absent: [3, 100, 511] }))))); assert.ok(u.ok, u.logs.join('\n'));
  return b;
}
const proofs = (i, o = {}) => Buffer.concat([encodeProof(o.account ?? ex.accountProof), encodeProof(o.minted ?? ex.mintedProof), encodeProof(o.exit ?? ex.exits[i].proof)]);
const doExit = (b, i, o = {}) => b.s.send(b.p.exit({ buf: b.buffer(proofs(i, o)), payer: b.me, ring: o.ring ?? 0, id: o.id ?? ex.exits[i].id, amount: o.amount ?? ex.exits[i].amount, recipient: o.recipient ?? new PublicKey(ex.exits[i].recipient) }));
const st = (b) => readState(b.data(b.p.state));

test('releases SOL for proven burns, once each', () => {
  const b = setup(); const v0 = b.s.balance(b.p.vault);
  const r = doExit(b, 0); assert.ok(r.ok, r.logs.join('\n')); console.log('  exit CU', r.cu);
  assert.equal(b.s.balance(new PublicKey(ex.exits[0].recipient)), 300_000_000n); assert.equal(v0 - b.s.balance(b.p.vault), 300_000_000n);
  assert.equal(code(doExit(b, 0)), 23, 'replayed exit');
  assert.ok(doExit(b, 1).ok); assert.equal(st(b).released, 500_000_000n); assert.equal(st(b).paused, false);
});
test('rejects exits that do not match the burn', () => {
  const b = setup();
  assert.equal(code(doExit(b, 0, { amount: 300_000_001 })), 21);
  assert.equal(code(doExit(b, 0, { recipient: Keypair.generate().publicKey })), 21);
  assert.equal(code(doExit(b, 0, { id: 1 })), 20);
  assert.equal(code(doExit(b, 0, { exit: ex.exits[1].proof })), 20);
  assert.equal(code(doExit(b, 0, { ring: 1 })), 22);
  const bad = [...ex.exits[0].proof]; bad[bad.length - 1] = bad.at(-1).slice(0, -2) + (bad.at(-1).endsWith('00') ? '01' : '00');
  assert.equal(code(doExit(b, 0, { exit: bad })), 20);
  assert.equal(code(doExit(b, 0, { account: ex.mintedProof })), 20);
  assert.equal(code(doExit(b, 0, { exit: [] })), 20);
  assert.equal(st(b).released, 0n);
});
test('rejects a proof against a state root that is not finalized', () => {
  const b = setup({ root: { state_root: '0x' + '12'.repeat(32) } }); assert.equal(code(doExit(b, 0)), 20);
});
test('pauses all exits when more is minted than deposited, and recovers only with real SOL', () => {
  const b = setup({ deposit: ONE - 1n }); // 1 lamport short of the 1 SOL minted
  const r = doExit(b, 0); assert.ok(r.ok, 'the pause itself must be stored'); assert.match(r.logs.join(), /Program data/);
  assert.equal(st(b).paused, true); assert.equal(st(b).released, 0n); assert.equal(b.s.balance(new PublicKey(ex.exits[0].recipient)), 0n);
  assert.equal(code(b.s.send(b.p.deposit(b.me, ONE, '0x' + 'aa'.repeat(20)))), 24);
  assert.ok(b.s.send(b.p.donate(b.me, 1n)).ok); assert.ok(doExit(b, 0).ok); assert.equal(st(b).paused, false); assert.equal(st(b).released, 300_000_000n);
});
test('anyone can trip the solvency check without an exit', () => {
  const b = setup({ deposit: 5_000_000n }); assert.ok(b.s.send(b.p.checkSolvency(b.buffer(proofs(0)), 0)).ok); assert.equal(st(b).paused, true);
});
test('deposits: tree root, cap, minimum, pause and totals', () => {
  const b = setup({ deposit: 0n, cap: 3n * ONE }); const t = new DepositTree();
  const dep = (amount, to = '0x' + 'cd'.repeat(20)) => b.s.send(b.p.deposit(b.me, amount, to));
  for (const a of [ONE, 1_000_000n, 77_000_000n, 5_000_000n, 9_000_000n]) {
    const r = dep(a); assert.ok(r.ok, r.logs.join('\n')); t.add(a, '0x' + 'cd'.repeat(20));
    const o = readOutbox(b.data(b.p.outbox)); assert.equal(o.depositRoot, t.root()); assert.equal(o.depositCount, t.leaves.length);
  }
  assert.equal(code(dep(999_999n)), 27); assert.equal(code(dep(2n * ONE)), 26); assert.equal(code(dep(ONE, '0x' + '00'.repeat(20))), 28);
  const spare = b.s.balance(b.p.vault) - st(b).deposited; assert.ok(spare > 0n && spare < 2_000_000n, 'vault holds the deposits plus its own rent');
});
test('the cap key can change the cap and nothing else, and can be burned', () => {
  const b = setup(); const x = Keypair.generate(); const zero = new PublicKey(Buffer.alloc(32));
  assert.equal(code(b.s.send(b.p.setCap(x.publicKey, 1n, x.publicKey), [x])), 2);
  assert.ok(b.s.send(b.p.setCap(b.me, 5n, zero)).ok); assert.equal(st(b).cap, 5n); assert.equal(code(b.s.send(b.p.setCap(b.me, 6n, zero))), 2);
});
test('committee rotation across periods, and a skipped period is refused', () => {
  const b = setup();
  const up = (acc, o) => b.s.send(b.p.update(acc, b.buffer(encodeUpdate(update({ exec: exec(), ...o })))));
  assert.ok(up(b.cA.a, { signer: A, finalizedSlot: S0 + 128, next: B }).ok);
  // period + 1 signed by the old committee: refused
  assert.equal(code(up(b.cA.a, { signer: A, finalizedSlot: S0 + 8192 + 64 })), 10);
  const cB = b.committee(B.json, period + 1); assert.ok(cB.r.ok);
  assert.ok(up(cB.a, { signer: B, finalizedSlot: S0 + 8192 + 64, next: C }).ok); assert.equal(st(b).period, period + 1);
  assert.equal(code(up(b.cA.a, { signer: A, finalizedSlot: S0 + 200 })), 12, 'old committee is retired');
  assert.ok(b.s.send(b.p.closeCommittee(b.cA.a, b.me)).ok); assert.equal(b.s.account(b.cA.a), null);
  assert.equal(code(b.s.send(b.p.closeCommittee(cB.a, b.me))), 12, 'the committee in use cannot be closed');
  // next committee offered with a finalized block from another period
  assert.equal(code(up(cB.a, { signer: B, finalizedSlot: S0 + 8192 + 8100, attestedSlot: S0 + 2 * 8192 - 1, signatureSlot: S0 + 2 * 8192 + 5 })), 10);
});
test('buffers belong to their writer', () => {
  const b = setup(); const buf = b.buffer(Buffer.alloc(100)); const x = Keypair.generate();
  assert.equal(code(b.s.send(b.p.writeBuffer(buf, x.publicKey, 0, Buffer.from([1])), [x])), 3); assert.equal(code(b.s.send(b.p.closeBuffer(buf, x.publicKey), [x])), 3);
  assert.ok(b.s.send(b.p.closeBuffer(buf, b.me)).ok);
  assert.ok(!b.s.send(b.p.writeBuffer(b.p.state, b.me, 0, Buffer.from([1]))).ok, 'state is not a buffer');
});
test('state proof from live Ethereum mainnet checks out in the program', () => {
  // CryptoPunks stands in for the bridge: slot 0 of that contract holds 129
  const b = new Bench(); const f = fixture('ethereum/bootstrap.json').data; const [prev] = fixture('ethereum/updates.json').map((x) => x.data);
  const P = Math.floor(Number(f.header.beacon.slot) / 8192); b.time(1606824023 + 12 * Number(mainnet.update.signature_slot) + 5);
  assert.ok(b.init(f, { bridge: mainnet.address }).ok);
  assert.ok(b.s.send(b.p.update(b.committee(f.current_sync_committee, P).a, b.buffer(encodeUpdate(prev)))).ok);
  const r = b.s.send(b.p.update(b.committee(prev.next_sync_committee, P + 1).a, b.buffer(encodeUpdate(mainnet.update)))); assert.ok(r.ok, r.logs.join('\n'));
  const { ring } = st(b).roots[0]; const buf = b.buffer(Buffer.concat([encodeProof(mainnet.accountProof), encodeProof(mainnet.storageProof)]));
  const c = b.s.send(b.p.checkSolvency(buf, ring)); assert.ok(c.ok, c.logs.join('\n')); console.log('  mainnet state proof CU', c.cu);
  assert.equal(st(b).mintedSeen, BigInt(mainnet.value)); assert.equal(st(b).paused, true); // 129 > 0 deposited
});
