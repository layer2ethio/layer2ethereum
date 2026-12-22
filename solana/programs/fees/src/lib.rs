//! Owns every fee right of the L2E token: the Raydium LaunchLab platform, the creator fee and the fee key of
//! the locked liquidity. All of them belong to one address of this program that has no private key.
//! Anyone can claim and split. The split is fixed: settlers are paid their share of the SOL up to a limit and all
//! of the L2E. The rest stays here, booked for the project, until the project's own key pulls it.
//! No instruction moves the fee key, the liquidity or the platform.
use pinocchio::{
    account::AccountView,
    address::Address,
    cpi::{invoke_signed, invoke_signed_with_bounds, Seed, Signer},
    entrypoint,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    sysvars::{rent::Rent, Sysvar},
    ProgramResult,
};

const SYSTEM: Address = Address::new_from_array([0; 32]);
const LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
const LAUNCHLAB: Address = Address::from_str_const("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
const CPMM: Address = Address::from_str_const("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const LOCK: Address = Address::from_str_const("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE");
const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL: Address = Address::from_str_const("So11111111111111111111111111111111111111112");

const CREATE_PLATFORM: [u8; 8] = [0xb0, 0x5a, 0xc4, 0xaf, 0xfd, 0x71, 0xdc, 0x14];
/// Every call the program will ever sign on Raydium: program, instruction, then (recipient, mint) positions.
/// The recipient must be this program's own token account for that mint.
#[rustfmt::skip]
const CLAIMS: [(&Address, [u8; 8], &[(usize, usize)]); 3] = [
    (&LAUNCHLAB, [0x75, 0xf1, 0xc6, 0xa8, 0xf8, 0xda, 0x50, 0x1d], &[(4, 5)]),          // claim_platform_fee_from_vault
    (&CPMM,      [0x14, 0x16, 0x56, 0x7b, 0xc6, 0x1c, 0xdb, 0x84], &[(8, 6), (9, 7)]),  // collect_creator_fee
    (&LOCK,      [0x08, 0x1e, 0x33, 0xc7, 0xd1, 0xb8, 0xf7, 0x85], &[(8, 12), (9, 13)]), // collect_cp_fees
];

/// Kept in the program's address to pay rent for its token accounts. Never split, never pulled.
pub const RESERVE: u64 = 20_000_000;
pub const MIN_SPLIT: u64 = 10_000_000;
/// The most a claim may take from the program's address, for the rent of token accounts.
const MAX_RENT: u64 = 5_000_000;

// config: tag 1 | project 32 | settlers 32 | share u16 (of 10000) | limit u64 | settlers got u64 | project earned u64 | project pulled u64
const PROJECT: usize = 1;
const SETTLERS: usize = 33;
const SHARE: usize = 65;
const LIMIT: usize = 67;
const SETTLERS_GOT: usize = 75;
const EARNED: usize = 83;
const PULLED: usize = 91;
const LEN: usize = 99;

#[repr(u32)]
enum E { BadInstruction = 1, NotSigner, BadAccount, AlreadyInitialised, NotUpgradeAuthority, BadLength, NotAllowed, BadRecipient, TooMuch }
impl From<E> for ProgramError { fn from(e: E) -> Self { ProgramError::Custom(e as u32) } }
macro_rules! require { ($c:expr, $e:expr) => { if !$c { return Err($e.into()); } }; }

entrypoint!(process);
pub fn process(p: &Address, a: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (ix, d) = data.split_first().ok_or(E::BadInstruction)?;
    match ix {
        0 => init(p, a, d),
        1 => claim(p, a, d),
        2 => split(p, a),
        3 => split_token(p, a),
        4 => pull(p, a, d),
        _ => Err(E::BadInstruction.into()),
    }
}

fn u64_at(d: &[u8], o: usize) -> u64 { let mut b = [0u8; 8]; b.copy_from_slice(&d[o..o + 8]); u64::from_le_bytes(b) }

/// Checks the config and the program's own address. Returns the bump of the latter.
fn check(p: &Address, config: &AccountView, owner: &AccountView) -> Result<u8, ProgramError> {
    require!(config.owned_by(p) && config.data_len() == LEN && config.try_borrow()?[0] == 1, E::BadAccount);
    let (k, bump) = Address::find_program_address(&[b"owner"], p);
    require!(owner.address() == &k, E::BadAccount);
    Ok(bump)
}
fn token_account(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA).0
}
fn transfer(from: &AccountView, to: &AccountView, lamports: u64, seeds: &[Signer]) -> ProgramResult {
    let mut d = [0u8; 12];
    d[0] = 2;
    d[4..].copy_from_slice(&lamports.to_le_bytes());
    let m = [InstructionAccount::new(from.address(), true, true), InstructionAccount::new(to.address(), true, false)];
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &d }, &[from, to], seeds)
}

