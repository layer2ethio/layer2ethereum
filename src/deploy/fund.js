// Gets the wallet its own ETH: one deposit of SOL to Relay (relay.link), which pays ETH to the
// wallet's own Ethereum address. Used by one deploy step only and at most once per database.
//
// Relay's answer is not trusted. The deposit instruction carries an order id, which is the EIP-712
// hash of the whole order: who is paid on Ethereum, how much at least, and who gets refunds. The hash
// is recomputed here from the order, the order is checked field by field, and the transaction is
// built from constants in this file. It is only sent if Relay's own instruction is identical to ours.
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { getAddress, hashStruct, isAddress, toHex } from 'viem';
import bs58 from 'bs58';

export const RELAY = 'https://api.relay.link'; // docs.relay.link, /quote/v2 needs no key and runs until 23 February 2027
const SOLANA = 792703809; const ETHEREUM = 1; const NATIVE_SOL = '1'.repeat(32); const NATIVE_ETH = '0x' + '0'.repeat(40);
export const DEPOSITORY = new PublicKey('99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2'); // Relay's deposit program on Solana
const pda = (s) => PublicKey.findProgramAddressSync([Buffer.from(s)], DEPOSITORY)[0]; const CONFIG = pda('relay_depository'); const VAULT = pda('vault');
const DEPOSIT_NATIVE = Buffer.from('0d9e0ddf5fd51c06', 'hex'); // first 8 bytes of sha256("global:deposit_native")
export const RULES = Object.freeze({ maxLamports: 1_000_000_000n, minLamports: 10_000_000n, enoughWei: 15n * 10n ** 15n, worst: 0.95, targetEth: 0.02, feeLamports: 20_000 });
const CU = 60_000; const CU_PRICE = 100_000; // 5000 + 6000 lamports

const f = (s) => s.split(',').map((x) => { const [type, name] = x.trim().split(' '); return { name, type }; });
/** Relay's order type, as in @relay-protocol/settlement-sdk (MIT). */
const TYPES = {
  Order: f('string version, string solverChainId, address solver, uint256 salt, Input[] inputs, Output output, Fee[] fees'), Input: f('InputPayment payment, InputRefund[] refunds'), InputPayment: f('string chainId, bytes currency, uint256 amount, uint256 weight'),
  InputRefund: f('string chainId, bytes recipient, bytes currency, uint256 minimumAmount, uint32 deadline, bytes extraData'), Output: f('string chainId, OutputPayment[] payments, uint32 deadline, bytes[] calls, bytes extraData'),
  OutputPayment: f('bytes recipient, bytes currency, uint256 minimumAmount, uint256 expectedAmount'), Fee: f('string recipientChainId, bytes recipient, string currencyChainId, bytes currency, uint256 amount'),
};
const raw = (address, chain) => { if (chain === 'solana') return toHex(new PublicKey(address).toBuffer()); if (chain === 'ethereum' && isAddress(address, { strict: false })) return address.toLowerCase(); throw new Error(`the order names an unexpected chain or address (${String(chain).slice(0, 20)})`); };
export function orderId(o) {
  const data = { version: o.version, solverChainId: o.solverChainId, solver: o.solver, salt: BigInt(o.salt), inputs: o.inputs.map((i) => ({ payment: { ...i.payment, currency: raw(i.payment.currency, i.payment.chainId) }, refunds: i.refunds.map((r) => ({ ...r, recipient: raw(r.recipient, r.chainId), currency: raw(r.currency, r.chainId) })) })), output: { ...o.output, payments: o.output.payments.map((p) => ({ ...p, recipient: raw(p.recipient, o.output.chainId), currency: raw(p.currency, o.output.chainId) })) }, fees: o.fees };
  return hashStruct({ types: TYPES, primaryType: 'Order', data });
}
export function depositInstruction(user, lamports, id) {
  const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(lamports)); const k = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
  return new TransactionInstruction({ programId: DEPOSITORY, keys: [k(CONFIG, false, false), k(user, true, true), k(user, false, false), k(VAULT, false, true), k(SystemProgram.programId, false, false)], data: Buffer.concat([DEPOSIT_NATIVE, n, Buffer.from(id.slice(2), 'hex')]) });
}
export const quoteRequest = ({ user, recipient, lamports }) => ({ user: user.toBase58(), recipient, refundTo: user.toBase58(), originChainId: SOLANA, destinationChainId: ETHEREUM, originCurrency: NATIVE_SOL, destinationCurrency: NATIVE_ETH, amount: String(lamports), tradeType: 'EXACT_INPUT' });

