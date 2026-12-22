//! Vault, deposits, exits, proof buffers.
use crate::{lc, mpt, require, state::*, sys::*};
use pinocchio::{
    account::AccountView,
    address::Address,
    cpi::{invoke_signed, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    ProgramResult,
};

pub const BUF_HEAD: usize = 40;
pub const MIN_AMOUNT: u64 = 1_000_000; // 0.001 SOL
pub const MAX_WAIT: u64 = 30 * 86_400;
const SYSTEM: Address = Address::new_from_array([0; 32]);
const LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

pub fn event(parts: &[&[u8]]) {
    #[cfg(target_os = "solana")]
    unsafe {
        solana_define_syscall::definitions::sol_log_data(parts.as_ptr() as *const u8, parts.len() as u64);
    }
    #[cfg(not(target_os = "solana"))]
    let _ = parts;
}

fn transfer(from: &AccountView, to: &AccountView, lamports: u64, seeds: &[Signer]) -> ProgramResult {
    let mut d = [0u8; 12];
    d[0] = 2;
    d[4..].copy_from_slice(&lamports.to_le_bytes());
    let m = [InstructionAccount::new(from.address(), true, true), InstructionAccount::new(to.address(), true, false)];
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &d }, &[from, to], seeds)
}

/// Creates a PDA owned by this program. Works even if someone sent lamports to it beforehand.
pub fn create_pda(p: &Address, payer: &AccountView, acc: &AccountView, seeds: &[&[u8]], len: usize) -> ProgramResult {
    let bump = [check_pda(acc, p, seeds)?];
    require!(acc.owned_by(&SYSTEM) && acc.data_len() == 0, E::AlreadyInitialised);
    let need = Rent::get()?.try_minimum_balance(len)?.saturating_sub(acc.lamports());
    if need > 0 {
        transfer(payer, acc, need, &[])?;
    }
    let s1;
    let s2;
    let signer = if seeds.len() == 1 {
        s1 = [Seed::from(seeds[0]), Seed::from(&bump)];
        Signer::from(&s1)
    } else {
        s2 = [Seed::from(seeds[0]), Seed::from(seeds[1]), Seed::from(&bump)];
        Signer::from(&s2)
    };
    let m = [InstructionAccount::new(acc.address(), true, true)];
    let mut d = [0u8; 12];
    d[0] = 8; // allocate
    d[4..].copy_from_slice(&(len as u64).to_le_bytes());
    let sg = [signer];
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &d }, &[acc], &sg)?;
    let mut d = [0u8; 36];
    d[0] = 1; // assign
    d[4..].copy_from_slice(p.as_ref());
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &d }, &[acc], &sg)
}

/// accounts: payer (upgrade authority), state, outbox, vault, program data, system program
/// data: bridge 20 | cap u64 | cap authority 32 | exit wait u64 | beacon header 112 | committee root 32 | branch 192
/// The beacon block root is the one trusted input. Everything after it is checked.
pub fn init(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [payer, state, outbox, vault, pdata, ..] = a else { return Err(E::BadAccount.into()) };
    require!(payer.is_signer(), E::NotSigner);
    require!(d.len() == 20 + 8 + 32 + 8 + lc::HEADER + 32 + 192, E::BadLength);
    let (k, _) = Address::find_program_address(&[p.as_ref()], &LOADER);
    require!(pdata.address() == &k && pdata.owned_by(&LOADER), E::BadAccount);
    {
        let x = pdata.try_borrow()?;
        // u32 enum = 3 | slot u64 | Option<authority>
        require!(
            x.len() >= 45 && x[0] == 3 && x[12] == 1 && x[13..45] == *payer.address().as_ref(),
            E::NotUpgradeAuthority
        );
    }
    let vb = check_pda(vault, p, &[b"vault"])?;
    create_pda(p, payer, state, &[b"state"], st::LEN)?;
    create_pda(p, payer, outbox, &[b"outbox"], ob::LEN)?;
    let min = Rent::get()?.try_minimum_balance(0)?.saturating_sub(vault.lamports());
    if min > 0 {
        transfer(payer, vault, min, &[])?;
    }
    let h = &d[68..68 + lc::HEADER];
    let croot = b32(d, 180);
    require!(lc::check_current_committee(h, &croot, &d[212..]), E::BadBranch);
    let mut s = state.try_borrow_mut()?;
    s[st::TAG] = TAG_STATE;
    s[st::VAULT_BUMP] = vb;
    s[st::BRIDGE..st::BRIDGE + 20].copy_from_slice(&d[..20]);
    s[st::CAP..st::CAP + 8].copy_from_slice(&d[20..28]);
    s[st::CAP_AUTHORITY..st::CAP_AUTHORITY + 32].copy_from_slice(&d[28..60]);
    let wait = rd64(d, 60);
    require!(wait <= MAX_WAIT, E::Overflow);
    wr64(&mut s, st::EXIT_WAIT, wait);
    let slot = rd64(h, 0);
    wr64(&mut s, st::FINAL_SLOT, slot);
    wr64(&mut s, st::BOOT_SLOT, slot);
    s[st::BOOT_ROOT..st::BOOT_ROOT + 32].copy_from_slice(&lc::header_root(h));
    wr64(&mut s, st::PERIOD, slot / lc::SLOTS_PER_PERIOD);
    s[st::CUR_ROOT..st::CUR_ROOT + 32].copy_from_slice(&croot);
    let mut o = outbox.try_borrow_mut()?;
    o[..8].copy_from_slice(ob::MAGIC);
    let r = empty_root();
    o[ob::DEPOSIT_ROOT..ob::DEPOSIT_ROOT + 32].copy_from_slice(&r);
    wr64(&mut o, ob::LAST_SLOT, Clock::get()?.slot);
    Ok(())
}

