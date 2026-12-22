//! Proves the content of ONE Solana account in a block identified by its Alpenglow block id.
//!
//! block id  -> two neighbouring data shreds (Merkle paths)
//!           -> block footer -> bank hash
//!           -> parent bank hash, parent lattice hash
//!           -> lattice hash after = before + (accounts written) - (their old versions)
//!           -> the target account is one of the accounts written
//!
//! `verify` panics on any inconsistency. It returns the bytes whose Keccak hash is the public output.
pub mod hash;
use hash::*;

const LEAF: &[u8] = b"\x00SOLANA_MERKLE_SHREDS_LEAF";
const NODE: &[u8] = b"\x01SOLANA_MERKLE_SHREDS_NODE";

/// Reader over an 8 byte aligned input.
struct In<'a> {
    d: &'a [u8],
    o: usize,
}
impl<'a> In<'a> {
    fn take(&mut self, n: usize) -> &'a [u8] {
        let r = &self.d[self.o..self.o + n];
        self.o += n;
        r
    }
    fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take(8).try_into().unwrap())
    }
    fn b32(&mut self) -> [u8; 32] {
        self.take(32).try_into().unwrap()
    }
    fn align(&mut self) {
        self.o = (self.o + 7) & !7;
    }
}

struct Shred<'a> {
    slot: u64,
    index: u32,
    flags: u8,
    body: &'a [u8],
}

/// Reads `leaf length u64 | leaf | path length u64 | directions u64 | path * 20`, checks that the
/// leaf hangs under `block_id` and decodes the data shred header.
fn shred<'a>(i: &mut In<'a>, block_id: &[u8; 32]) -> Shred<'a> {
    let n = i.u64() as usize;
    // signature stripped: variant 1, slot 8, index 4, version 2, fec 4, parent 2, flags 1, size 2, body, chained root
    let l = i.take(n);
    i.align();
    let steps = i.u64() as usize;
    let mut dir = i.u64();
    assert!(steps > 0 && steps <= 32);
    let mut h = sha256(&[LEAF, l]);
    for _ in 0..steps {
        let s = i.take(20);
        h = if dir & 1 == 0 { sha256(&[NODE, &h[..20], s]) } else { sha256(&[NODE, s, &h[..20]]) };
        dir >>= 1;
    }
    i.align();
    assert_eq!(&h, block_id, "shred is not in the block");
    assert!(matches!(l[0] & 0xf0, 0x90 | 0xb0), "not a merkle data shred");
    assert_eq!(n, if l[0] & 0xf0 == 0xb0 { 1019 - 64 } else { 1083 - 64 });
    let size = u16::from_le_bytes([l[22], l[23]]) as usize;
    assert!(size >= 88 && size - 64 <= n - 32);
    Shred {
        slot: u64::from_le_bytes(l[1..9].try_into().unwrap()),
        index: u32::from_le_bytes(l[9..13].try_into().unwrap()),
        flags: l[21],
        body: &l[24..size - 64],
    }
}

fn bank_hash(parent: &[u8; 32], sigs: &[u8], blockhash: &[u8; 32], lt: &Lt) -> [u8; 32] {
    let h = sha256(&[parent, sigs, blockhash]);
    sha256(&[&h, lt_bytes(lt)])
}

/// Public bytes: slot u64 BE | block id | owner program | account | account data
pub fn verify(input: &[u8]) -> Vec<u8> {
    let mut i = In { d: input, o: 0 };
    let slot = i.u64();
    let target = i.u64() as usize;
    let block_id = i.b32();

    // 1. Bank hash out of the block footer. The footer starts a component, and a component starts
    //    exactly after a shred flagged DATA_COMPLETE, so transaction bytes cannot imitate one.
    let a = shred(&mut i, &block_id);
    let b = shred(&mut i, &block_id);
    assert!(a.slot == slot && b.slot == slot && b.index == a.index + 1);
    assert!(a.flags & 0x40 != 0, "component boundary");
    // entry count 0 (marker) u64 | marker version 1 u16 | footer 0 u8 | length u16 | footer version 1 u8 | bank hash
    let f = b.body;
    assert!(f[..8] == [0; 8] && f[8..11] == [1, 0, 0] && f[13] == 1, "not a block footer");
    let want: [u8; 32] = f[14..46].try_into().unwrap();

    // 2. Parent bank, whose lattice hash is the state before this block.
    let (gp, psig, pbh) = (i.b32(), i.take(8), i.b32());
    let mut lt: Lt = [0; 256];
    for w in lt.iter_mut() {
        *w = i.u64();
    }
    let parent = bank_hash(&gp, psig, &pbh, &lt);
    let (sig, bh) = (i.take(8), i.b32());

    // 3. Accounts written. Each entry is the exact preimage of the account's lattice hash:
    //    lamports 8 | data | executable 1 | owner 32 | address 32. Both lists are strictly sorted
    //    by address, so every coefficient in the sum is -1, 0 or 1.
    let mut found: Option<&[u8]> = None;
    let mut addr: [u8; 32] = [0; 32];
    for list in 0..2 {
        let n = i.u64() as usize;
        assert!(n <= 1 << 20);
        let mut last: Option<&[u8]> = None;
        for k in 0..n {
            let len = i.u64() as usize;
            assert!(len >= 73);
            let m = i.take(len);
            i.align();
            let key = &m[len - 32..];
            assert!(last.is_none_or(|l| l < key), "accounts not sorted");
            last = Some(key);
            assert!(m[..8] != [0; 8], "empty accounts have no hash");
            if list == 0 {
                mix(&mut lt, m, Op::In);
                if k == target {
                    found = Some(m);
                    addr.copy_from_slice(key);
                }
            } else {
                mix(&mut lt, m, Op::Out);
                // an unchanged account would cancel out and prove nothing
                assert!(key != addr || Some(m) != found, "target did not change");
            }
        }
    }
    assert_eq!(bank_hash(&parent, sig, &bh, &lt), want, "bank hash");

    let m = found.expect("target");
    let l = m.len();
    let mut out = Vec::with_capacity(104 + l);
    out.extend_from_slice(&slot.to_be_bytes());
    out.extend_from_slice(&block_id);
    out.extend_from_slice(&m[l - 64..l - 32]);
    out.extend_from_slice(&addr);
    out.extend_from_slice(&m[8..l - 65]);
    out
}
