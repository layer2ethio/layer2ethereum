//! Ethereum block data on Solana.
//!
//! Anyone posts a finalized block's transactions (blobs are not part of them) in instruction data.
//! The program hashes the bytes as they pass and finally compares the SSZ transactions root and
//! withdrawals root with the ones in the block header it finalized itself. The bytes stay in
//! Solana's ledger under the job account's address; accounts only keep a small hash state.
//!
//! Transactions are split into lanes of 2^depth so that lanes can be posted in parallel. Inside a
//! lane the bytes are `length u32 | transaction` repeated, and every chunk names its offset, so a
//! missing or reordered chunk is refused at once and a changed one at the end.
use crate::{require, state::*, sys::*, zeros::Z};
use pinocchio::{account::AccountView, address::Address, ProgramResult};

pub const TAG_DATA: u8 = 7;
const HEAD: usize = 96; // tag | - | depth | lanes | writer 32 @8
const BYTES: usize = 25; // depth of ByteList[2^30] in 32 byte chunks
const LIST: usize = 20; // depth of List[Transaction, 2^20]
const MAX_DEPTH: usize = 12;

mod ln {
    pub const OFFSET: usize = 0; // bytes accepted so far
    pub const DONE: usize = 8; // finished transactions
    pub const LEN: usize = 16; // length of the current one, 0 = between transactions
    pub const SEEN: usize = 24;
    pub const HN: usize = 32; // buffered length bytes
    pub const HB: usize = 40;
    pub const PART: usize = 48; // up to 64 bytes
    pub const TREE: usize = 112; // nodes at levels 1..=25 of the current transaction
    pub const SEG: usize = TREE + 32 * super::BYTES;
    pub const SIZE: usize = SEG + 32 * (super::MAX_DEPTH + 1);
}

fn h2(a: &[u8], b: &[u8]) -> [u8; 32] {
    sha256(&[a, b])
}
/// Appends node number `count` at `level`; `base` holds one waiting node per level.
fn push(l: &mut [u8], base: usize, mut count: u64, mut level: usize, first: usize, mut h: [u8; 32]) {
    while count & 1 == 1 {
        let o = base + 32 * (level - first);
        h = h2(&l[o..o + 32], &h);
        count >>= 1;
        level += 1;
    }
    let o = base + 32 * (level - first);
    l[o..o + 32].copy_from_slice(&h);
}
/// Root of a tree of depth `top` that has `count` nodes at level `first`.
fn close_tree(l: &[u8], base: usize, count: u64, first: usize, top: usize) -> [u8; 32] {
    if count >> (top - first) == 1 {
        return b32(l, base + 32 * (top - first));
    }
    let mut h = [0u8; 32];
    let mut on = false;
    for level in first..top {
        if (count >> (level - first)) & 1 == 1 {
            let w = &l[base + 32 * (level - first)..base + 32 * (level - first) + 32];
            h = if on { h2(w, &h) } else { h2(w, &Z[level]) };
            on = true;
        } else if on {
            h = h2(&h, &Z[level]);
        }
    }
    if on { h } else { Z[top] }
}
fn mix(root: &[u8; 32], n: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[..8].copy_from_slice(&n.to_le_bytes());
    h2(root, &b)
}