fn node(l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    keccak(&[&[1], l, r])
}
fn empty_root() -> [u8; 32] {
    let mut z = [0u8; 32];
    for _ in 0..32 {
        z = node(&z, &z);
    }
    z
}

/// accounts: depositor (signer), state, outbox, vault, system program
/// data: amount u64 | ethereum recipient 20
pub fn deposit(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [from, state, outbox, vault, ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 28, E::BadLength);
    require!(from.is_signer(), E::NotSigner);
    check(state, p, TAG_STATE, st::LEN)?;
    check_outbox(outbox, p)?;
    let amount = rd64(d, 0);
    require!(amount >= MIN_AMOUNT, E::AmountTooSmall);
    require!(d[8..28] != [0u8; 20], E::BadRecipient);
    let bump;
    {
        let mut s = state.try_borrow_mut()?;
        require!(s[st::PAUSED] == 0, E::Paused);
        bump = s[st::VAULT_BUMP];
        let index = rd64(&s, st::DEPOSIT_COUNT);
        require!(index < u32::MAX as u64, E::Overflow);
        let total = rd64(&s, st::DEPOSITED).checked_add(amount).ok_or(E::Overflow)?;
        require!(total - rd64(&s, st::RELEASED) <= rd64(&s, st::CAP), E::CapExceeded);

        let mut h = keccak(&[&[0], &index.to_be_bytes(), &amount.to_be_bytes(), &d[8..28]]);
        let leaf = h;
        let mut z = [0u8; 32];
        let mut stored = false;
        for lvl in 0..32 {
            let o = st::FRONTIER + 32 * lvl;
            if (index >> lvl) & 1 == 1 {
                h = node(&b32(&s, o), &h);
            } else {
                if !stored {
                    s[o..o + 32].copy_from_slice(&h);
                    stored = true;
                }
                h = node(&h, &z);
            }
            z = node(&z, &z);
        }
        wr64(&mut s, st::DEPOSIT_COUNT, index + 1);
        wr64(&mut s, st::DEPOSITED, total);
        let mut o = outbox.try_borrow_mut()?;
        wr64(&mut o, ob::DEPOSIT_COUNT, index + 1);
        wr64(&mut o, ob::DEPOSITED, total);
        o[ob::DEPOSIT_ROOT..ob::DEPOSIT_ROOT + 32].copy_from_slice(&h);
        wr64(&mut o, ob::LAST_SLOT, Clock::get()?.slot);
        event(&[b"deposit", &index.to_le_bytes(), &amount.to_le_bytes(), &d[8..28], from.address().as_ref(), &leaf]);
    }
    check_vault(vault, p, bump)?;
    transfer(from, vault, amount, &[])
}
pub fn check_outbox(a: &AccountView, p: &Address) -> ProgramResult {
    require!(a.owned_by(p) && a.data_len() == ob::LEN && a.try_borrow()?[..8] == *ob::MAGIC, E::BadAccount);
    Ok(())
}
fn check_vault(v: &AccountView, p: &Address, bump: u8) -> ProgramResult {
    let k = Address::create_program_address(&[b"vault", &[bump]], p).map_err(|_| E::BadAccount)?;
    require!(v.address() == &k, E::BadAccount);
    Ok(())
}

