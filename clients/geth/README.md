# geth with a Solana checkpoint

A patch for go-ethereum v1.17.11 (commit 8f1cb1550562e2066276b9b815af025758e03926). License: GPL-3.0, like the program it changes (`COPYING`).

```
git clone --depth 1 --branch v1.17.11 https://github.com/ethereum/go-ethereum && cd go-ethereum
git apply /path/to/solana-checkpoint.patch
go build -o geth ./cmd/geth

./geth --solana.program <program id> [--solana.rpc <url,url>] ...
```

Before the node starts, it compares its own blocks with every finalized block the program holds on Solana (the last 64), state root and block hash.

| Situation | geth |
|---|---|
| all match | starts |
| any differs | does not start, exit code 1 |
| Solana unreachable, no such program, endpoints contradict each other | does not start, exit code 1 |
| node is behind all of them (first sync) | starts with a warning, is checked once it gets there |
| a difference shows up while running | shuts down, exit code 1. Checked every minute |

`go test ./cmd/geth -run TestSolana` runs the unit tests in the patch. `GETH_BIN=/path/to/geth node clients/geth/test.js` starts the real binary in each of these situations.

For other clients, `bin/state-guard.js` does the comparison from outside over JSON-RPC.
