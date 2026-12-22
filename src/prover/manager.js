// Keeps at most one GPU box alive while proving is wanted, sends it jobs, and never spends more
// than the configured budget. State lives in the store, so a restart picks up the same box.
import crypto from 'node:crypto';
import { endpoint } from './vast.js';
import { IMAGE, onstart, workerEnv } from './onstart.js';

export const LIMITS = Object.freeze({
  gpus: ['RTX 4090', 'RTX 5090'], maxHourly: 0.7, minReliability: 0.98, minRamGb: 60, diskGb: 150, minDownMbps: 700, maxPerGb: 0.01, downloadGb: 11,
  maxInstances: 1, budgetUsd: 0, setupMinutes: 45, idleMinutes: 15, maxMinutes: 24 * 60, unhealthyMinutes: 6, port: 8000, maxJobAttempts: 3, keepWarm: true,
});
const HOUR = 3_600_000;

export class ProverManager {
  /**
   * @param store { active(), add(r), update(id, set), all(), nextJob(), updateJob(id, set) }
   * @param programs name -> () => Buffer with the guest ELF
   */
  constructor({ vast, store, programs, limits = {}, enabled = false, label = 'ethl2-prover', fetchImpl = fetch, now = Date.now, log = console.log }) {
    Object.assign(this, { vast, store, programs, enabled, label, now, log }); this.fetch = fetchImpl; this.l = { ...LIMITS, ...limits }; this.lastError = null; this.lastTick = 0;
  }
  cost(r) { return ((r.endedAt ?? this.now()) - r.startedAt) / HOUR * r.hourly + (r.transferUsd ?? 0); }
  async spent() { return (await this.store.all()).reduce((s, r) => s + this.cost(r), 0); }
  /** The most a new box may cost before the budget is gone, as minutes of life. */
  minutesLeft(hourly, transfer, spent) { return Math.floor(((this.l.budgetUsd - spent - transfer) / hourly) * 60); }

