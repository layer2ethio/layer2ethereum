#!/bin/bash
# Turns a fresh Ubuntu 22.04 or 24.04 server into the Solana block data source (docs/DATA_NODE.md).
# `npm run user-data` packs this file into what goes into the provider's "User data" box. It runs
# once on the first boot, as root, asks nothing and contains no secret.
#
# Watch it in a browser: http://<server address>/progress

# ---------------------------------------------------------------- settings, in /etc/l2.env
# shellcheck disable=SC1090,SC1091
[[ -r ${L2_ENV:-/etc/l2.env} ]] && . "${L2_ENV:-/etc/l2.env}"
OUTBOX=${OUTBOX:-}            # both printed by `npm run deploy -- plan` and by the service's log
ACCESS=${ACCESS:-}            # public address; only the service holds the key to it
DOMAIN=${DOMAIN:-}            # optional, e.g. node.example.org pointing to this server. Empty is fine
VALIDATOR_URLS=${VALIDATOR_URLS:-}      # the patched validator, xz compressed. Space separated, tried in order
VALIDATOR_SHA256=${VALIDATOR_SHA256:-}    # of the compressed file. If no download fits, it is built from source
HOURLY_USD=${HOURLY_USD:-0}    # only for the running cost shown on the progress page
# ----------------------------------------------------------------
set -uo pipefail
VERSION=v4.5.1; RUST_V=1.99.1; COMMIT=71c3b6a03aa6cb829635b3a1b57c5be3a4352250; RUNAS=sol; NODE_V=22.24.0; NODE_SHA=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2; CADDY_V=2.11.9; CADDY_SHA=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb; HOME_DIR=/home/sol; BIN=/opt/l2/agave-validator
WEB=/var/www/l2; STATE=/var/lib/l2; RPC=${RPC:-https://api.mainnet-beta.solana.com}
MIN_DISK_GB=${MIN_DISK_GB:-1800}; LEDGER_GB=${LEDGER_GB:-1000}; ACCOUNTS_GB=${ACCOUNTS_GB:-1000}; DISK_TYPE=${DISK_TYPE:-disk}; MIN_SNAPSHOT=${MIN_SNAPSHOT:-1000000000}; DRY_RUN=${DRY_RUN:-0} # apart from the first, for tests
export DEBIAN_FRONTEND=noninteractive

say() { mkdir -p "$STATE"; printf '%s  %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$STATE/steps"; }
die() { # the reason must reach the progress page, whatever failed
  say "STOPPED: $*"; [[ -n ${DYING:-} ]] && exit 1; DYING=1; systemctl -q is-active l2-progress 2>/dev/null || { packages; progress_page; }; exit 1; }

# ---- disks: only whole, empty, big disks that have nothing to do with the running system
system_disks() { # every physical disk below a mounted file system or swap that matters
  { findmnt -rno SOURCE / ; findmnt -rno SOURCE /boot; findmnt -rno SOURCE /boot/efi; findmnt -rno SOURCE /var; findmnt -rno SOURCE /home; swapon --noheadings --show=NAME; } 2>/dev/null | sed 's/\[.*//' | sort -u | while read -r s; do
    [[ -b $s ]] && lsblk -srno NAME,TYPE "$s" | awk -v t="$DISK_TYPE" '$2==t||$2=="disk"{print $1}'; done | sort -u
}
is_empty_mount() { [[ -z $(find "$1" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit 2>/dev/null) ]]; }
release_disk() { # /dev/x: true when it is unused, or only carries an empty prepared file system, which is unmounted
  local d=$1 m
  while read -r m; do
    [[ -z $m ]] && continue; [[ $m == "[SWAP]" ]] && return 1
    is_empty_mount "$m" || { say "$d is mounted at $m and not empty, leaving it alone"; return 1; }
    umount "$m" || return 1; awk -v m="$m" '$2!=m' /etc/fstab > /etc/fstab.new && cat /etc/fstab.new > /etc/fstab && rm /etc/fstab.new
  done < <(lsblk -rno MOUNTPOINT "$d")
  if [[ $(lsblk -rno TYPE "$d" | grep -c raid) -gt 0 ]]; then # the provider joined the big disks; undo only an unused array
    while read -r m; do mdadm --stop "/dev/$m" >/dev/null 2>&1 || return 1; done < <(lsblk -rno NAME,TYPE "$d" | awk '$2~/raid/{print $1}' | sort -u)
  fi
  return 0
}
pick_disks() { # prints the usable big disks, largest first
  local sys; sys=$(system_disks); [[ -n $sys ]] || { say "cannot tell which disk the system is on"; return 1; }
  lsblk -bdrno NAME,TYPE,SIZE | awk -v t="$DISK_TYPE" -v m="$MIN_DISK_GB" '$2==t && $3>=m*1000000000{print $3,$1}' | sort -rn | while read -r _ n; do grep -qx "$n" <<<"$sys" || echo "/dev/$n"; done
}
prepare() { # disk, mount point
  local d=$1 at=$2 id
  lsblk -lnpo NAME "$d" | tail -n +2 | while read -r id; do wipefs -aq "$id" 2>/dev/null; done; wipefs -aq "$d" || return 1; mkfs.ext4 -qF -m 0 -E lazy_itable_init=1 -T largefile "$d" || return 1
  udevadm settle 2>/dev/null; id=$(blkid -s UUID -o value "$d"); mkdir -p "$at"; echo "UUID=$id $at ext4 noatime,nofail 0 2" >> /etc/fstab
  mount -o noatime "$d" "$at"
}
room() { df -BG --output=avail "$1" | tail -1 | tr -dc 0-9; } # free GB of the file system at a path
# Accounts, ledger and snapshots each want a drive. The system disk or array is never formatted, but
# when there are too few others its file system is used, as plain directories, if it has the room.
disks() {
  [[ -f $STATE/disks-done ]] && { say "disks are ready already"; return 0; }; mkdir -p /mnt/accounts /mnt/ledger
  local all=() d free; free=$(room /); while read -r d; do [[ ${#all[@]} -lt 3 ]] && release_disk "$d" && all+=("$d"); done < <(pick_disks)
  if [[ ${#all[@]} -ge 2 ]]; then
    prepare "${all[0]}" /mnt/accounts || die "cannot format ${all[0]}"; prepare "${all[1]}" /mnt/ledger || die "cannot format ${all[1]}"
    if [[ ${#all[@]} -eq 3 ]] && prepare "${all[2]}" /mnt/snapshots; then say "accounts on ${all[0]}, ledger on ${all[1]}, snapshots on ${all[2]}"; else say "accounts on ${all[0]}, ledger and snapshots on ${all[1]}"; fi
  elif [[ ${#all[@]} -eq 1 && $free -ge $LEDGER_GB ]]; then
    prepare "${all[0]}" /mnt/accounts || die "cannot format ${all[0]}"; say "accounts on ${all[0]}, ledger and snapshots on the system disk ($free GB free)"
  elif [[ ${#all[@]} -eq 1 ]]; then
    prepare "${all[0]}" /mnt/ledger || die "cannot format ${all[0]}"; mkdir -p /mnt/ledger/accounts-disk; mount --bind /mnt/ledger/accounts-disk /mnt/accounts; echo "/mnt/ledger/accounts-disk /mnt/accounts none bind,nofail 0 0" >> /etc/fstab; say "accounts and ledger share ${all[0]}, the system disk has only $free GB free"
  elif [[ $free -ge $((LEDGER_GB + ACCOUNTS_GB)) ]]; then say "no separate drive: accounts and ledger go to the system disk or array ($free GB free)"
  else die "not enough disk space: no empty drive of at least $MIN_DISK_GB GB, and $free GB free on the system disk. Drives: $(lsblk -drno NAME,SIZE,TYPE | grep "$DISK_TYPE" | tr '\n' ' ')"; fi
  mountpoint -q /mnt/snapshots || { mkdir -p /mnt/ledger/snapshots; ln -sfn /mnt/ledger/snapshots /mnt/snapshots; }
  mkdir -p /mnt/ledger/export /mnt/ledger/data "$STATE"; touch "$STATE/disks-done"
}

# ---- snapshot: whichever public node of the cluster sends it fastest
location() { curl -sI -m "${3:-4}" "$1/$2.tar.bz2" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2; exit}'; }
probe() { # base -> "slot distance base path" when it offers a full snapshot
  local p t; t=$(curl -s -m 3 -o /dev/null -w '%{time_connect}' "$1/health") || true; p=$(location "$1" snapshot); [[ $p =~ ^/snapshot-([0-9]+)-[A-Za-z0-9]+\.tar\.zst$ ]] && echo "${BASH_REMATCH[1]} ${t:-9} $1 $p"; }
export -f location probe
snapshot_sources() { # fastest first: "bytes/s base path"
  local newest list v b p; list=$( { echo "$RPC"; curl -s -m 60 "$RPC" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getClusterNodes"}' | python3 -c 'import json,sys; [print("http://"+n["rpc"]) for n in json.load(sys.stdin)["result"] if n.get("rpc")]'; } | xargs -P 48 -I{} bash -c 'probe "$1"' _ {} 2>/dev/null )
  newest=$(awk '{print $1}' <<<"$list" | sort -n | tail -1); [[ -n $newest ]] || return 1
  # the official one, then the 25 nearest by connection time that are not much older than the newest
  { awk -v r="$RPC" '$3==r{print $3,$4}' <<<"$list"; awk -v n="$newest" -v r="$RPC" '$1>=n-100000 && $3!=r' <<<"$list" | sort -k2,2 -n | head -25 | cut -d' ' -f3-; } | while read -r b p; do
    v=$(curl -s -m 4 -o /dev/null -w '%{speed_download}' "$b$p"); echo "${v%.*} $b $p"; [[ ${v%.*} -gt 800000000 ]] && break; done | sort -rn
}
snapshot() {
  local dir=/mnt/snapshots v b p size
  [[ -f $STATE/snapshot-done ]] && return 0; say "looking for the fastest snapshot source"
  while read -r v b p; do
    [[ -z $p ]] && continue; size=$(curl -sI -m 10 "$b$p" | tr -d '\r' | awk 'tolower($1)=="content-length:"{print $2}' | tail -1); [[ ${size:-0} -gt $MIN_SNAPSHOT ]] || continue
    say "downloading the snapshot, $((size / 1000000000)) GB at about $((v / 1000000)) MB/s from $b"; echo "$dir$p $size" > "$STATE/downloading"
    if curl -sf --speed-limit 15000000 --speed-time 45 -o "$dir$p.part" "$b$p" && [[ $(stat -c %s "$dir$p.part") == "$size" ]]; then
      mv "$dir$p.part" "$dir$p"; p=$(location "$b" incremental-snapshot 10); [[ $p == /incremental-snapshot-*.tar.zst ]] && curl -sf -m 900 -o "$dir$p.part" "$b$p" && mv "$dir$p.part" "$dir$p"
      rm -f "$STATE/downloading"; touch "$STATE/snapshot-done"; say "snapshot is here"; return 0; fi
    say "$b stopped or was too slow, trying the next one"; rm -f "$dir$p.part"
  done < <(snapshot_sources | head -8)
  rm -f "$STATE/downloading"; say "no fast source, the validator will download a snapshot itself"
}

# ---- software
unpack() { # url, sha256, file inside, target: a pinned program from its maker's own download
  local t; t=$(mktemp -d); for _ in 1 2 3 4 5; do curl -sfL -m 300 -o "$t/a" "$1" && [[ $(sha256sum "$t/a" | cut -d' ' -f1) == "$2" ]] && tar -xf "$t/a" -C "$t" "$3" && install -m 755 "$t/$3" "$4" && { rm -rf "$t"; return 0; }; sleep 5; done; rm -rf "$t"; return 1; }
packages() { # the versions in Ubuntu 22.04 are too old for Node.js, and it has no Caddy
  for _ in 1 2 3 4 5; do apt-get update -q >/dev/null 2>&1 && apt-get install -yq python3-venv xz-utils zstd ufw mdadm curl ca-certificates logrotate >/dev/null 2>&1 && ok=1 && break; sleep 10; done; [[ ${ok:-} == 1 ]] || die "packages could not be installed"
  mkdir -p /opt/l2; unpack "https://nodejs.org/dist/v$NODE_V/node-v$NODE_V-linux-x64.tar.xz" "$NODE_SHA" "node-v$NODE_V-linux-x64/bin/node" /opt/l2/node || die "Node.js could not be downloaded"
  unpack "https://github.com/caddyserver/caddy/releases/download/v$CADDY_V/caddy_${CADDY_V}_linux_amd64.tar.gz" "$CADDY_SHA" caddy /opt/l2/caddy || say "Caddy could not be downloaded, there will be no web page"
}
fetch_validator() {
  local u f=/opt/l2/validator.xz; mkdir -p /opt/l2
  for u in $VALIDATOR_URLS; do
    curl -sfL --retry 3 -m 900 -o "$f" "$u" || { say "validator: no answer from $u"; continue; }
    [[ $(sha256sum "$f" | cut -d' ' -f1) == "$VALIDATOR_SHA256" ]] || { say "validator: wrong checksum from $u, not used"; continue; }
    xz -dc "$f" > "$BIN.new" && chmod 755 "$BIN.new" && "$BIN.new" --version >/dev/null 2>&1 && mv "$BIN.new" "$BIN" && { say "validator downloaded and verified: $("$BIN" --version)"; return 0; }; say "validator from $u does not run here"
  done; return 1
}
# shellcheck disable=SC2024
build_validator() {
  say "building the validator from source on $(nproc) threads"
  apt-get install -yq build-essential pkg-config libssl-dev libudev-dev zlib1g-dev llvm clang libclang-dev cmake protobuf-compiler git >/dev/null 2>&1 || die "build packages could not be installed"
  touch "$STATE/building" "$STATE/build.log"; payload patch > "$HOME_DIR/export.patch"; chown "$RUNAS:" "$HOME_DIR/export.patch"
  sudo -u "$RUNAS" -H bash -c "set -e; cd; [ -d agave ] || git clone -q --depth 1 --branch $VERSION https://github.com/anza-xyz/agave agave; cd agave; [ \$(git rev-parse HEAD) = $COMMIT ]; git checkout -q -- .; git clean -fdq runtime; git apply ../export.patch
    [ -x ~/.cargo/bin/rustup ] || curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none; . ~/.cargo/env; rustup -q toolchain install --profile minimal $RUST_V; cargo +$RUST_V build --release --bin agave-validator" >> "$STATE/build.log" 2>&1 || die "the build failed, see $STATE/build.log"
  install -m 755 "$HOME_DIR/agave/target/release/agave-validator" "$BIN"; rm -f "$STATE/building"; say "validator built: $("$BIN" --version)"
}
system() {
  printf 'net.core.rmem_max = 134217728\nnet.core.wmem_max = 134217728\nvm.max_map_count = 1000000\nfs.nr_open = 1000000\nkernel.numa_balancing = 0\n' > /etc/sysctl.d/21-agave-validator.conf; sysctl -q -p /etc/sysctl.d/21-agave-validator.conf 2>/dev/null
  for g in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do [[ -w $g ]] && echo performance > "$g"; done 2>/dev/null
  id "$RUNAS" >/dev/null 2>&1 || useradd -m -s /bin/bash "$RUNAS"; chown "$RUNAS:" /mnt/accounts /mnt/ledger /mnt/ledger/*
}
units() {
  mkdir -p /opt/l2/data-node "$WEB"; payload server > /opt/l2/data-node/server.mjs; payload reader > /opt/l2/data-node/read_shreds.py
  python3 -m venv /opt/l2/venv && /opt/l2/venv/bin/pip -q install rocksdict==0.3.29 >/dev/null 2>&1 || die "rocksdict could not be installed"
  # a network identity made on this machine; it holds no funds and signs nothing of value
  [[ -f $HOME_DIR/identity.json ]] || (umask 077; /opt/l2/node -e 'const k=require("crypto").generateKeyPairSync("ed25519"),s=k.privateKey.export({format:"der",type:"pkcs8"}).subarray(-32),p=k.publicKey.export({format:"der",type:"spki"}).subarray(-32);process.stdout.write(JSON.stringify([...s,...p]))' > "$HOME_DIR/identity.json"); chown "$RUNAS:" "$HOME_DIR/identity.json"
  cat > /etc/systemd/system/solana-node.service <<C
[Unit]
Description=Solana node with block export
After=network-online.target
Wants=network-online.target
RequiresMountsFor=/mnt/ledger /mnt/accounts /mnt/snapshots
[Service]
User=$RUNAS
Environment=AGAVE_WATCH_ACCOUNTS=$OUTBOX AGAVE_WATCH_DIR=/mnt/ledger/export
ExecStart=$BIN --identity $HOME_DIR/identity.json --no-voting \\
  --ledger /mnt/ledger --accounts /mnt/accounts --snapshots /mnt/snapshots --maximum-local-snapshot-age 30000 --limit-ledger-size \\
  --rpc-port 8899 --rpc-bind-address 127.0.0.1 --private-rpc --dynamic-port-range 8000-8030 \\
  --entrypoint entrypoint.mainnet-beta.solana.com:8001 --entrypoint entrypoint2.mainnet-beta.solana.com:8001 \\
  --entrypoint entrypoint3.mainnet-beta.solana.com:8001 --entrypoint entrypoint4.mainnet-beta.solana.com:8001 \\
  --known-validator 7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2 --known-validator GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ \\
  --known-validator DE1bawNcRJB9rVm3buyMVfr8mBEoyyu73NBovf2oXJsJ --known-validator CakcnaRDHka2gXyfbEd2d3xsvkJkqsLw2akB3zsN1D2S \\
  --only-known-rpc --expected-genesis-hash 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d --wal-recovery-mode skip_any_corrupted_record \\
  --log $HOME_DIR/node.log
Restart=always
RestartSec=5
LimitNOFILE=1000000
LimitMEMLOCK=2000000000
[Install]
WantedBy=multi-user.target
C
  cat > /etc/systemd/system/l2-data.service <<C
[Unit]
Description=Solana block data source
RequiresMountsFor=/mnt/ledger
[Service]
User=$RUNAS
Environment=WATCH_ACCOUNTS=$OUTBOX ACCESS=$ACCESS WATCH_DIR=/mnt/ledger/export LEDGER_DIR=/mnt/ledger DATA_DIR=/mnt/ledger/data PYTHON=/opt/l2/venv/bin/python
ExecStart=/opt/l2/node /opt/l2/data-node/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/mnt/ledger/export /mnt/ledger/data
[Install]
WantedBy=multi-user.target
C
  printf '%s/node.log { daily rotate 3 compress missingok copytruncate su %s %s }\n' "$HOME_DIR" "$RUNAS" "$RUNAS" > /etc/logrotate.d/solana-node
}
progress_page() { # a plain text page, no secrets, rewritten every ten seconds
  mkdir -p "$WEB" /opt/l2; cat > /opt/l2/progress.sh <<'C'
#!/bin/bash
slot() { curl -s -m 4 "$1" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"confirmed"}]}' | grep -o '"result":[0-9]*' | cut -d: -f2; }
trend() { # is it gaining? slots behind now and some minutes ago, and the time left at this pace
  tail -n 20000 /var/lib/l2/behind | awk -v now="$(date +%s)" '{t[NR]=$1; b[NR]=$2} END{ for (m=5; m<=60; m*=3.5) { for (i=NR; i>1 && now-t[i]<m*60; i--); if (now-t[i]>=m*60) printf "  %d min ago: %d behind\n", m, b[i] }
    for (i=NR; i>1 && now-t[i]<300; i--); dt=t[NR]-t[i]; g=b[i]-b[NR]; if (dt>=120) { if (g>0) printf "  gaining %.0f slots a minute, about %.0f minutes left\n", g*60/dt, b[NR]/(g/dt)/60; else print "  NOT GAINING: this machine does not keep up at the moment" } }'
}
while true; do
  up=$(cut -d. -f1 /proc/uptime)
  { echo "Running for $((up / 3600)) h $((up % 3600 / 60)) min, about \$$(awk -v s="$up" -v p="$HOURLY" 'BEGIN{printf "%.2f", int(s/3600+0.999)*p}') so far"; echo
    mine=$(slot http://127.0.0.1:8899); if [ -n "$mine" ]; then net=$(slot https://api.mainnet-beta.solana.com); d=$((${net:-$mine} - mine)); [ $d -lt 0 ] && d=0; echo "$(date +%s) $d" >> /var/lib/l2/behind; [ $d -lt 150 ] && echo "SOLANA NODE: up to date (slot $mine)" || echo "SOLANA NODE: catching up, $d slots behind"; trend
    elif systemctl -q is-active solana-node; then echo "SOLANA NODE: starting, unpacking the snapshot"; else echo "SOLANA NODE: not started yet"; fi
    curl -sf -m 3 http://127.0.0.1:8700/health >/dev/null && echo "DATA SERVICE: on, $(ls /mnt/ledger/data 2>/dev/null | grep -c bundle) blocks ready" || echo "DATA SERVICE: not started yet"
    if [ -f /var/lib/l2/downloading ]; then read -r f s < /var/lib/l2/downloading; echo "SNAPSHOT: $(($(stat -c %s "$f.part" 2>/dev/null || echo 0) * 100 / s)) %"; fi
    if [ -f /var/lib/l2/building ]; then echo "BUILD: $(grep -c Compiling /var/lib/l2/build.log 2>/dev/null) of about 800 parts"; fi
    echo; cat /var/lib/l2/steps; echo; df -h --output=target,used,size /mnt/accounts /mnt/ledger /mnt/snapshots 2>/dev/null; free -g | awk 'NR==2{print "memory " $3 " of " $2 " GB"}'
    r=$(systemctl show -p NRestarts --value solana-node 2>/dev/null); [ "${r:-0}" -gt 0 ] && { echo; echo "The node restarted $r times. Last problems:"; grep -hE "ERROR|panicked" /home/sol/node.log 2>/dev/null | tail -4 | cut -c1-240; }
  } > /var/www/l2/p.tmp 2>/dev/null; mv /var/www/l2/p.tmp /var/www/l2/progress.txt; sleep 10
done
C
  chmod 755 /opt/l2/progress.sh; printf '[Unit]\nDescription=Progress page\n[Service]\nEnvironment=HOURLY=%s\nExecStart=/opt/l2/progress.sh\nRestart=always\n[Install]\nWantedBy=multi-user.target\n' "$HOURLY_USD" > /etc/systemd/system/l2-progress.service
  local ip names; ip=$(curl -s4 -m 10 https://api.ipify.org || hostname -I | awk '{print $1}'); names="${ip//./-}.sslip.io"; [[ -n $DOMAIN ]] && names="$DOMAIN, $names"
  mkdir -p /etc/caddy /var/lib/caddy; cat > /etc/caddy/Caddyfile <<C
(l2) {
  handle /progress {
    rewrite * /progress.txt
    root * $WEB
    header Cache-Control no-store
    header Content-Type "text/plain; charset=utf-8"
    header Refresh 15
    file_server
  }
  handle {
    reverse_proxy 127.0.0.1:8700
  }
}
http:// {
  import l2
}
$names {
  import l2
}
C
  printf '[Unit]\nDescription=Web server\nAfter=network-online.target\n[Service]\nEnvironment=HOME=/var/lib/caddy XDG_DATA_HOME=/var/lib/caddy\nExecStart=/opt/l2/caddy run --config /etc/caddy/Caddyfile\nRestart=always\nNoNewPrivileges=yes\nProtectHome=yes\nPrivateTmp=yes\n[Install]\nWantedBy=multi-user.target\n' > /etc/systemd/system/l2-web.service
  ufw allow 22/tcp; ufw allow 80,443/tcp; ufw allow 8000:8030/tcp; ufw allow 8000:8030/udp; ufw --force enable; systemctl daemon-reload; systemctl enable -q --now l2-progress l2-web
  say "progress page is up. For the service: SOLANA_DATA_URL=https://${DOMAIN:-${ip//./-}.sslip.io} (or http://$ip while the certificate is not there)"
}
payload() { sed -n "/^#=$1\$/,/^#=end\$/p" "$SELF" | sed '1d;$d;s/^#//' | base64 -d | xz -d; }

main() {
  [[ $OUTBOX =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ && $ACCESS =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "OUTBOX and ACCESS are not filled in"
  [[ $EUID -eq 0 ]] || die "must run as root"; mkdir -p "$STATE" /opt/l2; exec 9> "$STATE/lock"; flock -n 9 || exit 0
  SELF=/opt/l2/first-boot.sh; [[ $0 -ef $SELF ]] || cp "$0" "$SELF"
  if [[ $DRY_RUN == 1 ]]; then echo "system disks: $(system_disks | tr '\n' ' '), $(room /) GB free"; echo "would format: $(pick_disks | head -3 | tr '\n' ' ')"; for p in patch server reader; do echo "$p $(payload $p | sha256sum | cut -c1-16)"; done; echo "snapshot sources:"; snapshot_sources | head -3; exit 0; fi
  say "started"; system_ok; disks; snapshot & snap=$!
  packages; progress_page; system; fetch_validator || build_validator; units
  systemctl daemon-reload; systemctl enable -q --now l2-data; wait $snap; chown -R "$RUNAS:" /mnt/snapshots/; systemctl enable -q --now solana-node; say "node started, unpacking the snapshot"
  # a damaged snapshot would restart for ever: after three quick failures let the validator fetch its own
  sleep 1200; r=$(systemctl show -p NRestarts --value solana-node); if [[ $r -ge 3 ]] && ! curl -s -m 5 http://127.0.0.1:8899 >/dev/null; then say "the node does not start from this snapshot, letting it download another"; systemctl stop solana-node; rm -rf /mnt/snapshots/* /mnt/accounts/*; systemctl start solana-node; fi
}
system_ok() {
  grep -qw avx2 /proc/cpuinfo && grep -qw sha_ni /proc/cpuinfo || say "warning: the CPU lacks AVX2 or SHA extensions, the node may not keep up"
  [[ $(awk '/MemTotal/{print int($2/1000000)}' /proc/meminfo) -ge 250 ]] || say "warning: less than 256 GB of memory"
}
[[ ${L2_TEST:-0} == 1 ]] || { main "$@"; exit $?; }
return 0 2>/dev/null || exit 0
