# Deployment

Every command only prints what it would do until `--send` is added. All of them read `DEV_PRIVATE_KEY` from `.env` or the environment, respect `MIN_SOL_BALANCE` and `MIN_ETH_BALANCE`, and can be repeated after an interruption.

```
# only after changing the program or the contracts: build both, then refresh artifacts/
(cd solana && cargo build-sbf) && (cd ethereum && forge build) && npm run artifacts

npm run deploy -- plan                               # addresses and how much to send where
npm run deploy -- solana --send                        # the program
npm run deploy -- ethereum --send                      # verifier and wrapped SOL contract, prints BRIDGE_ADDRESS
npm run deploy -- init --bridge 0x... --cap 0 --send   # connects them, prints JUDGE_PROGRAM_ID
npm run deploy -- set-cap --cap 50 --send              # opens deposits, once the data source works
```

To start the Solana side before the data source exists, connect first and deploy the Ethereum contract later:

```
npm run deploy -- solana --send
npm run deploy -- init --bridge later --cap 0 --send   # reserves the contract's future address
# service runs: state roots, block data, execution proofs
npm run deploy -- ethereum --send                      # once the data source is ready, to exactly that address
npm run deploy -- set-cap --cap 50 --send
```

In between, send no other Ethereum transactions from the wallet's Ethereum address. A few are allowed for, after that the reserved address is lost and the program would need a new key.

Before `ethereum`:

- Start early in a Solana epoch. The contract is given the validator set of the running epoch, and the next set must be recorded and proven while it still runs. The script measures the time left and refuses in the last 4 hours. An epoch has 432,000 slots, about 26 hours at the speed of December 2026.
- The Solana data source (DATA_NODE.md) should be running and caught up. Without it nothing can be proven to Ethereum, and a deposit made then would stay locked. `--cap 0` keeps deposits closed on chain until it is.
- Validator sets are recorded by the service in every epoch, with or without the data source. But the proof that hands one to Ethereum needs a block exported in that very epoch. **If a whole epoch passes after `ethereum` without an exported block, the contract can never learn a later set and has to be deployed again.** So deploy the Ethereum side only when the data source is ready.

Decided here for good: the exit waiting period (`--exit-wait`, 24 hours) and the two starting points. The deposit cap can be changed later.

Then set `JUDGE_PROGRAM_ID` and `BRIDGE_ADDRESS` and start the service. As a Railway service: root of this repository, start command `npm start`, one MongoDB, the variables above.

## Giving up the upgrade key

While someone holds it, that person can replace the program and take the vault. Giving it up cannot be undone, and no bug can be fixed afterwards, nor can the program follow the next Ethereum fork.

```
npm run deploy -- revoke-upgrade --send --forever
```

The step in between is to hand it to a multisig or a timelock with `solana program set-upgrade-authority`. `/api/status` shows the current holder from the chain either way. On Ethereum, `setGovernor(0x0)` ends the power to queue another verifier.

## ETH bought with SOL

`fund-eth` lets you fund the Solana address only. It sends SOL to [Relay](https://relay.link) once, and Relay pays ETH to the wallet's own Ethereum address. Without `--send` it prints the quote: SOL in, ETH out, fees, recipient, expected time.

- The recipient cannot be chosen. Refunds go back to the wallet.
- Relay's answer is not trusted. The deposit names an order by its hash. The hash is recomputed here and the order is checked field by field, then the transaction is built from constants and compared with Relay's, decoded again, and simulated.
- It refuses more than 1 SOL, a guaranteed amount more than 5% below the market value on two exchanges, a balance that would fall below `MIN_SOL_BALANCE`, and an address that already holds 0.015 ETH.
- It runs once per database. The record is written before anything is sent. If the result stays unknown, it prints Relay's request id and the Solana signature and stops, also on every later start. Then look both up, and send ETH by hand if needed.
- Once the SOL is with Relay, delivery depends on Relay. That is the one place where the wallet trusts somebody else.

## Without a shell

Hosts like Railway: set the variable `DEPLOY` to one of the texts below and let the service restart. It runs the steps, prints the result to the log and then does nothing. Remove the variable to run the service. A restart or redeploy with `DEPLOY` still set repeats nothing: finished steps are skipped (`scripts/local/redeploy.js` tests this on local chains).

| | `DEPLOY` | Then |
|---|---|---|
| 1 | `plan` | nothing is sent. Read the amounts, send SOL to the address shown |
| 2 | `fund-eth --sol 0.55` | nothing is sent. Shows the quote |
| 3 | `fund-eth --sol 0.55 --send` | wait for "the ETH arrived" |
| 4 | `solana --send; init --bridge later --cap 0 --send` | set `JUDGE_PROGRAM_ID` and `BRIDGE_ADDRESS` from the log, remove `DEPLOY`. State roots and block data start |
| | `check-data --send` | when the data server is up to date and `SOLANA_DATA_URL` is set. Checks one real block from it, including the validators' signatures. If it has none yet, sends one empty write to the outbox (a normal transaction fee) and waits. Go on only when it says "ready" |
| 5 | `ethereum --send` | only when the data server is up to date and `SOLANA_DATA_URL` is set, early in a Solana epoch. Then remove `DEPLOY` |
| 6 | `set-cap --cap 5 --send` | only after the first Solana block was accepted on Ethereum (`/api/solana/blocks`). Opens deposits. Then remove `DEPLOY` |
| | `fees --project <address> --settlers <address> --share <percent> --limit <SOL> --send` | before the token is launched. Deploys the program that owns its fees ([FEES.md](FEES.md)). Then set `FEES_PROGRAM_ID` from the log and remove `DEPLOY` |

Between 4 and 5 send no other Ethereum transaction from the wallet.

## Shutting down

In this order, so that nobody is left behind:

1. `set-cap --cap 0 --send`. No new SOL can enter, checked by the program itself.
2. Wait until `/api/deposits` shows no deposit as `locked`: each one was minted. Only then switch off the Solana data server, at the provider, by deleting it. A server that is only powered off may still be billed.
3. Set `POST_BLOCK_DATA=false`, `PROVE_EXECUTION=false` and `PROVER_ENABLED=false`. The GPU stops. Exits now take the 24 hour wait. The service then needs about 0.01 SOL a day.
4. Keep the service running until `vault.locked` in `/api/status` is 0. That is the moment every wrapped SOL came back.
5. Should the service stop earlier, exits stay possible for everybody with `bin/self-serve.js`, as long as the program exists and Ethereum has not changed its beacon format (SECURITY_MODEL.md). Do not close the program or give up the upgrade key before the vault is empty: a fork may need an update.

After the data server is gone for an epoch, this contract cannot mint again. Opening a second time means a new deployment.
