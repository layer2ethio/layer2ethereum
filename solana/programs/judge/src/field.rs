//! Fp and Fp2 arithmetic for BLS12-381 in Montgomery form (little endian limbs).
//! Only what hash-to-curve needs: the group law and the pairing use Solana's native syscalls.
use crate::bls_consts::{HALF_P, ONE, P, P16, P2, P4, R2, TWO_256};
use crate::field_mul::{mont_mul, mont_reduce};

#[derive(Clone, Copy)]
pub struct Fp(pub [u32; 14]);
#[derive(Clone, Copy)]
pub struct Fp2 {
    pub c0: Fp,
    pub c1: Fp,
}

pub const ZERO: Fp = Fp([0; 14]);

#[inline(always)]
fn sbb(a: u64, b: u64, c: &mut u64) -> u64 {
    let (s, c1) = a.overflowing_sub(b);
    let (s, c2) = s.overflowing_sub(*c);
    *c = (c1 as u64) | (c2 as u64);
    s
}
#[inline(always)]
pub fn geq(a: &[u64; 6], b: &[u64; 6]) -> bool {
    let mut i = 6;
    while i > 0 {
        i -= 1;
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}
fn sub_limbs(a: &[u64; 6], b: &[u64; 6]) -> [u64; 6] {
    let mut c = 0;
    let mut r = [0u64; 6];
    for i in 0..6 {
        r[i] = sbb(a[i], b[i], &mut c);
    }
    r
}

const MASK: u32 = 0x0fff_ffff;

/// Representation: 14 limbs of 28 bits, Montgomery factor 2^392, NOT fully reduced.
/// Invariant: limbs are normalised (below 2^28, the top one holds the rest) and the value is a
/// small multiple of p. `mul` returns a value below 2p whenever the operands are below k1*p and
/// k2*p with k1*k2 <= 2^11, because p < 2^381 = 2^392 / 2^11.
impl Fp {
    #[inline(always)]
    pub fn add(&self, o: &Fp) -> Fp {
        let mut r = [0u32; 14];
        let mut c = 0u32;
        let mut i = 0;
        while i < 13 {
            let t = self.0[i].wrapping_add(o.0[i]).wrapping_add(c);
            r[i] = t & MASK;
            c = t >> 28;
            i += 1;
        }
        r[13] = self.0[13].wrapping_add(o.0[13]).wrapping_add(c);
        Fp(r)
    }
    /// a - b + k, where k is a multiple of p above b.
    #[inline(always)]
    fn sub_k(&self, o: &Fp, k: &[u32; 14]) -> Fp {
        let mut r = [0u32; 14];
        let mut c = 0i32;
        let mut i = 0;
        while i < 13 {
            let t = (self.0[i] as i32)
                .wrapping_add(k[i] as i32)
                .wrapping_sub(o.0[i] as i32)
                .wrapping_add(c);
            r[i] = (t as u32) & MASK;
            c = t >> 28;
            i += 1;
        }
        r[13] = (self.0[13] as i32)
            .wrapping_add(k[13] as i32)
            .wrapping_sub(o.0[13] as i32)
            .wrapping_add(c) as u32;
        Fp(r)
    }
    /// Requires b < 16p. Result < a + 16p.
    #[inline(always)]
    pub fn sub(&self, o: &Fp) -> Fp {
        self.sub_k(o, &P16)
    }
    #[inline(always)]
    pub fn neg(&self) -> Fp {
        ZERO.sub(self)
    }
    #[inline(always)]
    pub fn mul(&self, o: &Fp) -> Fp {
        Fp(mont_mul(&self.0, &o.0))
    }
    pub fn eq(&self, o: &Fp) -> bool {
        self.canonical() == o.canonical()
    }
    pub fn is_zero(&self) -> bool {
        self.canonical() == [0; 6]
    }
    /// Canonical little endian limbs -> Montgomery. Rejects values >= p.
    #[inline(always)]
    pub fn from_canonical(l: [u64; 6]) -> Option<Fp> {
        if geq(&l, &P) {
            None
        } else {
            Some(Fp(pack(&l)).mul(&R2))
        }
    }
    pub fn from_le(b: &[u8]) -> Option<Fp> {
        Self::from_canonical(limbs_le(b))
    }
    /// Unique representative in [0, p). mont_reduce returns a value in [0, p].
    pub fn canonical(&self) -> [u64; 6] {
        let l = unpack(&mont_reduce(&self.0));
        if geq(&l, &P) {
            sub_limbs(&l, &P)
        } else {
            l
        }
    }
    /// 64 byte big endian integer reduced mod p (hash_to_field, L = 64).
    pub fn from_wide_be(b: &[u8]) -> Fp {
        let mut w = [0u64; 8];
        for (i, v) in w.iter_mut().enumerate() {
            let o = 56 - 8 * i;
            let mut x = [0u8; 8];
            x.copy_from_slice(&b[o..o + 8]);
            *v = u64::from_be_bytes(x);
        }
        // value = lo + hi * 2^256, both halves far below p
        let lo = Fp(pack(&[w[0], w[1], w[2], w[3], 0, 0])).mul(&R2);
        let hi = Fp(pack(&[w[4], w[5], w[6], w[7], 0, 0])).mul(&R2);
        lo.add(&hi.mul(&TWO_256))
    }
}

fn pack(l: &[u64; 6]) -> [u32; 14] {
    let mut r = [0u32; 14];
    for (i, x) in r.iter_mut().enumerate() {
        let bit = 28 * i;
        let (w, s) = (bit / 64, bit % 64);
        let mut v = l[w] >> s;
        if s > 36 && w < 5 {
            v |= l[w + 1] << (64 - s);
        }
        *x = (v as u32) & MASK;
    }
    r
}
fn unpack(r: &[u32; 14]) -> [u64; 6] {
    let mut l = [0u64; 6];
    for (i, x) in r.iter().enumerate() {
        let bit = 28 * i;
        let (w, s) = (bit / 64, bit % 64);
        l[w] |= (*x as u64) << s;
        if s > 36 && w < 5 {
            l[w + 1] |= (*x as u64) >> (64 - s);
        }
    }
    l
}

pub fn limbs_le(b: &[u8]) -> [u64; 6] {
    let mut l = [0u64; 6];
    for (i, x) in l.iter_mut().enumerate() {
        let mut w = [0u8; 8];
        w.copy_from_slice(&b[8 * i..8 * i + 8]);
        *x = u64::from_le_bytes(w);
    }
    l
}
pub fn limbs_be48(b: &[u8]) -> [u64; 6] {
    let mut l = [0u64; 6];
    for (i, x) in l.iter_mut().enumerate() {
        let mut w = [0u8; 8];
        let o = 40 - 8 * i;
        w.copy_from_slice(&b[o..o + 8]);
        *x = u64::from_be_bytes(w);
    }
    l
}
/// True when a canonical y is the lexicographically larger root (ZCash compressed sign flag).
pub fn is_larger_root(y: &[u64; 6]) -> bool {
    *y != HALF_P && geq(y, &HALF_P)
}

impl Fp2 {
    pub const ONE: Fp2 = Fp2 { c0: ONE, c1: ZERO };
    #[inline(always)]
    pub fn add(&self, o: &Fp2) -> Fp2 {
        Fp2 { c0: self.c0.add(&o.c0), c1: self.c1.add(&o.c1) }
    }
    #[inline(always)]
    pub fn sub(&self, o: &Fp2) -> Fp2 {
        Fp2 { c0: self.c0.sub(&o.c0), c1: self.c1.sub(&o.c1) }
    }
    pub fn mul(&self, o: &Fp2) -> Fp2 {
        let v0 = self.c0.mul(&o.c0);
        let v1 = self.c1.mul(&o.c1);
        let s = self.c0.add(&self.c1).mul(&o.c0.add(&o.c1));
        // v0, v1, s < 2p, so the result is below (4p, 6p)
        Fp2 { c0: v0.sub_k(&v1, &P2), c1: s.sub_k(&v0.add(&v1), &P4) }
    }
    pub fn sqr(&self) -> Fp2 {
        let a = self.c0.add(&self.c1);
        let b = self.c0.sub(&self.c1);
        let c = self.c0.add(&self.c0);
        Fp2 { c0: a.mul(&b), c1: c.mul(&self.c1) }
    }
    #[inline(always)]
    pub fn conj(&self) -> Fp2 {
        Fp2 { c0: self.c0, c1: self.c1.neg() }
    }
    pub fn mul_fp(&self, k: &Fp) -> Fp2 {
        Fp2 { c0: self.c0.mul(k), c1: self.c1.mul(k) }
    }
    pub fn eq(&self, o: &Fp2) -> bool {
        self.c0.eq(&o.c0) && self.c1.eq(&o.c1)
    }
    pub fn is_one(&self) -> bool {
        self.c0.canonical() == [1, 0, 0, 0, 0, 0] && self.c1.is_zero()
    }
    pub fn is_zero(&self) -> bool {
        self.c0.is_zero() && self.c1.is_zero()
    }
    pub fn from_le(b: &[u8]) -> Option<Fp2> {
        Some(Fp2 { c0: Fp::from_le(&b[..48])?, c1: Fp::from_le(&b[48..96])? })
    }
    pub fn write_le(&self, out: &mut [u8]) {
        for (k, f) in [self.c0, self.c1].iter().enumerate() {
            for (i, l) in f.canonical().iter().enumerate() {
                out[48 * k + 8 * i..48 * k + 8 * i + 8].copy_from_slice(&l.to_le_bytes());
            }
        }
    }
    /// RFC 9380 sgn0 for m = 2.
    pub fn sgn0(&self) -> bool {
        let a = self.c0.canonical();
        let b = self.c1.canonical();
        (a[0] & 1 == 1) || (a == [0; 6] && (b[0] & 1 == 1))
    }
}