/// accounts: job (created by the caller, zeroed), writer (signer). data: depth u8 | lanes u8
pub fn begin(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [jb, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    require!(jb.owned_by(p) && d.len() == 2, E::BadAccount);
    let mut j = jb.try_borrow_mut()?;
    let (depth, lanes) = (d[0] as usize, d[1] as usize);
    require!(j[0] == 0 && depth <= MAX_DEPTH && lanes > 0 && j.len() == HEAD + lanes * ln::SIZE, E::BadLength);
    j[0] = TAG_DATA;
    j[2] = d[0];
    j[3] = d[1];
    j[8..40].copy_from_slice(writer.address().as_ref());
    Ok(())
}

/// accounts: job, writer (signer). data: lane u8 | offset u32 | bytes
pub fn post(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [jb, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    check(jb, p, TAG_DATA, HEAD + ln::SIZE)?;
    require!(d.len() > 5, E::BadLength);
    let mut j = jb.try_borrow_mut()?;
    require!(j[8..40] == *writer.address().as_ref() && d[0] < j[3], E::BadAccount);
    let limit = 1u64 << j[2];
    let o = HEAD + d[0] as usize * ln::SIZE;
    let l = &mut j[o..o + ln::SIZE];
    let mut b = &d[5..];
    let at = rd64(l, ln::OFFSET);
    require!(at == u32::from_le_bytes([d[1], d[2], d[3], d[4]]) as u64, E::OutOfOrder);
    wr64(l, ln::OFFSET, at + b.len() as u64);
    let mut len = rd64(l, ln::LEN);
    let mut seen = rd64(l, ln::SEEN);
    let mut done = rd64(l, ln::DONE);
    while !b.is_empty() {
        if len == 0 {
            // transaction length, possibly cut across chunks
            require!(done < limit, E::Overflow);
            let n = l[ln::HN] as usize;
            let k = (4 - n).min(b.len());
            l[ln::HB + n..ln::HB + n + k].copy_from_slice(&b[..k]);
            l[ln::HN] = (n + k) as u8;
            b = &b[k..];
            if n + k == 4 {
                len = u32::from_le_bytes([l[ln::HB], l[ln::HB + 1], l[ln::HB + 2], l[ln::HB + 3]]) as u64;
                require!(len > 0 && len <= 1 << 30, E::BadLength);
                l[ln::HN] = 0;
                seen = 0;
            }
            continue;
        }
        let have = (seen % 64) as usize;
        let left = (len - seen) as usize;
        if have == 0 && left >= 64 && b.len() >= 64 {
            let h = sha256(&[&b[..64]]);
            push(l, ln::TREE, seen / 64, 1, 1, h);
            seen += 64;
            b = &b[64..];
        } else {
            let k = (64 - have).min(left).min(b.len());
            l[ln::PART + have..ln::PART + have + k].copy_from_slice(&b[..k]);
            seen += k as u64;
            b = &b[k..];
            if have + k == 64 || seen == len {
                l[ln::PART + have + k..ln::PART + 64].fill(0);
                let h = sha256(&[&l[ln::PART..ln::PART + 64]]);
                push(l, ln::TREE, (seen - 1) / 64, 1, 1, h);
            }
        }
        if seen == len {
            let r = mix(&close_tree(l, ln::TREE, len.div_ceil(64), 1, BYTES), len);
            push(l, ln::SEG, done, 0, 0, r);
            done += 1;
            len = 0;
        }
    }
    wr64(l, ln::LEN, len);
    wr64(l, ln::SEEN, seen);
    wr64(l, ln::DONE, done);
    Ok(())
}

/// accounts: state, job
/// data: ring index u16 | withdrawals n * (index u64, validator u64, address 20, amount u64)
pub fn finish(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, jb, ..] = a else { return Err(E::BadAccount.into()) };
    check(state, p, TAG_STATE, st::LEN)?;
    check(jb, p, TAG_DATA, HEAD + ln::SIZE)?;
    require!(d.len() >= 2 && (d.len() - 2) % 44 == 0 && d.len() <= 2 + 44 * 16, E::BadLength);
    let j = jb.try_borrow()?;
    let (depth, lanes) = (j[2] as usize, j[3] as usize);
    // lanes are the nodes at level `depth` of the transactions tree
    let mut top = [0u8; 32 * (LIST + 1)];
    let mut total = 0u64;
    let mut used = 0u64;
    let mut open = true;
    for i in 0..lanes {
        let l = &j[HEAD + i * ln::SIZE..HEAD + (i + 1) * ln::SIZE];
        require!(rd64(l, ln::LEN) == 0 && l[ln::HN] == 0, E::BadLength);
        let n = rd64(l, ln::DONE);
        require!(open || n == 0, E::BadLength);
        if n > 0 {
            let r = close_tree(l, ln::SEG, n, 0, depth);
            push(&mut top, 0, used, 0, 0, r);
            used += 1;
            total += n;
        }
        open = n == 1 << depth;
    }
    let mut h = if used == 0 { Z[LIST] } else {
        // same as close_tree, with levels counted from `depth`
        let mut h = [0u8; 32];
        let mut on = false;
        for k in 0..LIST - depth {
            if (used >> k) & 1 == 1 {
                let w = b32(&top, 32 * k);
                h = if on { h2(&w, &h) } else { h2(&w, &Z[depth + k]) };
                on = true;
            } else if on {
                h = h2(&h, &Z[depth + k]);
            }
        }
        h
    };
    h = mix(&h, total);

    let n = (d.len() - 2) / 44;
    let mut w = [0u8; 32 * 5];
    for i in 0..n {
        let x = &d[2 + 44 * i..46 + 44 * i];
        let mut c = [0u8; 128];
        c[..8].copy_from_slice(&x[..8]);
        c[32..40].copy_from_slice(&x[8..16]);
        c[64..84].copy_from_slice(&x[16..36]);
        c[96..104].copy_from_slice(&x[36..44]);
        let r = h2(&sha256(&[&c[..64]]), &sha256(&[&c[64..]]));
        push(&mut w, 0, i as u64, 0, 0, r);
    }
    let wr = mix(&close_tree(&w, 0, n as u64, 0, 4), n as u64);

    let mut s = state.try_borrow_mut()?;
    let ring = u16::from_le_bytes([d[0], d[1]]) as u64;
    require!(ring < rd64(&s, st::RING_COUNT).min(st::RING_LEN as u64), E::UnknownRoot);
    let e = st::RING + ring as usize * st::RING_ENTRY;
    require!(keccak(&[&h, &wr])[..] == s[e + 104..e + 136], E::ValueMismatch);
    let block = rd64(&s, e + 8);
    if rd64(&s, e + 96) == 0 {
        wr64(&mut s, e + 96, 1);
        let c = rd64(&s, st::DATA_COUNT) + 1;
        wr64(&mut s, st::DATA_COUNT, c);
    }
    if block > rd64(&s, st::DATA_BLOCK) {
        wr64(&mut s, st::DATA_BLOCK, block);
    }
    crate::bridge::event(&[b"data", &block.to_le_bytes(), jb.address().as_ref(), &total.to_le_bytes()]);
    Ok(())
}

/// accounts: job, writer (signer). Rent back; the posted bytes stay in the ledger.
pub fn close(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [jb, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    check(jb, p, TAG_DATA, HEAD)?;
    require!(jb.try_borrow()?[8..40] == *writer.address().as_ref(), E::NotSigner);
    crate::lc::close_to(jb, writer)
}
