// The browser script builds its two transactions by hand, so they are compared with the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toFunctionSelector } from 'viem';
import { PublicKey } from '@solana/web3.js';
import { BRIDGE_ABI } from '../src/ethereum/abi.js';
import { Program } from '../src/solana/program.js';

test('the website calls the contract\'s real exit function and sends the program\'s real deposit layout', () => {
  for (const f of ['src', 'dist']) assert.ok(fs.readFileSync(new URL(`../web/${f}/bridge.js`, import.meta.url), 'utf8').includes(toFunctionSelector(BRIDGE_ABI.find((x) => x.name === 'exit' && x.type === 'function'))), f);
  const p = new Program(new PublicKey(Buffer.alloc(32, 9))); const me = new PublicKey(Buffer.alloc(32, 7)); const to = '0x' + 'ab'.repeat(20); const ix = p.deposit(me, 5n, to);
  const data = Buffer.alloc(29); data[0] = 7; data.writeBigUInt64LE(5n, 1); Buffer.from(to.slice(2), 'hex').copy(data, 9); assert.deepEqual(ix.data, data);
  assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [[me, true, true], [p.state, false, true], [p.outbox, false, true], [p.vault, false, true], ['11111111111111111111111111111111', false, false]].map(([k, s, w]) => [String(k), s, w]));
});
test('the bridge gives wallets a transaction they can read at once', () => { const js = fs.readFileSync(new URL('../web/dist/bridge.js', import.meta.url), 'utf8'); assert.ok(!/async serialize\(/.test(js), 'built with a web3.js whose serialize is asynchronous'); for (const x of ['wallet-standard:app-ready', 'eip6963:requestProvider', 'Choose a Solana wallet']) assert.ok(js.includes(x), x); });
