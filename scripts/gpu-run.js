// One bounded proving session: rents a box through the normal manager, proves the given inputs,
// saves the proofs, destroys the box, and confirms that nothing is left running.
// VAST_API_KEY=... node scripts/gpu-run.js <budget usd> <max minutes> <out dir> <program=input file>...
import fs from 'node:fs';
import path from 'node:path';
import { Vast } from '../src/prover/vast.js';
import { ProverManager, MemoryStore } from '../src/prover/manager.js';
const [budget, minutes, out, ...list] = process.argv.slice(2); fs.mkdirSync(out, { recursive: true });
const elf = (n) => () => fs.readFileSync(new URL(`../prover/elf/${n}.elf`, import.meta.url));
const vast = new Vast(process.env.VAST_API_KEY); const store = new MemoryStore(); const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
list.forEach((x, i) => { const [program, file] = x.split('='); store.jobs.push({ id: `${i}-${program}`, program, status: 'queued', input: async () => fs.readFileSync(file) }); });
const m = new ProverManager({ vast, store, enabled: true, label: 'ethl2-gpu-test', log, programs: { 'solana-account': elf('solana-account'), 'ethereum-execution': elf('ethereum-execution') }, limits: { budgetUsd: Number(budget), maxMinutes: Number(minutes), keepWarm: true, maxJobAttempts: 2 } });
const deadline = Date.now() + Number(minutes) * 60_000; let last = '';
const save = () => { for (const j of store.jobs) if (j.proof && !j.saved) { fs.writeFileSync(path.join(out, j.id + '.json'), JSON.stringify(j.proof, null, 1)); j.saved = true; log('proof', j.id, j.seconds, 's'); } };
const quit = async () => { m.enabled = false; for (let i = 0; i < 20; i++) { await m.tick(); if (!(await vast.instances('ethl2-gpu-test')).length) break; await new Promise((r) => setTimeout(r, 3000)); } };
process.on('SIGTERM', async () => { await quit(); process.exit(1); });
try {
  while (Date.now() < deadline) {
    await m.tick(); save(); const s = await m.status(); const line = `${s.box?.stage ?? 'no box'} | jobs ${store.jobs.map((j) => j.status + (j.error ? `(${j.error})` : '')).join(',')} | $${s.spentUsd}${m.lastError ? ' | ' + m.lastError : ''}`;
    if (line.replace(/\$.*/, '') !== last) { log(line); last = line.replace(/\$.*/, ''); }
    if (store.jobs.every((j) => ['done', 'failed'].includes(j.status))) break;
    if (/four boxes|budget/.test(m.lastError ?? '')) break;
    const rec = await store.active(); if (rec) fs.writeFileSync(path.join(out, 'rental.json'), JSON.stringify({ ...rec, token: undefined }, null, 1));
    await new Promise((r) => setTimeout(r, 10_000));
  }
  // keep the logs of the jobs, they explain failures and timings
  const rec = await store.active(); if (rec) { const box = (await vast.instances(m.label)).find((i) => i.id === rec.instanceId); const { endpoint } = await import('../src/prover/vast.js'); const base = box && endpoint(box, 8000); if (base) { try { const h = await m.api(rec, base, '/health'); fs.writeFileSync(path.join(out, 'health.json'), JSON.stringify(h, null, 1)); } catch { /* box gone */ } for (const j of store.jobs) if (j.workerId) try { fs.writeFileSync(path.join(out, j.id + '.log'), (await m.api(rec, base, `/jobs/${j.workerId}/log`)).log); } catch { /* no log */ } } }
} finally {
  await quit(); const left = (await vast.instances()).length; const r = store.rentals.map((x) => ({ gpu: x.gpu, minutes: Math.round((x.endedAt - x.startedAt) / 6000) / 10, usd: Number(m.cost(x).toFixed(3)), reason: x.reason }));
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ rentals: r, jobs: store.jobs.map(({ id, status, seconds, error }) => ({ id, status, seconds, error })), instancesLeft: left }, null, 1)); log('rentals', JSON.stringify(r), 'instances left on the account', left);
}
