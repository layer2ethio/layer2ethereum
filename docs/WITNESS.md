# Execution proof input

Proving a block needs its *execution witness*: the trie nodes and code it touches, and its parent header. The service asks `WITNESS_RPC_URLS` for it with `debug_executionWitness` and takes everything else from the beacon block. It builds the input itself (`src/ethereum/witness.js`), no extra program is needed. `node scripts/fresh-input.js out.zisk` does the same by hand.

The witness is not trusted. The program recomputes the hash of every node and of the parent header, and Solana compares the proven block hash with the finalized one.

**Default source:** BlockPI's public endpoint for Ethereum mainnet, no account needed. Checked on 22 December 2026 with blocks 26682832 (338 transactions, 59.8M gas: 13.4 MB input in 3.8 seconds) and 26682864. It is a free service without any promise. It may limit or stop, and then exits take the waiting period until another source is set. Checked on the same day and not offering it: PublicNode, dRPC's free tier, Flashbots, Blast, ZAN, BlockRazor.

Endpoints keep state for recent blocks only. The service therefore fetches the input as soon as it picks a checkpoint, not when the GPU is free. A restart in between costs at most one checkpoint.

**Own source:** any mainnet node with the method, for example reth started with the `debug` namespace (`--http.api eth,debug`). A pruned full node is enough, since only recent blocks are needed. Set `WITNESS_RPC_URLS` to it, several can be given.
