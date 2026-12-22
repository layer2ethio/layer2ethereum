//! RFC 9380 hash to G2 (BLS12381G2_XMD:SHA-256_SSWU_RO_) with caller supplied hints.
//!
//! The expensive steps of hash-to-curve are one square root and two inversions per field
//! element. The caller supplies those three values and this code checks each one with a
//! multiplication, so a wrong hint can only make the call fail, never change the result.
//!
//! Which SSWU candidate is used is also checked: g(x2) = (Z*u^2)^3 * g(x1) and Z is not a
//! square, so exhibiting a nonzero root of g(x2) proves g(x1) has none.
use crate::{bls_consts::*, field::*, sys::*};
use pinocchio::error::ProgramError;

pub const HINT_LEN: usize = 1 + 3 * 96;
pub const HINTS_LEN: usize = 2 * HINT_LEN;
pub const ERR_HINT: ProgramError = ProgramError::Custom(101);

#[inline(never)]
pub fn expand_message(msg: &[u8], dst: &[u8]) -> [[u8; 32]; 8] {
    let dl = [dst.len() as u8];
    let b0 = sha256(&[&[0u8; 64], msg, &[1, 0, 0], dst, &dl]);
    let mut out = [[0u8; 32]; 8];
    out[0] = sha256(&[&b0, &[1], dst, &dl]);
    for i in 1..8 {
        let mut x = b0;
        for j in 0..32 {
            x[j] ^= out[i - 1][j];
        }
        out[i] = sha256(&[&x, &[i as u8 + 1], dst, &dl]);
    }
    out
}

#[inline(never)]
fn horner(k: &[Fp2], x: &Fp2, monic: bool) -> Fp2 {
    let n = k.len();
    let (mut acc, mut i) = if monic { (x.add(&k[n - 1]), n - 1) } else { (k[n - 1], n - 1) };
    while i > 0 {
        i -= 1;
        acc = acc.mul(x).add(&k[i]);
    }
    acc
}

#[inline(never)]
fn map_to_curve(u: &Fp2, hint: &[u8], out: &mut G2) -> Result<(), ProgramError> {
    let use_x2 = match hint[0] {
        0 => false,
        1 => true,
        _ => return Err(ERR_HINT),
    };
    let inv = Fp2::from_le(&hint[1..97]).ok_or(ERR_HINT)?;
    let y = Fp2::from_le(&hint[97..193]).ok_or(ERR_HINT)?;
    let iso_inv = Fp2::from_le(&hint[193..289]).ok_or(ERR_HINT)?;

    // Z = -(2 + i)
    // Bounds (multiples of p): sqr < 2, mul < 6, zu2 < 18, tv < 20, Karatsuba sums < 40.
    let u2 = u.sqr();
    let two0 = u2.c0.add(&u2.c0);
    let two1 = u2.c1.add(&u2.c1);
    let zu2 = Fp2 { c0: u2.c1.sub(&two0), c1: u2.c0.add(&two1).neg() };
    let tv = zu2.sqr().add(&zu2);
    if !tv.mul(&inv).is_one() {
        return Err(ERR_HINT);
    }
    let mut x = MINUS_B_OVER_A.mul(&inv.add(&Fp2::ONE));
    if use_x2 {
        x = zu2.mul(&x);
    }
    let gx = x.sqr().add(&ISO_A).mul(&x).add(&ISO_B);
    if !y.sqr().eq(&gx) || y.sgn0() != u.sgn0() || (use_x2 && y.is_zero()) {
        return Err(ERR_HINT);
    }
    // 3-isogeny back to E2
    let xd = horner(&X_DEN, &x, true);
    let yd = horner(&Y_DEN, &x, true);
    if !xd.mul(&yd).mul(&iso_inv).is_one() {
        return Err(ERR_HINT);
    }
    let xo = horner(&X_NUM, &x, false).mul(&yd).mul(&iso_inv);
    let yo = horner(&Y_NUM, &x, false).mul(&xd).mul(&iso_inv).mul(&y);
    xo.write_le(&mut out[..96]);
    yo.write_le(&mut out[96..]);
    Ok(())
}

