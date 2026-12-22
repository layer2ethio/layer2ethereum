// GPU automation against a stub Vast API and the real worker process. No box is rented here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vast } from '../src/prover/vast.js';
import { ProverManager, MemoryStore } from '../src/prover/manager.js';

const here = path.dirname(fileURLToPath(import.meta.url)); const KEY = 'stub-key'; const PORT = 18431;
const offer = (o = {}) => ({ id: 7, gpu_name: 'RTX 4090', num_gpus: 1, dph_total: 0.45, reliability2: 0.995, verification: 'verified', inet_down_cost: 0.003, inet_up_cost: 0.003, inet_down: 2000, cpu_ram: 64000, cpu_cores_effective: 16, machine_id: 1, ...o });
class FakeVast {
  live = []; calls = []; offers = [offer()]; next = 100; onRent = null;
  fetch = async (url, o) => {
    const p = url.replace('https://console.vast.ai/api/v0', ''); this.calls.push(`${o.method} ${p}`);
    assert.equal(o.headers.authorization, `Bearer ${KEY}`); assert.ok(url.startsWith('https://console.vast.ai/'));
    const ok = (j) => new Response(JSON.stringify(j), { status: 200 });
    if (p === '/bundles/') return ok({ offers: this.offers });
    if (p === '/instances/') return ok({ instances: this.live });
    if (o.method === 'DELETE') { this.live = this.live.filter((i) => p !== `/instances/${i.id}/`); return ok({ success: true }); }
    if (p.startsWith('/asks/')) { const b = JSON.parse(o.body); const i = { id: this.next++, label: b.label }; this.live.push(i); this.body = b; this.onRent?.(i, b); return ok({ success: true, new_contract: i.id }); }
    return new Response('{}', { status: 404 });
  };
}
const make = (f, o = {}) => { let t = 1e12; const store = new MemoryStore(); const m = new ProverManager({ vast: new Vast(KEY, f.fetch), store, programs: { demo: () => Buffer.from('elf') }, enabled: true, now: () => t, log: () => {}, limits: { budgetUsd: 4, ...o } }); return { m, store, pass: (min) => { t += min * 60_000; } }; };

