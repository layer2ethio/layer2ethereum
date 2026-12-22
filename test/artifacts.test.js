// What the deploy script would send is what the sources compile to.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { SO } from './helpers/deploy.js';
const at = (p) => new URL('../' + p, import.meta.url); const read = (p) => fs.readFileSync(at(p));
test('artifacts match their checksums and the builds', (t) => {
  for (const l of read('artifacts/SHA256SUMS').toString().trim().split('\n')) { const [s, n] = l.split('  '); assert.equal(crypto.createHash('sha256').update(read(`artifacts/${n}`)).digest('hex'), s, n); }
  if (!process.env.JUDGE_SO) assert.ok(fs.readFileSync(SO).equals(read('artifacts/judge.so')), 'program differs from the build: npm run artifacts');
  for (const n of ['PilfflonkVerifier', 'ZiskProofVerifier', 'WrappedSolBridge']) { const f = `ethereum/out/${n}.sol/${n}.json`; if (!fs.existsSync(at(f))) { t.diagnostic(`${n}: no forge build to compare with`); continue; } assert.equal(JSON.parse(read(`artifacts/${n}.json`)).bytecode.object, JSON.parse(read(f)).bytecode.object, n); }
});
