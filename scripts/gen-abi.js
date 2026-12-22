// Copies the bridge contract's ABI out of forge's output: npm run abi (after forge build)
import fs from 'node:fs';
const { abi } = JSON.parse(fs.readFileSync(new URL('../ethereum/out/WrappedSolBridge.sol/WrappedSolBridge.json', import.meta.url)));
fs.writeFileSync(new URL('../src/ethereum/bridge-abi.json', import.meta.url), JSON.stringify(abi));
