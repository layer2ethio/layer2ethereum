# Configuration

`.env.example` holds the values that have no default. Everything else is optional.

| Needed to send anything | |
|---|---|
| `DEV_PRIVATE_KEY` | the wallet, see below |
| `MONGO_URL` | MongoDB. Uses its own database and only its own collections |
| `JUDGE_PROGRAM_ID`, `BRIDGE_ADDRESS` | printed by the deploy script |

| Optional, no default | |
|---|---|
| `FEES_PROGRAM_ID` | the program that owns the token's fees, printed by the deploy step `fees` ([FEES.md](FEES.md)) |
| `TOKEN_CA` | project token address shown by `/api/info` |
| `SOLANA_DATA_URL` | block data source (DATA_NODE.md). Requests are signed with a key derived from the wallet; `SOLANA_DATA_TOKEN` replaces that with a shared token. Without it nothing can be minted, and the website keeps deposits closed |
| `VAST_API_KEY`, `PROVER_BUDGET_USD` | rented GPU and the most it may ever cost in total |
| `ETH_PRIVATE_KEY` | replaces the derived Ethereum key |

## The wallet

`DEV_PRIVATE_KEY` is a Solana secret key, base58 or a JSON array of bytes. It pays for everything on both chains. The Ethereum key is derived from it:

```
seed = first 32 bytes of the Solana secret key
key  = SHA-256("ethl2/ethereum-key/v1" | 0x00 | seed | counter)     counter = 0x00, raised only if the result is no valid key
```

The hash works one way: the Ethereum key does not reveal the Solana key, the Solana key gives both. `test/wallet.test.js` pins the result for a published throwaway key. The program's own address comes from the same secret (`"ethl2/program-key/v1"`), so there is no other key to back up.

The key is taken out of the environment when the process starts, and is never logged, stored, returned or passed on. The two public addresses are written to the database once. If the key later gives other addresses, the service refuses to start. To switch wallets on purpose, use a new `MONGO_DB` and set `BRIDGE_START_BLOCK`.

The running service can only pay for the bridge's own program, accounts owned by it, and calls to the bridge contract. Anything else is refused before signing. One deploy step, `fund-eth`, may buy ETH for the wallet's own address, once (DEPLOY.md).

| Limits | Default | |
|---|---|---|
| `DAILY_SOL_LIMIT` | 0.6 | SOL spent on fees per UTC day. Block data and execution proofs stop at 80% of it |
| `DAILY_ETH_LIMIT` | 0.01 | the same for ETH |
| `MIN_SOL_BALANCE` | 1 | never go below this. Raise it to protect other money in the wallet |
| `LAUNCH_RESERVE_SOL` | 0 | kept on top of `MIN_SOL_BALANCE` for something else the wallet will pay |
| `MIN_ETH_BALANCE` | 0.003 | |
| `MAX_SOL_DEPOSITS` | 0.6 | most SOL that may be out as refundable account deposits at once |

## Other settings

| | Default | |
|---|---|---|
| `CHECKPOINT_EVERY` | 1 | one block per finalized checkpoint, about every 6.4 minutes. 5 means one about every 32 minutes |
| `POST_BLOCK_DATA`, `PROVE_EXECUTION` | true | |
| `CHECKPOINT_GIVE_UP_MINUTES` | 45 | a checkpoint that cannot be finished is dropped after this |
| `EXIT_PATIENCE_SECONDS` | 1800 | how long to hope for a proven root before starting an exit's waiting period |
| `SETTLE_PAYOUTS` | false | pays settlers from the treasury wallet, over the bridge (SETTLERS.md) |
| `SETTLE_MIN`, `SETTLE_MAX` | 100000, 10000000 | L2E a settler needs, and the most that counts |
| `SETTLE_MAX_PAYOUT_SOL` | 5 | most SOL shared out per window |
| `SETTLE_L2E_PAYOUTS` | false | pays settlers L2E too, by token transfer on Solana. Independent of `SETTLE_PAYOUTS` |
| `SETTLE_L2E_PER_WINDOW` | 137000 | most L2E shared out per window |
| `SETTLE_L2E_SMALLEST` | 1 | smaller L2E shares are carried over |
| `SETTLE_LOCK_URL` | none | https address of the token lock that fills the treasury. The website names a lock only when this is set |
| `RELAYER_ENABLED` | true | false: index and API only |
| `PROVER_ENABLED` | false | rents a GPU when true and a budget is set |
| `PROVER_KEEP_WARM` | true | keep the box between proofs. Setup takes several minutes |
| `PROVER_MAX_HOURLY_USD` | 0.7 | |
| `MAX_GAS_GWEI` | 5 | Ethereum transactions wait above this |
| `SOLANA_PRIORITY_MICROLAMPORTS` | 5000 | priority fee per compute unit |
| `PAGE_CACHE_MS` | `2000` | How long a page or public answer is served from memory |
| `ETH_RPC_URLS`, `BEACON_URLS`, `SOLANA_RPC_URLS` | public endpoints | comma separated, tried in turn |
| `WITNESS_RPC_URLS` | a public endpoint | where execution witnesses come from, see WITNESS.md |
| `SITE_URL`, `GITHUB_URL`, `X_URL`, `BUY_URL` | the project's own | links on the website |
| `POLL_MS` 15000, `PORT` 3000, `MONGO_DB` ethl2, `BRIDGE_START_BLOCK` | | |

The program only holds checkpoint blocks, so posting every single Ethereum block is not possible with this version.
