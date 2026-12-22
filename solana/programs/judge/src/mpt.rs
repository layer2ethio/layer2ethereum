//! Ethereum Merkle Patricia proof checking (keccak via syscall).
use crate::{require, state::E, sys::keccak};
use pinocchio::error::ProgramError;

/// One RLP item: (is_list, payload, total encoded length).
fn item(d: &[u8]) -> Result<(bool, &[u8], usize), ProgramError> {
    let bad = E::BadProof;
    let p = *d.first().ok_or(bad)? as usize;
    let (list, off, len) = match p {
        0..=0x7f => return Ok((false, &d[..1], 1)),
        0x80..=0xb7 => (false, 1, p - 0x80),
        0xb8..=0xbf => long(d, p - 0xb7).map(|(o, l)| (false, o, l))?,
        0xc0..=0xf7 => (true, 1, p - 0xc0),
        _ => long(d, p - 0xf7).map(|(o, l)| (true, o, l))?,
    };
    let end = off + len;
    Ok((list, d.get(off..end).ok_or(bad)?, end))
}
fn long(d: &[u8], n: usize) -> Result<(usize, usize), ProgramError> {
    require!(n <= 3 && d.len() > n, E::BadProof);
    let mut l = 0usize;
    for b in &d[1..1 + n] {
        l = (l << 8) | *b as usize;
    }
    Ok((1 + n, l))
}
fn nibble(k: &[u8; 32], i: usize) -> u8 {
    if i % 2 == 0 {
        k[i / 2] >> 4
    } else {
        k[i / 2] & 15
    }
}

/// Cursor over `count u8 | (len u16 le | node)*`.
pub struct Nodes<'a> {
    d: &'a [u8],
    left: u8,
}
impl<'a> Nodes<'a> {
    /// Splits one proof off the front of `d`.
    pub fn split(d: &'a [u8]) -> Result<(Nodes<'a>, &'a [u8]), ProgramError> {
        let n = *d.first().ok_or(E::BadProof)?;
        let mut o = 1;
        for _ in 0..n {
            let l = d.get(o..o + 2).ok_or(E::BadProof)?;
            o += 2 + u16::from_le_bytes([l[0], l[1]]) as usize;
            require!(o <= d.len(), E::BadProof);
        }
        Ok((Nodes { d: &d[1..o], left: n }, &d[o..]))
    }
    fn next(&mut self) -> Result<&'a [u8], ProgramError> {
        require!(self.left > 0, E::BadProof);
        self.left -= 1;
        let l = u16::from_le_bytes([self.d[0], self.d[1]]) as usize;
        let n = &self.d[2..2 + l];
        self.d = &self.d[2 + l..];
        Ok(n)
    }
}

/// Returns the raw RLP value stored under keccak(key) in the trie with `root`.
pub fn verify<'a>(root: &[u8; 32], key: &[u8], nodes: &mut Nodes<'a>) -> Result<&'a [u8], ProgramError> {
    let path = keccak(&[key]);
    let mut depth = 0usize;
    let mut node = nodes.next()?;
    require!(&keccak(&[node]) == root, E::BadProof);
    loop {
        let (list, mut body, _) = item(node)?;
        require!(list, E::BadProof);
        // collect item boundaries
        let mut items: [(&[u8], &[u8]); 17] = [(&[], &[]); 17];
        let mut n = 0;
        while !body.is_empty() {
            require!(n < 17, E::BadProof);
            let (_, pay, tot) = item(body)?;
            items[n] = (&body[..tot], pay);
            body = &body[tot..];
            n += 1;
        }
        let child = if n == 17 {
            require!(depth < 64, E::BadProof);
            let c = items[nibble(&path, depth) as usize];
            depth += 1;
            c
        } else {
            require!(n == 2, E::BadProof);
            let hp = items[0].1;
            let flag = *hp.first().ok_or(E::BadProof)? >> 4;
            require!(flag < 4, E::BadProof);
            let odd = flag & 1 == 1;
            require!(odd || hp[0] & 15 == 0, E::BadProof);
            let cnt = (hp.len() - 1) * 2 + odd as usize;
            require!(depth + cnt <= 64, E::BadProof);
            for i in 0..cnt {
                let j = i + if odd { 1 } else { 2 };
                let v = if j % 2 == 0 { hp[j / 2] >> 4 } else { hp[j / 2] & 15 };
                require!(v == nibble(&path, depth + i), E::BadProof);
            }
            depth += cnt;
            if flag >= 2 {
                require!(depth == 64, E::BadProof);
                return Ok(items[1].1);
            }
            require!(cnt > 0, E::BadProof);
            items[1]
        };
        let (raw, pay) = child;
        node = if !raw.is_empty() && raw[0] >= 0xc0 {
            raw // node shorter than 32 bytes, embedded in its parent
        } else {
            require!(pay.len() == 32, E::BadProof);
            let nx = nodes.next()?;
            require!(keccak(&[nx])[..] == *pay, E::BadProof);
            nx
        };
    }
}

/// Storage root out of an account leaf [nonce, balance, storageRoot, codeHash].
pub fn storage_root(leaf: &[u8]) -> Result<[u8; 32], ProgramError> {
    let (list, body, _) = item(leaf)?;
    require!(list, E::BadProof);
    let (_, _, a) = item(body)?;
    let (_, _, b) = item(&body[a..])?;
    let (l, root, _) = item(&body[a + b..])?;
    require!(!l && root.len() == 32, E::BadProof);
    let mut r = [0u8; 32];
    r.copy_from_slice(root);
    Ok(r)
}
/// RLP encoded uint256 -> 32 byte big endian.
pub fn word(v: &[u8]) -> Result<[u8; 32], ProgramError> {
    let (l, p, _) = item(v)?;
    require!(!l && p.len() <= 32, E::BadProof);
    let mut r = [0u8; 32];
    r[32 - p.len()..].copy_from_slice(p);
    Ok(r)
}
