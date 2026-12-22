// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AlpenglowCertificates as AC} from "./AlpenglowCertificates.sol";
import {IProofVerifier} from "./IProofVerifier.sol";

/// @notice Wrapped SOL on Ethereum (ERC20, 9 decimals: one unit is one lamport).
///
/// Minting needs a deposit that a finalized Solana block contains. "Finalized" is checked with
/// Solana's own validator signatures, "contains" with a zero knowledge proof about that block.
/// Nobody can mint by permission. Burning writes the exit into storage, from where the Solana
/// program reads it through Ethereum's state root.
contract WrappedSolBridge {
    // ---------------------------------------------------------------- read by the Solana program
    /// @dev slot 0: every lamport ever minted. The Solana side refuses exits if this is above
    /// every lamport ever deposited.
    uint256 public totalMinted;
    /// @dev slot 1: exit id => keccak256(abi.encode(id, solana recipient, lamports)).
    mapping(uint256 => bytes32) public exits;

    // ---------------------------------------------------------------- bridge state
    uint256 public exitCount;
    uint256 public totalBurned;
    bytes32 public depositRoot;
    uint64 public depositCount;
    uint64 public deposited;
    uint64 public lastSolanaSlot;
    mapping(uint256 => uint256) private _claimed;
    mapping(uint256 => AC.Set) private _sets;
    uint64 public latestSetEpoch;

    IProofVerifier public verifier;
    bytes32 public programKey;
    address public governor;
    IProofVerifier public nextVerifier;
    bytes32 public nextProgramKey;
    uint256 public verifierReadyAt;

    bytes32 public immutable solanaProgram;
    bytes32 public immutable outbox;
    uint16 public immutable shredVersion;
    uint64 public immutable slotsPerEpoch;
    uint256 public constant VERIFIER_DELAY = 14 days;
    uint256 public constant MIN_EXIT = 1_000_000; // 0.001 SOL

    // ---------------------------------------------------------------- ERC20
    string public name;
    string public symbol;
    uint8 public constant decimals = 9;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event SolanaBlockAccepted(uint64 indexed slot, bytes32 blockId, bytes32 depositRoot, uint64 depositCount);
    event ValidatorSetAccepted(uint64 indexed epoch, bytes32 root, uint64 total, uint64 recorded, uint32 count);
    event Minted(uint64 indexed depositIndex, address indexed to, uint64 amount);
    event ExitRequested(uint256 indexed id, address indexed from, bytes32 solanaRecipient, uint64 amount);
    event VerifierQueued(address verifier, bytes32 programKey, uint256 readyAt);
    event VerifierChanged(address verifier, bytes32 programKey);
    event GovernorChanged(address governor);

    error BadProof();
    error BadOutbox();
    error BadDeposit();
    error AlreadyClaimed();
    error Unbacked();
    error BadAmount();
    error NotGovernor();
    error NotReady();

    struct Config {
        string name;
        string symbol;
        bytes32 solanaProgram;
        bytes32 outbox;
        uint16 shredVersion;
        uint64 slotsPerEpoch;
        IProofVerifier verifier;
        bytes32 programKey;
        address governor;
        uint64 firstEpoch;
        AC.Set firstSet;
    }

    /// @dev `firstSet` is the one trusted input: Solana's validator set for `firstEpoch`. Anyone
    /// can compare it with Solana's public RPC. Every later set is proven by the previous one.
    constructor(Config memory c) {
        name = c.name;
        symbol = c.symbol;
        solanaProgram = c.solanaProgram;
        outbox = c.outbox;
        shredVersion = c.shredVersion;
        slotsPerEpoch = c.slotsPerEpoch;
        verifier = c.verifier;
        programKey = c.programKey;
        governor = c.governor;
        _storeSet(c.firstEpoch, c.firstSet);
    }

    // ---------------------------------------------------------------- Solana -> Ethereum

    /// @notice Brings a finalized Solana block's outbox account to Ethereum. Permissionless.
    /// @param slot Solana slot. @param blockId its Alpenglow block id.
    /// @param cert validator signatures finalizing (slot, blockId).
    /// @param data the outbox account's bytes. @param proof that the block's state contains them.
    function acceptBlock(
        uint64 slot,
        bytes32 blockId,
        AC.Certificate calldata cert,
        bytes calldata data,
        bytes calldata proof
    ) external {
        AC.check(_sets[slot / slotsPerEpoch], shredVersion, slot, blockId, cert);
        bytes32 digest = keccak256(abi.encodePacked(slot, blockId, solanaProgram, outbox, data));
        if (!verifier.verify(programKey, digest, proof)) revert BadProof();
        _readOutbox(slot, data);
        emit SolanaBlockAccepted(slot, blockId, depositRoot, depositCount);
    }

    /// @dev Layout: programs/judge/src/state.rs `ob`. Numbers are little endian.
    function _readOutbox(uint64 slot, bytes calldata d) private {
        if (d.length != 224 || bytes8(d[0:8]) != bytes8("SOLOUTB1")) revert BadOutbox();
        uint64 count = _u64(d, 16);
        if (count >= depositCount && slot > lastSolanaSlot) {
            depositCount = count;
            deposited = _u64(d, 24);
            depositRoot = bytes32(d[32:64]);
            lastSolanaSlot = slot;
        }
        uint64 epoch = _u64(d, 64);
        if (epoch != 0 && _u64(d, 88) > _sets[epoch].recorded) {
            _storeSet(
                epoch,
                AC.Set({
                    root: bytes32(d[96:128]),
                    total: _u64(d, 80),
                    recorded: _u64(d, 88),
                    count: uint32(_u64(d, 72)),
                    aggregate: d[128:224]
                })
            );
        }
    }

    function _storeSet(uint64 epoch, AC.Set memory s) private {
        if (s.root == 0 || s.recorded > s.total || s.count == 0 || s.count >= 1 << AC.DEPTH || s.aggregate.length != 96) {
            revert AC.BadSet();
        }
        _sets[epoch] = s;
        if (epoch > latestSetEpoch) latestSetEpoch = epoch;
        emit ValidatorSetAccepted(epoch, s.root, s.total, s.recorded, s.count);
    }

    function validatorSet(uint64 epoch) external view returns (AC.Set memory) {
        return _sets[epoch];
    }

    /// @notice Mints a proven deposit to the address fixed by the depositor. Permissionless.
    function claim(uint64 index, uint64 amount, address to, bytes32[32] calldata branch) external {
        if (index >= depositCount) revert BadDeposit();
        bytes32 h = keccak256(abi.encodePacked(uint8(0), index, amount, to));
        for (uint256 i; i < 32; i++) {
            h = (index >> i) & 1 == 1
                ? keccak256(abi.encodePacked(uint8(1), branch[i], h))
                : keccak256(abi.encodePacked(uint8(1), h, branch[i]));
        }
        if (h != depositRoot) revert BadDeposit();
        uint256 bit = 1 << (index & 255);
        if (_claimed[index >> 8] & bit != 0) revert AlreadyClaimed();
        _claimed[index >> 8] |= bit;
        totalMinted += amount;
        if (totalMinted > deposited) revert Unbacked();
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
        emit Minted(index, to, amount);
    }

    function isClaimed(uint64 index) external view returns (bool) {
        return _claimed[index >> 8] >> (index & 255) & 1 == 1;
    }

    // ---------------------------------------------------------------- Ethereum -> Solana

    /// @notice Burns wrapped SOL. The same amount of SOL can then be released on Solana to
    /// `solanaRecipient` by anyone, with a proof of this storage slot.
    function exit(uint64 amount, bytes32 solanaRecipient) external returns (uint256 id) {
        if (amount < MIN_EXIT || solanaRecipient == 0) revert BadAmount();
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        totalBurned += amount;
        id = exitCount++;
        exits[id] = keccak256(abi.encode(id, solanaRecipient, uint256(amount)));
        emit Transfer(msg.sender, address(0), amount);
        emit ExitRequested(id, msg.sender, solanaRecipient, amount);
    }

    // ---------------------------------------------------------------- verifier changes

    /// @notice The governor can only announce a new proof verifier. It takes effect after 14 days,
    /// so holders can exit first. Setting the governor to zero removes this power for ever.
    function queueVerifier(IProofVerifier v, bytes32 key) external {
        if (msg.sender != governor) revert NotGovernor();
        nextVerifier = v;
        nextProgramKey = key;
        verifierReadyAt = address(v) == address(0) ? 0 : block.timestamp + VERIFIER_DELAY;
        emit VerifierQueued(address(v), key, verifierReadyAt);
    }

    function applyVerifier() external {
        if (verifierReadyAt == 0 || block.timestamp < verifierReadyAt) revert NotReady();
        verifier = nextVerifier;
        programKey = nextProgramKey;
        verifierReadyAt = 0;
        emit VerifierChanged(address(verifier), programKey);
    }

    function setGovernor(address g) external {
        if (msg.sender != governor) revert NotGovernor();
        governor = g;
        emit GovernorChanged(g);
    }

    // ---------------------------------------------------------------- ERC20

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - value;
        _transfer(from, to, value);
        return true;
    }

    function _transfer(address from, address to, uint256 value) private {
        if (to == address(0)) revert BadAmount();
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function _u64(bytes calldata d, uint256 o) private pure returns (uint64 v) {
        v = uint64(bytes8(d[o:o + 8]));
        v = ((v & 0xFF00FF00FF00FF00) >> 8) | ((v & 0x00FF00FF00FF00FF) << 8);
        v = ((v & 0xFFFF0000FFFF0000) >> 16) | ((v & 0x0000FFFF0000FFFF) << 16);
        v = (v >> 32) | (v << 32);
    }
}
