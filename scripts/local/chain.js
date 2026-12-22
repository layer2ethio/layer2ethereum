// Runs a real single node Alpenglow cluster and extracts, from its own ledger, the raw material
// a bank proof needs. For development and tests. On mainnet the same data comes from a full node.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, PublicKey, Transaction, sendAndConfirmTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import bs58 from 'bs58';
import { ltMix, ltBytes, bankHash, accountMessage } from '../../src/solana/bundle.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SOLANA_BIN = process.env.SOLANA_BIN ?? '';
const bin = (n) => (SOLANA_BIN ? path.join(SOLANA_BIN, n) : n);

export class LocalSolana {
  constructor({ dir, port = 8899, slotsPerEpoch = 432 }) { Object.assign(this, { dir, port, slotsPerEpoch }); this.url = `http://127.0.0.1:${port}`; this.conn = new Connection(this.url, 'confirmed'); }
  async start({ programId, so, authority, extra = [], validator, env = {} } = {}) {
    fs.rmSync(this.dir, { recursive: true, force: true }); fs.mkdirSync(this.dir, { recursive: true });
    this.log = fs.openSync(path.join(this.dir, '..', path.basename(this.dir) + '.out'), 'w');
    this.proc = spawn(validator ?? bin('solana-test-validator'), ['--alpenglow', '--reset', '--quiet', '--ledger', this.dir, '--rpc-port', String(this.port), '--faucet-port', String(this.port + 101),
      '--slots-per-epoch', String(this.slotsPerEpoch), ...(programId ? ['--upgradeable-program', programId, so, authority] : []), ...extra], { stdio: ['ignore', this.log, this.log], env: { ...process.env, ...env } });
    for (let i = 0; i < 90; i++) { await sleep(1000); try { if ((await this.conn.getSlot('confirmed')) > 2) return this; } catch { /* starting */ } }
    throw new Error('local validator did not start');
  }
  async stop() { if (this.proc) { const p = this.proc; this.proc = null; p.kill('SIGTERM'); await new Promise((r) => p.once('exit', r)); } }
  async airdrop(k, sol) { const s = await this.conn.requestAirdrop(k, sol * 1e9); await this.conn.confirmTransaction(s, 'confirmed'); }
  /** Sends and returns { signature, slot }. */
  async send(ixs, signers, cu = 1_400_000) {
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...[ixs].flat());
    const signature = await sendAndConfirmTransaction(this.conn, tx, signers, { commitment: 'confirmed', skipPreflight: false });
    const st = await this.conn.getSignatureStatus(signature); return { signature, slot: st.value.slot };
  }
  waitSlot(s) { return (async () => { while ((await this.conn.getSlot('finalized')) < s) await sleep(300); })(); }

  shreds(slot) {
    const r = JSON.parse(execFileSync('python3', [path.join(here, 'read_shreds.py'), this.dir, String(slot)], { maxBuffer: 1 << 28 }));
    return { blockId: Buffer.from(r.blockId, 'hex'), shreds: r.shreds.map((x) => Buffer.from(x, 'hex')) };
  }
  tool(...args) {
    return execFileSync(bin('agave-ledger-tool'), ['-l', this.dir, '--ignore-ulimit-nofile-error', ...args], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  }
  /** Every account at `slot`, by replaying the ledger from genesis. */
  accounts(slot) {
    const out = JSON.parse(this.tool('accounts', '--include-sysvars', '--no-snapshot', '--halt-at-slot', String(slot), '--output', 'json'));
    return new Map((out.accounts ?? out).map((x) => { const a = x.account; const pk = x.pubkey;
      return [pk, { pubkey: new PublicKey(pk).toBuffer(), owner: new PublicKey(a.owner).toBuffer(), lamports: BigInt(a.lamports), executable: a.executable, data: Buffer.from(a.data[0], a.data[1] ?? 'base64') }]; }));
  }
  /** Bank hash preimage at `slot`. */
  bank(slot) {
    const d = path.join(this.dir, 'ledger_tool', 'bank_hash_details'); fs.rmSync(d, { recursive: true, force: true });
    this.tool('verify', '--no-snapshot', '--halt-at-slot', String(slot), '--write-bank-file');
    const f = fs.readdirSync(d).find((x) => x.startsWith(slot + '-')); const j = JSON.parse(fs.readFileSync(path.join(d, f)));
    const b = j.bank_hash_details?.[0] ?? j; return { hash: bs58.decode(b.bank_hash), parent: bs58.decode(b.parent_bank_hash), sigs: b.signature_count, blockhash: Buffer.from(bs58.decode(b.last_blockhash)), raw: b };
  }
  /** Collects the bundle for bundle.js encodeInput. */
  capture(slot, target) {
    const { blockId, shreds } = this.shreds(slot);
    const parentSlot = slot - shreds[0].readUInt16LE(83);
    const parentBlockId = this.shreds(parentSlot).blockId;
    const before = this.accounts(parentSlot); const after = this.accounts(slot);
    const p = this.bank(parentSlot); const b = this.bank(slot);
    const lt = new Uint16Array(1024); for (const a of before.values()) if (a.lamports > 0n) ltMix(lt, accountMessage(a), 1);
    if (!bankHash(p.parent, p.sigs, p.blockhash, lt).equals(Buffer.from(p.hash))) throw new Error('parent state does not reproduce its bank hash');
    const same = (x, y) => x && y && accountMessage(x).equals(accountMessage(y));
    const written = [...after.entries()].filter(([k, a]) => !same(a, before.get(k))).map(([, a]) => a);
    const replaced = [...before.entries()].filter(([k, a]) => !same(a, after.get(k))).map(([, a]) => a);
    return { slot, blockId, parentSlot, parentBlockId, shreds, grandparentHash: Buffer.from(p.parent), parent: { sigs: p.sigs, blockhash: p.blockhash, lt }, bank: { sigs: b.sigs, blockhash: b.blockhash }, written, replaced, target: target.toBuffer() };
  }
}
