//! Verifier for ZisK final proofs (pilfflonk over BLS12-381) in resumable steps.
//!
//! The field arithmetic (`zk_code`) is compiled from ZisK's own generated verifier. This file does
//! the rest by hand: input checks, the Keccak transcript, the multi scalar multiplication and the
//! pairing. A proof needs three or four transactions because of the compute limit.
use crate::{bridge::BUF_HEAD, require, state::*, sys::*, zk_code::*};
use pinocchio::{account::AccountView, address::Address, error::ProgramError, ProgramResult};

pub const TAG_JOB: u8 = 6;
/// Verification key of ZisK v1.5.0-alpha's recursion (ZiskVerifier.getRootCVadcopFinal).
const RECURSION_ROOT: [u8; 32] = [
    0x3b, 0x26, 0xf0, 0xb7, 0x5b, 0x5f, 0x83, 0x5f, 0xa0, 0x98, 0x16, 0x56, 0x1d, 0xa4, 0xa3, 0x61,
    0xee, 0xa5, 0xdb, 0x18, 0x16, 0xf9, 0xf2, 0x0a, 0xe8, 0x06, 0xee, 0xc6, 0x63, 0x5e, 0x61, 0x56,
];
pub mod job {
    pub const STATUS: usize = 1; // 1 running, 2 verified
    pub const PC: usize = 2;
    pub const WRITER: usize = 8;
    pub const KEY: usize = 40;
    pub const PUBLICS: usize = 72; // 256 bytes
    pub const PROOF_HASH: usize = 328;
    pub const REGS: usize = 360;
    pub const LEN: usize = REGS + 40 * super::REGS;
}
const PROOF: usize = 7360;
type Fr = [u32; 10];
const ERR_PROOF: E = E::BadProof;

