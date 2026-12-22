// While deploy steps run from the DEPLOY variable the website answers, and nothing else uses the wallet.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { deployOnly } from '../src/index.js';

test('the website stays up during deploy steps and never sees the key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-')); const out = path.join(dir, 'out.json'); const script = path.join(dir, 'step.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; const r = await fetch('http://127.0.0.1:' + process.env.PORT + '/'); const t = await r.text(); fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), key: process.env.DEV_PRIVATE_KEY, status: r.status, page: t.includes('<html') && t.includes('Layer 2') }));`);
  const env = { PORT: '43917', DEV_PRIVATE_KEY: 'test-key' }; const { state, site } = await deployOnly('one --send', { env, script, log: () => {} });
  try { assert.equal(state, 'done'); assert.deepEqual(JSON.parse(fs.readFileSync(out)), { args: ['one', '--send'], key: 'test-key', status: 200, page: true }); assert.equal(env.DEV_PRIVATE_KEY, undefined); assert.equal(site.toEth, undefined); assert.equal(site.prover, undefined);
    assert.equal((await fetch('http://127.0.0.1:43917/api/health')).status, 200); assert.match((await fetch('http://127.0.0.1:43917/token.png')).headers.get('content-type'), /^image\//); } finally { await site.stop(); fs.rmSync(dir, { recursive: true }); }
});
test('a failing step stops the ones after it, the website stays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-')); const script = path.join(dir, 'step.mjs'); fs.writeFileSync(script, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(dir, 'ran'))}, process.argv[2]); process.exit(process.argv[2] === 'a' ? 0 : 1);`);
  const { state, site } = await deployOnly('a; b; c', { env: { PORT: '43918' }, script, log: () => {} });
  try { assert.match(state, /stopped at: b/); assert.equal(fs.readFileSync(path.join(dir, 'ran'), 'utf8'), 'ab'); assert.equal((await fetch('http://127.0.0.1:43918/')).status, 200); } finally { await site.stop(); fs.rmSync(dir, { recursive: true }); }
});
