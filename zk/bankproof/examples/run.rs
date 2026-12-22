//! Runs the check natively: `cargo run --release --example run -- <input file>`. Not a proof.
fn main() {
    let f = std::env::args().nth(1).expect("input file");
    let out = bankproof::verify(&std::fs::read(f).unwrap());
    let d = bankproof::hash::keccak(&out);
    println!("{}", d.iter().map(|b| format!("{b:02x}")).collect::<String>());
}
