#!/usr/bin/env node
// The request that starts the data source on a Vast.ai machine (container, or VM with --vm). Prints JSON
// for PUT /api/v0/asks/<offer id>/. Contains only public values.
//   node data-node/make-vast-request.js --outbox <address> --access <address> --url <validator.xz> --sha256 <hash> --disk 1000 [--vm] [--ssh-key <public key file>]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LABEL = 'l2e-data-node'; // the prover manager only touches boxes labelled ethl2-prover
const a = process.argv.slice(2); const opt = (n, d = '') => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; }; const here = path.dirname(new URL(import.meta.url).pathname); const [outbox, access, url, sha, disk, key] = [opt('outbox'), opt('access'), opt('url'), opt('sha256'), Number(opt('disk', '1000')), opt('ssh-key')];
const address = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; if (!address.test(outbox) || !address.test(access) || !/^https:\/\/[\w./-]+$/.test(url) || !/^[0-9a-f]{64}$/.test(sha) || !(disk >= 800)) { console.error('--outbox, --access, --url, --sha256 and --disk (800 or more) are needed'); process.exit(1); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-')); const bundle = path.join(tmp, 's.mjs'); execFileSync(process.env.ESBUILD ?? 'esbuild', [path.join(here, 'server.js'), '--bundle', '--platform=node', '--format=esm', '--minify', '--tree-shaking=true', '--log-level=error', `--outfile=${bundle}`]);
// first-boot.sh with its payloads, then run-container.sh; the parts are cut again on the box
const part = (n, f) => `#=${n}\n#${execFileSync('xz', ['-9e', '-c', f]).toString('base64')}\n#=end\n`; const boot = fs.readFileSync(path.join(here, 'first-boot.sh'), 'utf8') + part('server', bundle) + part('reader', path.join(here, 'read_shreds.py')); const run = fs.readFileSync(path.join(here, 'run-container.sh'), 'utf8'); const all = path.join(tmp, 'all'); fs.writeFileSync(all, boot + run);
const packed = execFileSync('xz', ['-9e', '-c', all]).toString('base64'); fs.rmSync(tmp, { recursive: true }); const ssh = key ? fs.readFileSync(key, 'utf8').trim() : ''; if (ssh && !/^ssh-ed25519 [A-Za-z0-9+/=]+( [\w@.-]*)?$/.test(ssh)) { console.error('--ssh-key is not a public ed25519 key'); process.exit(1); }
const cut = 14_000; const env = { OUTBOX: outbox, ACCESS: access, VALIDATOR_URLS: url, VALIDATOR_SHA256: sha, L2_PART: packed.slice(cut), '-p 8700:8700': '1', '-p 70001:70001/udp': '1', '-p 70002:70002/udp': '1' };
const onstart = `#!/bin/bash
mkdir -p /opt/l2 /root/.ssh; cd /opt/l2; command -v xz >/dev/null || { apt-get update -q; apt-get install -yq xz-utils; } >/dev/null 2>&1
${ssh ? `grep -qF '${ssh.split(' ')[1]}' /root/.ssh/authorized_keys 2>/dev/null || echo '${ssh.split(' ').slice(0, 2).join(' ')}' >> /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys\n` : ''}[ -n "$L2_PART" ] || L2_PART=$(sed -n 's/^L2_PART=//p' /etc/environment | tr -d '"')
printf %s '${packed.slice(0, cut)}' "$L2_PART" | base64 -d | xz -d > all && head -c ${Buffer.byteLength(boot)} all > first-boot.sh && tail -c +${Buffer.byteLength(boot) + 1} all > run-container.sh
setsid nohup bash /opt/l2/run-container.sh > /var/log/l2.log 2>&1 < /dev/null &`;
if (JSON.stringify(env).length > 31_500 || onstart.length > 16_000) { console.error(`too large: environment ${JSON.stringify(env).length}, start script ${onstart.length}`); process.exit(1); }
console.log(JSON.stringify({ client_id: 'me', image: a.includes('--vm') ? 'docker.io/vastai/kvm:ubuntu_cli_22.04-2025-05-16' : 'ubuntu:22.04', ...(a.includes('--vm') ? { vm: true } : {}), env, onstart, runtype: 'ssh_direct', disk, label: LABEL, target_state: 'running', cancel_unavail: true }));
