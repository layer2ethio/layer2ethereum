#![no_main]
ziskos::entrypoint!(main);

fn main() {
    let out = bankproof::verify(ziskos::io::read_slice());
    ziskos::io::commit_slice(&bankproof::hash::keccak(&out));
}
