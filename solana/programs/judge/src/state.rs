//! Account layouts. All integers little endian unless noted. Offsets are part of the public
//! format: the service and the proof guest read the same bytes.
use pinocchio::{account::AccountView, address::Address, error::ProgramError};

pub const TAG_STATE: u8 = 1;
pub const TAG_COMMITTEE: u8 = 2;
pub const TAG_BUFFER: u8 = 3;
pub const TAG_RECORDER: u8 = 4;
pub const TAG_NULLIFIER: u8 = 5;

pub mod st {
    pub const TAG: usize = 0;
    pub const PAUSED: usize = 1;
    pub const VAULT_BUMP: usize = 2;
    pub const BRIDGE: usize = 8; // 20 bytes, Ethereum contract
    pub const FINAL_SLOT: usize = 32;
    pub const PERIOD: usize = 40;
    pub const CUR_ROOT: usize = 48;
    pub const NEXT_ROOT: usize = 80;
    pub const DEPOSIT_COUNT: usize = 112;
    pub const DEPOSITED: usize = 120;
    pub const RELEASED: usize = 128;
    pub const CAP: usize = 136;
    pub const MINTED_SEEN: usize = 144;
    pub const MINTED_BLOCK: usize = 152;
    pub const RING_COUNT: usize = 160;
    pub const CAP_AUTHORITY: usize = 168; // 32 bytes, zero = cap frozen for ever
    pub const BOOT_ROOT: usize = 200; // trusted starting beacon block root, kept for audit
    pub const BOOT_SLOT: usize = 232;
    pub const EXEC_BLOCK: usize = 240; // highest finalized block with a verified execution proof
    pub const EXEC_COUNT: usize = 248;
    pub const EXIT_WAIT: usize = 256; // seconds; see bridge::exit. 0 = proofs are not required
    pub const DATA_COUNT: usize = 264;
    pub const DATA_BLOCK: usize = 272; // highest block whose data was posted
    pub const FRONTIER: usize = 280; // 32 * 32 deposit tree frontier
    pub const RING: usize = FRONTIER + 1024;
    pub const RING_LEN: usize = 64;
    /// slot u64 | block number u64 | state root 32 | block hash 32 | timestamp u64
    /// | execution proven u64 | data available u64 | keccak(transactions root, withdrawals root) 32
    pub const RING_ENTRY: usize = 136;
    pub const LEN: usize = RING + RING_LEN * RING_ENTRY;
}

/// The one account Ethereum learns about. Everything Ethereum needs is in here.
pub mod ob {
    pub const MAGIC: &[u8; 8] = b"SOLOUTB1";
    pub const LAST_SLOT: usize = 8;
    pub const DEPOSIT_COUNT: usize = 16;
    pub const DEPOSITED: usize = 24;
    pub const DEPOSIT_ROOT: usize = 32;
    pub const SET_EPOCH: usize = 64;
    pub const SET_COUNT: usize = 72;
    pub const SET_TOTAL: usize = 80; // runtime total stake for the epoch
    pub const SET_RECORDED: usize = 88; // stake of the recorded validators
    pub const SET_ROOT: usize = 96;
    pub const SET_AGG: usize = 128; // x || y big endian, sum of all recorded keys
    pub const LEN: usize = 224;
}

pub mod cm {
    pub const STATUS: usize = 1;
    pub const COUNT: usize = 2;
    pub const PERIOD: usize = 8;
    pub const WRITER: usize = 16;
    pub const ROOT: usize = 48;
    pub const AGG: usize = 80;
    pub const KEYS: usize = 176;
    pub const LEN: usize = KEYS + 512 * 96;
}

pub mod rec {
    pub const WRITER: usize = 8;
    pub const EPOCH: usize = 40;
    pub const COUNT: usize = 48;
    pub const STAKE: usize = 56;
    pub const LAST_VOTE: usize = 64;
    pub const AGG: usize = 96; // LE 96
    pub const FRONTIER: usize = 192; // 11 * 32, up to 2048 validators
    pub const DEPTH: usize = 11;
    pub const LEN: usize = 192 + 11 * 32;
}

/// Waiting exit: tag | time u64 @8 | exit id u64 @16
pub const TAG_WAIT: u8 = 8;
pub const WAIT_LEN: usize = 24;

pub const NULL_BITS: usize = 16; // header bytes before the bitmap
pub const NULL_LEN: usize = NULL_BITS + 1024;

#[macro_export]
macro_rules! require {
    ($c:expr, $e:expr) => {
        if !$c {
            return Err($e.into());
        }
    };
}

#[repr(u32)]
#[derive(Clone, Copy)]
pub enum E {
    BadInstruction = 1,
    NotSigner = 2,
    BadAccount = 3,
    AlreadyInitialised = 4,
    NotUpgradeAuthority = 5,
    BadLength = 6,
    BadCommittee = 10,
    CommitteeIncomplete = 11,
    WrongPeriod = 12,
    LowParticipation = 13,
    BadSignature = 14,
    BadBranch = 15,
    NotNewer = 16,
    BadSlotOrder = 17,
    FutureSlot = 18,
    BadProof = 20,
    ValueMismatch = 21,
    UnknownRoot = 22,
    Replayed = 23,
    Paused = 24,
    Insolvent = 25,
    CapExceeded = 26,
    AmountTooSmall = 27,
    BadRecipient = 28,
    Overflow = 29,
    WrongEpoch = 30,
    NotSorted = 31,
    BadVoteAccount = 32,
    NotBetter = 33,
    NotProven = 34,
    TooEarly = 35,
    OutOfOrder = 36,
    KeyNotSet = 37,
}
impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}

pub fn rd64(d: &[u8], o: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[o..o + 8]);
    u64::from_le_bytes(b)
}
pub fn wr64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
pub fn b32(d: &[u8], o: usize) -> [u8; 32] {
    let mut b = [0u8; 32];
    b.copy_from_slice(&d[o..o + 32]);
    b
}

pub fn check(a: &AccountView, program: &Address, tag: u8, len: usize) -> Result<(), ProgramError> {
    require!(a.owned_by(program), E::BadAccount);
    let d = a.try_borrow()?;
    require!(d.len() >= len && d[0] == tag, E::BadAccount);
    Ok(())
}
pub fn check_pda(a: &AccountView, program: &Address, seeds: &[&[u8]]) -> Result<u8, ProgramError> {
    let (k, bump) = Address::find_program_address(seeds, program);
    require!(a.address() == &k, E::BadAccount);
    Ok(bump)
}
