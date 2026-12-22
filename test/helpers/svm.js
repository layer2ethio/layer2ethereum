// LiteSVM (the real Agave SVM and syscalls) driven with web3.js transactions.
import { LiteSVM } from 'litesvm';
import { Keypair, PublicKey, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { address, getTransactionDecoder } from '@solana/kit';

export class Svm {
  constructor() {
    this.svm = new LiteSVM();
    this.payer = Keypair.generate();
    this.svm.airdrop(address(this.payer.publicKey.toBase58()), 1_000_000_000_000n);
  }
  load(id, path) { this.svm.addProgramFromFile(address(id.toBase58()), path); }
  send(ixs, signers = [], cu = 1_400_000) {
    this.svm.expireBlockhash();
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }));
    for (const i of [ixs].flat()) tx.add(i);
    tx.feePayer = this.payer.publicKey;
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.sign(this.payer, ...signers);
    const raw = tx.serialize();
    const r = this.svm.sendTransaction(getTransactionDecoder().decode(raw));
    const failed = typeof r.err === 'function';
    const meta = failed ? r.meta() : r;
    return { ok: !failed, err: failed ? r.err() : null, cu: Number(meta.computeUnitsConsumed()), logs: meta.logs(), returnData: Buffer.from(meta.returnData().data()), size: raw.length };
  }
  account(k) {
    const a = this.svm.getAccount(address(k.toBase58()));
    return a && a.exists !== false ? a : null;
  }
  balance(k) { return this.svm.getBalance(address(k.toBase58())) ?? 0n; }
}
export { Keypair, PublicKey };