/** Throws unless the quote does exactly what was asked, for us and nobody else. */
export function verifyQuote(q, { user, recipient, lamports, market, now = Date.now() }) {
  const no = (m) => { throw new Error(`refused: ${m}`); }; const mine = user.toBase58(); const amount = BigInt(lamports); const o = q?.protocol?.v2?.orderData; if (!o) no('the quote has no order');
  if (!/^0x[0-9a-f]{64}$/i.test(q.requestId ?? '')) no('the quote has no request id'); if (q.steps?.length !== 1 || q.steps[0].kind !== 'transaction' || q.steps[0].items?.length !== 1) no('the quote wants more than one transaction');
  // the order: what Relay owes
  if (o.inputs?.length !== 1) no('the order has several inputs'); const [{ payment, refunds }] = o.inputs; if (payment.chainId !== 'solana' || payment.currency !== NATIVE_SOL || BigInt(payment.amount) !== amount) no('the order takes another amount or currency');
  if (!refunds.length) no('the order has no refund address'); for (const r of refunds) if (!((r.chainId === 'solana' && r.recipient === mine) || (r.chainId === 'ethereum' && r.recipient.toLowerCase() === recipient.toLowerCase()))) no('a refund would go to somebody else');
  const p = o.output?.payments; if (o.output?.chainId !== 'ethereum' || p?.length !== 1 || p[0].currency !== NATIVE_ETH) no('the order does not pay plain ETH on Ethereum'); if (p[0].recipient.toLowerCase() !== recipient.toLowerCase()) no('the ETH would go to another address'); if (o.output.calls.length || o.fees.length) no('the order contains extra calls or fees');
  if (o.output.deadline * 1000 < now + 60_000) no('the order is expired'); const id = orderId(o); if (id !== q.protocol.v2.orderId) no('the order id does not match the order');
  // the transaction: what we would sign
  const got = q.steps[0].items[0].data?.instructions; const want = depositInstruction(user, amount, id); if (got?.length !== 1) no('the transaction contains other instructions');
  const same = got[0].programId === want.programId.toBase58() && String(got[0].data).toLowerCase() === want.data.toString('hex') && got[0].keys?.length === want.keys.length && want.keys.every((k, i) => got[0].keys[i].pubkey === k.pubkey.toBase58() && Boolean(got[0].keys[i].isSigner) === k.isSigner && Boolean(got[0].keys[i].isWritable) === k.isWritable); if (!same) no('the transaction is not a plain deposit for this order');
  const least = BigInt(p[0].minimumAmount); const expected = BigInt(p[0].expectedAmount); const fair = (Number(amount) / 1e9) * (market.sol / market.eth); if (!(fair > 0) || Number(least) / 1e18 < fair * RULES.worst) no(`the ETH guaranteed is ${(100 - (Number(least) / 1e18 / fair) * 100).toFixed(1)}% below market value, 5% is the limit`);
  return { id, requestId: q.requestId, least, expected, fair, instruction: want, seconds: q.details?.timeEstimate ?? null, fees: ['gas', 'relayer', 'app'].map((n) => [n, q.fees?.[n]?.amountUsd]).filter(([, v]) => v !== undefined) };
}
/** Decodes the finished transaction again and compares it with the only shape that may be signed. */
export function verifyTransaction(tx, { user, lamports, id }) {
  const m = tx.message; if (m.addressTableLookups.length || m.staticAccountKeys[0].toBase58() !== user.toBase58() || m.header.numRequiredSignatures !== 1) throw new Error('refused: unexpected signer or lookup table'); const ix = m.compiledInstructions; const at = (i) => m.staticAccountKeys[i];
  const writable = m.staticAccountKeys.filter((_, i) => m.isAccountWritable(i)).map(String).sort(); if (JSON.stringify(writable) !== JSON.stringify([user, VAULT].map(String).sort())) throw new Error('refused: the transaction could change another account');
  const want = depositInstruction(user, lamports, id); if (ix.length !== 3 || !ix.slice(0, 2).every((i) => at(i.programIdIndex).equals(ComputeBudgetProgram.programId)) || !at(ix[2].programIdIndex).equals(DEPOSITORY) || !Buffer.from(ix[2].data).equals(want.data) || !ix[2].accountKeyIndexes.every((k, i) => at(k).equals(want.keys[i].pubkey))) throw new Error('refused: the transaction is not the checked deposit');
}
/** `before` and `after`: { user, vault } account states; the result of running it without sending. */
export function verifySimulation({ err, before, after, lamports }) {
  if (err) throw new Error(`refused: the transaction would fail (${JSON.stringify(err)})`); const spent = before.user - after.user.lamports; const n = Number(lamports);
  if (spent < n || spent > n + RULES.feeLamports) throw new Error(`refused: ${spent / 1e9} SOL would leave the wallet instead of ${n / 1e9}`); if (after.user.owner !== SystemProgram.programId.toBase58() || after.user.size !== 0) throw new Error('refused: the wallet would change its owner'); if (after.vault.lamports - before.vault !== n) throw new Error('refused: Relay\'s vault would not receive the deposit');
}
const json = async (fetchImpl, url, o = {}) => { const r = await fetchImpl(url, { ...o, signal: AbortSignal.timeout(20_000) }); const j = await r.json().catch(() => null); if (!r.ok) throw new Error(`${new URL(url).host}: http ${r.status} ${String(j?.message ?? '').slice(0, 120)}`); return j; };
/** Live prices from two exchanges that must agree within 2%. */
export async function prices(fetchImpl = fetch) {
  const cb = async (s) => Number((await json(fetchImpl, `https://api.coinbase.com/v2/prices/${s}-USD/spot`)).data.amount); const kr = async (s) => Number(Object.values((await json(fetchImpl, `https://api.kraken.com/0/public/Ticker?pair=${s}USD`)).result)[0].c[0]);
  const [a, b, c, d] = await Promise.all([cb('SOL'), cb('ETH'), kr('SOL'), kr('ETH')]); for (const [x, y] of [[a, c], [b, d]]) if (!(x > 0 && y > 0) || Math.abs(x / y - 1) > 0.02) throw new Error('refused: the two price sources disagree'); return { sol: a, eth: b };
}
/** SOL to send for about `eth` ETH, with room for fees and the 2% that Relay may keep as slippage. */
export const solFor = (eth, m) => Math.ceil(((eth * m.eth) / m.sol) * 1.03 * 100) / 100;

