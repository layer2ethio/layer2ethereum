#!/usr/bin/env node
// Serves Solana block data for the prover (docs/DATA_NODE.md). Runs next to the patched validator:
// takes the account dumps it writes, adds the block's shreds and finality certificate from the
// ledger, checks that everything reproduces the block's own bank hash, and only then offers it.
//
//   WATCH_DIR   where the validator writes dumps (AGAVE_WATCH_DIR)     LEDGER_DIR  its ledger
//   DATA_DIR    finished blocks
//   ACCESS      address whose signature opens the door (printed by `npm run deploy -- plan`), or TOKEN
//   HOST 127.0.0.1, PORT 8700, PYTHON python3, KEEP 200 (finished blocks besides one per epoch)
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import bs58 from 'bs58';
import { checkBundle, encodeInput, findFooter, parseShred } from '../src/solana/bundle.js';
import { checkAccess, packCert, unpackBundle } from '../src/solana/data.js';
import { parseFooterCertificate } from '../src/solana/footer.js';

const run = promisify(execFile); const gzip = promisify(zlib.gzip); const here = path.dirname(new URL(import.meta.url).pathname); const LOOK = 24; // slots after a block in which its certificate may appear
export class DataNode {
  constructor({ watch, ledger, data, targets, python = 'python3', keep = 200, slotsPerEpoch = 432000, settleMs = 6000, giveUpMs = 900_000, log = console.log }) { Object.assign(this, { settleMs, watch, ledger, data, targets, python, keep, slotsPerEpoch, giveUpMs, log }); fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(watch, { recursive: true }); }
  async shreds(...slots) { const { stdout } = await run(this.python, [path.join(here, 'read_shreds.py'), this.ledger, ...slots.map(String)], { maxBuffer: 1 << 30 }); return stdout.trim().split('\n').map((l) => { const x = JSON.parse(l); return { slot: x.slot, blockId: x.blockId && Buffer.from(x.blockId, 'base64'), shreds: x.shreds }; }); }
  file(slot, kind) { return path.join(this.data, `${slot}.${kind}.json.gz`); }
  slots() { return fs.readdirSync(this.data).filter((f) => f.endsWith('.bundle.json.gz')).map((f) => Number(f.split('.')[0])).sort((a, b) => a - b); }
  has(slot) { return fs.existsSync(this.file(slot, 'bundle')) && fs.existsSync(this.file(slot, 'certificate')); }
  latest() { return this.slots().filter((s) => this.has(s)).at(-1) ?? null; }
  /** Finishes every dump whose block is final by now. */
  async tick() {
    for (const f of fs.readdirSync(this.watch).filter((x) => x.endsWith('.json')).sort((a, b) => parseInt(a, 10) - parseInt(b, 10))) {
      const at = path.join(this.watch, f); const slot = parseInt(f, 10); if (this.has(slot)) { fs.rmSync(at); continue; }
      if (Date.now() - fs.statSync(at).mtimeMs < this.settleMs) continue; // its certificate needs a few more slots
      try { const why = await this.#finish(at, slot); if (!why) { fs.rmSync(at); this.log(`slot ${slot} ready`); this.#prune(); } else if (Date.now() - fs.statSync(at).mtimeMs > this.giveUpMs) { fs.rmSync(at); this.log(`slot ${slot} dropped: ${why}`); } } catch (e) { this.log(`slot ${slot}: ${e.message}`); if (Date.now() - fs.statSync(at).mtimeMs > this.giveUpMs) fs.rmSync(at); }
    }
  }
  async #finish(at, slot) {
    const d = JSON.parse(fs.readFileSync(at)); const later = Array.from({ length: LOOK }, (_, i) => slot + 1 + i); const [parent, block, ...next] = await this.shreds(d.parentSlot, slot, ...later); if (!block.blockId || !parent.blockId) return 'block not complete';
    let cert = null; for (const n of next) { if (!n.shreds.length) continue; try { const c = parseFooterCertificate(findFooter(n.shreds.map((s) => parseShred(Buffer.from(s, 'base64')))).component); if (c?.slot === slot) { cert = c; break; } } catch { /* no footer yet */ } }
    if (!cert) return 'no finality certificate'; if (!Buffer.from(cert.blockId).equals(block.blockId)) return 'another block was finalized for this slot';
    const { hash, parentHash, ...rest } = d; const packed = { ...rest, blockId: block.blockId.toString('base64'), parentBlockId: parent.blockId.toString('base64'), shreds: block.shreds };
    const target = this.targets.find((t) => d.written.some(([k]) => k === t.toString('base64'))); if (!target) return 'no watched account in it'; const b = unpackBundle(packed, target); encodeInput(b); if (!checkBundle(b)) return 'the dump does not reproduce the bank hash';
    const put = async (kind, x) => { const f = this.file(slot, kind); fs.writeFileSync(f + '.tmp', await gzip(JSON.stringify(x))); fs.renameSync(f + '.tmp', f); }; await put('certificate', packCert(cert)); await put('bundle', packed); return null;
  }
  /** Keeps the newest blocks, and one per epoch for ever: it can hand over a validator set later. */
  #prune() { const all = this.slots(); const old = all.slice(0, Math.max(0, all.length - this.keep)); const last = new Map(); for (const s of all) last.set(Math.floor(s / this.slotsPerEpoch), s); for (const s of old) if (last.get(Math.floor(s / this.slotsPerEpoch)) !== s) for (const k of ['bundle', 'certificate']) fs.rmSync(this.file(s, k), { force: true }); }
  /** @param access address of the key that signs requests @param token or a shared token; one of them is required */
  serve({ port, host = '127.0.0.1', token, access }) {
    if (!token && !access) throw new Error('no way to check who is asking'); const h = (x) => crypto.createHash('sha256').update(x ?? '').digest(); const ok = (q) => (access && checkAccess(access, q.url, q.headers.authorization)) || (token && crypto.timingSafeEqual(h(q.headers.authorization), h(`Bearer ${token}`)));
    const s = http.createServer((q, r) => {
      const send = (c, x) => { r.writeHead(c, { 'content-type': 'application/json', 'cache-control': 'no-store' }); r.end(JSON.stringify(x)); }; if (q.method !== 'GET') return send(405, { error: 'read only' }); if (q.url === '/health') return send(200, { ok: true }); if (q.url === '/progress' && process.env.PROGRESS_FILE) { r.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', refresh: '15' }); return r.end(fs.existsSync(process.env.PROGRESS_FILE) ? fs.readFileSync(process.env.PROGRESS_FILE) : 'starting'); } if (!ok(q)) return send(401, { error: 'signature or token missing or wrong' });
      if (q.url === '/slots/latest') return send(200, { slot: this.latest() }); const m = /^\/slots\/(\d{1,12})(?:\/(bundle|certificate))?$/.exec(q.url); if (!m) return send(404, { error: 'not found' }); const slot = Number(m[1]); if (!m[2]) return send(200, { available: this.has(slot) }); if (!this.has(slot)) return send(404, { error: 'not available' });
      const f = this.file(slot, m[2]); r.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': fs.statSync(f).size }); fs.createReadStream(f).pipe(r);
    }); s.requestTimeout = 30_000; return new Promise((done) => s.listen(port, host, () => done(s)));
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
  const e = process.env; for (const k of ['WATCH_DIR', 'LEDGER_DIR', 'DATA_DIR', 'WATCH_ACCOUNTS', e.TOKEN ? 'TOKEN' : 'ACCESS']) if (!e[k]) { console.error(`${k} is not set`); process.exit(1); } if (e.TOKEN && e.TOKEN.length < 32) { console.error('TOKEN must have at least 32 characters'); process.exit(1); }
  const n = new DataNode({ watch: e.WATCH_DIR, ledger: e.LEDGER_DIR, data: e.DATA_DIR, targets: e.WATCH_ACCOUNTS.split(',').map((k) => Buffer.from(bs58.decode(k.trim()))), python: e.PYTHON, keep: Number(e.KEEP ?? 200), slotsPerEpoch: Number(e.SLOTS_PER_EPOCH ?? 432000), log: (...a) => console.log(new Date().toISOString(), ...a) });
  await n.serve({ port: Number(e.PORT ?? 8700), host: e.HOST, token: e.TOKEN, access: e.ACCESS }); console.log('listening'); const loop = async () => { await n.tick().catch((x) => console.error(x.message)); setTimeout(loop, 2000); }; loop();
}
