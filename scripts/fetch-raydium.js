#!/usr/bin/env node
// Copies Raydium's programs and the few accounts the fee tests need from mainnet: node scripts/fetch-raydium.js <folder>
import fs from 'node:fs';
import path from 'node:path';
import { Connection, PublicKey } from '@solana/web3.js';
const dir = process.argv[2]; if (!dir) { console.error('usage: node scripts/fetch-raydium.js <folder>'); process.exit(1); }
const c = new Connection(process.env.SOLANA_RPC_URL ?? 'https://solana-rpc.publicnode.com', 'confirmed'); fs.mkdirSync(dir, { recursive: true }); const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
for (const [name, id] of [['launchlab', 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj'], ['cpmm', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'], ['lock', 'LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE'], ['metaplex', 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s']]) {
  const a = await c.getAccountInfo(PublicKey.findProgramAddressSync([new PublicKey(id).toBuffer()], LOADER)[0]); fs.writeFileSync(path.join(dir, `${name}.so`), a.data.subarray(45)); console.log(name, a.data.length - 45, 'bytes');
}
const out = {}; for (const k of ['6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX', '2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB', 'So11111111111111111111111111111111111111112', 'DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8', 'RAYpQbFNq9i3mu6cKpTKKRwwHFDeK5AuZz8xvxUrCgw', '3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH', '7NrevmQXcRTRGsgruwTCwWkn9qwA29rXcMwfenWunHP']) { const a = await c.getAccountInfo(new PublicKey(k)); if (a) out[k] = { owner: a.owner.toBase58(), lamports: a.lamports, data: a.data.toString('base64') }; }
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(out)); console.log('accounts', Object.keys(out).length);
