//! Follows Ethereum from inside Solana and holds the SOL behind wrapped SOL.
//! No instruction lets a key holder move vault funds. See docs/SECURITY_MODEL.md.
pub mod availability;
pub mod bls_consts;
pub mod bridge;
pub mod exec_key;
pub mod field;
mod field_mul;
pub mod h2c;
pub mod lc;
pub mod mpt;
pub mod recorder;
pub mod state;
pub mod sys;
mod zeros;
pub mod zk;
mod zk_code;

use pinocchio::{account::AccountView, address::Address, entrypoint, ProgramResult};
use state::E;

entrypoint!(process);

pub fn process(p: &Address, a: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (ix, d) = data.split_first().ok_or(E::BadInstruction)?;
    match ix {
        0 => bridge::init(p, a, d),
        1 => bridge::write_buffer(p, a, d),
        2 => bridge::close_buffer(p, a),
        3 => lc::load_committee(p, a, d),
        4 => lc::verify_committee(p, a),
        5 => lc::close_committee(p, a),
        6 => lc::update(p, a),
        7 => bridge::deposit(p, a, d),
        8 => bridge::exit(p, a, d),
        9 => bridge::check_solvency(p, a, d),
        10 => bridge::set_cap(p, a, d),
        11 => bridge::donate(p, a, d),
        12 => bridge::touch(p, a),
        13 => recorder::begin(p, a),
        14 => recorder::append(p, a),
        15 => recorder::finish(p, a),
        16 => zk::begin(p, a),
        17 => zk::step(p, a, d),
        18 => zk::finish(p, a),
        19 => zk::apply_execution(p, a, d),
        20 => zk::close(p, a),
        21 => bridge::request_exit(p, a, d),
        22 => availability::begin(p, a, d),
        23 => availability::post(p, a, d),
        24 => availability::finish(p, a, d),
        25 => availability::close(p, a),
        _ => Err(E::BadInstruction.into()),
    }
}