/// Once, by the key that deployed the program. Makes the config and creates the Raydium platform in the name of
/// the program's own address, as admin, fee wallet and holder of the fee key. There is no call to change a platform.
/// accounts: payer, config, owner, program data, system, launchlab, platform config, pool config
/// data: project 32 | settlers 32 | share u16 | limit u64 | the platform instruction
#[inline(never)]
fn init(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [payer, config, owner, pdata, system, launchlab, platform, pool_config, ..] = a else { return Err(E::BadAccount.into()) };
    require!(payer.is_signer(), E::NotSigner);
    require!(d.len() > 82 && d[74..82] == CREATE_PLATFORM, E::BadLength);
    let share = u16::from_le_bytes([d[64], d[65]]);
    require!(share <= 10_000, E::BadLength);
    let (k, _) = Address::find_program_address(&[p.as_ref()], &LOADER);
    require!(pdata.address() == &k && pdata.owned_by(&LOADER), E::BadAccount);
    {
        // tag u32 = 3, slot u64, authority as an option
        let x = pdata.try_borrow()?;
        require!(x.len() >= 45 && x[0] == 3 && x[12] == 1 && x[13..45] == *payer.address().as_ref(), E::NotUpgradeAuthority);
    }
    let (k, cb) = Address::find_program_address(&[b"config"], p);
    require!(config.address() == &k, E::BadAccount);
    require!(config.owned_by(&SYSTEM) && config.data_len() == 0, E::AlreadyInitialised);
    let (k, ob) = Address::find_program_address(&[b"owner"], p);
    require!(owner.address() == &k && system.address() == &SYSTEM && launchlab.address() == &LAUNCHLAB, E::BadAccount);

    // the config account. Works even if someone sent it lamports beforehand
    let need = Rent::get()?.try_minimum_balance(LEN)?.saturating_sub(config.lamports());
    if need > 0 { transfer(payer, config, need, &[])?; }
    let cb = [cb];
    let s = [Seed::from(b"config".as_ref()), Seed::from(&cb)];
    let sg = [Signer::from(&s)];
    let m = [InstructionAccount::new(config.address(), true, true)];
    let mut x = [0u8; 12];
    x[0] = 8; // allocate
    x[4..].copy_from_slice(&(LEN as u64).to_le_bytes());
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &x }, &[&*config], &sg)?;
    let mut x = [0u8; 36];
    x[0] = 1; // assign
    x[4..].copy_from_slice(p.as_ref());
    invoke_signed(&InstructionView { program_id: &SYSTEM, accounts: &m, data: &x }, &[&*config], &sg)?;
    {
        let mut c = config.try_borrow_mut()?;
        c[0] = 1;
        c[PROJECT..SETTLERS_GOT].copy_from_slice(&d[..74]);
    }

    // the platform. The program's address pays its rent, so it gets that and the reserve first
    transfer(payer, owner, RESERVE * 2, &[])?;
    let o = owner.address();
    let m = [
        InstructionAccount::new(o, true, true),                    // admin
        InstructionAccount::new(o, false, false),                  // fee wallet
        InstructionAccount::new(o, false, false),                  // holder of the fee key
        InstructionAccount::new(platform.address(), true, false),
        InstructionAccount::new(pool_config.address(), false, false),
        InstructionAccount::new(&SYSTEM, false, false),
        InstructionAccount::new(o, false, false),                  // transfer fee authority, unused
        InstructionAccount::new(o, false, false),                  // vesting wallet, unused
    ];
    let ob = [ob];
    let s = [Seed::from(b"owner".as_ref()), Seed::from(&ob)];
    let (owner, platform, pool_config, system) = (&*owner, &*platform, &*pool_config, &*system);
    invoke_signed(
        &InstructionView { program_id: &LAUNCHLAB, accounts: &m, data: &d[74..] },
        &[owner, owner, owner, platform, pool_config, system, owner, owner],
        &[Signer::from(&s)],
    )
}

