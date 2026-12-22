# Solana block data source

Proving a Solana block to Ethereum needs data no public RPC serves: the old and new version of every account the block wrote, the accounts lattice hash before it, the block's shreds and its finality certificate. `data-node/` provides it:

- `agave-v4.5.1.patch`: a small hook in Agave (new file `runtime/src/bank/watched_dump.rs`, one call at the end of `Bank::freeze`). When a slot wrote a watched account, it writes the data to a file. It only reads bank state and cannot change a hash. Without its two environment variables it does nothing.
- `server.js`: adds shreds and certificate from the ledger, recomputes the bank hash, compares it with the one in the block's own footer, and serves the block only if they are equal.
- `first-boot.sh`: installs both on a rented server, on its first boot, without questions.

The source is not trusted by anything. A wrong answer cannot be proven, only delay things. It holds no funds and no key that matters.

## Set up

1. Get the two public values `OUTBOX` and `ACCESS`. `npm run deploy -- plan` prints them, and the service's log does too. Both follow from the wallet key and are known before anything is deployed.
2. `npm run -s user-data -- --outbox ... --access ... --url https://.../agave-validator.xz --sha256 ... --hourly 2.49 > user-data.yaml`
3. Order the server with **Ubuntu 22.04 or 24.04** and paste the file's text into its user data (cloud-init) box. It is about 34 KB. If the box takes less, `--script-url` makes a 1 KB version. If the provider asks: no RAID, root partition size empty.
4. Open `http://<server address>/progress` in a browser. It shows every step, the snapshot's percentage, how far the node is behind, the running cost, and what went wrong if something did.
5. When it says "up to date", set `SOLANA_DATA_URL` in the service to the address shown there.

There is no password or token to copy. The service signs its requests with a key derived from the wallet, and the server only knows the public half.

HTTPS works without a domain: the server asks for a certificate for `<address with dashes>.sslip.io`, a public name service that points such names back to the address. With `--domain node.example.org` and a DNS record it uses that as well. Should no certificate be issued, `http://<address>` works too. That is acceptable here: the data is public, requests carry a signature and no secret, and every answer is checked by the proof.

### Drives

The script never formats the drive or array the system runs on, nor any that is mounted and holds files. An unmounted drive is taken for empty, so use a fresh server.

| Free drives of 1.8 TB or more | Accounts | Ledger | Snapshots |
|---|---|---|---|
| three or more | first | second | third |
| two | first | second | with the ledger |
| one, and 1 TB free on the system drive | free drive | system drive | system drive |
| one | shared | shared | shared |
| none, and 2 TB free on the system drive or array | system drive | system drive | system drive |

### Machine

| Minimum | | Where the number comes from |
|---|---|---|
| CPU | 12 cores, 24 threads, 2.8 GHz base or faster, AVX2 and SHA extensions (AMD Gen 3 or Intel Ice Lake, or newer) | Agave's published requirements for a validator |
| Memory | 256 GB | the same |
| Disk | accounts 1 TB, ledger 1 TB, snapshots 500 GB, NVMe | the same |
| Network | 1 Gbit/s in both directions, public IPv4, ports 8000 to 8030 open for TCP and UDP. Ask for unmetered traffic | the same for a node without stake. Agave publishes no monthly amount |

Agave's documentation says nothing about two CPU sockets. The script only switches the kernel's automatic memory moving between sockets off, a common choice for steady load. We did not measure its effect.

**Time until it is usable: about 1 to 2 hours after the system boots. A guess, not a measurement.** The mainnet snapshot was 126 GB on 22 December 2026. At 50 MB/s that takes 42 minutes, at 500 MB/s 4 minutes. The script measures the 25 nearest public nodes of the cluster and the official endpoint, and takes the fastest. Unpacking and catching up follow, for which we found no published figure. If no ready validator can be downloaded, it is compiled on the server while the snapshot downloads. That took 40 minutes and more on 2 cores and has not been timed on a server. Blocks are exported from the moment the node follows the chain, not older ones.

## On Vast.ai

`run-container.sh` is the variant for one shared disk and no systemd units of our own. `make-vast-request.js` builds the request that starts it:

```
node data-node/make-vast-request.js --vm --outbox ... --access ... --url https://.../agave-validator.xz --sha256 ... --disk 1000 > request.json
curl -X PUT https://console.vast.ai/api/v0/asks/<offer id>/ -H "Authorization: Bearer $VAST_API_KEY" -H 'content-type: application/json' -d @request.json
```

- Use a machine that offers VMs. Kernel settings can be changed there, in containers mostly not.
- Two UDP ports are requested as 70001 and 70002. Vast gives such ports the same free number inside and outside, which gossip needs. The shred port is the first one of the validator's range, so the range starts at it.
- The progress page and the data are on one TCP port. Its public number is in the instance's port list. There is no certificate, so `SOLANA_DATA_URL` is an `http://` address.
- Storage is billed apart from the machine. 1000 GB are enough to start; an archive is deleted once the node has caught up and it is too old for a restart (200 minutes). Every start without a usable archive downloads a new one from the fastest source.
- The account index is limited to 200 GB below 500 GB of memory, and to 50 GB below 300.
- The prover manager only touches instances labelled `ethl2-prover`. This one is labelled `l2e-data-node`.
- A stopped instance keeps its disk and costs storage. A destroyed one starts over with a new snapshot.

## Protection

The data service and the node's own RPC listen on localhost only. A web server is in front of the data service. Requests are signed and expire after two minutes. The firewall opens SSH, 80, 443 and the node's peer to peer ports.

Touching the watched account is open to everybody, so exports are at least 100 slots apart. Nobody can fill the disk that way. If the newest block was skipped for this reason, the relayer uses an earlier exported one, or touches the account itself.

## Interface

| Route | Answer |
|---|---|
| `GET /slots/latest` | `{ slot }`, the newest complete block or null |
| `GET /slots/:slot` | `{ available }` |
| `GET /slots/:slot/bundle` | the block (`packBundle` in `src/solana/data.js`) |
| `GET /slots/:slot/certificate` | its finality certificate (`packCert`) |

The newest 200 blocks are kept, and one per epoch for good: with it a validator set can still be handed to Ethereum later.

## What was tested

- The patch and `server.js` on a local Alpenglow validator of the same version: deposits were exported, checked, minted by the service, and a validator set was handed over. The proof in that run was executed in the emulator, not made on a GPU.
- `first-boot.sh`: a complete first boot of the official Ubuntu 22.04 image in an emulated machine with four 2 TB drives, with a stand-in program for the validator and a stand-in snapshot source. The drive logic on eight layouts of virtual drives. Building the patched validator in Ubuntu 22.04, and starting it there and on 24.04.

- `run-container.sh` on mainnet, 22 December 2026: a rented virtual machine (EPYC 9354, 122 threads, 337 GB memory, one 1 TB disk) was up to date 63 minutes after the script started: 29 minutes for a 126 GB snapshot, 16 minutes to unpack it, 16 minutes to catch up. It then used about 160 GB of memory.
- `check-data` and the whole loop on a local chain with the patched validator and the real data node.

Not tested: exporting a block on mainnet (run `check-data` for that), a reboot of the machine, `run-container.sh` in a container instead of a virtual machine, and `first-boot.sh` on a real server.
