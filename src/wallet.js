// The one wallet. DEV_PRIVATE_KEY (a Solana secret key) pays every transaction on both chains.
//
// Ethereum needs another kind of key, so it is derived from the Solana one, always the same way:
//   seed    = the 32 byte Ed25519 seed (first half of a 64 byte Solana secret key)
//   key     = SHA-256( "ethl2/ethereum-key/v1" | 0x00 | seed | counter byte )
//   counter = 0, raised by one while the result is 0 or not below the secp256k1 order
// SHA-256 cannot be run backwards: the Ethereum key does not reveal the Solana one. Whoever has
// the Solana key has both. ETH_PRIVATE_KEY replaces the derived key when it is set.
//
// Keys stay in this process: never logged, never in an error text, never stored, never handed to a
// child process.
import { Keypair } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { privateKeyToAccount } from 'viem/accounts';
import bs58 from 'bs58';

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const derive = (label, seed, extra = Buffer.alloc(0)) => Buffer.from(sha256(Buffer.concat([Buffer.from(label), Buffer.alloc(1), seed, extra])));

/** Base58 or JSON array, 64 byte secret key or 32 byte seed. Errors never repeat the input. */
export function parseSolanaKey(text) {
  let b; try { const t = String(text).trim(); b = t.startsWith('[') ? Uint8Array.from(JSON.parse(t).map((x) => { if (!Number.isInteger(x) || x < 0 || x > 255) throw 0; return x; })) : bs58.decode(t); } catch { throw new Error('DEV_PRIVATE_KEY is neither base58 nor a JSON array of bytes'); }
  if (b.length !== 64 && b.length !== 32) throw new Error('DEV_PRIVATE_KEY must be a 64 byte Solana secret key or a 32 byte seed');
  try { return b.length === 64 ? Keypair.fromSecretKey(b) : Keypair.fromSeed(b); } catch { throw new Error('DEV_PRIVATE_KEY is not a valid Solana secret key'); }
}
export function deriveEthereumKey(seed) {
  for (let c = 0; c < 256; c++) { const k = derive('ethl2/ethereum-key/v1', seed, Buffer.from([c])); const v = BigInt('0x' + k.toString('hex')); if (v > 0n && v < N) return '0x' + k.toString('hex'); } throw new Error('no key');
}
/** Address accounts used once at deployment come from the same secret, so nothing extra needs a backup. */
export const deployKeypair = (solana, role) => Keypair.fromSeed(derive(`ethl2/${role}/v1`, solana.secretKey.subarray(0, 32)));

/** @returns { solana: Keypair, ethereum: viem account } or null when no key is set */
export function loadWallet(env = process.env) {
  if (!env.DEV_PRIVATE_KEY) return null; const solana = parseSolanaKey(env.DEV_PRIVATE_KEY); let ethereum;
  if (env.ETH_PRIVATE_KEY) { const h = env.ETH_PRIVATE_KEY.trim().replace(/^0x/, ''); try { if (!/^[0-9a-fA-F]{64}$/.test(h)) throw 0; ethereum = privateKeyToAccount('0x' + h); } catch { throw new Error('ETH_PRIVATE_KEY is not a 32 byte hex key'); } } else ethereum = privateKeyToAccount(deriveEthereumKey(solana.secretKey.subarray(0, 32)));
  // child processes inherit the environment, so the secrets leave it here
  delete env.DEV_PRIVATE_KEY; delete env.ETH_PRIVATE_KEY; return { solana, ethereum };
}
export const addressesOf = (w) => ({ solana: w.solana.publicKey.toBase58(), ethereum: w.ethereum.address });

/** Remembers the public addresses once (insert only) and stops when the environment gives others. */
export async function pinAddresses(db, a) {
  try { await db.wallet.insertOne({ _id: 'wallet', ...a, at: new Date() }); } catch (e) { if (e.code !== 11000) throw e; }
  const old = await db.wallet.findOne({ _id: 'wallet' });
  if (old.solana !== a.solana || old.ethereum !== a.ethereum) throw new Error(`refusing to start: this database belongs to Solana ${old.solana} / Ethereum ${old.ethereum}, but the configured key gives ${a.solana} / ${a.ethereum}. Restore the old key, or use another MONGO_DB on purpose.`);
}
