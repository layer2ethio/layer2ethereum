# Security model

## What each side checks

**Ethereum on Solana.** Solana accepts an Ethereum state root when all of this holds, checked inside the program:

1. A beacon header is signed by at least 2/3 (342 of 512) of the current sync committee. The aggregate public key is `P = sum(all 512 keys) - sum(absent keys)`, and the program checks `e(-G1, sig) * e(P, H(m)) = 1` on BLS12-381. The hash to the curve `H(m)` is computed on chain. The sender supplies square root hints, and every hint is checked by squaring.
2. SHA-256 Merkle branches lead from the signed header to the finalized header, and from there to the execution block's number, hash, state root, transactions root and withdrawals root.
3. The committee itself was committed to by the previous committee (branch to `next_sync_committee`), back to the starting block given at deployment.

**Block data on Solana.** The program hashes the posted transactions as they arrive, with constant state per lane, and accepts only if the SSZ root equals the one in the finalized header, withdrawals included. A missing, repeated, reordered or changed byte fails. The bytes stay in Solana's transaction history, not in an account.

**Execution proof on Solana.** A ZisK proof shows that re-executing the block is valid. The program checks the proof (KZG on BLS12-381, 5 transactions), that it belongs to the one fixed guest program, and that the payload it speaks about has the block hash the sync committee finalized. With an all zero program key no proof is ever accepted.

**Exits.** `exits[id] = keccak256(id, recipient, amount)` is read from the Ethereum contract through Merkle Patricia proofs under a state root above. An exit is paid when

- that root has an accepted execution proof **and** its block data is on Solana, or
- the exit was announced on chain and `exitWait` seconds have passed (24 hours by default, fixed at deployment). This is the way out when nobody runs a prover.

Each exit id is paid at most once (one bit per id).

**Solana on Ethereum.** The contract mints when

1. a finalization certificate for a Solana block verifies: over 60% of stake finalizing plus over 60% notarizing, or 80% notarizing in one round. Absent validators are proven by Merkle branches into the recorded set, `P = sum(all) - sum(absent)`;
2. a ZisK proof shows: block id -> shreds -> block footer -> bank hash -> accounts hash change -> the bytes of our outbox account;
3. a Merkle branch leads from the deposit to the deposit root in those bytes. Each deposit mints once, and total minted never exceeds total proven.

The next validator set comes from the same outbox. During epoch E the program reads stakes for E+1 through `sol_get_epoch_stake`, the very table the runtime uses to check certificates in E+1, and a block signed by set E carries it to Ethereum.

**Solvency.** Every exit proof also proves `totalMinted`. If more was minted than was ever deposited, the program pauses all exits. There is no unpause: the vault stays shut until the program is upgraded, or for ever if the upgrade key was given up.

## What is trusted

| Trusted | Why, and how to check it |
|---|---|
| The starting Ethereum block | Given at deployment. `bootRoot` and `bootSlot` are public in the state account; compare with any beacon node |
| The starting Solana validator set | Given at deployment. Compare the contract's `validatorSet(firstEpoch)` with Solana's public RPC |
| Ethereum's sync committee | 342 of 512 colluding members could sign a false header, and there is no slashing for it. The execution proof shows that a block executes correctly on top of the parent it names. It does not show that this parent is the real chain's, so the sync committee stays essential on both ways out |
| Solana's validators | The usual assumption for finality |
| ZisK v1.5.0-alpha | Alpha software whose audits are in progress. A soundness bug in it could mint unbacked wrapped SOL or mark a bad block as proven |
| BLS12-381 | Used by both chains' own signatures and by the proof system. If it breaks, both chains have the same problem |
| **The program's upgrade key** | Until it is given up, its holder can replace the program and take the vault. `/api/status` shows who holds it, read from the chain. See DEPLOY.md for giving it up |

Smaller powers: the *deposit cap key* can only change how much may be deposited, never move funds or stop exits. The *governor* on Ethereum can queue another proof verifier, which takes effect after 14 days in public. A malicious verifier could mint, so treat 14 days as the time to leave. Both can be handed over or destroyed.

The service's wallet has no power over the bridge except where it also holds one of these keys. With one wallet for everything, it holds all of them until they are handed over.

## If our service disappears

Everything on the Ethereum to Solana side needs only public data, and `bin/self-serve.js` does it with your own key: light client updates, committee handover, block data, a proof made by anybody, starting the wait, being paid. The tests do this with fresh keys, and the full local loop does it after switching the service off.

## What this does not cover

- **Ethereum refuses to include your burn.** The exit starts with a transaction on Ethereum. If Ethereum's block builders censor it, there is nothing to prove on Solana. Solana cannot force a transaction into Ethereum: Ethereum does not read an inbox on Solana.
- **Solana refuses your release transaction**, or both chains lose finality.
- **More than 27 hours or so without committee data.** The next committee has to be handed over once per period (about 27 hours). Missed periods can be caught up from public beacon data, as long as someone still serves it.
- **A missed validator set recording.** The set for epoch E+1 has to be recorded on Solana during epoch E (432,000 slots, about 26 hours at the speed of December 2026). It costs little, needs no data node and anyone can do it, but if nobody does, deposits made after the gap can never be minted by this contract. Exits are not affected. The proof for a recorded set can be made later, but only from a block that a data node exported during that same epoch.
- **Deposits depend on a data source.** Minting needs raw block data that public Solana RPCs do not offer (DATA_NODE.md). A deposit cannot be cancelled while it waits. The website closes deposits while no source is configured, and a deposit cap of 0 closes them on chain.
- **An Ethereum fork that changes the beacon state layout or the fork version** (the next one planned is Gloas). Light client updates stop until the program is upgraded. It fails shut. With the upgrade key gone, exits would then stop for good, so think about timing.
- **Large reorganisations after finality** on either chain.
- **Data availability is per block.** One block per checkpoint is posted, so blocks in between are covered by the state root and the proof of the checkpoint block's own execution only. The execution proof covers the checkpoint block, not the chain of blocks between two checkpoints.
- Neither the contracts nor the program have been audited by a third party.
