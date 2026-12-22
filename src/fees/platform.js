// The token's platform on Raydium LaunchLab. The fee program creates it once, in its own name, and nothing can change it later.
import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { POOL_CONFIG } from './index.js';

export const CURVE_FEE = 30_000; // the whole trading fee on the launch curve in millionths, Raydium's part included
const RAYDIUM_PART = 2_500;
/** @param owner the fee program's address: admin, fee wallet and holder of the locked liquidity's fee key */
export async function platformIx(owner, image, site) {
  const m = await import('@raydium-io/raydium-sdk-v2'); const R = m.default ?? m; const id = R.LAUNCHPAD_PROGRAM; const n = (v) => new BN(v);
  return R.createPlatformConfig(id, owner, owner, owner, owner, R.getPdaPlatformId(id, owner).publicKey, new PublicKey(POOL_CONFIG), owner,
    { platformScale: n(1_000_000), creatorScale: n(0), burnScale: n(0) }, // all liquidity is locked, its fee key goes to the fee program
    n(CURVE_FEE - RAYDIUM_PART), n(0), 'Layer 2 Ethereum', site, image, n(0));
}
