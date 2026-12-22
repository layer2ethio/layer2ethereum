//! SHA-256, Keccak-256 and BLAKE3 (with XOF) over the zkVM's compression precompiles.
use ziskos::syscalls::{syscall_blake3f, syscall_keccak_f, syscall_sha256_f};

const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
#[repr(C, align(8))]
#[derive(Clone, Copy)]
struct W<const N: usize>([u32; N]);

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut st = W(IV);
    let mut buf = [0u8; 64];
    let mut n = 0;
    let mut total = 0u64;
    let mut run = |b: &[u8; 64]| {
        let mut m = [0u64; 8];
        for (i, w) in m.iter_mut().enumerate() {
            *w = u64::from_ne_bytes(b[8 * i..8 * i + 8].try_into().unwrap());
        }
        // SAFETY: W is 8 byte aligned and has the size of [u64; 4].
        syscall_sha256_f(unsafe { &mut *(st.0.as_mut_ptr() as *mut [u64; 4]) }, &m);
    };
    for p in parts {
        total += p.len() as u64;
        let mut p = *p;
        while !p.is_empty() {
            let k = (64 - n).min(p.len());
            buf[n..n + k].copy_from_slice(&p[..k]);
            n += k;
            p = &p[k..];
            if n == 64 {
                run(&buf);
                n = 0;
            }
        }
    }
    buf[n] = 0x80;
    buf[n + 1..].fill(0);
    if n >= 56 {
        run(&buf);
        buf.fill(0);
    }
    buf[56..].copy_from_slice(&(total * 8).to_be_bytes());
    run(&buf);
    let mut o = [0u8; 32];
    for (i, w) in st.0.iter().enumerate() {
        o[4 * i..4 * i + 4].copy_from_slice(&w.to_be_bytes());
    }
    o
}

pub fn keccak(data: &[u8]) -> [u8; 32] {
    let mut s = [0u64; 25];
    let mut it = data.chunks_exact(136);
    let absorb = |s: &mut [u64; 25], b: &[u8]| {
        for i in 0..17 {
            s[i] ^= u64::from_le_bytes(b[8 * i..8 * i + 8].try_into().unwrap());
        }
        // SAFETY: s is the 25 word state.
        unsafe { syscall_keccak_f(s) };
    };
    for c in &mut it {
        absorb(&mut s, c);
    }
    let r = it.remainder();
    let mut b = [0u8; 136];
    b[..r.len()].copy_from_slice(r);
    b[r.len()] ^= 1;
    b[135] ^= 0x80;
    absorb(&mut s, &b);
    let mut o = [0u8; 32];
    for i in 0..4 {
        o[8 * i..8 * i + 8].copy_from_slice(&s[i].to_le_bytes());
    }
    o
}

const CHUNK_START: u32 = 1;
const CHUNK_END: u32 = 2;
const PARENT: u32 = 4;
const ROOT: u32 = 8;

/// v is loaded with the BLAKE3 initial state, permuted, and returned without the feed forward.
#[inline(always)]
fn permute(cv: &[u32; 8], m: &[u64; 8], counter: u64, len: u32, flags: u32) -> W<16> {
    let mut v = W([0u32; 16]);
    v.0[..8].copy_from_slice(cv);
    v.0[8..12].copy_from_slice(&IV[..4]);
    v.0[12] = counter as u32;
    v.0[13] = (counter >> 32) as u32;
    v.0[14] = len;
    v.0[15] = flags;
    // SAFETY: same size, 8 byte aligned.
    syscall_blake3f(unsafe { &mut *(v.0.as_mut_ptr() as *mut [u64; 8]) }, m);
    v
}
#[inline(always)]
fn cv_of(v: &W<16>) -> [u32; 8] {
    core::array::from_fn(|i| v.0[i] ^ v.0[i + 8])
}

/// The last compression of the tree, kept open so it can be re-run with an output counter.
struct Out {
    cv: [u32; 8],
    m: [u64; 8],
    counter: u64,
    len: u32,
    flags: u32,
}
impl Out {
    fn chain(&self) -> [u32; 8] {
        cv_of(&permute(&self.cv, &self.m, self.counter, self.len, self.flags))
    }
}

