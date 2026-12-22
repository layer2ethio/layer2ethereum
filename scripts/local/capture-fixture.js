// Captures a real deposit block, its finality certificate and the recorded validator set from a
// real local Alpenglow chain into fixtures/solana/local-block.json (and the prover input).
import fs from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { LocalSolana } from './chain.js';
import { Program, readOutbox } from '../../src/solana/program.js';
import { encodeInput, parseShred, findFooter } from '../../src/solana/bundle.js';
import { committeeRoot } from '../../src/lib/ssz.js';
import { parseFooterCertificate, ValidatorSet, g1FromCompressed, verifyAggregate, notarPayload, abiCert, abiSet } from '../../src/solana/certs.js';

const [dir, inputOut] = process.argv.slice(2);
const root = new URL('../../', import.meta.url);
const boot = JSON.parse(fs.readFileSync(new URL('fixtures/ethereum/bootstrap.json', root))).data;
const me = Keypair.generate(); const p = new Program(Keypair.generate().publicKey);
const l = new LocalSolana({ dir, slotsPerEpoch: 96 });
await l.start({ programId: p.id.toBase58(), so: new URL('solana/target/deploy/ethl2_judge.so', root).pathname, authority: me.publicKey.toBase58() });
try {
  await l.airdrop(me.publicKey, 100);
  await l.send(p.init({ payer: me.publicKey, bridge: '0x' + '22'.repeat(20), cap: 10n ** 12n, capAuthority: me.publicKey, header: boot.header.beacon, committeeRoot: committeeRoot(boot.current_sync_committee), branch: boot.current_sync_committee_branch }), [me]);
  const votes = (await l.conn.getVoteAccounts()).current.map((v) => new PublicKey(v.votePubkey)).sort((a, b) => Buffer.compare(a.toBuffer(), b.toBuffer()));
  await l.send([p.recBegin(me.publicKey), p.recAppend(me.publicKey, votes), p.recFinish(me.publicKey)], [me]);
  await l.send(p.deposit(me.publicKey, 1_000_000_000n, '0x' + 'aa'.repeat(20)), [me]);
  const d = await l.send(p.deposit(me.publicKey, 2_500_000_000n, '0x' + 'bb'.repeat(20)), [me]);
  await l.waitSlot(d.slot + 6);
  const outbox = readOutbox((await l.conn.getAccountInfo(p.outbox)).data);
  const members = await Promise.all(votes.map(async (v) => { const a = (await l.conn.getAccountInfo(v)).data; return { vote: v.toBuffer(), key: g1FromCompressed(a.subarray(145, 193)), stake: outbox.set.total }; }));
  const set = new ValidatorSet(0, members, outbox.set.total);
  if ('0x' + set.root.toString('hex') !== outbox.set.root) throw new Error('set root differs from the on-chain recording');
  if ('0x' + Buffer.from(set.toContract().aggregate.slice(2), 'hex').toString('hex') !== outbox.set.aggregate) throw new Error('aggregate differs');
  const b = l.capture(d.slot, p.outbox); const e = encodeInput(b);
  let cert = null;
  for (let s = d.slot + 1; !cert && s < d.slot + 6; s++) {
    try { const c = parseFooterCertificate(findFooter(l.shreds(s).shreds.map(parseShred)).component); if (c?.slot === d.slot) cert = c; } catch { /* skipped slot */ }
  }
  if (!cert) throw new Error('no certificate found'); if (!cert.blockId.equals(b.blockId)) throw new Error('certificate is for another block');
  if (!verifyAggregate(notarPayload(cert.slot, cert.blockId, e.shredVersion), cert.notar.signature, members.map((m) => m.key))) throw new Error('certificate signature');
  if (inputOut) fs.writeFileSync(inputOut, e.input);
  fs.writeFileSync(new URL('fixtures/solana/local-block.json', root), JSON.stringify({
    note: 'Real block, certificate and state from a one node solana-test-validator --alpenglow cluster.',
    slot: d.slot, blockId: '0x' + b.blockId.toString('hex'), shredVersion: e.shredVersion, fast: cert.fast, program: '0x' + p.id.toBuffer().toString('hex'), outbox: '0x' + p.outbox.toBuffer().toString('hex'),
    outboxData: '0x' + e.publics.subarray(104).toString('hex'), digest: '0x' + e.digest.toString('hex'), set: abiSet(set.toContract()), cert: abiCert(set.encodeCertificate(cert)),
    deposits: [{ index: 0, amount: '1000000000', to: '0x' + 'aa'.repeat(20) }, { index: 1, amount: '2500000000', to: '0x' + 'bb'.repeat(20) }],
  }, null, 1) + '\n');
  console.log('captured slot', d.slot, 'fast', cert.fast, 'digest', e.digest.toString('hex'), 'input bytes', e.input.length);
} finally { await l.stop(); }