/**
 * @param store { get(), add(doc), update(set) } the one record that makes this run at most once
 * @param send false: print the quote only
 */
export async function fundEth({ sol, wallet, recipient, amount, ethBalance, minSol, store, send, say, fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 60 }) {
  const user = wallet.publicKey; const old = await store?.get();
  if (old) { say(`fund-eth ran before (${old.sol} SOL on ${new Date(old.at).toISOString()}). It never runs twice.`); return follow({ sol, doc: old, store, say, fetchImpl, wait, tries: 3 }); }
  if (!/^\d+(\.\d{1,9})?$/.test(String(amount))) throw new Error('--sol <amount> is required, for example --sol 0.55'); const [whole, part = ''] = String(amount).split('.'); const lamports = BigInt(whole) * 1_000_000_000n + BigInt(part.padEnd(9, '0')); if (lamports > RULES.maxLamports) throw new Error('refused: at most 1 SOL per run'); if (lamports < RULES.minLamports) throw new Error('refused: less than 0.01 SOL is not worth the fees');
  const have = await ethBalance(); if (have >= RULES.enoughWei) { say(`${recipient} holds ${Number(have) / 1e18} ETH already, 0.015 or more is enough. Nothing to do.`); return { skipped: true }; }
  const balance = await sol.run((c) => c.getBalance(user, 'confirmed')); if (send && balance - Number(lamports) - RULES.feeLamports < minSol * 1e9) throw new Error(`refused: the balance would fall below MIN_SOL_BALANCE (${minSol} SOL)`);
  const market = await prices(fetchImpl); const q = await json(fetchImpl, `${RELAY}/quote/v2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(quoteRequest({ user, recipient, lamports })) }); const v = verifyQuote(q, { user, recipient, lamports, market });
  say(`Relay quote, checked: ${amount} SOL ($${((Number(lamports) / 1e9) * market.sol).toFixed(2)}) for about ${(Number(v.expected) / 1e18).toFixed(6)} ETH, at least ${(Number(v.least) / 1e18).toFixed(6)}`); say(`  to ${getAddress(recipient)}, our own Ethereum address. Refunds to ${user.toBase58()} or that address`);
  say(`  market value ${v.fair.toFixed(6)} ETH. Fees inside the price: ${v.fees.map(([n, x]) => `${n} $${Number(x).toFixed(4)}`).join(', ')}. Solana fee about 0.000011 SOL. Expected time ${v.seconds ?? '?'} seconds`); if (!send) { say('\nNothing was sent. Add --send to do it.'); return { quote: v }; }
  const { blockhash, lastValidBlockHeight } = await sol.run((c) => c.getLatestBlockhash('confirmed')); const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: CU }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }), v.instruction] }).compileToV0Message()); verifyTransaction(tx, { user, lamports, id: v.id }); tx.sign([wallet]);
  const s = await sol.run(async (c) => { const [u, w] = await c.getMultipleAccountsInfo([user, VAULT], 'confirmed'); const r = (await c.simulateTransaction(tx, { sigVerify: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: [user.toBase58(), VAULT.toBase58()] } })).value; return { err: r.err, before: { user: u?.lamports ?? 0, vault: w?.lamports ?? 0 }, after: r.accounts && { user: { lamports: r.accounts[0].lamports, owner: r.accounts[0].owner, size: Buffer.from(r.accounts[0].data[0], 'base64').length }, vault: { lamports: r.accounts[1].lamports } } }; }); verifySimulation({ ...s, lamports });
  // written down before it is sent: from here on no other run can send again, whatever happens
  const doc = { signature: bs58.encode(tx.signatures[0]), requestId: v.requestId, sol: String(amount), least: String(v.least), recipient, lastValidBlockHeight, status: 'sending', at: Date.now() }; await store.add(doc); const bytes = tx.serialize(); say(`sending ${doc.signature}`);
  return follow({ sol, doc, store, say, fetchImpl, wait, tries, bytes });
}
/** Finds out what became of it. Only ever repeats the identical, already signed transaction. */
async function follow({ sol, doc, store, say, fetchImpl, wait, tries, bytes }) {
  say(`  Relay request ${doc.requestId}\n  Solana transaction ${doc.signature}`); if (doc.status === 'done') { say('  finished: the ETH arrived'); return { done: true }; } let landed = false;
  for (let i = 0; i < tries; i++) {
    if (bytes && !landed) await sol.run((c) => c.sendRawTransaction(bytes, { skipPreflight: true, maxRetries: 0 })).catch(() => {});
    const st = landed ? null : await sol.run((c) => c.getSignatureStatuses([doc.signature], { searchTransactionHistory: true })).then((r) => r.value[0], () => null); if (st?.err) { await store.update({ status: 'failed' }); throw new Error('the Solana transaction failed on chain, no SOL was sent to Relay. It will not be repeated'); } if (st && st.confirmationStatus !== 'processed') { landed = true; say('  the deposit is on Solana'); }
    const r = await json(fetchImpl, `${RELAY}/intents/status/v3?requestId=${doc.requestId}`).catch(() => null);
    if (r?.status === 'success') { await store.update({ status: 'done' }); say(`  the ETH arrived${r.txHashes?.[0] ? `: ${r.txHashes[0]}` : ''}`); return { done: true }; } if (r?.status === 'refund' || r?.status === 'refunded') { await store.update({ status: 'refunded' }); throw new Error('Relay sent the SOL back instead. It will not be repeated'); }
    await wait(5000);
  }
  throw new Error(`the result is not known yet. Nothing will be repeated. Look it up: https://relay.link/transaction/${doc.requestId} and https://solscan.io/tx/${doc.signature}`);
}
