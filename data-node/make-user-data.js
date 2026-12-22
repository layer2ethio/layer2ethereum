#!/usr/bin/env node
// Packs first-boot.sh and everything it installs, except the validator itself, into cloud-init
// user data. Contains only public values.
//   npm run -s user-data -- --outbox <address> --access <address> --url <validator.xz url>[,<url>] --sha256 <hash> [--domain <name>] [--hourly 4.06] > user-data.yaml
// The result is about 32 KB. If the provider's box takes less, host the script yourself:
//   ... --script-out l2-setup.sh --script-url https://<where that file will be>   gives user data of 1 KB
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const a = process.argv.slice(2); const opt = (n, d = '') => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; }; const here = path.dirname(new URL(import.meta.url).pathname);
const address = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; const [outbox, access, urls, sha, domain, hourly] = [opt('outbox'), opt('access'), opt('url'), opt('sha256'), opt('domain'), opt('hourly', '4.06')];
if (!address.test(outbox) || !address.test(access)) { console.error('--outbox and --access are needed, `npm run deploy -- plan` prints both'); process.exit(1); }
if (urls && (!/^[0-9a-f]{64}$/.test(sha) || !/^https:\/\/[\w./,:?=&%-]+$/.test(urls))) { console.error('--url needs https addresses and --sha256 the checksum of the file behind them'); process.exit(1); } if (domain && !/^[a-z0-9.-]+$/.test(domain)) { console.error('--domain is not a host name'); process.exit(1); } if (!/^\d+(\.\d+)?$/.test(hourly)) process.exit(1);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ud-')); const bundle = path.join(tmp, 's.mjs');
execFileSync(process.env.ESBUILD ?? 'esbuild', [path.join(here, 'server.js'), '--bundle', '--platform=node', '--format=esm', '--minify', '--tree-shaking=true', '--log-level=error', `--outfile=${bundle}`]);
const xz = (f) => execFileSync('xz', ['-9e', '-c', f]).toString('base64'); const part = (n, f) => `#=${n}\n#${xz(f)}\n#=end\n`;
const script = fs.readFileSync(path.join(here, 'first-boot.sh'), 'utf8') + part('patch', path.join(here, 'agave-v4.5.1.patch')) + part('server', bundle) + part('reader', path.join(here, 'read_shreds.py')); fs.writeFileSync(path.join(tmp, 'script'), script);
const scriptUrl = opt('script-url'); if (scriptUrl) { if (!/^https:\/\/[\w./?=&%-]+$/.test(scriptUrl) || !opt('script-out')) { console.error('--script-url needs https and --script-out'); process.exit(1); } fs.writeFileSync(opt('script-out'), script); }
const packed = scriptUrl ? '' : execFileSync('gzip', ['-9nc', path.join(tmp, 'script')]).toString('base64'); fs.rmSync(tmp, { recursive: true });
process.stdout.write(`#cloud-config
write_files:
  - path: /etc/l2.env
    content: |
      OUTBOX=${outbox}
      ACCESS=${access}
      DOMAIN=${domain}
      VALIDATOR_URLS="${urls.replaceAll(',', ' ')}"
      VALIDATOR_SHA256=${sha}
      HOURLY_USD=${hourly}
${scriptUrl ? `runcmd:
  - for i in 1 2 3 4 5 6; do curl -sfL -o /root/first-boot.sh '${scriptUrl}' && break; sleep 10; done
  - echo '${crypto.createHash('sha256').update(script).digest('hex')}  /root/first-boot.sh' | sha256sum -c && bash /root/first-boot.sh` : `  - path: /root/first-boot.sh
    permissions: '0700'
    encoding: gz+b64
    content: ${packed}
runcmd:
  - [bash, /root/first-boot.sh]`}
`);
