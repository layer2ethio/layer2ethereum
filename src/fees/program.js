// The fee program (solana/programs/fees) from the outside. It owns the token's fee rights on Raydium: the
// LaunchLab platform, the creator fee and the fee key of the locked liquidity. Its address has no private key.
// Everything here except init and pull can be sent by anyone.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

const P = (s) => new PublicKey(s); const pda = (seeds, id) => PublicKey.findProgramAddressSync(seeds, id)[0]; const b = Buffer.from;
export const LAUNCHLAB = P('LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj'); export const CPMM = P('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'); export const LOCK = P('LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE');
export const WSOL = P('So11111111111111111111111111111111111111112'); export const TOKEN = P('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'); const TOKEN_2022 = P('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'); const ATA = P('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'); const MEMO = P('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'); const LOADER = P('BPFLoaderUpgradeab1e11111111111111111111111');
const LOCK_AUTH = P('3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH'); const CPMM_AUTH = pda([b('vault_and_lp_mint_auth_seed')], CPMM); const FEE_VAULT_AUTH = pda([b('platform_fee_vault_auth_seed')], LAUNCHLAB);
const k = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner }); const u64 = (v) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(v)); return x; }; const hex = (s) => Buffer.from(s, 'hex');
export const tokenAccount = (owner, mint) => pda([owner.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA);
export const RESERVE = 20_000_000;

/** A Raydium pool account, the parts needed here. */
export function readPool(address, data) {
  const at = (o) => new PublicKey(data.subarray(o, o + 32));
  return { id: address, config: at(8), creator: at(40), vaultA: at(72), vaultB: at(104), lpMint: at(136), mintA: at(168), mintB: at(200), creatorFeesA: data.readBigUInt64LE(397), creatorFeesB: data.readBigUInt64LE(405) };
}
/** Where the token trades once its launch curve is full. */
export const poolAddress = (mint, config) => { const [a, c] = Buffer.compare(mint.toBuffer(), WSOL.toBuffer()) < 0 ? [mint, WSOL] : [WSOL, mint]; return pda([b('pool'), config.toBuffer(), a.toBuffer(), c.toBuffer()], CPMM); };
export const curveAddress = (mint) => pda([b('pool'), mint.toBuffer(), WSOL.toBuffer()], LAUNCHLAB);
export const lockAddress = (nft) => pda([b('locked_liquidity'), nft.toBuffer()], LOCK);
export function readConfig(data) {
  if (data.length !== 99 || data[0] !== 1) throw new Error('not a fee config');
  return { project: new PublicKey(data.subarray(1, 33)), settlers: new PublicKey(data.subarray(33, 65)), share: data.readUInt16LE(65), limit: data.readBigUInt64LE(67), settlersGot: data.readBigUInt64LE(75), earned: data.readBigUInt64LE(83), pulled: data.readBigUInt64LE(91), booked: data.readBigUInt64LE(83) - data.readBigUInt64LE(91) };
}

export class FeeProgram {
  constructor(id) {
    this.id = P(id); this.config = pda([b('config')], this.id); this.owner = pda([b('owner')], this.id); this.programData = pda([this.id.toBuffer()], LOADER);
    this.platform = pda([b('platform_config'), this.owner.toBuffer()], LAUNCHLAB); this.curveVault = pda([b('platform_fee_vault_seed'), this.platform.toBuffer(), WSOL.toBuffer()], LAUNCHLAB); this.wsol = tokenAccount(this.owner, WSOL); this.feeVaultOwner = FEE_VAULT_AUTH;
  }
  ix(tag, keys, ...data) { return new TransactionInstruction({ programId: this.id, keys, data: Buffer.concat([Buffer.from([tag]), ...data]) }); }
  claim(program, keys, data) { return this.ix(1, [k(this.config), k(this.owner, true), k(program), ...keys], data); }

  /** `platform` is Raydium's create platform instruction, made for `owner`. */
  init({ payer, project, settlers, share, limit, platform }) {
    if (!platform.programId.equals(LAUNCHLAB) || !platform.keys[3].pubkey.equals(this.platform) || platform.keys.some((x, i) => [0, 1, 2, 6, 7].includes(i) && !x.pubkey.equals(this.owner))) throw new Error('the platform must belong to the fee program');
    const s = Buffer.alloc(2); s.writeUInt16LE(share);
    return this.ix(0, [k(payer, true, true), k(this.config, true), k(this.owner, true), k(this.programData), k(SystemProgram.programId), k(LAUNCHLAB), k(this.platform, true), k(platform.keys[4].pubkey)], project.toBuffer(), settlers.toBuffer(), s, u64(limit), platform.data);
  }
  makeTokenAccount(payer, owner, mint) { return new TransactionInstruction({ programId: ATA, data: Buffer.from([1]), keys: [k(payer, true, true), k(tokenAccount(owner, mint), true), k(owner), k(mint), k(SystemProgram.programId), k(TOKEN)] }); }
  /** Fees from the launch curve. */
  claimCurve() { return this.claim(LAUNCHLAB, [k(this.owner, true), k(FEE_VAULT_AUTH), k(this.platform), k(this.curveVault, true), k(this.wsol, true), k(WSOL), k(TOKEN), k(SystemProgram.programId), k(ATA)], hex('75f1c6a8f8da501d')); }
  /** The creator fee of the pool the token trades in after its curve. */
  claimPool(p) { return this.claim(CPMM, [k(this.owner, true), k(CPMM_AUTH), k(p.id, true), k(p.config), k(p.vaultA, true), k(p.vaultB, true), k(p.mintA), k(p.mintB), k(tokenAccount(this.owner, p.mintA), true), k(tokenAccount(this.owner, p.mintB), true), k(TOKEN), k(TOKEN), k(ATA), k(SystemProgram.programId), k(pda([b('creator_fee_share'), this.owner.toBuffer(), p.config.toBuffer()], CPMM))], hex('1416567bc61cdb84')); }
  /** Trading fees of the locked liquidity. The liquidity itself stays locked. */
  claimLock(p, nft) { return this.claim(LOCK, [k(LOCK_AUTH), k(this.owner), k(tokenAccount(this.owner, nft), true), k(lockAddress(nft), true), k(CPMM), k(CPMM_AUTH), k(p.id, true), k(p.lpMint, true), k(tokenAccount(this.owner, p.mintA), true), k(tokenAccount(this.owner, p.mintB), true), k(p.vaultA, true), k(p.vaultB, true), k(p.mintA), k(p.mintB), k(tokenAccount(LOCK_AUTH, p.lpMint), true), k(TOKEN), k(TOKEN_2022), k(MEMO)], Buffer.concat([hex('081e33c7d1b8f785'), Buffer.alloc(8, 255)])); }
  split({ settlers }) { return this.ix(2, [k(this.config, true), k(this.owner, true), k(settlers, true), k(this.wsol, true), k(TOKEN), k(SystemProgram.programId)]); }
  splitToken({ settlers }, mint) { return this.ix(3, [k(this.config), k(this.owner), k(mint), k(tokenAccount(this.owner, mint), true), k(tokenAccount(settlers, mint), true), k(TOKEN)]); }
  /** Only the project's key. Without an amount it takes everything that is booked. */
  pull(project, lamports = 2n ** 64n - 1n) { return this.ix(4, [k(project, true, true), k(this.config, true), k(this.owner, true), k(SystemProgram.programId)], u64(lamports)); }
}
