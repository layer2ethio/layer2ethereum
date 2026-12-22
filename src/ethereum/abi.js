import fs from 'node:fs';
import { encodeEventTopics } from 'viem';
/** Generated from the compiled contract: npm run abi */
export const BRIDGE_ABI = JSON.parse(fs.readFileSync(new URL('./bridge-abi.json', import.meta.url)));
export const TOPICS = Object.fromEntries(['ExitRequested', 'Minted', 'SolanaBlockAccepted', 'ValidatorSetAccepted'].map((n) => [n, encodeEventTopics({ abi: BRIDGE_ABI, eventName: n })[0]]));