test('limits: price, reliability, verification, bandwidth and one box', async () => {
  const f = new FakeVast(); const { m, store } = make(f);
  f.offers = [offer({ dph_total: 0.71 }), offer({ reliability2: 0.97 }), offer({ inet_down_cost: 0.03 }), offer({ verification: 'unverified' }), offer({ gpu_name: 'RTX 3090' }), offer({ num_gpus: 2 })];
  await m.tick(); assert.equal(f.live.length, 0); assert.match(m.lastError, /no GPU offer/);
  f.offers.push(offer({ id: 9 })); await m.tick(); await m.tick(); await m.tick(); assert.equal(f.live.length, 1); assert.equal(store.rentals.length, 1);
  assert.ok(!JSON.stringify(f.body).includes(KEY), 'the API key must never reach the box'); assert.ok(f.body.onstart.length < 4000, `onstart ${f.body.onstart.length}`);
});
test('never rents when disabled or without budget, stops when switched off', async () => {
  const f = new FakeVast(); const a = make(f, { budgetUsd: 0 }); await a.m.tick(); assert.equal(f.live.length, 0);
  const b = make(f); b.m.enabled = false; await b.m.tick(); assert.equal(f.live.length, 0);
  b.m.enabled = true; await b.m.tick(); assert.equal(f.live.length, 1); b.m.enabled = false; await b.m.tick(); assert.equal(f.live.length, 0); assert.equal(b.store.rentals[0].reason, 'disabled');
});
test('hard budget: destroys at the cap and does not rent again', async () => {
  const f = new FakeVast(); const { m, store, pass } = make(f, { budgetUsd: 0.6, setupMinutes: 30, unhealthyMinutes: 1e9 });
  await m.tick(); assert.equal(f.live.length, 1); assert.ok(store.rentals[0].maxMinutes < 80, 'the box itself gets a life limit derived from the budget');
  store.rentals[0].lastHealthy = 1e12; pass(85); await m.tick(); assert.equal(f.live.length, 0); assert.match(store.rentals[0].reason, /budget|time/);
  await m.tick(); await m.tick(); assert.equal(f.live.length, 0);
});
test('destroys orphans with our label and leaves other instances alone', async () => {
  const f = new FakeVast(); f.live = [{ id: 1, label: 'ethl2-prover' }, { id: 2, label: 'somebody-else' }]; const { m } = make(f, { budgetUsd: 0 });
  await m.tick(); assert.deepEqual(f.live.map((i) => i.id), [2]);
});
test('replaces a silent box, avoids that machine, and gives up after repeated failures', async () => {
  const f = new FakeVast(); const { m, store, pass } = make(f); await m.tick(); pass(25); await m.tick(); assert.equal(store.rentals[0].reason, 'no answer'); assert.equal(f.live.length, 0);
  await m.tick(); assert.match(m.lastError, /no GPU offer/, 'same machine is not tried again');
  for (let i = 2; i < 6; i++) { f.offers = [offer({ machine_id: i })]; await m.tick(); pass(25); await m.tick(); }
  await m.tick(); assert.equal(f.live.length, 0); assert.match(m.lastError, /four boxes failed/);
});
test('full job cycle through the real worker', async () => {
  const f = new FakeVast(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-')); let proc;
  f.onRent = (i, b) => {
    proc = spawn('python3', [path.join(here, '../prover/worker.py')], { env: { ...process.env, WORK_DIR: dir, WORKER_TOKEN: b.env.WORKER_TOKEN, WORKER_PORT: String(PORT), PROVE_CMD: path.join(here, 'helpers/prove-stub.sh'), PROVE_GPU: '0' }, stdio: 'inherit' });
    Object.assign(i, { public_ipaddr: '127.0.0.1', ports: { '8000/tcp': [{ HostPort: String(PORT) }] } });
  };
  const { m, store } = make(f); const J = (id, text) => ({ id, status: 'queued', program: 'demo', input: async () => Buffer.from(text) }); store.jobs.push(J('good', 'hello'), J('bad', 'FAIL'));
  try {
    await m.tick(); await new Promise((r) => setTimeout(r, 1500)); await m.tick(); assert.equal(store.rentals[0].status, 'starting');
    fs.writeFileSync(path.join(dir, 'stage'), 'ready');
    for (let i = 0; i < 60 && store.jobs.some((j) => !['done', 'failed'].includes(j.status)); i++) { await m.tick(); assert.equal(m.lastError, null); await new Promise((r) => setTimeout(r, 150)); }
    assert.equal(store.jobs[0].status, 'done'); assert.equal(store.jobs[0].proof.stub, true); assert.equal(store.jobs[1].status, 'failed'); assert.equal(store.jobs[1].attempts, 3);
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/health`)).status, 401);
    m.enabled = false; await m.tick(); assert.equal(f.live.length, 0);
  } finally { proc?.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test('other boxes of the same account are never touched, whatever state the manager is in', async () => {
  const { MemoryStore, ProverManager: Manager } = await import('../src/prover/manager.js'); const { Vast: Client } = await import('../src/prover/vast.js'); const gone = [];
  const boxes = [{ id: 1, label: 'ethl2-prover' }, { id: 2, label: 'l2e-data-node' }, { id: 3, label: null }, { id: 4, label: 'ethl2-prover-old' }, { id: 5, label: 'l2e-data-node ethl2-prover' }]; const answer = (x) => new Response(JSON.stringify(x), { status: 200 });
  const api = async (url, o = {}) => { const m = /instances\/(\d+)\//.exec(url); if (o.method === 'DELETE') { gone.push(Number(m[1])); return answer({ success: true }); } if (url.endsWith('/instances/')) return answer({ instances: boxes.filter((i) => !gone.includes(i.id)) }); return answer({ offers: [] }); };
  for (const enabled of [false, true]) { gone.length = 0; const m = new Manager({ vast: new Client('k', api), store: new MemoryStore(), programs: {}, enabled, limits: { budgetUsd: enabled ? 1 : 0 }, log() {} }); for (let i = 0; i < 3; i++) await m.tick(); assert.deepEqual(gone, [1], 'only the orphan with our own label is destroyed'); }
});
