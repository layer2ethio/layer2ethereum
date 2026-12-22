// Captures a live finality update together with the finalized block's transactions.
import fs from 'node:fs';
import zlib from 'node:zlib';
const B = 'https://ethereum-beacon-api.publicnode.com'; const j = async (p) => (await fetch(B + p)).json();
const u = (await j('/eth/v1/beacon/light_client/finality_update')).data; const m = (await j('/eth/v2/beacon/blocks/' + u.finalized_header.beacon.slot)).data.message; const p = m.body.execution_payload;
const out = zlib.gzipSync(JSON.stringify({ update: u, transactions: p.transactions, withdrawals: p.withdrawals }), { level: 9 }); fs.writeFileSync(new URL('../fixtures/ethereum/mainnet-block.json.gz', import.meta.url), out);
console.log('block', p.block_number, 'transactions', p.transactions.length, 'gas', p.gas_used, 'fixture bytes', out.length);