/// Rewrites the outbox's slot stamp so that the account changes in this block and can be proven
/// from it. Permissionless. accounts: outbox
pub fn touch(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [outbox, ..] = a else { return Err(E::BadAccount.into()) };
    check_outbox(outbox, p)?;
    let slot = Clock::get()?.slot;
    wr64(&mut outbox.try_borrow_mut()?, ob::LAST_SLOT, slot);
    Ok(())
}

/// Adds SOL to the vault without a deposit record, the only way to cure an insolvency pause.
/// accounts: donor (signer), state, vault, system program. data: amount u64
pub fn donate(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [from, state, vault, ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 8, E::BadLength);
    require!(from.is_signer(), E::NotSigner);
    check(state, p, TAG_STATE, st::LEN)?;
    let bump = state.try_borrow()?[st::VAULT_BUMP];
    check_vault(vault, p, bump)?;
    require!(from.address() != vault.address(), E::BadAccount);
    transfer(from, vault, rd64(d, 0), &[])?;
    let mut s = state.try_borrow_mut()?;
    let t = rd64(&s, st::DEPOSITED).checked_add(rd64(d, 0)).ok_or(E::Overflow)?;
    wr64(&mut s, st::DEPOSITED, t);
    Ok(())
}

/// Reads the cumulative minted total under a finalized state root and updates the pause flag.
/// Total minted ever <= total deposited ever implies outstanding wrapped supply <= SOL still
/// locked, because burns and releases are one to one.
/// Returns (solvent, storage root, remaining proof bytes).
fn solvency<'a>(s: &mut [u8], ring: u16, proofs: &'a [u8]) -> Result<(bool, [u8; 32], &'a [u8]), ProgramError> {
    let n = rd64(s, st::RING_COUNT);
    require!((ring as u64) < n.min(st::RING_LEN as u64), E::UnknownRoot);
    let o = st::RING + ring as usize * st::RING_ENTRY;
    let block = rd64(s, o + 8);
    let root = b32(s, o + 16);
    let (mut acc, rest) = mpt::Nodes::split(proofs)?;
    let storage = mpt::storage_root(mpt::verify(&root, &s[st::BRIDGE..st::BRIDGE + 20], &mut acc)?)?;
    let (mut mn, rest) = mpt::Nodes::split(rest)?;
    // slot 0 of the contract: total minted ever, in lamports
    let w = mpt::word(mpt::verify(&storage, &[0u8; 32], &mut mn)?)?;
    require!(w[..24] == [0u8; 24], E::ValueMismatch);
    let mut m = [0u8; 8];
    m.copy_from_slice(&w[24..]);
    let minted = u64::from_be_bytes(m);
    if minted > rd64(s, st::MINTED_SEEN) {
        wr64(s, st::MINTED_SEEN, minted);
        wr64(s, st::MINTED_BLOCK, block);
    }
    let ok = rd64(s, st::MINTED_SEEN) <= rd64(s, st::DEPOSITED);
    s[st::PAUSED] = !ok as u8;
    Ok((ok, storage, rest))
}

/// Permissionless solvency check. Pauses or unpauses, moves nothing.
/// accounts: state, buffer. data: ring index u16
pub fn check_solvency(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, buf, ..] = a else { return Err(E::BadAccount.into()) };
    check(state, p, TAG_STATE, st::LEN)?;
    check(buf, p, TAG_BUFFER, BUF_HEAD)?;
    require!(d.len() == 2, E::BadLength);
    let b = buf.try_borrow()?;
    let mut s = state.try_borrow_mut()?;
    let (ok, _, _) = solvency(&mut s, u16::from_le_bytes([d[0], d[1]]), &b[BUF_HEAD..])?;
    event(&[
        b"solvency",
        &[ok as u8],
        &s[st::MINTED_SEEN..st::MINTED_SEEN + 8],
        &s[st::DEPOSITED..st::DEPOSITED + 8],
    ]);
    Ok(())
}