/// Anyone. Signs one of the claims listed above, and only when the money lands in this program's own accounts.
/// accounts: config, owner, raydium program, then the accounts of that instruction. data: that instruction
#[inline(never)]
fn claim(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [config, owner, program, rest @ ..] = a else { return Err(E::BadAccount.into()) };
    let bump = [check(p, config, owner)?];
    require!(d.len() >= 8 && !rest.is_empty() && rest.len() <= 24, E::BadLength);
    let (_, _, pays) = CLAIMS.iter().find(|c| c.0 == program.address() && c.1 == d[..8]).ok_or(E::NotAllowed)?;
    for (to, mint) in pays.iter() {
        require!(rest.len() > *to && rest.len() > *mint, E::BadLength);
        require!(rest[*to].address() == &token_account(owner.address(), rest[*mint].address()), E::BadRecipient);
    }
    let n = rest.len();
    let m: [InstructionAccount; 24] = core::array::from_fn(|i| {
        let x = &rest[if i < n { i } else { 0 }];
        InstructionAccount::new(x.address(), x.is_writable(), x.address() == owner.address())
    });
    let booked = { let c = config.try_borrow()?; u64_at(&c, EARNED) - u64_at(&c, PULLED) };
    let before = owner.lamports();
    let s = [Seed::from(b"owner".as_ref()), Seed::from(&bump)];
    invoke_signed_with_bounds::<24, _>(
        &InstructionView { program_id: program.address(), accounts: &m[..n], data: d },
        &*rest,
        &[Signer::from(&s)],
    )?;
    // Raydium's programs can change. Whatever they do, a claim may cost this address a little rent, never booked SOL.
    let after = owner.lamports();
    require!(owner.owned_by(&SYSTEM) && owner.data_len() == 0, E::TooMuch);
    require!(after >= before || (after + MAX_RENT >= before && after >= booked + 1_000_000), E::TooMuch);
    Ok(())
}

/// Anyone. Turns the wrapped SOL into SOL, pays the settlers and books the rest for the project. What was booked
/// before is not touched.
/// accounts: config, owner, settlers, wrapped SOL account of the owner, token program, system program
#[inline(never)]
fn split(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [config, owner, settlers, wsol, token, system, ..] = a else { return Err(E::BadAccount.into()) };
    let bump = [check(p, config, owner)?];
    require!(token.address() == &TOKEN && system.address() == &SYSTEM, E::BadAccount);
    require!(wsol.address() == &token_account(owner.address(), &WSOL), E::BadAccount);
    let (share, limit, got, earned, pulled) = {
        let c = config.try_borrow()?;
        require!(c[SETTLERS..SHARE] == *settlers.address().as_ref(), E::BadRecipient);
        (u16::from_le_bytes([c[SHARE], c[SHARE + 1]]) as u128, u64_at(&c, LIMIT), u64_at(&c, SETTLERS_GOT), u64_at(&c, EARNED), u64_at(&c, PULLED))
    };
    let s = [Seed::from(b"owner".as_ref()), Seed::from(&bump)];
    if wsol.owned_by(&TOKEN) {
        let m = [
            InstructionAccount::new(wsol.address(), true, false),
            InstructionAccount::new(owner.address(), true, false),
            InstructionAccount::new(owner.address(), false, true),
        ];
        let (w, o) = (&*wsol, &*owner);
        invoke_signed(&InstructionView { program_id: &TOKEN, accounts: &m, data: &[9] }, &[w, o, o], &[Signer::from(&s)])?;
    }
    let fresh = owner.lamports().saturating_sub(RESERVE).saturating_sub(earned - pulled);
    if fresh < MIN_SPLIT { return Ok(()); }
    let mut pay = ((fresh as u128 * share / 10_000) as u64).min(limit.saturating_sub(got));
    if settlers.lamports() == 0 && pay < 1_000_000 { pay = 0; } // too little to open an empty account with
    if pay > 0 { transfer(owner, settlers, pay, &[Signer::from(&s)])?; }
    let mut c = config.try_borrow_mut()?;
    c[SETTLERS_GOT..EARNED].copy_from_slice(&(got + pay).to_le_bytes());
    c[EARNED..PULLED].copy_from_slice(&(earned + fresh - pay).to_le_bytes());
    Ok(())
}

