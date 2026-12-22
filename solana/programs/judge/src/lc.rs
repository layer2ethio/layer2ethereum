//! Ethereum beacon chain light client: sync committee storage and finality updates.
use crate::{field::*, h2c, require, state::*, sys::*};
use pinocchio::{
    account::AccountView,
    address::Address,
    error::ProgramError,
    sysvars::{clock::Clock, Sysvar},
    ProgramResult,
};

pub const SLOTS_PER_PERIOD: u64 = 8192;
pub const GENESIS_TIME: u64 = 1_606_824_023;
const GENESIS_VALIDATORS_ROOT: [u8; 32] = [
    0x4b, 0x36, 0x3d, 0xb9, 0x4e, 0x28, 0x61, 0x20, 0xd7, 0x6e, 0xb9, 0x05, 0x34, 0x0f, 0xdd, 0x4e,
    0x54, 0xbf, 0xe9, 0xf0, 0x6b, 0xf3, 0x3f, 0xf6, 0xcf, 0x5a, 0xd2, 0x7f, 0x51, 0x1b, 0xfe, 0x95,
];
/// Fulu, active since epoch 411392. A later fork signs under another version, so this program
/// stops accepting updates (it does not accept wrong ones) until it is upgraded.
const FORK_VERSION: [u8; 4] = [6, 0, 0, 0];
const FORK_EPOCH: u64 = 411_392;
const DST: &[u8] = b"BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";

fn h2(a: &[u8], b: &[u8]) -> [u8; 32] {
    sha256(&[a, b])
}
fn u64_leaf(v: u64) -> [u8; 32] {
    let mut l = [0u8; 32];
    l[..8].copy_from_slice(&v.to_le_bytes());
    l
}
pub fn branch_root(leaf: [u8; 32], branch: &[u8], mut index: usize) -> [u8; 32] {
    let mut h = leaf;
    for s in branch.chunks_exact(32) {
        h = if index & 1 == 1 { h2(s, &h) } else { h2(&h, s) };
        index >>= 1;
    }
    h
}

/// Beacon block header: slot u64 | proposer u64 | parent 32 | state 32 | body 32.
pub const HEADER: usize = 112;
pub fn header_root(h: &[u8]) -> [u8; 32] {
    let a = h2(&u64_leaf(rd64(h, 0)), &u64_leaf(rd64(h, 8)));
    let b = h2(&h[16..48], &h[48..80]);
    let c = h2(&h[80..112], &[0u8; 32]);
    let z = h2(&[0u8; 32], &[0u8; 32]);
    h2(&h2(&a, &b), &h2(&c, &z))
}

/// Execution payload header as its 17 field roots, merkleised in a 32 leaf tree.
#[inline(never)]
fn exec_root(f: &[u8]) -> [u8; 32] {
    let mut z = [0u8; 32];
    let mut l = [[0u8; 32]; 9];
    for i in 0..9 {
        l[i] = if i < 8 { h2(&f[64 * i..64 * i + 32], &f[64 * i + 32..64 * i + 64]) } else { h2(&f[512..544], &z) };
    }
    z = h2(&z, &z);
    let mut n = 9usize;
    while n > 1 {
        let m = n.div_ceil(2);
        for i in 0..m {
            l[i] = if 2 * i + 1 < n { h2(&l[2 * i], &l[2 * i + 1]) } else { h2(&l[2 * i], &z) };
        }
        z = h2(&z, &z);
        n = m;
    }
    l[0]
}

/// Attested update layout inside a buffer.
mod up {
    use super::HEADER;
    pub const SIG_SLOT: usize = 0;
    pub const ATT: usize = 8;
    pub const FIN: usize = ATT + HEADER;
    pub const FIN_BRANCH: usize = FIN + HEADER; // 7
    pub const EXEC_BRANCH: usize = FIN_BRANCH + 224; // 4
    pub const EXEC: usize = EXEC_BRANCH + 128; // 17 leaves
    pub const BITS: usize = EXEC + 544;
    pub const SIG: usize = BITS + 64;
    pub const HINTS: usize = SIG + 96;
    pub const HAS_NEXT: usize = HINTS + crate::h2c::HINTS_LEN;
    pub const NEXT_ROOT: usize = HAS_NEXT + 1;
    pub const NEXT_BRANCH: usize = NEXT_ROOT + 32; // 6
    pub const LEN: usize = NEXT_BRANCH + 192;
}

