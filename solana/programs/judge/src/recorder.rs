//! Records the validator set that will sign Solana's certificates in the NEXT epoch.
//!
//! During epoch E the syscall `sol_get_epoch_stake` reads the runtime's frozen stakes for epoch
//! E+1, the same table validators use to check certificates in E+1. Nobody supplies a stake
//! number by hand. Anyone can record; the most complete recording wins.
use crate::{bridge::*, require, state::*, sys::*};
use pinocchio::{
    account::AccountView,
    address::Address,
    sysvars::{clock::Clock, Sysvar},
    ProgramResult,
};

const VOTE: Address = Address::from_str_const("Vote111111111111111111111111111111111111111");

fn epoch_stake(vote: Option<&Address>) -> u64 {
    #[cfg(target_os = "solana")]
    unsafe {
        return solana_define_syscall::definitions::sol_get_epoch_stake(match vote {
            Some(v) => v.as_ref().as_ptr(),
            None => core::ptr::null(),
        });
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = vote;
        unimplemented!("on-chain only")
    }
}

/// accounts: recorder PDA ["rec", writer], writer (signer), system program
pub fn begin(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [rec, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    if rec.data_len() == 0 {
        create_pda(p, writer, rec, &[b"rec", writer.address().as_ref()], rec::LEN)?;
    } else {
        check(rec, p, TAG_RECORDER, rec::LEN)?;
        require!(rec.try_borrow()?[rec::WRITER..rec::WRITER + 32] == *writer.address().as_ref(), E::NotSigner);
    }
    let epoch = Clock::get()?.epoch;
    let mut r = rec.try_borrow_mut()?;
    r.fill(0);
    r[0] = TAG_RECORDER;
    r[rec::WRITER..rec::WRITER + 32].copy_from_slice(writer.address().as_ref());
    wr64(&mut r, rec::EPOCH, epoch);
    Ok(())
}

/// Vote state V4 layout: u32 version = 3, four 32 byte keys, two u16, u64, Option<[u8; 48]>.
const BLS_OPT: usize = 4 + 4 * 32 + 4 + 8;

fn node(l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    keccak(&[&[1], l, r])
}

/// accounts: recorder, writer (signer), vote accounts in ascending address order
pub fn append(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [rec, writer, votes @ ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    check(rec, p, TAG_RECORDER, rec::LEN)?;
    let mut r = rec.try_borrow_mut()?;
    require!(r[rec::WRITER..rec::WRITER + 32] == *writer.address().as_ref(), E::NotSigner);
    require!(rd64(&r, rec::EPOCH) == Clock::get()?.epoch, E::WrongEpoch);
    let mut count = rd64(&r, rec::COUNT) as usize;
    let mut stake = rd64(&r, rec::STAKE);
    let mut agg = [0u8; 96];
    agg.copy_from_slice(&r[rec::AGG..rec::AGG + 96]);
    let mut last = b32(&r, rec::LAST_VOTE);
    let mut k = [0u8; 96];
    let mut t = [0u8; 96];
    for v in votes.iter() {
        let id = *v.address().as_array();
        require!(count + 1 < 1 << rec::DEPTH, E::Overflow);
        require!(count == 0 || id > last, E::NotSorted);
        require!(v.owned_by(&VOTE), E::BadVoteAccount);
        let s = epoch_stake(Some(v.address()));
        {
            let d = v.try_borrow()?;
            require!(
                s > 0 && d.len() > BLS_OPT + 49 && d[..4] == [3, 0, 0, 0] && d[BLS_OPT] == 1,
                E::BadVoteAccount
            );
            g1_decompress(&d[BLS_OPT + 1..BLS_OPT + 49], &mut k)?;
        }
        if count == 0 {
            agg = k;
        } else {
            g1_add(&agg, &k, &mut t)?;
            agg = t;
        }
        let mut be = [0u8; 96];
        to_be(&k, &mut be);
        let mut h = keccak(&[&[0], &be, &s.to_be_bytes()]);
        let mut i = count;
        let mut lvl = 0;
        while i & 1 == 1 {
            h = node(&b32(&r, rec::FRONTIER + 32 * lvl), &h);
            i >>= 1;
            lvl += 1;
        }
        let o = rec::FRONTIER + 32 * lvl;
        r[o..o + 32].copy_from_slice(&h);
        event(&[b"val", &(count as u16).to_le_bytes(), &id, &s.to_le_bytes(), &be]);
        count += 1;
        stake = stake.checked_add(s).ok_or(E::Overflow)?;
        last = id;
    }
    wr64(&mut r, rec::COUNT, count as u64);
    wr64(&mut r, rec::STAKE, stake);
    r[rec::AGG..rec::AGG + 96].copy_from_slice(&agg);
    r[rec::LAST_VOTE..rec::LAST_VOTE + 32].copy_from_slice(&last);
    Ok(())
}
fn to_be(le: &[u8; 96], be: &mut [u8; 96]) {
    for i in 0..48 {
        be[i] = le[47 - i];
        be[48 + i] = le[95 - i];
    }
}

/// Publishes the recording in the outbox. accounts: recorder, outbox
pub fn finish(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [rec, outbox, ..] = a else { return Err(E::BadAccount.into()) };
    check(rec, p, TAG_RECORDER, rec::LEN)?;
    check_outbox(outbox, p)?;
    let r = rec.try_borrow()?;
    let mut o = outbox.try_borrow_mut()?;
    let clock = Clock::get()?;
    let epoch = rd64(&r, rec::EPOCH);
    require!(epoch == clock.epoch, E::WrongEpoch);
    let (count, stake) = (rd64(&r, rec::COUNT), rd64(&r, rec::STAKE));
    let total = epoch_stake(None);
    require!(count > 0 && stake <= total && stake as u128 * 3 >= total as u128 * 2, E::LowParticipation);
    let target = epoch + 1;
    require!(rd64(&o, ob::SET_EPOCH) < target || stake > rd64(&o, ob::SET_RECORDED), E::NotBetter);

    // root of the 2048 leaf tree, padded with zero leaves
    let mut z = [0u8; 32];
    let mut h = [0u8; 32];
    let mut started = false;
    for lvl in 0..rec::DEPTH {
        if (count >> lvl) & 1 == 1 {
            let f = b32(&r, rec::FRONTIER + 32 * lvl);
            h = if started { node(&f, &h) } else { node(&f, &z) };
            started = true;
        } else if started {
            h = node(&h, &z);
        }
        z = node(&z, &z);
    }
    wr64(&mut o, ob::SET_EPOCH, target);
    wr64(&mut o, ob::SET_COUNT, count);
    wr64(&mut o, ob::SET_TOTAL, total);
    wr64(&mut o, ob::SET_RECORDED, stake);
    o[ob::SET_ROOT..ob::SET_ROOT + 32].copy_from_slice(&h);
    let mut agg = [0u8; 96];
    agg.copy_from_slice(&r[rec::AGG..rec::AGG + 96]);
    let mut be = [0u8; 96];
    to_be(&agg, &mut be);
    o[ob::SET_AGG..ob::SET_AGG + 96].copy_from_slice(&be);
    wr64(&mut o, ob::LAST_SLOT, clock.slot);
    event(&[b"set", &target.to_le_bytes(), &count.to_le_bytes(), &total.to_le_bytes(), &stake.to_le_bytes()]);
    Ok(())
}