/// The project takes out SOL that is booked for it, to its own address. It touches nothing but the config and the
/// program's address, so it works whatever happens to the token, to Raydium or to the split.
/// accounts: project (signer), config, owner, system program. data: lamports u64, all ones for everything
#[inline(never)]
fn pull(p: &Address, a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [project, config, owner, system, ..] = a else { return Err(E::BadAccount.into()) };
    require!(d.len() == 8 && system.address() == &SYSTEM, E::BadLength);
    let bump = [check(p, config, owner)?];
    let (booked, pulled) = {
        let c = config.try_borrow()?;
        require!(project.is_signer() && c[PROJECT..SETTLERS] == *project.address().as_ref(), E::NotSigner);
        (u64_at(&c, EARNED) - u64_at(&c, PULLED), u64_at(&c, PULLED))
    };
    let want = u64_at(d, 0);
    let amount = if want == u64::MAX { booked } else { want };
    require!(amount > 0 && amount <= booked, E::TooMuch);
    let s = [Seed::from(b"owner".as_ref()), Seed::from(&bump)];
    transfer(owner, project, amount, &[Signer::from(&s)])?;
    config.try_borrow_mut()?[PULLED..LEN].copy_from_slice(&(pulled + amount).to_le_bytes());
    Ok(())
}

/// Anyone. Sends the coin's own side of the pool fees to the settlers, all of it.
/// A mint without decimals is refused, so the fee key can never leave.
/// accounts: config, owner, mint, token account of the owner, token account of the settlers, token program
#[inline(never)]
fn split_token(p: &Address, a: &mut [AccountView]) -> ProgramResult {
    let [config, owner, mint, from, to, token, ..] = a else { return Err(E::BadAccount.into()) };
    let bump = [check(p, config, owner)?];
    require!(token.address() == &TOKEN && mint.owned_by(&TOKEN) && from.owned_by(&TOKEN) && to.owned_by(&TOKEN), E::BadAccount);
    let decimals = { let m = mint.try_borrow()?; require!(m.len() == 82, E::BadAccount); m[44] };
    require!(decimals > 0 && mint.address() != &WSOL, E::NotAllowed);
    let mut k = [0u8; 32];
    k.copy_from_slice(&config.try_borrow()?[SETTLERS..SHARE]);
    require!(from.address() == &token_account(owner.address(), mint.address()), E::BadAccount);
    require!(to.address() == &token_account(&Address::new_from_array(k), mint.address()), E::BadRecipient);
    let amount = u64_at(&from.try_borrow()?, 64);
    if amount == 0 { return Ok(()); }
    let mut d = [0u8; 10];
    d[0] = 12; // transfer checked
    d[1..9].copy_from_slice(&amount.to_le_bytes());
    d[9] = decimals;
    let m = [
        InstructionAccount::new(from.address(), true, false),
        InstructionAccount::new(mint.address(), false, false),
        InstructionAccount::new(to.address(), true, false),
        InstructionAccount::new(owner.address(), false, true),
    ];
    let s = [Seed::from(b"owner".as_ref()), Seed::from(&bump)];
    let (from, mint, to, owner) = (&*from, &*mint, &*to, &*owner);
    invoke_signed(&InstructionView { program_id: &TOKEN, accounts: &m, data: &d }, &[from, mint, to, owner], &[Signer::from(&s)])
}