#[inline(never)]
fn g2_neg(p: &G2) -> Result<G2, ProgramError> {
    let mut o = *p;
    let y = Fp2::from_le(&p[96..]).ok_or(ERR_CURVE)?;
    Fp2 { c0: y.c0.neg(), c1: y.c1.neg() }.write_le(&mut o[96..]);
    Ok(o)
}
#[inline(never)]
fn psi(p: &G2) -> Result<G2, ProgramError> {
    let x = Fp2::from_le(&p[..96]).ok_or(ERR_CURVE)?.conj();
    let y = Fp2::from_le(&p[96..]).ok_or(ERR_CURVE)?.conj();
    let mut o = [0u8; 192];
    // x * (0 + c1*i) = -x1*c1 + x0*c1*i
    Fp2 { c0: x.c1.mul(&PSI_X_C1).neg(), c1: x.c0.mul(&PSI_X_C1) }.write_le(&mut o[..96]);
    y.mul(&PSI_Y).write_le(&mut o[96..]);
    Ok(o)
}
#[inline(never)]
fn psi2(p: &G2) -> Result<G2, ProgramError> {
    let x = Fp2::from_le(&p[..96]).ok_or(ERR_CURVE)?.mul_fp(&PSI2_X);
    let mut o = g2_neg(p)?;
    x.write_le(&mut o[..96]);
    Ok(o)
}
/// [x]P for the (negative) BLS parameter, by double and add on the native G2 syscall.
#[inline(never)]
fn mul_by_x(p: &G2) -> Result<G2, ProgramError> {
    const X: u64 = 0xd201_0000_0001_0000;
    let mut a = *p;
    let mut b = [0u8; 192];
    let mut i = 63;
    while i > 0 {
        i -= 1;
        g2_add(&a, &a, &mut b)?;
        if (X >> i) & 1 == 1 {
            g2_add(&b, p, &mut a)?;
        } else {
            core::mem::swap(&mut a, &mut b);
        }
    }
    g2_neg(&a)
}
/// Budroni-Pintore cofactor clearing (RFC 9380 appendix G.3).
#[inline(never)]
fn clear_cofactor(p: &G2) -> Result<G2, ProgramError> {
    let mut t = [0u8; 192];
    let t1 = mul_by_x(p)?;
    let t2 = psi(p)?;
    g2_add(p, p, &mut t)?;
    let t3 = psi2(&t)?;
    g2_sub(&t3, &t2, &mut t)?; // t = t3 - t2
    let mut s = [0u8; 192];
    g2_add(&t1, &t2, &mut s)?;
    let t2 = mul_by_x(&s)?;
    g2_add(&t, &t2, &mut s)?;
    g2_sub(&s, &t1, &mut t)?;
    g2_sub(&t, p, &mut s)?;
    Ok(s)
}

#[inline(never)]
pub fn hash_to_g2(msg: &[u8], dst: &[u8], hints: &[u8]) -> Result<G2, ProgramError> {
    if hints.len() != HINTS_LEN {
        return Err(ERR_HINT);
    }
    let e = expand_message(msg, dst);
    let mut w = [0u8; 64];
    let mut f = [ZERO; 4];
    for i in 0..4 {
        w[..32].copy_from_slice(&e[2 * i]);
        w[32..].copy_from_slice(&e[2 * i + 1]);
        f[i] = Fp::from_wide_be(&w);
    }
    let mut q0 = [0u8; 192];
    let mut q1 = [0u8; 192];
    map_to_curve(&Fp2 { c0: f[0], c1: f[1] }, &hints[..HINT_LEN], &mut q0)?;
    map_to_curve(&Fp2 { c0: f[2], c1: f[3] }, &hints[HINT_LEN..], &mut q1)?;
    let mut r = [0u8; 192];
    g2_add(&q0, &q1, &mut r)?;
    clear_cofactor(&r)
}
