// One self-contained proving batch for places that cannot reach a rented box directly.
// The job travels in the start request, the proofs come back through Vast's log API.
// VAST_API_KEY=... node scripts/gpu-batch.js <max usd> <max minutes> <out dir> [small,block24628607,big,fresh]
//   needs <out dir>/small.zisk or <out dir>/big.zisk (inputs of the Solana account program) for those jobs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { Vast } from '../src/prover/vast.js';
import { LIMITS } from '../src/prover/manager.js';
import { IMAGE, setupScript } from '../src/prover/onstart.js';

const [usd, minutes, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]]; const LABEL = 'ethl2-gpu-test';
const log = (...a) => { const l = [new Date().toISOString().slice(11, 19), ...a].join(' '); console.log(l); fs.appendFileSync(path.join(out, 'batch.log'), l + '\n'); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex'); const xz = (f) => execFileSync('xz', ['-9e', '-c', f], { maxBuffer: 1 << 26 });
const elf = new URL('../prover/elf/solana-account.elf', import.meta.url).pathname; const exec = new URL('../prover/elf/ethereum-execution.elf', import.meta.url);
const UP = 'https://raw.githubusercontent.com/0xPolygonHermez/zisk-eth-client/8fcd4bd/bin/guests/stateless-validator-reth'; const BLOCK = 'mainnet_24628607_66_7_zec_reth.bin';
const wanted = process.argv[5]?.split(',') ?? ['small', 'block24628607', 'big']; const files = { 'account.elf': elf, ...Object.fromEntries(['small', 'big'].filter((n) => wanted.includes(n)).map((n) => [`${n}.zisk`, path.join(out, `${n}.zisk`)])) };
// One archive of all files. The environment is limited to 32 KB and the start script to 16 KB, so it is split over both.
// 'fresh': the box itself builds the input of the newest finalized mainnet block, with this repository's code
if (wanted.includes('fresh')) { const f = path.join(out, 'fresh-input.mjs'); const empty = path.join(out, 'empty.mjs'); fs.writeFileSync(empty, 'export const Connection = class {};'); execFileSync(process.env.ESBUILD ?? 'esbuild', [new URL('./fresh-input.js', import.meta.url).pathname, '--bundle', '--tree-shaking=true', `--alias:@solana/web3.js=${empty}`, '--platform=node', '--format=esm', '--minify', `--outfile=${f}`, "--banner:js=import{createRequire}from'node:module';const require=createRequire(import.meta.url);"], { stdio: 'ignore' }); files['fresh-input.mjs'] = f; }
if (!wanted.some((n) => n === 'small' || n === 'big')) delete files['account.elf'];
const names = Object.keys(files); const sizes = names.map((n) => fs.statSync(files[n]).size); const joined = path.join(out, 'joined.bin'); fs.writeFileSync(joined, Buffer.concat(names.map((n) => fs.readFileSync(files[n])))); const blob = xz(joined); fs.rmSync(joined); const ENV = 23_700; const env = { BLOB: blob.subarray(0, ENV).toString('base64') };
// the part in the start script is base 85, which is shorter; its alphabet has no quote and no backslash
const B85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'; const b85 = (b) => { const pad = (4 - (b.length % 4)) % 4; const x = Buffer.concat([b, Buffer.alloc(pad)]); let o = ''; for (let i = 0; i < x.length; i += 4) { let n = x.readUInt32BE(i); let t = ''; for (let k = 0; k < 5; k++) { t = B85[n % 85] + t; n = Math.floor(n / 85); } o += t; } return pad ? o.slice(0, -pad) : o; }; const rest = b85(blob.subarray(ENV));
const all = [['small', 'account.elf', 'small.zisk'], ['block24628607', 'execution.elf', 'block.zisk'], ['big', 'account.elf', 'big.zisk'], ['fresh', 'execution.elf', 'fresh.zisk']]; const jobs = all.filter((x) => wanted.includes(x[0]));
const body = `
say() { echo "@@ $(date -u +%H:%M:%S) $*" > /proc/1/fd/1; }
( while true; do say stage $(cat /work/stage) disk $(df -h / | awk 'NR==2{print $3}') gpu $(nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader | tr -d ' '); sleep 20; done ) &
{ printf %s "$BLOB" | base64 -d; python3 -c "import base64,sys;sys.stdout.buffer.write(base64.b85decode(open('/work/rest').read()))"; } | xz -d > joined
${names.map((n, i) => `tail -c +${sizes.slice(0, i).reduce((a, b) => a + b, 1)} joined | head -c ${sizes[i]} > ${n}`).join('\n')}
curl -sfL '${UP}/elf/zec-reth.elf' -o execution.elf; curl -sfL '${UP}/inputs/${BLOCK}' -o block.zisk
echo '${sha(fs.readFileSync(exec))}  execution.elf' | sha256sum -c > /proc/1/fd/1; ls -la > /proc/1/fd/1
${wanted.includes('fresh') ? 'node fresh-input.mjs fresh.zisk 2>&1 | sed "s/^/@@ - fresh /" > /proc/1/fd/1' : ''}
export PILFFLONK_JS=/root/.zisk/zisk/pilfflonk-js
nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader > /proc/1/fd/1; nproc > /proc/1/fd/1; free -g > /proc/1/fd/1
prove() { say begin $1; echo prove-$1 > stage; s=$(date +%s); if cargo-zisk-dev prove -e $2 -i $3 --gpu --pilfflonk -o $1.proof > $1.log 2>&1 && cargo-zisk-dev export-solidity-calldata -p $1.proof -o $1.json >> $1.log 2>&1; then say proved $1 $(( $(date +%s) - s )) seconds; gzip -9 -c $1.json | base64 -w 420 | awk -v n=$1 '{print "@R " n " " NR " " $0}' > /proc/1/fd/1; say sent $1; else say FAILED $1 $(( $(date +%s) - s )) seconds; tail -n 40 $1.log | cut -c1-300 > /proc/1/fd/1; fi; grep -i "seconds\\|steps\\| ms\\|time" $1.log | tail -n 25 | cut -c1-220 | sed "s/^/@T $1 /" > /proc/1/fd/1; }
${jobs.map((j) => `prove ${j.join(' ')}`).join('\n')}
say finished; echo finished > stage
`;
const vast = new Vast(process.env.VAST_API_KEY); const before = await vast.instances(); if (before.length) throw new Error('an instance is already running');
const limits = { ...LIMITS, downloadGb: 11, minDownMbps: 2000 }; const offers = await vast.offers(limits); if (!offers.length) throw new Error('no offer'); const o = offers[0]; const life = Math.min(minutes, Math.floor(((usd - o.downCost) / (o.hourly * 1.1)) * 60));
log('offer', JSON.stringify(o), 'life', life, 'min'); const t0 = Date.now(); let id; let hourly = o.hourly; const parts = {}; const seen = new Set(); const done = new Set();
const save = () => { for (const [n, p] of Object.entries(parts)) if (!done.has(n) && seen.has(`sent ${n}`)) { const k = Object.keys(p).map(Number).sort((a, b) => a - b); if (k.at(-1) !== k.length) continue; try { fs.writeFileSync(path.join(out, n + '.json'), zlib.gunzipSync(Buffer.from(k.map((i) => p[i]).join(''), 'base64'))); done.add(n); log('saved proof', n); } catch { /* incomplete */ } } };
const stop = async () => { for (let i = 0; i < 20; i++) { const l = await vast.instances(LABEL).catch(() => [1]); if (!l.length) return; for (const x of l) if (x.id) await vast.destroy(x.id).catch(() => {}); await new Promise((r) => setTimeout(r, 3000)); } };
process.on('SIGTERM', async () => { await stop(); process.exit(1); });
try {
  const packed = `mkdir -p /work; printf %s '${rest}' > /work/rest; ${setupScript({ maxMinutes: life, body, worker: false })}`; log('payload', blob.length, 'start script', packed.length); if (packed.length > 16_000) throw new Error('payload too large for one request');
  id = await vast.rent(o.id, { image: IMAGE, onstart: packed, env, diskGb: limits.diskGb, label: LABEL, port: 8000 }); log('instance', id);
  let finished = false; while (!finished && Date.now() - t0 < life * 60_000) {
    await new Promise((r) => setTimeout(r, 25_000)); let i; try { [i] = await vast.instances(LABEL); } catch (e) { log('api', e.message); continue; } if (!i) { log('box is gone'); break; } hourly = Math.max(hourly, i.dph_total ?? 0);
    const text = await vast.logs(id, 1500).catch(() => ''); for (const l of text.split('\n')) { const r = /^@R (\S+) (\d+) (\S+)/.exec(l); if (r) { (parts[r[1]] ??= {})[r[2]] = r[3]; continue; } const m = /^@@ \S+ (.*)/.exec(l); if (m && /^(begin|proved|FAILED|sent|finished|fresh)/.test(m[1]) && !seen.has(m[1])) { seen.add(m[1]); log(m[1]); } if (/^@T/.test(l) && !seen.has(l)) { seen.add(l); fs.appendFileSync(path.join(out, 'timing.log'), l + '\n'); } }
    fs.writeFileSync(path.join(out, 'box.log'), text.split('\n').filter((l) => !l.startsWith('@R')).join('\n')); const st = [...text.matchAll(/^@@ (\S+ stage .*)$/gm)].at(-1)?.[1]; if (st) fs.writeFileSync(path.join(out, 'stage'), st); save();
    finished = seen.has('finished') && jobs.every(([n]) => done.has(n) || [...seen].some((x) => x.startsWith(`FAILED ${n} `)));
  }
} finally { await stop(); const min = (Date.now() - t0) / 60_000; const cost = (min / 60) * hourly + o.downCost; log(`ended after ${min.toFixed(1)} min, about $${cost.toFixed(3)} at $${hourly.toFixed(3)}/h, instances left ${(await vast.instances()).length}`); }
