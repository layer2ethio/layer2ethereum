// Captures one consistent pair from Ethereum mainnet: the live finality update and an
// eth_getProof at exactly that finalized block, for a contract whose slot 0 is a small number.
import fs from 'node:fs';
const beacon = 'https://ethereum-beacon-api.publicnode.com'; const rpc = 'https://ethereum-rpc.publicnode.com';
const address = '0xb47e3cd837dDF8e4c57F05d70Ab865de6e193BBB';
const f = await (await fetch(beacon + '/eth/v1/beacon/light_client/finality_update')).json(); const e = f.data.finalized_header.execution;
const r = await (await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getProof', params: [address, ['0x' + '0'.repeat(64)], '0x' + BigInt(e.block_number).toString(16)] }) })).json();
if (!r.result) throw new Error(JSON.stringify(r));
fs.writeFileSync(new URL('../fixtures/ethereum/mainnet-proof.json', import.meta.url), JSON.stringify({ update: f.data, address, value: r.result.storageProof[0].value, accountProof: r.result.accountProof, storageProof: r.result.storageProof[0].proof }) + '\n');
console.log('block', e.block_number, 'value', r.result.storageProof[0].value, 'nodes', r.result.accountProof.length, r.result.storageProof[0].proof.length);
