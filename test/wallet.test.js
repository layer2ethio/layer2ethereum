// One wallet: key parsing, the derived Ethereum key, spending limits, and what may be sent.
// The database part runs against a real MongoDB when TEST_MONGO_URL is set and is skipped otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, SystemProgram } from '@solana/web3.js';
import bs58 from 'bs58';
import { addressesOf, deriveEthereumKey, deployKeypair, loadWallet, parseSolanaKey, pinAddresses } from '../src/wallet.js';
import { Spending } from '../src/spend.js';
import { SolanaSender } from '../src/solana/sender.js';
import { EthSender } from '../src/ethereum/sender.js';
import { Program } from '../src/solana/program.js';
import { loadConfig, missing } from '../src/config.js';
import { openDb } from '../src/db.js';

// throwaway key: 32 bytes 00 01 02 ... 1f. Never fund it.
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i); const T = Keypair.fromSeed(SEED); const env = (o = {}) => ({ DEV_PRIVATE_KEY: bs58.encode(T.secretKey), ...o });
const VECTOR = {"key":"0x5893f3e057adf4f991b9a1d6566d1290bd9750744dc5cd6c777103437345185d","addresses":{"solana":"FAe4sisG95oZ42w7buUn5qEE4TAnfTTFPiguZUHmhiF","ethereum":"0x4f9226bf3e1cC723B181DbBbf10A7584aCE3B2CB"},"program":"23mFEW4bbYTdwskqSzD36bJnvQgWEPcwJ5qy7ejKCDQi"};
test('fixed vector: the derived Ethereum key and both addresses never change', () => {
  assert.equal(deriveEthereumKey(SEED), VECTOR.key); assert.deepEqual(addressesOf(loadWallet(env())), VECTOR.addresses); assert.equal(deployKeypair(T, 'program-key').publicKey.toBase58(), VECTOR.program);
});
test('base58, JSON array and bare seed give the same wallet; the environment is cleaned', () => {
  for (const k of [bs58.encode(T.secretKey), JSON.stringify([...T.secretKey]), bs58.encode(SEED), ` ${JSON.stringify([...SEED])}\n`]) { const e = { DEV_PRIVATE_KEY: k, ETH_PRIVATE_KEY: '' }; assert.deepEqual(addressesOf(loadWallet(e)), VECTOR.addresses); assert.equal(e.DEV_PRIVATE_KEY, undefined); }
  assert.equal(loadWallet({}), null);
});
test('an Ethereum override replaces the derived key', () => { const e = env({ ETH_PRIVATE_KEY: '0x' + '11'.repeat(32) }); assert.equal(loadWallet(e).ethereum.address, '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A'); assert.equal(e.ETH_PRIVATE_KEY, undefined); });
test('bad keys are refused and never repeated in the error', () => {
  const swapped = Uint8Array.from(T.secretKey); swapped[40] ^= 1;
  for (const k of ['not-a-key-0OIl', '[1,2,3]', '[1,2,"x"]', bs58.encode(SEED.subarray(1)), JSON.stringify([...swapped])]) assert.throws(() => parseSolanaKey(k), (e) => !e.message.includes(k) && /DEV_PRIVATE_KEY/.test(e.message)); assert.throws(() => loadWallet(env({ ETH_PRIVATE_KEY: '0xzz' })), (e) => !e.message.includes('zz'));
});
test('without the key the service is not configured, and the key is not in the config', () => {
  const full = { MONGO_URL: 'x', JUDGE_PROGRAM_ID: 'x', BRIDGE_ADDRESS: 'x' }; assert.deepEqual(missing(loadConfig(full)), ['DEV_PRIVATE_KEY']); const c = loadConfig({ ...full, ...env() }); assert.deepEqual(missing(c), []); assert.ok(!JSON.stringify(c).includes(bs58.encode(T.secretKey)));
});
test('only the bridge\'s own instructions and contract can be paid from the wallet', async () => {
  const program = new Program(Keypair.generate().publicKey); let used = 0; const sol = { run: () => { used++; throw new Error('must not be reached'); } }; const s = new SolanaSender({ sol, payer: T, program }); const other = Keypair.generate().publicKey;
  await assert.rejects(s.send(SystemProgram.transfer({ fromPubkey: T.publicKey, toPubkey: other, lamports: 1 })), /refused/); await assert.rejects(s.send(SystemProgram.createAccount({ fromPubkey: T.publicKey, newAccountPubkey: other, lamports: 1, space: 0, programId: SystemProgram.programId })), /refused/);
  await assert.rejects(s.send([program.touch(), new Program(other).touch()]), /refused/); assert.equal(used, 0); assert.ok(s.allowed(program.touch())); assert.ok(s.allowed(SystemProgram.createAccount({ fromPubkey: T.publicKey, newAccountPubkey: other, lamports: 1, space: 0, programId: program.id })));
  const e = new EthSender({ eth: { call: sol.run }, account: loadWallet(env()).ethereum, chainId: 1, maxGasGwei: 1, bridge: '0x' + '22'.repeat(20) }); await assert.rejects(e.write('0x' + '33'.repeat(20), 'applyVerifier', []), /refused/); assert.equal(used, 0);
});
const url = process.env.TEST_MONGO_URL;
test('real database: addresses are pinned, limits hold, deposits are tracked', { skip: !url && 'TEST_MONGO_URL not set' }, async () => {
  const db = await openDb(url, 'ethl2_test_' + Date.now()); try {
    await db.db.collection('keys').insertOne({ name: 'solana-relayer', address: 'old', secret: 'old' });
    await pinAddresses(db, VECTOR.addresses); await pinAddresses(db, VECTOR.addresses); await assert.rejects(pinAddresses(db, { ...VECTOR.addresses, ethereum: '0x' + '1'.repeat(40) }), /refusing to start/); await assert.rejects(pinAddresses(db, { ...VECTOR.addresses, solana: 'x' }), /refusing to start/); assert.equal(await db.db.collection('wallet').countDocuments(), 1); assert.equal((await db.db.collection('keys').findOne()).secret, 'old', 'old key documents are untouched');
    let left = 5e9; const make = () => new Spending({ db, limits: { dailySol: 1, dailyEth: 0.001, minSol: 2, minEth: 0, lockedSol: 0.5 }, balances: { sol: async () => left, eth: async () => 1e9 }, fresh: 0 }); const s = make();
    const many = await Promise.allSettled(Array.from({ length: 12 }, () => s.book('sol', 0.1e9, { background: true }))); assert.equal(many.filter((r) => r.status === 'fulfilled').length, 8, 'block data stops at 80%'); await assert.rejects(s.book('sol', 0.1e9, { background: true }), /limit/); await s.book('sol', 0.1e9); await make().book('sol', 0.1e9); await assert.rejects(make().book('sol', 1), /limit/, 'a restart does not reset the day');
    await db.spending.deleteMany({}); left = 2.05e9; await assert.rejects(s.book('sol', 0.1e9), /untouched minimum/); await assert.rejects(s.book('sol', 5000, { deposit: 0.1e9 }), /untouched minimum/); await s.book('sol', 5000); left = 9e9; await s.opened('a', 'buffer', 0); await s.holds('a', 0.45e9); await assert.rejects(s.book('sol', 5000, { deposit: 0.1e9 }), /account deposits/); await s.closed('a'); await s.book('sol', 5000, { deposit: 0.1e9 });
    await s.book('eth', 900_000); await assert.rejects(s.book('eth', 200_000), /limit/); await s.settle('eth', 900_000, 100_000); await s.book('eth', 200_000); assert.equal((await s.status()).today.eth, 0.0003);
  } finally { await db.db.dropDatabase(); await db.client.close(); }
});
