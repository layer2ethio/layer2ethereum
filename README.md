# Layer 2 Ethereum

Ethereum treated as a layer 2 of Solana, with a validating bridge for SOL.

- A program on Solana follows Ethereum by checking the sync committee's signatures itself. It keeps the finalized state roots.
- For one block per Ethereum checkpoint (each finalized epoch, about every 6.4 minutes) the block's transactions are posted to Solana and a zero knowledge proof of the block's execution is verified there.
- SOL locked in the program can exist as wrapped SOL on Ethereum. The Ethereum contract only mints when Solana's validators have signed a block and a zero knowledge proof shows that block contains the deposit.
- Burning wrapped SOL releases the SOL on Solana, against a storage proof under a state root that Solana verified. Anyone can carry out every step.
- A patched geth has a command line flag that checks its own state root against the one on Solana before it starts.

## Status

Live on Solana and Ethereum mainnet since 22 December 2026.

| | Address |
|---|---|
| Solana program | [`wdiiphdbUyTf2PhmShqbAR9BMqnzQ7hd9U5LAbnseJg`](https://solscan.io/account/wdiiphdbUyTf2PhmShqbAR9BMqnzQ7hd9U5LAbnseJg) |
| Vault | [`G9PskKMH1H4uh8xcxck6JbLfDEnzBVAXh5nWVdYLXj5s`](https://solscan.io/account/G9PskKMH1H4uh8xcxck6JbLfDEnzBVAXh5nWVdYLXj5s) |
| Wrapped SOL on Ethereum | [`0x1D25f502C1C806BfBf49dB456Cf393641A8397ed`](https://etherscan.io/address/0x1D25f502C1C806BfBf49dB456Cf393641A8397ed) |
| Fee program | [`13JCsYLjPyFK3NMEQyyJ42X3yCJ5dqr9ZEvczorzRdmb`](https://solscan.io/account/13JCsYLjPyFK3NMEQyyJ42X3yCJ5dqr9ZEvczorzRdmb) |

The first SOL that crossed with a proof: [locked on Solana](https://solscan.io/tx/N8HgMXPktXvy5rGfscgrMBDmKRCg49RWLsPwYGMGZxXrAaPJo9VPFQ4ZQ8uJ9NkKqSbQXzpAWPoWhn1oLRrJ5E9), [minted on Ethereum](https://etherscan.io/tx/0xf097fa4fc6e8b756c237c149ebb079f34e3e73e9108e2aab4cb5b03ae710afb7) 3 minutes 23 seconds later. Everything since then is on [layer2eth.io/explorer](https://layer2eth.io/explorer).

| | How it runs |
|---|---|
| Ethereum to Solana | every finality update goes to the program. One block per checkpoint is posted with all its transactions, and a proof of its execution is verified on Solana |
| Solana to Ethereum | a patched Agave node exports the block data (`docs/DATA_NODE.md`), a GPU proves the outbox account (`zk/`), the contract checks the validators' signatures and the proof |
| The geth flag | a patch that anyone can build. No client team has merged it |

The deployed bytes are the ones in `artifacts/`. Compare them with `solana program dump` and with the build of the sources.

What is trusted, what can go wrong and what is not covered: [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md).

| Path | What |
|---|---|
| `solana/` | the judge program (Rust): light client, block data, proof verifier, vault, exits. `programs/fees`: owns the token's fees ([docs/FEES.md](docs/FEES.md)) |
| `ethereum/` | the wrapped SOL contract (Solidity, Foundry): validator signatures, proof verifier, mint and burn |
| `artifacts/` | the compiled program and contracts that the deploy script sends, with checksums |
| `zk/` | the program proven for Solana blocks: block id to account contents |
| `src/` | one Node service: relayer, prover control, indexer, public API |
| `src/settlers/` | browser tabs that check every Ethereum checkpoint, [docs/SETTLERS.md](docs/SETTLERS.md) |
| `data-node/` | patch and service for the Solana node that exports block data, with an unattended server setup |
| `web/` | the website, served by the same service |
| `clients/geth/` | the geth patch with `--solana.program` (GPL-3.0, see its folder) |
| `bin/` | `self-serve.js` (do every step yourself), `state-guard.js` (check any Ethereum node) |
| `scripts/` | deployment, fixtures, proving batches, the full local loop |
| `docs/` | API, configuration, deployment, security model, data node, proof input |

## Run the tests

Needs Node 22.9 or newer, the Solana toolchain (`cargo build-sbf`, 4.x) and Foundry.

```
npm install
(cd solana && cargo build-sbf)
npm test
(cd ethereum && forge test)
```

`TEST_MONGO_URL=mongodb://127.0.0.1:27017 npm test` also runs the database tests, in a database of their own.

The full loop starts a real Solana validator, a local Ethereum node, MongoDB and the service, deploys with the deploy script and moves SOL both ways. It also needs `solana-test-validator`, `agave-ledger-tool`, `anvil`, `mongod` and `ziskemu` (ZisK v1.5.0-alpha) on the path, and about 6 GB of memory. `PATCHED_VALIDATOR=<binary>` runs it with the real data node:

```
node scripts/local/e2e.js execute        # the Solana block check is executed, not proven
node scripts/local/e2e.js prove <dir>    # the same with a real proof made on a GPU
```

## Run the service

```
cp .env.example .env      # fill in, see docs/CONFIG.md
npm start
```

Until everything it needs is set, the service sends no transaction and says what is missing. Deployment: [docs/DEPLOY.md](docs/DEPLOY.md).

License: MIT, except `clients/geth/` (GPL-3.0) and `data-node/agave-v4.5.1.patch` (Apache-2.0, like Agave). Third party parts: [THIRD_PARTY.md](THIRD_PARTY.md).
