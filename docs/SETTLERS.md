# Settlers

A settler is a browser tab that checks Ethereum. Anyone can open `/settle`, sign one message with a Solana wallet and leave the tab open.

## What a settler is, and is not

Settlers are an **independent second check**. The bridge does not wait for them, ask them or need them. Its safety comes from the program on Solana, the contract on Ethereum and the proofs between them (SECURITY_MODEL.md). If nobody settles, nothing changes for the bridge. If settlers lie, nothing changes either: they cannot approve anything.

## What the tab does for every checkpoint

Ethereum finalizes a checkpoint about every 6.4 minutes. For each one the tab (`src/settlers/verify.js`, run in a web worker):

1. fetches the light client update and the 512 public keys of the sync committee from our API;
2. hashes the keys and compares the result with a committee root that it knows from somewhere else: the Solana program's state account if the program is live, otherwise a public Ethereum beacon node that the tab asks itself. If neither answers, it uses the root from our API, and then only shows that the data fits together;
3. adds up the keys of everybody who signed, at least 342 of 512, and checks the BLS12-381 signature;
4. checks the Merkle branches from the signed header to the finalized header, and from there to the execution block;
5. once the program is live, reads its state account from a public Solana RPC and compares block number, block hash and state root. If Solana holds another block, the result is not sent. If Solana has not stored the block after about three minutes, or no RPC answers, the result says so (`missing`) and still counts;
6. sends `sha256(aggregate key of the signers | wallet | slot as u64 LE)`, signed by the tab key.

A changed update fails in the tab and the page says which check failed. One field is not covered by the signature, as in every light client: `signature_slot`. It only selects the committee.

**What the count proves.** The value in step 6 needs the signers' keys to be added up, and it only fits one wallet and one slot. It does not prove from the outside that the signature was checked as well. Somebody could write a program that only does the addition. The page does all of it.

## The signed message

It names the wallet, a throwaway tab key, the site, an end 24 hours later and, once there are SOL payouts, an Ethereum address. It moves no funds. The tab key lives in that tab only and can do nothing but sign results. Signing again changes the Ethereum address. The latest one signed before a window ends is used.

An answer is late two minutes after the next checkpoint was seen. A wallet counts once per checkpoint, however many tabs it has.

## Shares

Nothing is shared out before the token exists and payouts are switched on. Checkpoints from before the token are counted and shown, and never paid.

Windows end at 00:00 and 12:00 UTC. For each window and wallet:

```
lowest  = the smallest balance found at random moments, one in every ten minutes, read after the wallet's first checkpoint
counted = 0 when there are fewer than 3 samples or lowest < minimum, else the smaller of lowest and maximum
weight  = counted * checkpoints
pool    = min(treasury balance - 0.02 SOL - everything still owed, SETTLE_MAX_PAYOUT_SOL), not below 0
share   = pool * weight / total weight, rounded down
```

The lamports lost to rounding go one each to the largest remainders, ties to the smaller address, so shares sum to the pool exactly. Weight is linear on purpose: splitting tokens over many wallets gives the same sum. Moving them does not pay twice, because a wallet that counted once keeps being read until the window ends. So keep the tokens until then. Only the wallet's normal (associated) token account is read. Whoever starts in the last half hour has too few samples for that window.

## Payouts go over the bridge

A payout is a deposit from the treasury wallet into the bridge's vault, naming the settler's Ethereum address. It arrives there as wrapped SOL. Burning it on `/bridge` brings the SOL back to Solana.

- Shares below 0.002 SOL are carried to the next window.
- Paid only if the bridge is open, exits are not paused, and the deposit limit has room for the whole round. Otherwise everything stays owed and is tried again.
- 18 deposits per transaction. More would fit, but the bridge reads deposits from the program's logs, and Solana cuts logs at 10,000 bytes: 20 deposits.
- A signed transaction is saved before it is sent. It is only replaced when its blockhash has run out in finalized blocks and no endpoint that answers knows it (at least two, if two are configured).
- Each payout is tied to its deposit number, read from the program's own event.

The progress of a payout is `planned`, `earned` (locked in the vault), `arrived` (minted on Ethereum), `leaving` (burned), `home` (released on Solana). Wrapped SOL carries no label, so exits of an Ethereum address are matched to its payouts in order, by amount.

## L2E payouts

Settlers can also earn L2E. This is separate from the SOL payouts: its own switch (`SETTLE_L2E_PAYOUTS`), its own pool, its own records (`src/settlers/tokens.js`). **L2E does not cross our bridge**, which carries SOL only. An L2E payout is a plain token transfer on Solana, from the treasury wallet to the wallet the settler settles with. No Ethereum address is needed for it.

**Where the L2E comes from.** From the treasury wallet's own token account, and from nowhere else. Nothing can be minted for it. When a token lock with the treasury as recipient fills it, `SETTLE_LOCK_URL` names the lock, and the website links to it. The service pays what has arrived, whatever its source.

Windows, checkpoints, samples and weights are the ones above. What differs:

```
pool  = min(treasury L2E - every L2E still owed, SETTLE_L2E_PER_WINDOW), not below 0
share = pool * weight / total weight, split as above, to the smallest unit
```

- What is not shared out stays in the treasury for later windows. If nobody qualifies, nothing moves.
- The treasury and the launch wallet never earn L2E. They are left out before the weights are added up.
- Shares below `SETTLE_L2E_SMALLEST` (1 L2E) are carried to a later window. So is the share of somebody who has closed their token account: we do not open accounts for others.
- 19 transfers per transaction, `transferChecked` with the mint and its decimals read from the chain. A `TOKEN_CA` that is not a mint of the SPL Token program is refused.
- Same exactly once rules as for SOL. A payout is recorded as paid only after the finalized transaction shows every recipient's balance going up by the exact amount.
- Fees come from the treasury's SOL, about 0.000035 SOL for 100 settlers. SOL that is owed to settlers is not used for them. If too little is left, all L2E payouts wait and the log names the amount to send.
- Switched off, a window that ends earns no L2E, and switching it on later does not reach back. L2E that was earned before stays recorded.

To recompute: `GET /api/settle/windows/<id>` has an `l2e` part with pool, treasury, minimum, maximum, total weight and every wallet's inputs and `amount` in the token's smallest unit (L2E has 6 decimals). `weigh` and `split` give the same numbers. `GET /api/settle/payouts` lists the L2E payouts under `l2e`, each with its Solana transaction and the shares it is made of.

## Recompute a payout

1. `GET /api/settle/windows/2026-12-23T00:00Z` gives pool, minimum, maximum, total weight and every wallet with checkpoints, samples, weight and share. Balances are in the token's smallest unit.
2. Run `weigh` and `split` from `src/settlers/windows.js` on them. The result must be the same to the lamport.
3. `GET /api/settle/payouts` names the Solana transaction and the deposit number. Compare amount and address with `/api/deposits/<number>` or with the transaction itself.
4. `GET /api/settle/checkpoints` gives the signers' aggregate key of every closed checkpoint, so its value can be recomputed for any wallet.

What cannot be recomputed from outside: that a wallet's answers arrived in time, and that the samples are what the RPC returned at that moment. For those you rely on the service. The treasury key is held by the service too.

## The treasury wallet

Made once by the service, stored in `settle_keys` with a copy in `settle_keys_backup`, both insert only. The address is in the log and, with payouts on, in `/api/settle/current`. Fill it with SOL. The SOL payouts always leave 0.02 SOL in it, which pays the fees. Its L2E is in its associated token account.