fn regs(d: &mut [u8]) -> Result<&mut [Fr], ProgramError> {
    let p = d[job::REGS..].as_mut_ptr();
    require!(p as usize % 4 == 0 && d.len() >= job::LEN, E::BadLength);
    // SAFETY: aligned, in bounds, plain integers.
    Ok(unsafe { core::slice::from_raw_parts_mut(p as *mut Fr, REGS) })
}
fn be_limbs(b: &[u8]) -> [u64; 4] {
    let mut l = [0u64; 4];
    for (i, x) in l.iter_mut().enumerate() {
        let mut w = [0u8; 8];
        w.copy_from_slice(&b[24 - 8 * i..32 - 8 * i]);
        *x = u64::from_be_bytes(w);
    }
    l
}
fn below_r(l: &[u64; 4]) -> bool {
    for i in (0..4).rev() {
        if l[i] != R_LE[i] {
            return l[i] < R_LE[i];
        }
    }
    false
}
fn sub_r(l: &mut [u64; 4]) {
    let mut c = 0u64;
    for i in 0..4 {
        let (a, b1) = l[i].overflowing_sub(R_LE[i]);
        let (a, b2) = a.overflowing_sub(c);
        l[i] = a;
        c = (b1 | b2) as u64;
    }
}
/// 32 byte hash mod r (r > 2^254, so at most two subtractions).
fn mod_r(h: &[u8; 32]) -> [u64; 4] {
    let mut l = be_limbs(h);
    while !below_r(&l) {
        sub_r(&mut l);
    }
    l
}
fn to_be(l: &[u64; 4]) -> [u8; 32] {
    let mut b = [0u8; 32];
    for i in 0..4 {
        b[24 - 8 * i..32 - 8 * i].copy_from_slice(&l[i].to_be_bytes());
    }
    b
}
fn mont(l: &[u64; 4]) -> Fr {
    let mut r = [0u32; 10];
    for (i, x) in r.iter_mut().enumerate() {
        let bit = 28 * i;
        let (w, s) = (bit / 64, bit % 64);
        if w < 4 {
            let mut v = l[w] >> s;
            if s > 36 && w < 3 {
                v |= l[w + 1] << (64 - s);
            }
            *x = (v as u32) & 0x0fff_ffff;
        }
    }
    fr_mul(&r, &R2)
}
/// Montgomery -> canonical little endian limbs.
fn canonical(a: &Fr) -> [u64; 4] {
    let r = fr_mul(a, &[1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    let mut l = [0u64; 4];
    for (i, x) in r.iter().enumerate() {
        let bit = 28 * i;
        let (w, s) = (bit / 64, bit % 64);
        if w < 4 {
            l[w] |= (*x as u64) << s;
            if s > 36 && w < 3 {
                l[w + 1] |= (*x as u64) >> (64 - s);
            }
        }
    }
    if !below_r(&l) {
        sub_r(&mut l);
    }
    l
}

/// accounts: job (created by the caller, zeroed, owned by this program), buffer, writer (signer)
/// buffer: program key 32 | public output 256 | proof 7360
pub fn begin(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [jb, buf, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    require!(jb.owned_by(p), E::BadAccount);
    check(buf, p, TAG_BUFFER, BUF_HEAD + 288 + PROOF)?;
    let b = buf.try_borrow()?;
    let b = &b[BUF_HEAD..];
    let pr = &b[288..288 + PROOF];
    let mut d = jb.try_borrow_mut()?;
    require!(d.len() == job::LEN && (d[0] == 0 || d[0] == TAG_JOB), E::BadAccount);
    if d[0] == TAG_JOB {
        require!(d[job::WRITER..job::WRITER + 32] == *writer.address().as_ref(), E::NotSigner);
    }
    d[0] = TAG_JOB;
    d[job::STATUS] = 1;
    d[job::PC..job::PC + 2].fill(0);
    d[job::WRITER..job::WRITER + 32].copy_from_slice(writer.address().as_ref());
    d[job::KEY..job::PROOF_HASH].copy_from_slice(&b[..288]);
    d[job::PROOF_HASH..job::PROOF_HASH + 32].copy_from_slice(&keccak(&[pr]));

    // Statement: sha256(program key | 64 public words as 8 little endian bytes | recursion root) mod r
    let mut words = [0u8; 512];
    for i in 0..64 {
        words[8 * i..8 * i + 4].copy_from_slice(&b[32 + 4 * i..36 + 4 * i]);
    }
    let digest = mod_r(&sha256(&[&b[..32], &words, &RECURSION_ROOT]));

    // Points: ten of them, none at infinity. The transcript refuses coordinates below 2^320.
    for k in 0..10 {
        let q = &pr[96 * k..96 * k + 96];
        let zero = q.iter().all(|x| *x == 0);
        require!(!zero, ERR_PROOF);
        if k < 9 {
            require!(q[..8] != [0; 8] && q[48..56] != [0; 8], ERR_PROOF);
        }
    }
    let r = regs(&mut d)?;
    for i in 0..INPUTS - 1 {
        let l = be_limbs(&pr[960 + 32 * i..992 + 32 * i]);
        require!(below_r(&l), ERR_PROOF);
        r[i] = mont(&l);
    }
    r[INPUTS - 1] = mont(&digest);

    // Transcript, same absorption order as the Solidity verifier. Offsets are proof offsets.
    let mut one = [0u8; 32];
    one[31] = 1;
    let mut c = |i: usize, h: [u8; 32]| {
        let l = mod_r(&h);
        r[INPUTS + i] = mont(&l);
        to_be(&l)
    };
    let c0 = c(0, keccak(&[&DIGEST_BE, &one, &to_be(&digest), &pr[..384]]));
    let c1 = c(1, keccak(&[&c0]));
    let vc = c(2, keccak(&[&c1, &pr[384..672]]));
    let xi = c(3, keccak(&[&vc, &pr[672..768]]));
    let al = c(4, keccak(&[&xi, &pr[960..960 + 6336]]));
    c(5, keccak(&[&al, &pr[768..864]]));
    Ok(())
}

fn fr_add(a: &Fr, b: &Fr) -> Fr {
    let mut r = [0u32; 10];
    let mut c = 0u32;
    let mut i = 0;
    while i < 9 {
        let t = a[i].wrapping_add(b[i]).wrapping_add(c);
        r[i] = t & 0x0fff_ffff;
        c = t >> 28;
        i += 1;
    }
    r[9] = a[9].wrapping_add(b[9]).wrapping_add(c);
    r
}
/// a - b + k with k a multiple of r above b.
fn fr_sub(a: &Fr, b: &Fr, k: &Fr) -> Fr {
    let mut r = [0u32; 10];
    let mut c = 0i32;
    let mut i = 0;
    while i < 9 {
        let t = (a[i] as i32).wrapping_add(k[i] as i32).wrapping_sub(b[i] as i32).wrapping_add(c);
        r[i] = (t as u32) & 0x0fff_ffff;
        c = t >> 28;
        i += 1;
    }
    r[9] = (a[9] as i32).wrapping_add(k[9] as i32).wrapping_sub(b[9] as i32).wrapping_add(c) as u32;
    r
}

/// Runs the next `n` field operations. accounts: job. data: n u16
pub fn step(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [jb, ..] = a else { return Err(E::BadAccount.into()) };
    check(jb, p, TAG_JOB, job::LEN)?;
    require!(d.len() == 2, E::BadLength);
    let mut j = jb.try_borrow_mut()?;
    require!(j[job::STATUS] == 1, E::BadAccount);
    let total = CODE.len() / 8;
    let pc = u16::from_le_bytes([j[job::PC], j[job::PC + 1]]) as usize;
    let end = (pc + u16::from_le_bytes([d[0], d[1]]) as usize).min(total);
    let r = regs(&mut j)?;
    for o in CODE[8 * pc..8 * end].chunks_exact(8) {
        let at = |i: usize| u16::from_le_bytes([o[i], o[i + 1]]) as usize;
        let (op, dst, x, y) = (at(0), at(2), at(4), at(6));
        let v = {
            let get = |i: usize| if i & 0x8000 != 0 { &CONSTS[i & 0x7fff] } else { &r[i] };
            let (x, y) = (get(x), get(y));
            match op {
                0 => fr_mul(x, y),
                1 => fr_add(x, y),
                2 => fr_sub(x, y, &R_2),
                3 => fr_sub(x, y, &R_8),
                4 => fr_sub(x, y, &R_64),
                5 => {
                    require!(canonical(x) == [1, 0, 0, 0], ERR_PROOF);
                    continue;
                }
                6 => {
                    require!(canonical(x) != [0; 4], ERR_PROOF);
                    continue;
                }
                _ => return Err(ERR_PROOF.into()),
            }
        };
        r[dst] = v;
    }
    j[job::PC..job::PC + 2].copy_from_slice(&(end as u16).to_le_bytes());
    Ok(())
}

fn g1_le(be: &[u8]) -> G1 {
    let mut o = [0u8; 96];
    for i in 0..48 {
        o[i] = be[47 - i];
        o[48 + i] = be[95 - i];
    }
    o
}
/// The opening check: P = sum of scalars * points, e(P, G2) * e(W', -xG2) = 1.
/// accounts: job, buffer
pub fn finish(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [jb, buf, ..] = a else { return Err(E::BadAccount.into()) };
    check(jb, p, TAG_JOB, job::LEN)?;
    check(buf, p, TAG_BUFFER, BUF_HEAD + 288 + PROOF)?;
    let b = buf.try_borrow()?;
    let pr = &b[BUF_HEAD + 288..BUF_HEAD + 288 + PROOF];
    let mut j = jb.try_borrow_mut()?;
    require!(j[job::STATUS] == 1, E::BadAccount);
    require!(u16::from_le_bytes([j[job::PC], j[job::PC + 1]]) as usize == CODE.len() / 8, E::CommitteeIncomplete);
    require!(keccak(&[pr])[..] == j[job::PROOF_HASH..job::PROOF_HASH + 32], E::ValueMismatch);
    let mut acc = [0u8; 96];
    {
        let r = regs(&mut j)?;
        let mut t = [0u8; 96];
        for (i, (pt, s)) in TERMS.iter().enumerate() {
            let q = match pt {
                Point::Fixed(k) => **k,
                Point::Proof(o) => g1_le(&pr[*o..*o + 96]),
            };
            let s = *s as usize;
            let k = canonical(if s & 0x8000 != 0 { &CONSTS[s & 0x7fff] } else { &r[s] });
            let mut le = [0u8; 32];
            for (w, l) in k.iter().enumerate() {
                le[8 * w..8 * w + 8].copy_from_slice(&l.to_le_bytes());
            }
            // the native multiplication also checks that the point is in the prime order group
            g1_mul(&q, &le, &mut t)?;
            if i == 0 {
                acc = t;
            } else {
                let x = acc;
                g1_add(&x, &t, &mut acc)?;
            }
        }
    }
    let g = [acc, g1_le(&pr[864..960])];
    let q = [G2_ONE, G2_NEG_X];
    require!(pairing2_is_one(&g, &q)?, ERR_PROOF);
    j[job::STATUS] = 2;
    Ok(())
}

/// Identity of the Ethereum stateless validator program inside the zkVM.
use crate::exec_key::{EXECUTION_KEY, SCHEMA};

/// Links a verified execution proof to a finalized block. The proof says "this payload executes
/// correctly", the light client says "this block hash is final". Both are needed for the mark.
/// accounts: state, job. data: ring index u16 | branch 10 * 32
pub fn apply_execution(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, jb, ..] = a else { return Err(E::BadAccount.into()) };
    check(state, p, TAG_STATE, st::LEN)?;
    check(jb, p, TAG_JOB, job::LEN)?;
    require!(d.len() == 2 + 320, E::BadLength);
    // fails closed: a build without the program identity accepts no execution proof at all
    require!(EXECUTION_KEY != [0u8; 32], E::KeyNotSet);
    let j = jb.try_borrow()?;
    require!(j[job::STATUS] == 2 && j[job::KEY..job::KEY + 32] == EXECUTION_KEY, E::BadProof);
    let o = &j[job::PUBLICS..job::PROOF_HASH];
    // root 32 | valid 1 | chain id u64 | schema 2 | zeros
    require!(o[32] == 1 && o[33..41] == [1, 0, 0, 0, 0, 0, 0, 0] && o[41..43] == SCHEMA, E::ValueMismatch);
    let mut s = state.try_borrow_mut()?;
    let ring = u16::from_le_bytes([d[0], d[1]]) as usize;
    require!((ring as u64) < rd64(&s, st::RING_COUNT).min(st::RING_LEN as u64), E::UnknownRoot);
    let e = st::RING + ring * st::RING_ENTRY;
    // block hash is field 12 of the payload, field 0 of the request, in progressive SSZ containers
    let root = crate::lc::branch_root(b32(&s, e + 48), &d[2..], 103);
    require!(root[..] == o[..32], E::BadBranch);
    if rd64(&s, e + 88) == 0 {
        wr64(&mut s, e + 88, 1);
        let n = rd64(&s, st::EXEC_COUNT) + 1;
        wr64(&mut s, st::EXEC_COUNT, n);
    }
    let block = rd64(&s, e + 8);
    if block > rd64(&s, st::EXEC_BLOCK) {
        wr64(&mut s, st::EXEC_BLOCK, block);
    }
    crate::bridge::event(&[b"execution", &block.to_le_bytes(), &s[e + 48..e + 80]]);
    Ok(())
}

/// accounts: job, writer (signer)
pub fn close(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [jb, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    check(jb, p, TAG_JOB, job::LEN)?;
    require!(jb.try_borrow()?[job::WRITER..job::WRITER + 32] == *writer.address().as_ref(), E::NotSigner);
    crate::lc::close_to(jb, writer)
}
