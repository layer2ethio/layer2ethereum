#!/bin/bash
# The data source on a rented machine without systemd and with one shared disk: a Vast.ai container
# or VM. Takes the same settings as first-boot.sh and uses its functions (they are joined into one
# file by make-vast-request.js). Safe to start again: everything that is done is skipped.
#
# Needs two UDP ports whose number is the same inside and outside, and one TCP port for the web page:
#   -p 70001:70001/udp   gossip          -p 70002:70002/udp   shreds (turbine)          -p 8700:8700
# Vast gives requests above 70000 a random free number and names it in VAST_UDP_PORT_70001.
set -uo pipefail
ARCHIVE_MIN=200 # a little less than --maximum-local-snapshot-age at 0.216 s a slot
L2=/opt/l2; DATA=${DATA:-/l2}; STATE=/var/lib/l2; export DEBIAN_FRONTEND=noninteractive; mkdir -p "$STATE" "$L2" /var/www/l2 "$DATA"
[[ -r /etc/environment ]] && while IFS='=' read -r k v; do [[ $k =~ ^(OUTBOX|ACCESS|VALIDATOR_|HOURLY_USD|VAST_|PUBLIC_IPADDR|CONTAINER_) && -z ${!k:-} ]] && { v=${v#\"}; export "$k=${v%\"}"; }; done < /etc/environment
exec 9> "$STATE/lock"; flock -n 9 || exit 0

log() { echo "$*" > /proc/1/fd/1 2>/dev/null || true; }
port() { local n="VAST_UDP_PORT_$1"; echo "${!n:-}"; }
layout() { # one disk: plain folders, linked to where first-boot.sh expects them
  mkdir -p "$DATA"/{accounts,ledger/export,ledger/data,snapshots,index}; for d in accounts ledger snapshots; do [[ -e /mnt/$d ]] || ln -s "$DATA/$d" "/mnt/$d"; done; say "$(df -BG --output=avail "$DATA" | tail -1 | tr -dc 0-9) GB free, $(awk '/MemTotal/{print int($2/1000000)}' /proc/meminfo) GB memory, $(nproc) threads"; }
tune() { # what a VM allows and a container mostly does not; the rest is reported, not hidden
  local k v; while read -r k v; do sysctl -qw "$k=$v" 2>/dev/null; [[ $(sysctl -n "$k" 2>/dev/null) -ge $v ]] || say "limit: $k is $(sysctl -n "$k" 2>/dev/null), wanted $v"; done <<< $'net.core.rmem_max 134217728\nnet.core.wmem_max 134217728\nvm.max_map_count 1000000\nfs.nr_open 1000000'
  ulimit -n 1000000 2>/dev/null || ulimit -n "$(ulimit -Hn)"; ulimit -l unlimited 2>/dev/null || ulimit -l "$(ulimit -Hl)"; [[ $(ulimit -n) -ge 1000000 ]] || say "limit: open files $(ulimit -n), wanted 1000000"; }
prepare_packages() {
  for _ in 1 2 3 4 5; do apt-get update -q >/dev/null 2>&1 && apt-get install -yq python3 python3-venv xz-utils zstd curl ca-certificates procps iproute2 util-linux >/dev/null 2>&1 && ok=1 && break; sleep 5; done; [[ ${ok:-} == 1 ]] || say "warning: packages could not be installed"; }
software() {
  [[ -x $L2/node ]] || unpack "https://nodejs.org/dist/v$NODE_V/node-v$NODE_V-linux-x64.tar.xz" "$NODE_SHA" "node-v$NODE_V-linux-x64/bin/node" "$L2/node" || say "STOPPED: Node.js could not be downloaded"
  mkdir -p "$L2/data-node"; payload server > "$L2/data-node/server.mjs"; payload reader > "$L2/data-node/read_shreds.py"; [[ -d $L2/venv ]] || { python3 -m venv "$L2/venv" && "$L2/venv/bin/pip" -q install rocksdict==0.3.29 >/dev/null 2>&1; } || say "STOPPED: rocksdict could not be installed"
  [[ -f $L2/identity.json ]] || (umask 077; "$L2/node" -e 'const k=require("crypto").generateKeyPairSync("ed25519"),s=k.privateKey.export({format:"der",type:"pkcs8"}).subarray(-32),p=k.publicKey.export({format:"der",type:"spki"}).subarray(-32);process.stdout.write(JSON.stringify([...s,...p]))' > "$L2/identity.json")
}
forever() { local name=$1; shift; (while true; do "$@"; echo "$(date -u +%H:%M:%S) $name ended with $?" >> "$STATE/restarts"; sleep 5; done) & }
web() { # the data service answers /progress itself here, there is no web server in front of it
  forever data env WATCH_ACCOUNTS="$OUTBOX" ACCESS="$ACCESS" WATCH_DIR="$DATA/ledger/export" LEDGER_DIR="$DATA/ledger" DATA_DIR="$DATA/ledger/data" PYTHON="$L2/venv/bin/python" HOST=0.0.0.0 PORT=8700 PROGRESS_FILE=/var/www/l2/progress.txt "$L2/node" "$L2/data-node/server.mjs" >> "$STATE/data.log" 2>&1; }
progress() {
  (while true; do slot() { curl -s -m 4 "$1" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"confirmed"}]}' | grep -o '"result":[0-9]*' | cut -d: -f2; }
    [[ -f $STATE/began ]] || date +%s > "$STATE/began"; up=$(($(date +%s) - $(cat "$STATE/began"))); dev=$(ip route show default 2>/dev/null | awk '{print $5; exit}'); dev=${dev:-eth0}; read -r rx tx < <(cat "/sys/class/net/$dev/statistics/rx_bytes" "/sys/class/net/$dev/statistics/tx_bytes" 2>/dev/null | tr '\n' ' '); echo "$(date +%s) ${rx:-0} ${tx:-0}" >> "$STATE/traffic"
    { echo "Up $((up / 3600)) h $((up % 3600 / 60)) min"; mine=$(slot http://127.0.0.1:8899)
      if [[ -n $mine ]]; then net=$(slot https://api.mainnet-beta.solana.com); d=$((${net:-$mine} - mine)); ((d < 0)) && d=0; echo "$(date +%s) $d" >> "$STATE/behind"; ((d < 150)) && echo "SOLANA NODE: up to date (slot $mine)" || { echo "SOLANA NODE: catching up, $d slots behind"; trend; }
      elif pgrep -f "agave-validator --identity" >/dev/null; then echo "SOLANA NODE: starting, unpacking the snapshot"; else echo "SOLANA NODE: not started yet"; fi
      echo "BLOCKS READY: $(find "$DATA/ledger/data" -name "*.bundle.json.gz" 2>/dev/null | wc -l)"; if [[ -f $STATE/downloading ]]; then read -r f s < "$STATE/downloading"; echo "SNAPSHOT: $(($(stat -c %s "$f.part" 2>/dev/null || echo 0) * 100 / s)) %"; fi
      echo "TRAFFIC: $(awk 'NR==1{t=$1;a=$2;b=$3} {T[NR]=$1;A[NR]=$2;B[NR]=$3} END{i=NR; while(i>1 && T[NR]-T[i]<600) i--; h=(T[NR]-T[i])/3600; if(h<=0)h=1; printf "%.1f GB in, %.1f GB out in total; now %.1f GB in and %.1f GB out an hour", (A[NR]-a)/1e9, (B[NR]-b)/1e9, (A[NR]-A[i])/1e9/h, (B[NR]-B[i])/1e9/h}' "$STATE/traffic")"
      echo; cat "$STATE/steps"; echo; df -h --output=target,used,size "$DATA" | tail -1; free -g | awk 'NR==2{print "memory " $3 " of " $2 " GB, free for use " $7}'; uptime | sed 's/.*load/load/'; [[ -s $STATE/restarts ]] && { echo; echo "Restarts:"; tail -4 "$STATE/restarts"; }; grep -hE " ERROR |panicked" "$DATA/node.log" 2>/dev/null | tail -3 | cut -c1-260; tail -n 2 "$STATE/data.log" 2>/dev/null | cut -c1-200
    } > /var/www/l2/p.tmp 2>/dev/null; mv /var/www/l2/p.tmp /var/www/l2/progress.txt; n=$((${n:-0} + 1)); ((n % 6 == 1)) && log "@@ $(tr '\n' '|' < /var/www/l2/progress.txt | cut -c1-900)"; sleep 10; done) & }
node_run() {
  fresh_archive; local g t mem=() total; g=$(port 70001); t=$(port 70002); [[ $g && $t ]] || { say "STOPPED: no public UDP ports. VAST_UDP_PORT_70001 and _70002 are missing"; sleep 600; return 1; }
  total=$(awk '/MemTotal/{print int($2/1000000)}' /proc/meminfo); ((total < 500)) && mem=(--accounts-index-limit 200GB); ((total < 300)) && mem=(--accounts-index-limit 50GB)
  # shreds arrive on the first port of the range, so the range starts at the public one; port checks would test ports nobody has to reach
  AGAVE_WATCH_ACCOUNTS="$OUTBOX" AGAVE_WATCH_DIR="$DATA/ledger/export" "$BIN" --identity "$L2/identity.json" --no-voting --ledger "$DATA/ledger" --accounts "$DATA/accounts" --accounts-index-path "$DATA/index" --snapshots "$DATA/snapshots" \
    --maximum-local-snapshot-age 60000 --no-snapshots --limit-ledger-size 50000000 "${mem[@]}" --rpc-port 8899 --rpc-bind-address 127.0.0.1 --private-rpc --gossip-port "$g" --dynamic-port-range "$t-$((t + 60))" --no-port-check --no-os-network-limits-test \
    --entrypoint entrypoint.mainnet-beta.solana.com:8001 --entrypoint entrypoint2.mainnet-beta.solana.com:8001 --entrypoint entrypoint3.mainnet-beta.solana.com:8001 --entrypoint entrypoint4.mainnet-beta.solana.com:8001 \
    --known-validator 7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2 --known-validator GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ --known-validator DE1bawNcRJB9rVm3buyMVfr8mBEoyyu73NBovf2oXJsJ --known-validator CakcnaRDHka2gXyfbEd2d3xsvkJkqsLw2akB3zsN1D2S \
    --only-known-rpc --expected-genesis-hash 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d --wal-recovery-mode skip_any_corrupted_record --log "$DATA/node.log" >> "$STATE/node.out" 2>&1; }
fresh_archive() { # before every start: an archive young enough is used again, otherwise the fast download runs again
  find "$DATA/snapshots" -maxdepth 1 -name '*.tar.zst' -mmin "+$ARCHIVE_MIN" -delete 2>/dev/null
  compgen -G "$DATA/snapshots/snapshot-*.tar.zst" >/dev/null || { rm -f "$DATA"/snapshots/*.tar.zst "$STATE/snapshot-done"; snapshot; }; }
cleanup() { # an old archive is of no use to a restart; logs must not fill the disk
  (while sleep 300; do [[ $(stat -c %s "$DATA/node.log" 2>/dev/null || echo 0) -gt 4000000000 ]] && { tail -c 200000000 "$DATA/node.log" > "$DATA/node.log.1"; : > "$DATA/node.log"; }; tail -1 "$STATE/behind" 2>/dev/null | awk '{exit !($2<150)}' && find "$DATA/snapshots" -maxdepth 1 -name '*.tar.zst' -mmin "+$ARCHIVE_MIN" -delete; done) & }

export L2_TEST=1; . "$L2/first-boot.sh"; SELF="$L2/first-boot.sh"; eval "$(sed -n '/^trend() {/,/^}/p' "$SELF")"
[[ $OUTBOX =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ && $ACCESS =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || { say "STOPPED: OUTBOX and ACCESS are not set"; exit 1; }
say "started, ports: gossip $(port 70001), shreds $(port 70002)"; layout; tune; progress; prepare_packages; snapshot & snap=$!
software; web; [[ -x $BIN ]] || fetch_validator || say "STOPPED: no validator"; wait $snap; cleanup; say "node started, unpacking the snapshot"; forever node node_run; wait
