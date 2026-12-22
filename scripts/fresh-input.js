// Writes the execution program's input for the newest finalized Ethereum block, from public endpoints.
// node scripts/fresh-input.js <out file>    also writes <out file>.json with the slot
import fs from 'node:fs';
import { Beacon } from '../src/net.js';
import { Witness } from '../src/ethereum/witness.js';
import { loadConfig } from '../src/config.js';
const c = loadConfig({}); const b = new Beacon(c.beacon); const slot = Number((await b.finality()).finalized_header.beacon.slot); const m = await b.blockAt(slot); const input = await new Witness(c.witnessRpc).input(m);
fs.writeFileSync(process.argv[2], input); const p = m.body.execution_payload; const info = JSON.stringify({ slot, block: Number(p.block_number), transactions: p.transactions.length, gas: Number(p.gas_used), bytes: input.length }); fs.writeFileSync(process.argv[2] + '.json', info); console.log(info); process.exit(0);
