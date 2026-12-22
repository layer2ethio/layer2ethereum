# Third party parts

| Part | Where | License |
|---|---|---|
| ZisK v1.5.0-alpha final proof verifier (0xPolygonHermez/zisk), unmodified | `ethereum/src/vendor/PilfflonkVerifier.sol` | MIT or Apache-2.0 |
| Verifier operation list compiled from the same source | `solana/programs/judge/src/zk_code.bin`, `zk_code.rs` | MIT or Apache-2.0 |
| ZisK sample proof | `fixtures/zisk-sample-proof.json` | MIT or Apache-2.0 |
| zisk-eth-client stateless validator (0xPolygonHermez/zisk-eth-client, commit 8fcd4bd), prebuilt | `prover/elf/ethereum-execution.elf` | MIT or Apache-2.0 |
| go-ethereum v1.17.11, as a patch | `clients/geth/` | GPL-3.0, text in that folder |
| Agave v4.5.1 (anza-xyz/agave), as a patch | `data-node/agave-v4.5.1.patch` | Apache-2.0 |
| Inter, Instrument Serif | `web/*.woff2` | SIL Open Font License 1.1 |
| three.js, @solana/web3.js 3, bs58, buffer, bundled into the browser scripts | `web/dist/` | MIT |

Full license texts are in `licenses/`.

Rust: pinocchio, solana-address, solana-define-syscall, ziskos. JavaScript: @noble/curves, @noble/hashes, @solana/web3.js, bs58, express, mongodb, viem; for tests @solana/kit and litesvm. Each under its own MIT, Apache-2.0 or compatible license.

`fixtures/` holds public chain data from Ethereum and Solana mainnet and from local test chains.
