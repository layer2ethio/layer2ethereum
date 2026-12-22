// Real mainnet sync committee data against the real program in the real SVM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Bench, code, fixture } from './helpers/deploy.js';
import { encodeUpdate, readState } from '../src/solana/program.js';
import { committeeRoot, hex } from '../src/lib/ssz.js';

const boot = fixture('ethereum/bootstrap.json').data;
const [prev, cur] = fixture('ethereum/updates.json').map((x) => x.data);
const live = fixture('ethereum/finality_update.json').data;
const P = Math.floor(Number(boot.header.beacon.slot) / 8192);
const NOW = 1606824023 + 12 * Number(live.signature_slot) + 5;

function ready() {
  const b = new Bench(); b.time(NOW);
  const i = b.init(boot); assert.ok(i.ok, i.logs.join('\n'));
  return b;
}
const clone = (x) => structuredClone(x);
const flip = (s, at = 10) => s.slice(0, at) + (s[at] === '0' ? '1' : '0') + s.slice(at + 1);
let c0; let c1; let base;
test('bootstrap, committee upload, rotation and a live finality update', () => {
  base = ready();
  c0 = base.committee(boot.current_sync_committee, P);
  assert.ok(c0.r.ok, c0.r.logs.join('\n'));
  console.log('  load 19 keys CU', c0.loadCu, '| verify committee CU', c0.r.cu);
  let r = base.s.send(base.p.update(c0.a, base.buffer(encodeUpdate(prev))));
  assert.ok(r.ok, r.logs.join('\n'));
  console.log('  update with committee handover CU', r.cu);
  c1 = base.committee(prev.next_sync_committee, P + 1);
  assert.ok(c1.r.ok, c1.r.logs.join('\n'));
  r = base.s.send(base.p.update(c1.a, base.buffer(encodeUpdate(live))));
  assert.ok(r.ok, r.logs.join('\n'));
  const part = [...hex(live.sync_aggregate.sync_committee_bits)].reduce((a, x) => a + x.toString(2).replaceAll('0', '').length, 0);
  console.log('  live finality update CU', r.cu, 'participants', part);
  const s = readState(base.data(base.p.state));
  assert.equal(s.period, P + 1);
  assert.equal(s.roots[0].slot, Number(live.finalized_header.beacon.slot));
  assert.equal(s.roots[0].stateRoot, live.finalized_header.execution.state_root);
  assert.equal(s.roots[0].blockHash, live.finalized_header.execution.block_hash);
  assert.equal(s.roots[0].blockNumber, Number(live.finalized_header.execution.block_number));
  // same update again brings nothing new
  assert.equal(code(base.s.send(base.p.update(c1.a, base.buffer(encodeUpdate(live))))), 16);
  // learns the committee of the period after
  r = base.s.send(base.p.update(c1.a, base.buffer(encodeUpdate(cur)))); assert.ok(r.ok, r.logs.join('\n'));
  assert.equal(readState(base.data(base.p.state)).nextCommitteeRoot, '0x' + committeeRoot(cur.next_sync_committee).toString('hex'));
});

const rejects = (name, mutate, want, comm) => test('rejects ' + name, () => {
  const b = ready();
  const c = b.committee(boot.current_sync_committee, P);
  const u = clone(prev); const bytes = mutate(u) ?? encodeUpdate(u);
  const r = b.s.send(b.p.update(comm ? comm(b) : c.a, b.buffer(bytes)));
  assert.ok(!r.ok); assert.ok([want].flat().includes(code(r)), `code ${code(r)}`);
  assert.equal(readState(b.data(b.p.state)).updates, 0);
});
rejects('a signature from another update', (u) => { u.sync_aggregate.sync_committee_signature = live.sync_aggregate.sync_committee_signature; }, 14);
rejects('a changed attested header', (u) => { u.attested_header.beacon.proposer_index = '1'; }, 14);
rejects('a changed participant bitfield', (u) => { u.sync_aggregate.sync_committee_bits = '0xfe' + u.sync_aggregate.sync_committee_bits.slice(4); }, 14);
rejects('participation under two thirds', (u) => { u.sync_aggregate.sync_committee_bits = '0x' + 'ff'.repeat(42) + '0'.repeat(44); }, 13);
rejects('a bad finality branch', (u) => { u.finality_branch[3] = flip(u.finality_branch[3]); }, 15);
rejects('a changed finalized header', (u) => { u.finalized_header.beacon.body_root = flip(u.finalized_header.beacon.body_root); }, 15);
rejects('a changed execution state root', (u) => { u.finalized_header.execution.state_root = flip(u.finalized_header.execution.state_root); }, 15);
rejects('a bad next committee branch', (u) => { u.next_sync_committee_branch[0] = flip(u.next_sync_committee_branch[0]); }, 15);
rejects('a swapped next committee', (u) => { u.next_sync_committee = cur.next_sync_committee; }, 15);
rejects('a tampered hash-to-curve hint', (u) => { const e = encodeUpdate(u); e[1400 + 120] ^= 1; return e; }, [101, 14]);
rejects('a signature slot in the future', (u) => { u.signature_slot = String(Number(live.signature_slot) + 1000); }, 18);
rejects('an unknown future period', (u) => { u.signature_slot = live.signature_slot; }, 12);

test('rejects a committee that does not match the proven root', () => {
  const b = ready();
  assert.equal(code(b.committee(cur.next_sync_committee, P).r), 10);
  const c = clone(boot.current_sync_committee); [c.pubkeys[0], c.pubkeys[1]] = [c.pubkeys[1], c.pubkeys[0]];
  assert.equal(code(b.committee(c, P).r), 10);
  assert.equal(code(b.committee(boot.current_sync_committee, P + 1).r), 12);
});
test('rejects an unverified committee account', () => {
  const b = ready(); const a = b.make(176 + 49152);
  for (let i = 0; i < 512; i += 19) assert.ok(b.s.send(b.p.loadCommittee(a, b.me, P, i, boot.current_sync_committee.pubkeys.slice(i, i + 19))).ok);
  assert.equal(code(b.s.send(b.p.update(a, b.buffer(encodeUpdate(prev))))), 10);
});
test('init is limited to the upgrade authority and runs once', () => {
  const b = ready(); assert.ok(!b.init(boot).ok);
  const c = new Bench(); const d = Buffer.alloc(45); d[0] = 3; d[12] = 1; d.fill(7, 13);
  c.setAccount(c.p.programData, d, 'BPFLoaderUpgradeab1e11111111111111111111111');
  assert.equal(code(c.init(boot)), 5);
});
