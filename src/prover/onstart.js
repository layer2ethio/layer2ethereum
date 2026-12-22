// The script a fresh GPU box runs. Only public downloads, pinned by checksum.
import fs from 'node:fs';
import zlib from 'node:zlib';

export const IMAGE = 'nvidia/cuda:12.9.0-base-ubuntu24.04';
const V = '1.5.0-alpha';
const FILES = {
  bin: { url: `https://github.com/0xPolygonHermez/zisk/releases/download/v${V}/cargo_zisk_linux_amd64.tar.gz`, sum: '84668ef8e72dfb9f36ced23e4910c2c9a951f5ee467b907724fb0b318fedad3c', tool: 'sha256sum' },
  key: { url: `https://storage.googleapis.com/zisk-setup/zisk-provingkey-${V}.tar.gz`, sum: 'b0eeeacecc9b21f6f9dcfc0981f0f5e8', tool: 'md5sum' },
  snark: { url: `https://storage.googleapis.com/zisk-setup/zisk-provingkey-pilfflonk-${V}.tar.gz`, sum: 'f2bf7b1827e9997209d8e6c25d6e8a51', tool: 'md5sum' },
};
/** The worker source travels in an environment variable, the start command has a size limit. */
export const workerEnv = () => zlib.gzipSync(fs.readFileSync(new URL('../../prover/worker.py', import.meta.url)), { level: 9 }).toString('base64');

/** @param maxMinutes the box destroys itself after this time even if the service is gone. */
export const onstart = ({ maxMinutes }) => setupScript({ maxMinutes });
export function setupScript({ maxMinutes, body = '', worker = true }) {
  const get = (f, stage) => `echo ${stage} > /work/stage\nfetch '${f.url}' '${f.sum}' ${f.tool}`;
  const script = `#!/bin/bash
mkdir -p /work /root/.zisk; cd /work
exec > /work/setup.log 2>&1
export HOME=/root PATH=/root/.zisk/bin:$PATH WORK_DIR=/work OMPI_ALLOW_RUN_AS_ROOT=1 OMPI_ALLOW_RUN_AS_ROOT_CONFIRM=1 OMPI_MCA_btl_vader_single_copy_mechanism=none
# Dead man's switch. CONTAINER_API_KEY is made by Vast for this box alone and can only act on it.
( sleep ${Math.round(maxMinutes * 60)}; apt-get install -y curl >/dev/null 2>&1; while true; do curl -s -X DELETE -H "Authorization: Bearer $CONTAINER_API_KEY" "https://console.vast.ai/api/v0/instances/$CONTAINER_ID/"; sleep 30; done ) &
echo packages > stage
apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends python3 curl ca-certificates aria2 pigz xz-utils libsodium23 libgmp10 libopenmpi3t64 openmpi-bin openmpi-common libgomp1 libcap2 libudev1 libhwloc15 libevent-core-2.1-7t64 libevent-pthreads-2.1-7t64 nodejs || { echo failed-packages > stage; }
${worker ? 'echo "$WORKER_GZ" | base64 -d | gunzip > /work/worker.py\n( while true; do python3 /work/worker.py; sleep 2; done ) &' : ''}
fetch() { f=$(basename "$1"); for i in 1 2 3; do aria2c -q -x 8 -s 8 --allow-overwrite=true -o "$f" "$1" && echo "$2  $f" | $3 -c && tar --no-same-owner --overwrite -I pigz -xf "$f" -C /root/.zisk && rm -f "$f" && return 0; rm -f "$f"; done; echo "failed-$f" > stage; exit 1; }
${get(FILES.bin, 'download-binaries')}
for n in cargo-zisk cargo-zisk-dev zisk-worker; do ln -sf $n-gpu /root/.zisk/bin/$n; done
${get(FILES.key, 'download-key')}
${get(FILES.snark, 'download-snark-key')}
echo constant-trees > stage
ulimit -l unlimited
cargo-zisk-dev check-setup --proving-key /root/.zisk/provingKey -s --gpu || echo "check-setup failed"
echo ready > stage
date
${body}`;
  // Vast limits the start command to a few kilobytes, so it is sent compressed
  const z = zlib.gzipSync(script, { level: 9 }).toString('base64');
  return `echo ${z} | base64 -d | gunzip > /root/setup.sh; nohup bash /root/setup.sh >/dev/null 2>&1 &`;
}
