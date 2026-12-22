// Copies what gets deployed from the build folders into artifacts/, so a host without the Solana and
// Foundry toolchains can deploy exactly these bytes: npm run artifacts (after both builds)
import crypto from 'node:crypto';
import fs from 'node:fs';
const root = new URL('../', import.meta.url); const out = new URL('artifacts/', root); fs.mkdirSync(out, { recursive: true }); const sums = {};
const put = (name, data) => { fs.writeFileSync(new URL(name, out), data); sums[name] = crypto.createHash('sha256').update(data).digest('hex'); };
put('judge.so', fs.readFileSync(new URL('solana/target/deploy/ethl2_judge.so', root)));
put('fees.so', fs.readFileSync(new URL('solana/target/deploy/ethl2_fees.so', root)));
for (const n of ['PilfflonkVerifier', 'ZiskProofVerifier', 'WrappedSolBridge']) { const { abi, bytecode } = JSON.parse(fs.readFileSync(new URL(`ethereum/out/${n}.sol/${n}.json`, root))); put(`${n}.json`, JSON.stringify({ abi, bytecode: { object: bytecode.object } })); }
put('SHA256SUMS', Object.entries(sums).map(([n, s]) => `${s}  ${n}\n`).join('')); console.log(fs.readFileSync(new URL('SHA256SUMS', out), 'utf8'));
