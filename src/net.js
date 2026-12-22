// JSON-RPC and REST with automatic fallback over several endpoints.
import { Connection } from '@solana/web3.js';

/** Not every client listens to the signal, so an endpoint that never answers is given up here. */
async function inTime(fn, url, ms) { let t; const late = new Promise((_, no) => { t = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms + 50); }); const p = Promise.resolve(fn(url, AbortSignal.timeout(ms))); p.catch(() => {}); try { return await Promise.race([p, late]); } finally { clearTimeout(t); } }

export class Pool {
  constructor(urls, name, timeout = 20_000) { this.urls = urls; this.name = name; this.timeout = timeout; this.i = 0; this.bad = new Map(); }
  /** Tries every endpoint, starting with the last one that worked. fn(url, signal) */
  async run(fn) {
    let err; const n = this.urls.length; const start = this.i;
    for (let pass = 0; pass < 2; pass++) for (let k = 0; k < n; k++) {
      const i = (start + k) % n; const url = this.urls[i]; if (pass === 0 && (this.bad.get(url) ?? 0) > Date.now()) continue;
      try { const r = await inTime(fn, url, this.timeout); this.i = i; this.bad.delete(url); return r; } catch (x) { if (x.final) throw x; err = x; this.bad.set(url, Date.now() + 30_000); }
    }
    throw new Error(`${this.name}: every endpoint failed, last: ${String(err?.message ?? err).slice(0, 160)}`);
  }
}
/** An answer from the chain itself (revert, unknown block): asking another endpoint will not help. */
export class ChainError extends Error { constructor(m) { super(m); this.final = true; } }

export class Eth {
  constructor(urls) { this.pool = new Pool(urls, 'ethereum rpc'); }
  call(method, params = []) {
    return this.pool.run(async (url, signal) => {
      const r = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!r.ok) throw new Error(`http ${r.status}`); const j = await r.json();
      if (j.error) { if (j.error.code === 3 || /revert/i.test(j.error.message)) throw new ChainError(j.error.message); throw new Error(j.error.message); } return j.result;
    });
  }
  async block(tag) { return this.call('eth_getBlockByNumber', [typeof tag === 'number' ? '0x' + tag.toString(16) : tag, false]); }
}
export class Beacon {
  constructor(urls) { this.pool = new Pool(urls, 'beacon api'); }
  get(path) { return this.pool.run(async (url, signal) => { const r = await fetch(url.replace(/\/$/, '') + path, { signal, headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`http ${r.status}`); return r.json(); }); }
  finality() { return this.get('/eth/v1/beacon/light_client/finality_update').then((x) => x.data); }
  updates(period, count = 1) { return this.get(`/eth/v1/beacon/light_client/updates?start_period=${period}&count=${count}`).then((x) => x.map((u) => u.data)); }
  bootstrap(root) { return this.get(`/eth/v1/beacon/light_client/bootstrap/${root}`).then((x) => x.data); }
  blockAt(slot) { return this.get(`/eth/v2/beacon/blocks/${slot}`).then((x) => x.data.message); }
  finalizedRoot() { return this.get('/eth/v1/beacon/headers/finalized').then((x) => x.data.root); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class Sol {
  constructor(urls, gap = urls.some((u) => /localhost|127\.0\.0\.1/.test(u)) ? 0 : 130) { this.pool = new Pool(urls, 'solana rpc'); this.conns = new Map(urls.map((u) => [u, new Connection(u, { commitment: 'confirmed', disableRetryOnRateLimit: true })])); this.gap = gap; this.next = new Map(); this.turn = 0; }
  /** Free endpoints allow a handful of calls a second, so calls to one endpoint are spaced out. */
  async #turn(url) { const at = Math.max(Date.now(), this.next.get(url) ?? 0); this.next.set(url, at + this.gap); if (at > Date.now()) await sleep(at - Date.now()); }
  /** fn(connection). When every endpoint says "too many requests", waits and asks again instead of giving up. */
  async run(fn) {
    for (let n = 0; ; n++) {
      try { return await this.pool.run(async (url) => { await this.#turn(url); return fn(this.conns.get(url)); }); } catch (e) { if (n >= 6 || !/429|too many requests/i.test(e.message)) throw e; await sleep(Math.min(8000, 500 * 2 ** n) * (0.7 + Math.random() * 0.6)); }
    }
  }
  /** Hands a signed transaction to one endpoint after the other, so that no single one gets all of them. */
  async broadcast(raw) {
    const urls = this.pool.urls; let err; for (let k = 0; k < urls.length; k++) { const url = urls[this.turn++ % urls.length]; try { await this.#turn(url); return await this.conns.get(url).sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }); } catch (e) { err = e; } }
    throw err;
  }
  rpc(method, params = []) { return this.pool.run(async (url, signal) => { const r = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; }); }
}
