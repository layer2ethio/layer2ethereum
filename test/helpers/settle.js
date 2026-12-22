// A Solana endpoint made of LiteSVM with the real judge program, with switches for what can go wrong.
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createInitializeMint2Instruction, createMintToInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { address, getTransactionDecoder } from '@solana/kit';
import { Bench } from './deploy.js';
import { Committee, bootstrap } from './beacon.js';

const S0 = 1950 * 8192;
export function chain({ cap = 1000n * 10n ** 9n } = {}) {
  const b = new Bench(); b.time(1606824023 + 12 * (S0 + 3 * 8192)); const i = b.init(bootstrap(S0 + 32, new Committee('a')), { cap }); if (!i.ok) throw new Error(i.logs.join('\n'));
  const net = { bench: b, program: b.p, height: 1000, landed: new Map(), sent: 0, drop: false, blind: false, tokens: new Map(), before: null, after: null, down: false };
  const status = (s) => { const t = net.blind ? null : net.landed.get(s); return t ? { err: t.err, confirmationStatus: 'finalized', slot: t.slot } : null; };
  const info = (k) => { const a = b.s.account(k); return a && a.data.length + Number(a.lamports) ? { data: Buffer.from(a.data), lamports: Number(a.lamports), owner: new PublicKey(a.programAddress) } : null; };
  // what an RPC reports as preTokenBalances and postTokenBalances
  const tokens = (raw) => VersionedTransaction.deserialize(raw).message.staticAccountKeys.flatMap((k, accountIndex) => { const a = info(k); return a?.owner.equals(TOKEN_PROGRAM_ID) && a.data.length === 165 ? [{ accountIndex, mint: new PublicKey(a.data.subarray(0, 32)).toBase58(), owner: new PublicKey(a.data.subarray(32, 64)).toBase58(), uiTokenAmount: { amount: String(a.data.readBigUInt64LE(64)) } }] : []; });
  const conn = {
    getAccountInfo: async (k) => info(k), getMultipleAccountsInfo: async (l) => l.map(info), getBalance: async (k) => Number(b.s.balance(k)), getBlockHeight: async () => net.height,
    getLatestBlockhash: async () => { if (net.height !== net.fresh) { net.fresh = net.height; b.s.svm.expireBlockhash(); } return { blockhash: b.s.svm.latestBlockhash(), lastValidBlockHeight: net.height + 150 }; },
    simulateTransaction: async (tx) => { const r = b.s.svm.simulateTransaction(getTransactionDecoder().decode(tx.serialize())); return { value: { err: typeof r.err === 'function' ? String(r.err()) : null } }; },
    sendRawTransaction: async (raw) => {
      net.before?.(); const sig = bs58.encode(VersionedTransaction.deserialize(raw).signatures[0]); net.sent++; if (net.drop || net.landed.has(sig)) return sig;
      const preTokenBalances = tokens(raw); const r = b.s.svm.sendTransaction(getTransactionDecoder().decode(raw)); const failed = typeof r.err === 'function'; const m = failed ? r.meta() : r; net.landed.set(sig, { err: failed ? String(r.err()) : null, logs: m.logs(), slot: net.landed.size + 1, preTokenBalances, postTokenBalances: tokens(raw), size: raw.length, cu: Number(m.computeUnitsConsumed()) }); net.after?.(); return sig;
    },
    getSignatureStatuses: async (l) => ({ value: l.map(status) }), getSignaturesForAddress: async () => (net.blind ? [] : [...net.landed.keys()].map((signature) => ({ signature }))),
  };
  net.sol = { conns: new Map([['a', conn], ['b', conn]]), run: async (fn) => { if (net.down) throw new Error('down'); return fn(conn); }, rpc: async (_m, [s]) => { const t = net.landed.get(s); return t && { slot: t.slot, blockTime: 1, meta: { err: t.err, logMessages: t.logs, preTokenBalances: t.preTokenBalances, postTokenBalances: t.postTokenBalances } }; } };
  net.fund = (k, lamports) => b.s.svm.airdrop(address(k.toBase58()), BigInt(lamports)); return net;
}
/** A real mint of the real SPL Token program on that chain, 6 decimals like the project's token. */
export function token(net) {
  const { s, me } = net.bench; const k = Keypair.generate(); const mint = k.publicKey; const ok = (r) => { if (!r.ok) throw new Error(r.logs.join('\n')); };
  ok(s.send([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: mint, lamports: 1_461_600, space: 82, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint, 6, me, null)], [k]));
  const ata = (w) => getAssociatedTokenAddressSync(mint, new PublicKey(w), true); const account = (w) => ok(s.send(createAssociatedTokenAccountIdempotentInstruction(me, ata(w), new PublicKey(w), mint)));
  return { mint: mint.toBase58(), ata, account, give: (w, n) => { account(w); ok(s.send(createMintToInstruction(mint, ata(w), me, BigInt(n)))); }, of: (w) => { const a = s.account(ata(w)); return a?.data.length ? Buffer.from(a.data).readBigUInt64LE(64) : null; } };
}
