# API

JSON over GET, open to every origin, never cached. Only the two settling calls at the end are POST. Amounts are strings in lamports, times are ISO 8601. Lists take `limit` (1 to 100, default 25) and `offset`, and return `{ items, total }`. Unknown things give 404, an upstream outage 503 with `{ error }`.

| Route | Returns |
|---|---|
| `/api/health` | `ok`, `configured`, `uptime`, `database`, and per loop `ok`, `lastRun`, `error` |
| `/api/info` | name, ticker, `token` (TOKEN_CA or null), wrapped asset, program and contract addresses, limits |
| `/api/status` | see below |
| `/api/fees` | once the token exists: the fee program, its balance holding address `vault`, `held`, `earned`, `pulled`, `paidToSettlers` ([FEES.md](FEES.md)) |
| `/api/ethereum/roots` | the program's last 64 finalized blocks: `slot`, `blockNumber`, `stateRoot`, `blockHash`, `timestamp`, `executionProven`, `dataAvailable`, and `data` for blocks this service posted |
| `/api/ethereum/updates` | light client updates sent, with signer count and signature |
| `/api/solana/blocks` | Solana blocks accepted on Ethereum, with gas |
| `/api/solana/validators` | last five recorded validator sets |
| `/api/deposits?address=` | deposits, `status` is `locked` or `minted` |
| `/api/deposits/:index` | one deposit |
| `/api/exits?address=` | exits, `status` is `waiting` or `released`; `way` says whether a proven root or the waiting period paid it; `waitSince` is set while it waits |
| `/api/exits/:id` | one exit |
| `/api/proofs` | proof jobs: `queued`, `proving`, `done`, `submitted`, `failed`, with seconds |
| `/api/activity` | everything that happened, newest first |
| `/api/deposit/accounts` | accounts and data layout for building a deposit transaction |

Settling (SETTLERS.md):

| Route | Returns |
|---|---|
| `/api/settle/current` | open checkpoints with their light client update, time of the next one, `rewards` (null until payouts exist) |
| `/api/settle/committee/:period` | the 512 public keys of the current or previous sync committee |
| `/api/settle/checkpoints` | checkpoints, signers, settlers, and the `aggregate` key once closed |
| `/api/settle/windows`, `/api/settle/windows/:id` | closed windows, one with every wallet's inputs and share. `l2e` has the same for L2E, or null |
| `/api/settle/payouts` | payouts with inputs, deposit number, deposit, mint and exit. `l2e: { items, total }` are the L2E payouts: `amount` in the smallest unit, `l2e` in whole tokens, `transaction`, inputs |
| `/api/settle/wallet?address=` | one wallet: checkpoints, SOL owed, SOL payouts, `l2e` (earned, paid, payouts) or null |
| POST `/api/settle/start` | `{ wallet, tabKey, eth, origin, expires, signature }`, at most 10 a minute per caller |
| POST `/api/settle/result` | `{ tabKey, slot, root, value, solana, signature }`, at most 60 a minute per caller. Bodies up to 2 kB |


`/api/status`:

- `vault`: `locked`, `deposited`, `released`, `cap`, `deposits`, `exitsPaused`, `mintedSeen`
- `ethereumOnSolana`: `finalizedSlot`, `latest`, `updates`, `executionProofs`, `executionProvenBlock`, `blocksPosted`, `blockPosted`, `fullyBackedBlock` (newest block with both proof and data), `bootRoot`
- `exits`: what an exit needs and `withoutProofWaitSeconds`
- `cadence`: one block per checkpoint, whether data is posted and execution is proven right now
- `admin`: `programUpgradeAuthority` read from the chain, `programIsImmutable`, `depositCapAuthority`
- `counts`, `prover` (graphics card, whether it is proving now), `sources` (whether the two outside data sources are configured)
- `wallet`: the service's two public addresses

A posted block's bytes can be read back from Solana: take the signatures of `data.account`, and collect the instruction data of the program's instruction 23 (`lane u8 | offset u32 | bytes`). `readBlockData` in `src/ethereum/blockdata.js` puts them together again.
