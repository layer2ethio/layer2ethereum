//! Thin wrappers over Solana's native crypto syscalls (little endian BLS12-381 encodings).
use pinocchio::error::ProgramError;
#[cfg(target_os = "solana")]
use solana_define_syscall::{curve_constants as cc, definitions as d};

pub type G1 = [u8; 96];
pub type G2 = [u8; 192];
pub const ERR_CURVE: ProgramError = ProgramError::Custom(100);

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut out = [0u8; 32];
    #[cfg(target_os = "solana")]
    unsafe {
        d::sol_sha256(parts.as_ptr() as *const u8, parts.len() as u64, out.as_mut_ptr());
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (parts, &mut out);
        unimplemented!("on-chain only");
    }
    out
}
pub fn keccak(parts: &[&[u8]]) -> [u8; 32] {
    let mut out = [0u8; 32];
    #[cfg(target_os = "solana")]
    unsafe {
        d::sol_keccak256(parts.as_ptr() as *const u8, parts.len() as u64, out.as_mut_ptr());
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (parts, &mut out);
        unimplemented!("on-chain only");
    }
    out
}

macro_rules! group {
    ($name:ident, $curve:ident, $op:ident, $t:ty) => {
        #[inline(always)]
        pub fn $name(a: &$t, b: &$t, out: &mut $t) -> Result<(), ProgramError> {
            #[cfg(target_os = "solana")]
            {
                let r = unsafe {
                    d::sol_curve_group_op(cc::$curve, cc::$op, a.as_ptr(), b.as_ptr(), out.as_mut_ptr())
                };
                if r == 0 { Ok(()) } else { Err(ERR_CURVE) }
            }
            #[cfg(not(target_os = "solana"))]
            {
                let _ = (a, b, out);
                unimplemented!("on-chain only")
            }
        }
    };
}
group!(g1_add, BLS12_381_G1_LE, GROUP_OP_ADD, G1);
group!(g1_sub, BLS12_381_G1_LE, GROUP_OP_SUB, G1);
group!(g2_add, BLS12_381_G2_LE, GROUP_OP_ADD, G2);
group!(g2_sub, BLS12_381_G2_LE, GROUP_OP_SUB, G2);

/// scalar * point, scalar little endian and below the group order. Checks the point's subgroup.
pub fn g1_mul(p: &G1, k: &[u8; 32], out: &mut G1) -> Result<(), ProgramError> {
    #[cfg(target_os = "solana")]
    {
        let r = unsafe {
            d::sol_curve_group_op(cc::BLS12_381_G1_LE, cc::GROUP_OP_MUL, k.as_ptr(), p.as_ptr(), out.as_mut_ptr())
        };
        if r == 0 { Ok(()) } else { Err(ERR_CURVE) }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (p, k, out);
        unimplemented!("on-chain only")
    }
}

/// Decompress a ZCash format key. The syscall takes LE bytes, so big endian input is reversed.
/// Rejects points off the curve or outside the prime order subgroup.
pub fn g1_decompress(be: &[u8], out: &mut G1) -> Result<(), ProgramError> {
    let mut le = [0u8; 48];
    for i in 0..48 {
        le[i] = be[47 - i];
    }
    #[cfg(target_os = "solana")]
    {
        let r = unsafe { d::sol_curve_decompress(cc::BLS12_381_G1_LE, le.as_ptr(), out.as_mut_ptr()) };
        if r == 0 { Ok(()) } else { Err(ERR_CURVE) }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (le, out);
        unimplemented!("on-chain only")
    }
}
pub fn g2_decompress(be: &[u8], out: &mut G2) -> Result<(), ProgramError> {
    let mut le = [0u8; 96];
    for i in 0..96 {
        le[i] = be[95 - i];
    }
    #[cfg(target_os = "solana")]
    {
        let r = unsafe { d::sol_curve_decompress(cc::BLS12_381_G2_LE, le.as_ptr(), out.as_mut_ptr()) };
        if r == 0 { Ok(()) } else { Err(ERR_CURVE) }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (le, out);
        unimplemented!("on-chain only")
    }
}

/// True when e(p0,q0) * e(p1,q1) == 1. The syscall checks subgroup membership of every point.
pub fn pairing2_is_one(g1: &[G1; 2], g2: &[G2; 2]) -> Result<bool, ProgramError> {
    let mut gt = [0u8; 576];
    #[cfg(target_os = "solana")]
    {
        let r = unsafe {
            d::sol_curve_pairing_map(
                cc::BLS12_381_LE,
                2,
                g1.as_ptr() as *const u8,
                g2.as_ptr() as *const u8,
                gt.as_mut_ptr(),
            )
        };
        if r != 0 {
            return Err(ERR_CURVE);
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (g1, g2, &mut gt);
        unimplemented!("on-chain only");
    }
    #[allow(unreachable_code)]
    Ok(gt[0] == 1 && gt[1..].iter().all(|b| *b == 0))
}