fn chunk(data: &[u8], counter: u64) -> Out {
    let mut cv = IV;
    let mut o = 0;
    loop {
        let rest = data.len() - o;
        let start = if o == 0 { CHUNK_START } else { 0 };
        if rest <= 64 {
            let mut b = [0u8; 64];
            b[..rest].copy_from_slice(&data[o..]);
            let m = core::array::from_fn(|i| u64::from_le_bytes(b[8 * i..8 * i + 8].try_into().unwrap()));
            return Out { cv, m, counter, len: rest as u32, flags: start | CHUNK_END };
        }
        let b = &data[o..o + 64];
        let v = if b.as_ptr() as usize % 8 == 0 && cfg!(target_endian = "little") {
            // SAFETY: 64 aligned bytes.
            permute(&cv, unsafe { &*(b.as_ptr() as *const [u64; 8]) }, counter, 64, start)
        } else {
            let m = core::array::from_fn(|i| u64::from_le_bytes(b[8 * i..8 * i + 8].try_into().unwrap()));
            permute(&cv, &m, counter, 64, start)
        };
        cv = cv_of(&v);
        o += 64;
    }
}
fn parent(l: &[u32; 8], r: &[u32; 8]) -> Out {
    let j = |a: &[u32; 8], i: usize| a[2 * i] as u64 | (a[2 * i + 1] as u64) << 32;
    let m = core::array::from_fn(|i| if i < 4 { j(l, i) } else { j(r, i - 4) });
    Out { cv: IV, m, counter: 0, len: 64, flags: PARENT }
}

fn root(data: &[u8]) -> Out {
    let mut stack = [[0u32; 8]; 54];
    let mut depth = 0usize;
    let mut n = 0u64;
    let mut o = 0usize;
    while data.len() - o > 1024 {
        let mut cv = chunk(&data[o..o + 1024], n).chain();
        o += 1024;
        n += 1;
        let mut t = n;
        while t & 1 == 0 {
            depth -= 1;
            cv = parent(&stack[depth], &cv).chain();
            t >>= 1;
        }
        stack[depth] = cv;
        depth += 1;
    }
    let mut out = chunk(&data[o..], n);
    while depth > 0 {
        depth -= 1;
        out = parent(&stack[depth], &out.chain());
    }
    out
}

/// A lattice hash: 1024 lanes of u16, four to a word.
pub type Lt = [u64; 256];
const LOW: u64 = 0x7fff_7fff_7fff_7fff;
#[inline(always)]
fn add4(a: u64, b: u64) -> u64 {
    ((a & LOW) + (b & LOW)) ^ ((a ^ b) & !LOW)
}
#[inline(always)]
fn sub4(a: u64, b: u64) -> u64 {
    ((a | !LOW) - (b & LOW)) ^ ((a ^ !b) & !LOW)
}
pub enum Op {
    In,
    Out,
}
/// Mixes the 2048 byte BLAKE3 XOF of `data` into or out of `acc`.
pub fn mix(acc: &mut Lt, data: &[u8], op: Op) {
    let r = root(data);
    for i in 0..32usize {
        let v = permute(&r.cv, &r.m, i as u64, r.len, r.flags | ROOT);
        for k in 0..4 {
            let lo = (v.0[2 * k] ^ v.0[2 * k + 8]) as u64 | ((v.0[2 * k + 1] ^ v.0[2 * k + 9]) as u64) << 32;
            let hi = (v.0[2 * k + 8] ^ r.cv[2 * k]) as u64 | ((v.0[2 * k + 9] ^ r.cv[2 * k + 1]) as u64) << 32;
            let (a, b) = (8 * i + k, 8 * i + k + 4);
            match op {
                Op::In => {
                    acc[a] = add4(acc[a], lo);
                    acc[b] = add4(acc[b], hi);
                }
                Op::Out => {
                    acc[a] = sub4(acc[a], lo);
                    acc[b] = sub4(acc[b], hi);
                }
            }
        }
    }
}
pub fn lt_bytes(l: &Lt) -> &[u8] {
    const _: () = assert!(cfg!(target_endian = "little"));
    // SAFETY: plain old data.
    unsafe { core::slice::from_raw_parts(l.as_ptr() as *const u8, 2048) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::Digest;
    #[test]
    fn matches_reference_hashes() {
        for n in [0usize, 1, 55, 56, 63, 64, 65, 135, 136, 137, 1023, 1024, 1025, 2048, 2049, 3073, 5000, 100_000] {
            let d: Vec<u8> = (0..n).map(|i| (i * 7 + 3) as u8).collect();
            assert_eq!(sha256(&[&d[..n / 3], &d[n / 3..]])[..], sha2::Sha256::digest(&d)[..]);
            assert_eq!(keccak(&d)[..], sha3::Keccak256::digest(&d)[..]);
            let mut x = [0u8; 2048];
            blake3::Hasher::new().update(&d).finalize_xof().fill(&mut x);
            let mut a = [0u64; 256];
            mix(&mut a, &d, Op::In);
            assert_eq!(lt_bytes(&a), x);
            mix(&mut a, &d, Op::In);
            for i in 0..1024 {
                let r = u16::from_le_bytes([x[2 * i], x[2 * i + 1]]);
                let g = u16::from_le_bytes([lt_bytes(&a)[2 * i], lt_bytes(&a)[2 * i + 1]]);
                assert_eq!(g, r.wrapping_mul(2));
            }
            mix(&mut a, &d, Op::Out);
            mix(&mut a, &d, Op::Out);
            assert_eq!(a, [0u64; 256]);
        }
    }
}
