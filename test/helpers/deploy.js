// Loads the program into LiteSVM the way the upgradeable loader lays it out and initialises it.
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { address } from '@solana/kit';
import { SystemProgram } from '@solana/web3.js';
import { Svm, Keypair } from './svm.js';
import { Program, COMMITTEE_LEN, BUF_HEAD } from '../../src/solana/program.js';
import { committeeRoot } from '../../src/lib/ssz.js';

export const SO = process.env.JUDGE_SO ?? fileURLToPath(new URL('../../solana/target/deploy/ethl2_judge.so', import.meta.url));
export const fixture = (p) => JSON.parse(fs.readFileSync(new URL('../../fixtures/' + p, import.meta.url)));

export class Bench {
  constructor() {
    this.s = new Svm(); this.p = new Program(Keypair.generate().publicKey); this.s.load(this.p.id, SO);
    // program data header with our payer as upgrade authority
    const d = Buffer.alloc(45); d[0] = 3; d[12] = 1; this.s.payer.publicKey.toBuffer().copy(d, 13);
    this.setAccount(this.p.programData, d, 'BPFLoaderUpgradeab1e11111111111111111111111');
  }
  get me() { return this.s.payer.publicKey; }
  setAccount(k, data, owner, lamports = 10_000_000_000n) {
    this.s.svm.setAccount({ address: address(k.toBase58()), data: new Uint8Array(data), executable: false, lamports, programAddress: address(String(owner)), space: BigInt(data.length) });
  }
  time(unix) { const c = this.s.svm.getClock(); c.unixTimestamp = BigInt(unix); this.s.svm.setClock(c); }
  init(boot, { bridge = '0x' + '11'.repeat(20), cap = 10n ** 15n, capAuthority } = {}) {
    return this.s.send(this.p.init({ payer: this.me, bridge, cap, capAuthority: capAuthority ?? this.me, exitWait: this.exitWait ?? 0, header: boot.header.beacon, committeeRoot: committeeRoot(boot.current_sync_committee), branch: boot.current_sync_committee_branch }));
  }
  make(space) {
    const k = Keypair.generate();
    const r = this.s.send(SystemProgram.createAccount({ fromPubkey: this.me, newAccountPubkey: k.publicKey, lamports: 2_000_000_000, space, programId: this.p.id }), [k]);
    if (!r.ok) throw new Error(String(r.err)); return k.publicKey;
  }
  buffer(bytes) {
    const b = this.make(BUF_HEAD + bytes.length);
    for (let o = 0; o < bytes.length; o += 900) { const r = this.s.send(this.p.writeBuffer(b, this.me, o, bytes.subarray(o, o + 900))); if (!r.ok) throw new Error(String(r.err)); }
    return b;
  }
  committee(c, period) {
    const a = this.make(COMMITTEE_LEN); let cu = 0;
    for (let i = 0; i < 512; i += 19) { const r = this.s.send(this.p.loadCommittee(a, this.me, period, i, c.pubkeys.slice(i, i + 19))); if (!r.ok) return { a, r }; cu = Math.max(cu, r.cu); }
    return { a, r: this.s.send(this.p.verifyCommittee(a)), loadCu: cu };
  }
  data(k) { return Buffer.from(this.s.account(k).data); }
}
export const code = (r) => { const m = /custom program error: 0x([0-9a-f]+)/.exec(r.logs.join('\n')); return m ? parseInt(m[1], 16) : null; };