/// Checks a burn against a finalized state root. None = the solvency check failed and the bridge
/// is now paused. Some(strong) = the burn is real; strong when that root also has an accepted
/// execution proof and its block data was posted to Solana.
fn check_burn(s: &mut [u8], b: &[u8], d: &[u8], to: &Address) -> Result<Option<bool>, ProgramError> {
    let (ring, id, amount) = (u16::from_le_bytes([d[0], d[1]]), rd64(d, 2), rd64(d, 10));
    let (ok, storage, rest) = solvency(s, ring, &b[BUF_HEAD..])?;
    if !ok {
        event(&[b"paused", &s[st::MINTED_SEEN..st::MINTED_SEEN + 8], &s[st::DEPOSITED..st::DEPOSITED + 8]]);
        return Ok(None);
    }
    let mut idw = [0u8; 32];
    idw[24..].copy_from_slice(&id.to_be_bytes());
    let mut amw = [0u8; 32];
    amw[24..].copy_from_slice(&amount.to_be_bytes());
    let mut one = [0u8; 32];
    one[31] = 1;
    // exits mapping lives in slot 1: value = keccak(id, recipient, amount)
    let slot = keccak(&[&idw, &one]);
    let (mut ep, _) = mpt::Nodes::split(rest)?;
    let got = mpt::word(mpt::verify(&storage, &slot, &mut ep)?)?;
    require!(got == keccak(&[&idw, to.as_ref(), &amw]), E::ValueMismatch);
    let e = st::RING + ring as usize * st::RING_ENTRY;
    Ok(Some(rd64(s, e + 88) == 1 && rd64(s, e + 96) == 1))
}

/// Starts the waiting period for an exit whose root has no execution proof or no block data.
/// Permissionless. Needed only when nobody proves blocks, so that a missing prover can delay an
/// exit but never block it.
/// accounts: state, recipient, wait PDA ["wait", id], buffer, payer (signer), system program
/// data and buffer: as for `exit`
pub fn request_exit(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, to, wait, buf, payer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 18, E::BadLength);
    require!(payer.is_signer(), E::NotSigner);
    check(state, p, TAG_STATE, st::LEN)?;
    check(buf, p, TAG_BUFFER, BUF_HEAD)?;
    if check_burn(&mut state.try_borrow_mut()?, &buf.try_borrow()?, d, to.address())?.is_none() {
        return Ok(());
    }
    // creation fails when it exists already, so a clock that is running cannot be restarted
    create_pda(p, payer, wait, &[b"wait", &d[2..10]], WAIT_LEN)?;
    let now = Clock::get()?.unix_timestamp as u64;
    let mut w = wait.try_borrow_mut()?;
    w[0] = TAG_WAIT;
    wr64(&mut w, 8, now);
    w[16..24].copy_from_slice(&d[2..10]);
    event(&[b"wait", &d[2..10], &now.to_le_bytes()]);
    Ok(())
}