/// accounts: committee (created by the caller, owned by this program), writer signer.
/// data: period u64 | start index u16 | n * 48 byte compressed keys
pub fn load_committee(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [acc, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    require!(acc.owned_by(p), E::BadAccount);
    require!(d.len() > 10 && (d.len() - 10) % 48 == 0, E::BadLength);
    let mut c = acc.try_borrow_mut()?;
    require!(c.len() == cm::LEN, E::BadLength);
    let start = u16::from_le_bytes([d[8], d[9]]);
    if c[0] == 0 {
        require!(start == 0, E::BadCommittee);
        c[0] = TAG_COMMITTEE;
        c[cm::PERIOD..cm::PERIOD + 8].copy_from_slice(&d[..8]);
        c[cm::WRITER..cm::WRITER + 32].copy_from_slice(writer.address().as_ref());
    }
    require!(c[0] == TAG_COMMITTEE && c[cm::STATUS] == 0, E::BadCommittee);
    require!(c[cm::WRITER..cm::WRITER + 32] == *writer.address().as_ref(), E::NotSigner);
    require!(c[cm::PERIOD..cm::PERIOD + 8] == d[..8], E::WrongPeriod);
    let count = u16::from_le_bytes([c[2], c[3]]);
    require!(count == start, E::BadCommittee);
    let n = (d.len() - 10) / 48;
    require!(count as usize + n <= 512, E::BadCommittee);
    let mut g = [0u8; 96];
    for i in 0..n {
        g1_decompress(&d[10 + 48 * i..58 + 48 * i], &mut g)?;
        let o = cm::KEYS + 96 * (count as usize + i);
        c[o..o + 96].copy_from_slice(&g);
    }
    c[cm::COUNT..cm::COUNT + 2].copy_from_slice(&(count + n as u16).to_le_bytes());
    Ok(())
}

/// Compressed ZCash encoding of an uncompressed little endian key.
fn compress(k: &[u8], out: &mut [u8]) {
    for i in 0..48 {
        out[i] = k[47 - i];
    }
    out[0] |= 0x80;
    if is_larger_root(&limbs_le(&k[48..96])) {
        out[0] |= 0x20;
    }
}

/// Recomputes the SSZ root of the loaded keys and marks the committee verified when it equals
/// the root the light client proved for that period.
/// accounts: committee, state
pub fn verify_committee(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [acc, state, ..] = a else { return Err(E::BadAccount.into()) };
    check(acc, p, TAG_COMMITTEE, cm::LEN)?;
    check(state, p, TAG_STATE, st::LEN)?;
    let s = state.try_borrow()?;
    let mut c = acc.try_borrow_mut()?;
    require!(u16::from_le_bytes([c[2], c[3]]) == 512, E::CommitteeIncomplete);
    let period = rd64(&c, cm::PERIOD);
    let want = expected_root(&s, period)?;

    let mut stack = [[0u8; 32]; 10]; // merkle frontier for 512 leaves
    let mut agg = [0u8; 96];
    let mut tmp = [0u8; 96];
    let mut leaf = [0u8; 64];
    let mut key = [0u8; 96];
    for i in 0..512usize {
        let o = cm::KEYS + 96 * i;
        key.copy_from_slice(&c[o..o + 96]);
        compress(&key, &mut leaf[..48]);
        let mut h = sha256(&[&leaf]);
        let mut j = i;
        let mut lvl = 0;
        while j & 1 == 1 {
            h = h2(&stack[lvl], &h);
            j >>= 1;
            lvl += 1;
        }
        stack[lvl] = h;
        if i == 0 {
            agg = key;
        } else {
            g1_add(&agg, &key, &mut tmp)?;
            agg = tmp;
        }
    }
    compress(&agg, &mut leaf[..48]);
    let root = h2(&stack[9], &sha256(&[&leaf]));
    require!(root == want, E::BadCommittee);
    c[cm::ROOT..cm::ROOT + 32].copy_from_slice(&root);
    c[cm::AGG..cm::AGG + 96].copy_from_slice(&agg);
    c[cm::STATUS] = 1;
    Ok(())
}

fn expected_root(s: &[u8], period: u64) -> Result<[u8; 32], ProgramError> {
    let cur = rd64(s, st::PERIOD);
    let r = if period == cur {
        b32(s, st::CUR_ROOT)
    } else if period == cur + 1 {
        b32(s, st::NEXT_ROOT)
    } else {
        return Err(E::WrongPeriod.into());
    };
    require!(r != [0u8; 32], E::WrongPeriod);
    Ok(r)
}

/// Rent back to the writer once the period has passed (or an unfinished upload is abandoned).
/// accounts: committee, state, writer
pub fn close_committee(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [acc, state, writer, ..] = a else { return Err(E::BadAccount.into()) };
    check(acc, p, TAG_COMMITTEE, cm::LEN)?;
    check(state, p, TAG_STATE, st::LEN)?;
    {
        let c = acc.try_borrow()?;
        let s = state.try_borrow()?;
        require!(c[cm::WRITER..cm::WRITER + 32] == *writer.address().as_ref(), E::BadAccount);
        let old = rd64(&c, cm::PERIOD) < rd64(&s, st::PERIOD);
        require!(old || (c[cm::STATUS] == 0 && writer.is_signer()), E::WrongPeriod);
    }
    close_to(acc, writer)
}
pub fn close_to(acc: &mut AccountView, to: &mut AccountView) -> ProgramResult {
    require!(acc.address() != to.address(), E::BadAccount);
    let l = to.lamports().checked_add(acc.lamports()).ok_or(E::Overflow)?;
    to.set_lamports(l);
    acc.close()
}

/// The aggregate public key of the signers: full committee sum minus the absentees.
#[inline(never)]
fn signer_key(c: &[u8], bits: &[u8]) -> Result<([u8; 96], u32), ProgramError> {
    let mut agg = [0u8; 96];
    agg.copy_from_slice(&c[cm::AGG..cm::AGG + 96]);
    let mut n = 512u32;
    let mut k = [0u8; 96];
    let mut t = [0u8; 96];
    for (byte, b) in bits.iter().enumerate() {
        if *b == 0xff {
            continue;
        }
        for i in 0..8 {
            if (b >> i) & 1 == 0 {
                n -= 1;
                let o = cm::KEYS + 96 * (8 * byte + i);
                k.copy_from_slice(&c[o..o + 96]);
                g1_sub(&agg, &k, &mut t)?;
                agg = t;
            }
        }
    }
    Ok((agg, n))
}

#[inline(never)]
fn check_signature(agg: &[u8; 96], root: &[u8; 32], sig: &[u8], hints: &[u8]) -> ProgramResult {
    let mut fork = [0u8; 64];
    fork[..4].copy_from_slice(&FORK_VERSION);
    fork[32..].copy_from_slice(&GENESIS_VALIDATORS_ROOT);
    let fr = sha256(&[&fork]);
    let mut domain = [0u8; 32];
    domain[0] = 7; // DOMAIN_SYNC_COMMITTEE
    domain[4..].copy_from_slice(&fr[..28]);
    let signing = h2(root, &domain);
    let mut q = [[0u8; 192]; 2];
    q[0] = h2c::hash_to_g2(&signing, DST, hints)?;
    g2_decompress(sig, &mut q[1])?;
    let g = [*agg, crate::bls_consts::NEG_G1_LE];
    require!(pairing2_is_one(&g, &q)?, E::BadSignature);
    Ok(())
}

/// Finality update. accounts: state, committee, buffer
pub fn update(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [state, comm, buf, ..] = a else { return Err(E::BadAccount.into()) };
    check(state, p, TAG_STATE, st::LEN)?;
    check(comm, p, TAG_COMMITTEE, cm::LEN)?;
    check(buf, p, TAG_BUFFER, crate::bridge::BUF_HEAD + up::LEN)?;
    let mut s = state.try_borrow_mut()?;
    let c = comm.try_borrow()?;
    let b = buf.try_borrow()?;
    let u = &b[crate::bridge::BUF_HEAD..];

    let sig_slot = rd64(u, up::SIG_SLOT);
    let att = &u[up::ATT..up::ATT + HEADER];
    let fin = &u[up::FIN..up::FIN + HEADER];
    let (att_slot, fin_slot) = (rd64(att, 0), rd64(fin, 0));
    require!(sig_slot > att_slot && att_slot >= fin_slot && fin_slot > 0, E::BadSlotOrder);
    let now = Clock::get()?.unix_timestamp as u64;
    let t = sig_slot.checked_mul(12).and_then(|x| x.checked_add(GENESIS_TIME)).ok_or(E::Overflow)?;
    require!(t <= now.saturating_add(60), E::FutureSlot);
    require!((sig_slot - 1) / 32 >= FORK_EPOCH, E::BadSlotOrder);

    // signers
    let sig_period = sig_slot / SLOTS_PER_PERIOD;
    let want = expected_root(&s, sig_period)?;
    require!(c[cm::STATUS] == 1 && rd64(&c, cm::PERIOD) == sig_period && b32(&c, cm::ROOT) == want, E::BadCommittee);
    let (agg, n) = signer_key(&c, &u[up::BITS..up::BITS + 64])?;
    require!(n * 3 >= 512 * 2, E::LowParticipation);
    check_signature(&agg, &header_root(att), &u[up::SIG..up::SIG + 96], &u[up::HINTS..up::HAS_NEXT])?;

    // attested state -> finalized header (gindex 169) -> execution payload header (gindex 25)
    require!(
        branch_root(header_root(fin), &u[up::FIN_BRANCH..up::EXEC_BRANCH], 41)[..] == att[48..80],
        E::BadBranch
    );
    let ex = &u[up::EXEC..up::BITS];
    require!(branch_root(exec_root(ex), &u[up::EXEC_BRANCH..up::EXEC], 9)[..] == fin[80..112], E::BadBranch);

    let cur = rd64(&s, st::PERIOD);
    let fin_period = fin_slot / SLOTS_PER_PERIOD;
    require!(fin_period == cur || fin_period == cur + 1, E::WrongPeriod);
    let mut useful = false;

    // committee for the period after the attested one (gindex 87). Only trusted when the
    // finalized block is in the same period, because then it is the same finalized value.
    let mut next = [0u8; 32];
    if u[up::HAS_NEXT] == 1 {
        require!(att_slot / SLOTS_PER_PERIOD == fin_period, E::WrongPeriod);
        next = b32(u, up::NEXT_ROOT);
        require!(branch_root(next, &u[up::NEXT_BRANCH..up::LEN], 23)[..] == att[48..80], E::BadBranch);
    }
    if fin_period == cur + 1 {
        // `want` for the new period was checked above or is already stored
        let n = b32(&s, st::NEXT_ROOT);
        require!(n != [0u8; 32], E::WrongPeriod);
        s[st::CUR_ROOT..st::CUR_ROOT + 32].copy_from_slice(&n);
        s[st::NEXT_ROOT..st::NEXT_ROOT + 32].copy_from_slice(&next);
        wr64(&mut s, st::PERIOD, fin_period);
        useful = true;
    } else if next != [0u8; 32] && b32(&s, st::NEXT_ROOT) == [0u8; 32] {
        s[st::NEXT_ROOT..st::NEXT_ROOT + 32].copy_from_slice(&next);
        useful = true;
    }
    if fin_slot > rd64(&s, st::FINAL_SLOT) {
        push_root(&mut s, fin_slot, ex);
        useful = true;
    }
    require!(useful, E::NotNewer);
    Ok(())
}

/// Field leaves used: state root 2, block number 6, timestamp 9, block hash 12.
fn push_root(s: &mut [u8], slot: u64, ex: &[u8]) {
    wr64(s, st::FINAL_SLOT, slot);
    let n = rd64(s, st::RING_COUNT);
    let o = st::RING + (n as usize % st::RING_LEN) * st::RING_ENTRY;
    wr64(s, o, slot);
    s[o + 8..o + 16].copy_from_slice(&ex[192..200]);
    s[o + 16..o + 48].copy_from_slice(&ex[64..96]);
    s[o + 48..o + 80].copy_from_slice(&ex[384..416]);
    s[o + 80..o + 88].copy_from_slice(&ex[288..296]);
    s[o + 88..o + 104].fill(0);
    // field 13 transactions root, field 14 withdrawals root
    let h = keccak(&[&ex[416..480]]);
    s[o + 104..o + 136].copy_from_slice(&h);
    wr64(s, st::RING_COUNT, n + 1);
}

/// current_sync_committee is gindex 86 of the beacon state (Electra and Fulu).
pub fn check_current_committee(header: &[u8], root: &[u8; 32], branch: &[u8]) -> bool {
    branch.len() == 192 && branch_root(*root, branch, 22)[..] == header[48..80]
}