  /** Runs one step. Safe to call at any time and in any state; never throws. */
  async tick() {
    this.lastTick = this.now();
    try { await this.#tick(); this.lastError = null; } catch (e) { this.lastError = String(e.message ?? e).slice(0, 300); this.log('prover:', this.lastError); }
  }
  async #tick() {
    const rec = await this.store.active(); const live = await this.vast.instances(this.label);
    // boxes with our label that we do not know, or that should be gone, are orphans
    for (const i of live) if (!rec || String(i.id) !== String(rec.instanceId)) { this.log('prover: destroying orphan', i.id); await this.vast.destroy(i.id); }
    const spent = await this.spent();
    if (rec) {
      const box = live.find((i) => String(i.id) === String(rec.instanceId));
      if (!box) return this.#end(rec, 'gone');
      if (!this.enabled) return this.#stop(rec, 'disabled');
      if (spent >= this.l.budgetUsd) return this.#stop(rec, 'budget reached');
      if (this.now() - rec.startedAt > rec.maxMinutes * 60_000) return this.#stop(rec, 'time limit');
      if (box.dph_total > rec.hourly) { rec.hourly = box.dph_total; await this.store.update(rec.instanceId, { hourly: box.dph_total }); } // the billed rate, storage included
      return this.#work(rec, box);
    }
    if (!this.enabled || this.l.maxInstances < 1 || live.length) return;
    if (!this.l.keepWarm && !(await this.store.nextJob())) return;
    if (spent >= this.l.budgetUsd) { this.lastError = 'budget reached'; return; }
    await this.#rent(spent);
  }
  async #rent(spent) {
    const recent = (await this.store.all()).filter((r) => r.failed && this.now() - r.startedAt < 6 * HOUR);
    if (recent.length >= 4) throw new Error('four boxes failed in six hours, waiting');
    const offers = (await this.vast.offers(this.l)).filter((o) => !recent.some((r) => r.machine === o.machine));
    if (!offers.length) throw new Error('no GPU offer inside the limits');
    const o = offers[0]; const minutes = Math.min(this.l.maxMinutes, this.minutesLeft(o.hourly, o.downCost, spent));
    if (minutes < this.l.setupMinutes + 10) throw new Error('budget too small for another box');
    const token = crypto.randomBytes(24).toString('hex');
    const instanceId = await this.vast.rent(o.id, { image: IMAGE, onstart: onstart({ maxMinutes: minutes }), env: { WORKER_GZ: workerEnv(), WORKER_TOKEN: token, WORKER_PORT: String(this.l.port) }, diskGb: this.l.diskGb, label: this.label, port: this.l.port });
    await this.store.add({ instanceId, machine: o.machine, gpu: o.gpu, hourly: o.hourly, transferUsd: o.downCost, token, startedAt: this.now(), maxMinutes: minutes, status: 'starting', lastHealthy: null, loaded: [] });
    this.log(`prover: rented ${o.gpu} at $${o.hourly.toFixed(3)}/h, instance ${instanceId}, limit ${minutes} min`);
  }
  async #stop(rec, why) { await this.vast.destroy(rec.instanceId); return this.#end(rec, why); }
  async #end(rec, why) {
    const job = rec.job ? await this.store.job?.(rec.job.jobId) : null;
    if (job && !['done', 'failed'].includes(job.status)) await this.store.updateJob(rec.job.jobId, { status: 'queued', attempts: rec.job.attempts });
    await this.store.update(rec.instanceId, { status: 'ended', endedAt: this.now(), reason: why, failed: !['disabled', 'budget reached', 'time limit', 'idle'].includes(why), job: null });
    this.log(`prover: instance ${rec.instanceId} ended (${why}), cost $${this.cost({ ...rec, endedAt: this.now() }).toFixed(3)}`);
  }
  async api(rec, base, path, o = {}) {
    const r = await this.fetch(base + path, { ...o, headers: { authorization: `Bearer ${rec.token}`, ...(o.headers ?? {}) }, signal: AbortSignal.timeout(o.timeout ?? 15_000) });
    if (!r.ok) throw new Error(`worker ${path} ${r.status}`); return r.json();
  }
  async #work(rec, box) {
    const base = endpoint(box, this.l.port); const age = (this.now() - rec.startedAt) / 60_000; let h = null;
    if (base) { try { h = await this.api(rec, base, '/health'); } catch { /* counted below */ } }
    if (!h) {
      const quiet = (this.now() - (rec.lastHealthy ?? rec.startedAt)) / 60_000;
      if (quiet > (rec.lastHealthy ? this.l.unhealthyMinutes : this.l.setupMinutes / 2)) return this.#stop(rec, 'no answer'); return;
    }
    await this.store.update(rec.instanceId, { lastHealthy: this.now(), stage: h.stage, gpuState: h.gpu, status: h.stage === 'ready' ? 'ready' : 'starting' });
    if (h.stage.startsWith('failed')) return this.#stop(rec, h.stage);
    if (h.stage !== 'ready') { if (age > this.l.setupMinutes) return this.#stop(rec, 'setup too slow'); return; }
    for (const [name, elf] of Object.entries(this.programs)) if (!h.programs.includes(name)) await this.api(rec, base, `/programs/${name}`, { method: 'PUT', body: elf(), timeout: 120_000 });
    if (rec.job) return this.#poll(rec, base);
    const job = await this.store.nextJob();
    if (!job) { if (!this.l.keepWarm && this.now() - (rec.idleSince ?? this.now()) > this.l.idleMinutes * 60_000) return this.#stop(rec, 'idle'); if (!rec.idleSince) await this.store.update(rec.instanceId, { idleSince: this.now() }); return; }
    const attempts = (job.attempts ?? 0) + 1;
    const r = await this.api(rec, base, `/jobs?program=${job.program}`, { method: 'POST', body: await job.input(), timeout: 600_000 });
    await this.store.updateJob(job.id, { status: 'proving', workerId: r.id, attempts, startedAt: this.now() });
    await this.store.update(rec.instanceId, { job: { jobId: job.id, workerId: r.id, attempts }, idleSince: null });
  }
  async #poll(rec, base) {
    const j = await this.api(rec, base, `/jobs/${rec.job.workerId}`);
    if (j.status === 'done') await this.store.updateJob(rec.job.jobId, { status: 'done', seconds: j.seconds, proof: await this.api(rec, base, `/jobs/${rec.job.workerId}/proof`, { timeout: 60_000 }), finishedAt: this.now() });
    else if (j.status === 'failed') await this.store.updateJob(rec.job.jobId, { status: rec.job.attempts >= this.l.maxJobAttempts ? 'failed' : 'queued', error: j.error });
    else return;
    await this.store.update(rec.instanceId, { job: null, idleSince: this.now() });
  }
  async status() {
    const rec = await this.store.active();
    return { enabled: this.enabled, budgetUsd: this.l.budgetUsd, spentUsd: Number((await this.spent()).toFixed(3)), box: rec ? { gpu: rec.gpu, hourlyUsd: rec.hourly, stage: rec.stage ?? 'starting', since: rec.startedAt, working: Boolean(rec.job) } : null, lastError: this.lastError };
  }
}
/** In-memory store with the same shape as the Mongo one, for tests and one-off runs. */
export class MemoryStore {
  rentals = []; jobs = [];
  async active() { return this.rentals.find((r) => !r.endedAt) ?? null; }
  async add(r) { this.rentals.push(r); } async all() { return this.rentals; }
  async update(id, s) { Object.assign(this.rentals.find((r) => r.instanceId === id), s); }
  async nextJob() { return this.jobs.find((j) => j.status === 'queued') ?? null; }
  async job(id) { return this.jobs.find((j) => j.id === id); }
  async updateJob(id, s) { Object.assign(this.jobs.find((j) => j.id === id), s); }
}
