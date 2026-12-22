// Deploys the real bridge contract on a local anvil node, mints and burns, and stores the state
// proofs the Solana program needs in fixtures/ethereum/exits.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createWalletClient, createPublicClient, http, keccak256, encodeAbiParameters, pad, toHex, encodePacked } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Keypair } from '@solana/web3.js';

const root = new URL('../../', import.meta.url); const J = (p) => JSON.parse(fs.readFileSync(new URL(p, root)));
const { abi, bytecode } = J('ethereum/out/WrappedSolBridge.sol/WrappedSolBridge.json');
const tv = J('ethereum/out/Bridge.t.sol/TestOnlyDigestVerifier.json');
const anvil = spawn('anvil', ['--port', '8601', '--hardfork', 'osaka', '--silent']); await new Promise((r) => setTimeout(r, 2500));
const transport = http('http://127.0.0.1:8601'); const pub = createPublicClient({ transport });
const chain = { id: 31337, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: ['http://127.0.0.1:8601'] } } };
// anvil's published development key
const w = createWalletClient({ account: privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'), transport, chain });
const me = w.account.address;
try {
  const wait = async (hash) => { const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('reverted'); return r; };
  const lb = J('fixtures/solana/local-block.json'); const { decodeAbiParameters } = await import('viem'); const { SET_ABI, CERT_ABI } = await import('../../src/solana/certs.js');
  const ver = (await wait(await w.deployContract({ abi: tv.abi, bytecode: tv.bytecode.object }))).contractAddress;
  await wait(await w.writeContract({ address: ver, abi: tv.abi, functionName: 'set', args: [lb.digest] }));
  const bridge = (await wait(await w.deployContract({ abi, bytecode: bytecode.object, args: [{ name: 'Wrapped SOL', symbol: 'wSOL', solanaProgram: lb.program, outbox: lb.outbox, shredVersion: lb.shredVersion, slotsPerEpoch: 96n, verifier: ver, programKey: pad('0x1'), governor: me, firstEpoch: 0n, firstSet: decodeAbiParameters(SET_ABI, lb.set)[0] }] }))).contractAddress;
  await wait(await w.writeContract({ address: bridge, abi, functionName: 'acceptBlock', args: [BigInt(lb.slot), lb.blockId, decodeAbiParameters(CERT_ABI, lb.cert)[0], lb.outboxData, '0x'] }));
  // claim deposit 0 for 0xaa.. then impersonate it to burn
  const branch = []; let z = pad('0x0'); const nd = (a, b) => keccak256(encodePacked(['uint8', 'bytes32', 'bytes32'], [1, a, b])); for (let i = 0; i < 32; i++) { branch.push(z); z = nd(z, z); }
  const b0 = [...branch]; b0[0] = keccak256(encodePacked(['uint8', 'uint64', 'uint64', 'address'], [0, 1n, 2500000000n, lb.deposits[1].to]));
  await wait(await w.writeContract({ address: bridge, abi, functionName: 'claim', args: [0n, 1000000000n, lb.deposits[0].to, b0] }));
  const rpc = (method, params) => pub.request({ method, params }); const A = lb.deposits[0].to;
  await rpc('anvil_impersonateAccount', [A]); await rpc('anvil_setBalance', [A, toHex(10n ** 18n)]); const wa = createWalletClient({ account: A, transport, chain });
  const exits = [];
  for (const amount of [300000000n, 200000000n]) {
    const recipient = Keypair.generate().publicKey; const id = exits.length;
    await wait(await wa.writeContract({ address: bridge, abi, functionName: 'exit', args: [amount, toHex(recipient.toBuffer())] })); exits.push({ id, amount: String(amount), recipient: recipient.toBase58() });
  }
  const blk = await rpc('eth_getBlockByNumber', ['latest', false]);
  const keys = [pad('0x0'), ...exits.map((e) => keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [BigInt(e.id), 1n])))];
  const pr = await rpc('eth_getProof', [bridge, keys, blk.number]);
  if (keccak256(pr.accountProof[0]) !== blk.stateRoot) throw new Error('state root and proof disagree');
  exits.forEach((e, i) => { e.proof = pr.storageProof[i + 1].proof; });
  fs.writeFileSync(new URL('fixtures/ethereum/exits.json', root), JSON.stringify({ note: 'State of the real bridge contract on a local anvil node.', bridge, stateRoot: blk.stateRoot, blockHash: blk.hash, blockNumber: Number(blk.number), minted: '1000000000', accountProof: pr.accountProof, mintedProof: pr.storageProof[0].proof, exits }, null, 1) + '\n');
  console.log('bridge', bridge, 'account proof nodes', pr.accountProof.length, 'storage nodes', pr.storageProof.map((x) => x.proof.length));
} finally { anvil.kill(); }
