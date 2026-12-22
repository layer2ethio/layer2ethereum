#!/bin/sh
# Builds the Solana account guest without local paths in the binary, so the ELF (and with it the
# program identity) does not depend on where the repository lives.
set -e
cd "$(dirname "$0")/guest-bank"
CARGO_DIR="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_RISCV64IMA_ZISK_ZKVM_ELF_RUSTFLAGS="--remap-path-prefix=$(cd .. && pwd)=/zk --remap-path-prefix=$CARGO_DIR=/cargo --remap-path-prefix=$HOME=/build"
cargo-zisk build --release
cp target/elf/riscv64ima-zisk-zkvm-elf/release/guest-bank ../../prover/elf/solana-account.elf
sha256sum ../../prover/elf/solana-account.elf