/// Releases SOL for a burn recorded on Ethereum. Anyone can call it; the money can only go to
/// the recipient fixed by the burn. The root must have an accepted execution proof AND posted
/// block data, or the exit must have waited the full period after `request_exit`.
/// accounts: state, vault, recipient, nullifier page, buffer, payer (signer), system program,
///           [wait PDA, for exits that waited; its rent goes to the payer]
/// data: ring index u16 | exit id u64 | amount u64
/// buffer: account proof, minted total proof, exit slot proof
pub fn exit(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, vault, to, null, buf, payer, _system, more @ ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 18, E::BadLength);
    require!(payer.is_signer(), E::NotSigner);
    check(state, p, TAG_STATE, st::LEN)?;
    check(buf, p, TAG_BUFFER, BUF_HEAD)?;
    let (id, amount) = (rd64(d, 2), rd64(d, 10));
    let bump;
    let strong;
    let wait;
    {
        let b = buf.try_borrow()?;
        let mut s = state.try_borrow_mut()?;
        // A failed solvency check succeeds as a transaction on purpose: the pause must be stored.
        let Some(x) = check_burn(&mut s, &b, d, to.address())? else { return Ok(()) };
        strong = x;
        wait = rd64(&s, st::EXIT_WAIT);
        let rel = rd64(&s, st::RELEASED).checked_add(amount).ok_or(E::Overflow)?;
        require!(rel <= rd64(&s, st::DEPOSITED), E::Insolvent);
        wr64(&mut s, st::RELEASED, rel);
        bump = s[st::VAULT_BUMP];
    }
    let waited = !strong && wait > 0;
    if waited {
        let w = more.first().ok_or(E::NotProven)?;
        check(w, p, TAG_WAIT, WAIT_LEN)?;
        {
            let x = w.try_borrow()?;
            require!(rd64(&x, 16) == id, E::BadAccount);
            let since = rd64(&x, 8);
            require!((Clock::get()?.unix_timestamp as u64) >= since.saturating_add(wait), E::TooEarly);
        }
    }
    // replay protection: one bit per exit id
    let page = (id / 8192).to_le_bytes();
    if null.data_len() == 0 {
        create_pda(p, payer, null, &[b"null", &page], NULL_LEN)?;
        let mut n = null.try_borrow_mut()?;
        n[0] = TAG_NULLIFIER;
        n[8..16].copy_from_slice(&page);
    } else {
        check(null, p, TAG_NULLIFIER, NULL_LEN)?;
        require!(null.try_borrow()?[8..16] == page, E::BadAccount);
    }
    {
        let mut n = null.try_borrow_mut()?;
        let i = (id % 8192) as usize;
        let m = 1u8 << (i % 8);
        require!(n[NULL_BITS + i / 8] & m == 0, E::Replayed);
        n[NULL_BITS + i / 8] |= m;
    }
    check_vault(vault, p, bump)?;
    require!(to.address() != vault.address(), E::BadRecipient);
    let bs = [bump];
    let seeds = [Seed::from(b"vault"), Seed::from(&bs)];
    transfer(vault, to, amount, &[Signer::from(&seeds)])?;
    if waited {
        // after the last call into the system program, balances must match during those
        lc::close_to(more.first_mut().ok_or(E::NotProven)?, payer)?;
    }
    event(&[b"exit", &id.to_le_bytes(), &amount.to_le_bytes(), to.address().as_ref()]);
    Ok(())
}

/// Changes the deposit cap or hands over / burns the cap key. This key can do nothing else.
/// accounts: state, cap authority (signer). data: cap u64 | new authority 32
pub fn set_cap(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [state, auth, ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 40, E::BadLength);
    require!(auth.is_signer(), E::NotSigner);
    check(state, p, TAG_STATE, st::LEN)?;
    let mut s = state.try_borrow_mut()?;
    require!(s[st::CAP_AUTHORITY..st::CAP_AUTHORITY + 32] == *auth.address().as_ref(), E::NotSigner);
    s[st::CAP..st::CAP + 8].copy_from_slice(&d[..8]);
    s[st::CAP_AUTHORITY..st::CAP_AUTHORITY + 32].copy_from_slice(&d[8..]);
    Ok(())
}

/// accounts: buffer (created by the caller, owned by this program), writer (signer)
/// data: offset u16 | bytes
pub fn write_buffer(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [buf, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    require!(buf.owned_by(p) && d.len() >= 2, E::BadAccount);
    let mut b = buf.try_borrow_mut()?;
    require!(b.len() > BUF_HEAD, E::BadLength);
    if b[0] == 0 {
        b[0] = TAG_BUFFER;
        b[8..40].copy_from_slice(writer.address().as_ref());
    }
    require!(b[0] == TAG_BUFFER && b[8..40] == *writer.address().as_ref(), E::BadAccount);
    let o = BUF_HEAD + u16::from_le_bytes([d[0], d[1]]) as usize;
    require!(o + d.len() - 2 <= b.len(), E::BadLength);
    b[o..o + d.len() - 2].copy_from_slice(&d[2..]);
    Ok(())
}
/// accounts: buffer, writer (signer)
pub fn close_buffer(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [buf, writer, ..] = a else { return Err(E::BadAccount.into()) };
    require!(writer.is_signer(), E::NotSigner);
    check(buf, p, TAG_BUFFER, BUF_HEAD)?;
    require!(buf.try_borrow()?[8..40] == *writer.address().as_ref(), E::BadAccount);
    lc::close_to(buf, writer)
}
