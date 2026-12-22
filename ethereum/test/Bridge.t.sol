// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {WrappedSolBridge} from "../src/WrappedSolBridge.sol";
import {AlpenglowCertificates as AC} from "../src/AlpenglowCertificates.sol";
import {IProofVerifier} from "../src/IProofVerifier.sol";
import {ZiskProofVerifier} from "../src/ZiskProofVerifier.sol";
import {PilfflonkVerifier} from "../src/vendor/PilfflonkVerifier.sol";

interface Vm {
    function readFile(string calldata) external view returns (string memory);
    function parseJsonBytes(string calldata, string calldata) external pure returns (bytes memory);
    function parseJsonBytes32(string calldata, string calldata) external pure returns (bytes32);
    function parseJsonUint(string calldata, string calldata) external pure returns (uint256);
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function prank(address) external;
    function warp(uint256) external;
    function store(address, bytes32, bytes32) external;
    function load(address, bytes32) external view returns (bytes32);
}

contract CertHarness {
    function check(AC.Set memory s, uint16 v, uint64 slot, bytes32 id, AC.Certificate calldata c) external view {
        AC.check(s, v, slot, id, c);
    }
}

/// @dev TEST ONLY. Accepts one digest, standing in for a zero knowledge proof so the logic around
/// the proof can be tested. Never deployed: scripts deploy ZiskProofVerifier.
contract TestOnlyDigestVerifier is IProofVerifier {
    bytes32 public good;

    function set(bytes32 d) external {
        good = d;
    }

    function verify(bytes32, bytes32 digest, bytes calldata) external view returns (bool) {
        return digest == good;
    }
}

contract BridgeTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    string big = vm.readFile("../fixtures/solana/certs.json");
    string loc = vm.readFile("../fixtures/solana/local-block.json");
    CertHarness h = new CertHarness();
    TestOnlyDigestVerifier v = new TestOnlyDigestVerifier();

    event log_named_uint(string, uint256);

    function eq(uint256 a, uint256 b) internal pure {
        require(a == b, "not equal");
    }

    // ------------------------------------------------ certificates, 648 validators
    function _big(string memory key) internal view returns (AC.Set memory s, uint64 slot, bytes32 id, AC.Certificate memory c) {
        s = abi.decode(vm.parseJsonBytes(big, ".set"), (AC.Set));
        slot = uint64(vm.parseJsonUint(big, ".slot"));
        id = vm.parseJsonBytes32(big, ".blockId");
        c = abi.decode(vm.parseJsonBytes(big, string.concat(".", key)), (AC.Certificate));
    }

    function _ok(string memory key) internal {
        (AC.Set memory s, uint64 slot, bytes32 id, AC.Certificate memory c) = _big(key);
        uint256 g = gasleft();
        h.check(s, 50093, slot, id, c);
        emit log_named_uint(string.concat("gas ", key), g - gasleft());
    }

    function _bad(string memory key, bytes4 err) internal {
        (AC.Set memory s, uint64 slot, bytes32 id, AC.Certificate memory c) = _big(key);
        vm.expectRevert(err);
        h.check(s, 50093, slot, id, c);
    }

    function test_fast_all() public { _ok("fastAll"); }
    function test_fast_typical() public { _ok("fastMost"); }
    function test_fast_thin() public { _ok("fastThin"); }
    function test_slow() public { _ok("slow"); }
    function test_rotated_key_with_proof_of_possession() public { _ok("rotated"); }
    function test_reject_79_percent_fast() public { _bad("fast79", AC.NotEnoughStake.selector); }
    function test_reject_59_percent_finalize() public { _bad("slow59", AC.NotEnoughStake.selector); }
    function test_reject_other_block() public { _bad("wrongBlock", AC.BadSignature.selector); }
    function test_reject_other_cluster() public { _bad("wrongVersion", AC.BadSignature.selector); }
    function test_reject_notarize_as_finalize() public { _bad("wrongVoteType", AC.BadSignature.selector); }
    function test_reject_rogue_key() public { _bad("rogue", AC.BadProofOfPossession.selector); }
    function test_reject_fake_absentee_stake() public { _bad("fakeStake", AC.BadAbsentees.selector); }
    function test_reject_duplicate_absentee() public { _bad("duplicateAbsent", AC.BadAbsentees.selector); }
    function test_reject_hidden_absentees() public { _bad("hiddenAbsent", AC.BadSignature.selector); }

    function test_reject_missing_set() public {
        (, uint64 slot, bytes32 id, AC.Certificate memory c) = _big("fastAll");
        AC.Set memory s;
        vm.expectRevert(AC.BadSet.selector);
        h.check(s, 50093, slot, id, c);
    }

    // ------------------------------------------------ bridge, real local block and certificate
    bytes data = vm.parseJsonBytes(loc, ".outboxData");
    bytes32 blockId = vm.parseJsonBytes32(loc, ".blockId");
    uint64 slot_ = uint64(vm.parseJsonUint(loc, ".slot"));

    function _bridge() internal returns (WrappedSolBridge b, AC.Certificate memory c) {
        b = new WrappedSolBridge(
            WrappedSolBridge.Config({
                name: "Wrapped SOL",
                symbol: "wSOL",
                solanaProgram: vm.parseJsonBytes32(loc, ".program"),
                outbox: vm.parseJsonBytes32(loc, ".outbox"),
                shredVersion: uint16(vm.parseJsonUint(loc, ".shredVersion")),
                slotsPerEpoch: 96,
                verifier: v,
                programKey: bytes32(uint256(1)),
                governor: address(this),
                firstEpoch: 0,
                firstSet: abi.decode(vm.parseJsonBytes(loc, ".set"), (AC.Set))
            })
        );
        c = abi.decode(vm.parseJsonBytes(loc, ".cert"), (AC.Certificate));
        v.set(vm.parseJsonBytes32(loc, ".digest"));
    }

    function _branches() internal pure returns (bytes32[32] memory a, bytes32[32] memory b) {
        bytes32 z;
        for (uint256 i; i < 32; i++) {
            a[i] = z;
            b[i] = z;
            z = keccak256(abi.encodePacked(uint8(1), z, z));
        }
        a[0] = keccak256(abi.encodePacked(uint8(0), uint64(1), uint64(2_500_000_000), address(uint160(uint256(0x00bBbBbbBbBBbbBBBBbbbBbbbBbBBbbbbbBBbBBbBB)))));
        b[0] = keccak256(abi.encodePacked(uint8(0), uint64(0), uint64(1_000_000_000), address(uint160(uint256(0x00aAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa)))));
    }

    address constant A = 0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa;
    address constant B = 0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB;

    function test_block_mint_burn() public {
        (WrappedSolBridge b, AC.Certificate memory c) = _bridge();
        uint256 g = gasleft();
        b.acceptBlock(slot_, blockId, c, data, "");
        emit log_named_uint("gas acceptBlock without zk check", g - gasleft());
        eq(b.depositCount(), 2);
        eq(b.latestSetEpoch(), 1); // next validator set handed over
        require(b.validatorSet(1).recorded > 0);
        (bytes32[32] memory x, bytes32[32] memory y) = _branches();
        g = gasleft();
        b.claim(0, 1_000_000_000, A, x);
        emit log_named_uint("gas claim", g - gasleft());
        eq(b.balanceOf(A), 1_000_000_000);
        vm.expectRevert(WrappedSolBridge.AlreadyClaimed.selector);
        b.claim(0, 1_000_000_000, A, x);
        vm.expectRevert(WrappedSolBridge.BadDeposit.selector);
        b.claim(1, 2_500_000_001, B, y);
        vm.expectRevert(WrappedSolBridge.BadDeposit.selector);
        b.claim(1, 2_500_000_000, A, y);
        vm.expectRevert(WrappedSolBridge.BadDeposit.selector);
        b.claim(2, 1, A, y);
        b.claim(1, 2_500_000_000, B, y);
        eq(b.totalMinted(), 3_500_000_000);
        vm.prank(A);
        g = gasleft();
        uint256 id = b.exit(400_000_000, bytes32(uint256(77)));
        emit log_named_uint("gas exit", g - gasleft());
        eq(b.totalSupply(), 3_100_000_000);
        // the layout the Solana program reads
        eq(uint256(vm.load(address(b), 0)), 3_500_000_000);
        require(
            vm.load(address(b), keccak256(abi.encode(id, uint256(1))))
                == keccak256(abi.encode(id, bytes32(uint256(77)), uint256(400_000_000)))
        );
        vm.prank(A);
        vm.expectRevert();
        b.exit(700_000_000, bytes32(uint256(77)));
        vm.expectRevert(WrappedSolBridge.BadAmount.selector);
        b.exit(999_999, bytes32(uint256(77)));
    }

    function test_reject_tampered_block() public {
        (WrappedSolBridge b, AC.Certificate memory c) = _bridge();
        bytes memory d = bytes.concat(data);
        d[24] = bytes1(uint8(d[24]) ^ 1);
        vm.expectRevert(WrappedSolBridge.BadProof.selector);
        b.acceptBlock(slot_, blockId, c, d, "");
        vm.expectRevert(AC.BadSignature.selector);
        b.acceptBlock(slot_ + 1, blockId, c, data, "");
        vm.expectRevert(AC.BadSignature.selector);
        b.acceptBlock(slot_, bytes32(uint256(5)), c, data, "");
        // an epoch whose validator set was never handed over
        vm.expectRevert(AC.BadSet.selector);
        b.acceptBlock(slot_ + 96 * 3, blockId, c, data, "");
    }

    function test_mint_never_exceeds_proven_deposits() public {
        (WrappedSolBridge b, AC.Certificate memory c) = _bridge();
        b.acceptBlock(slot_, blockId, c, data, "");
        vm.store(address(b), 0, bytes32(uint256(3_000_000_000)));
        (bytes32[32] memory x,) = _branches();
        vm.expectRevert(WrappedSolBridge.Unbacked.selector);
        b.claim(0, 1_000_000_000, A, x);
    }

    function test_verifier_change_needs_14_days() public {
        (WrappedSolBridge b,) = _bridge();
        b.queueVerifier(IProofVerifier(address(9)), bytes32(uint256(2)));
        vm.expectRevert(WrappedSolBridge.NotReady.selector);
        b.applyVerifier();
        vm.warp(block.timestamp + 14 days);
        b.applyVerifier();
        require(address(b.verifier()) == address(9));
        vm.prank(A);
        vm.expectRevert(WrappedSolBridge.NotGovernor.selector);
        b.queueVerifier(IProofVerifier(address(9)), 0);
        b.setGovernor(address(0));
        vm.expectRevert(WrappedSolBridge.NotGovernor.selector);
        b.setGovernor(address(this));
    }

    // ------------------------------------------------ everything real: block, certificate, proof, verifier
    function _realBridge() internal returns (WrappedSolBridge b, AC.Certificate memory c, bytes memory proof) {
        string memory p = vm.readFile("../fixtures/proofs/solana-local-block.json");
        proof = vm.parseJsonBytes(p, ".proofBytes");
        c = abi.decode(vm.parseJsonBytes(loc, ".cert"), (AC.Certificate));
        b = new WrappedSolBridge(
            WrappedSolBridge.Config({
                name: "Wrapped SOL",
                symbol: "wSOL",
                solanaProgram: vm.parseJsonBytes32(loc, ".program"),
                outbox: vm.parseJsonBytes32(loc, ".outbox"),
                shredVersion: uint16(vm.parseJsonUint(loc, ".shredVersion")),
                slotsPerEpoch: 96,
                verifier: new ZiskProofVerifier(new PilfflonkVerifier(), vm.parseJsonBytes32(p, ".rootCVadcopFinal")),
                programKey: vm.parseJsonBytes32(p, ".programVK"),
                governor: address(0),
                firstEpoch: 0,
                firstSet: abi.decode(vm.parseJsonBytes(loc, ".set"), (AC.Set))
            })
        );
    }

    function test_real_block_certificate_and_proof_mint() public {
        (WrappedSolBridge b, AC.Certificate memory c, bytes memory proof) = _realBridge();
        uint256 g = gasleft();
        b.acceptBlock(slot_, blockId, c, data, proof);
        emit log_named_uint("gas acceptBlock with real proof", g - gasleft());
        (bytes32[32] memory x,) = _branches();
        b.claim(0, 1_000_000_000, A, x);
        eq(b.balanceOf(A), 1_000_000_000);
    }

    function test_real_proof_rejects_changes() public {
        (WrappedSolBridge b, AC.Certificate memory c, bytes memory proof) = _realBridge();
        bytes memory d = bytes.concat(data);
        d[24] = bytes1(uint8(d[24]) ^ 1);
        vm.expectRevert(WrappedSolBridge.BadProof.selector);
        b.acceptBlock(slot_, blockId, c, d, proof);
        proof[3000] = bytes1(uint8(proof[3000]) ^ 1);
        vm.expectRevert(WrappedSolBridge.BadProof.selector);
        b.acceptBlock(slot_, blockId, c, data, proof);
        vm.expectRevert(WrappedSolBridge.BadProof.selector);
        b.acceptBlock(slot_, blockId, c, data, "");
    }

    // ------------------------------------------------ ZisK's own sample proof
    function test_real_zisk_proof() public {
        string memory j = vm.readFile("../fixtures/zisk-sample-proof.json");
        bytes32 root = vm.parseJsonBytes32(j, ".rootCVadcopFinal");
        bytes32 key = vm.parseJsonBytes32(j, ".programVK");
        bytes memory pub = vm.parseJsonBytes(j, ".publicValues");
        bytes memory proof = vm.parseJsonBytes(j, ".proofBytes");
        PilfflonkVerifier p = new PilfflonkVerifier();
        uint256 r = 52435875175126190479447740508185965837690552500527637822603658699938581184513;
        bytes32[230] memory w = abi.decode(proof, (bytes32[230]));
        uint256 good = uint256(sha256(abi.encodePacked(key, pub, root))) % r;
        uint256 g = gasleft();
        require(p.verifyProof(w, [good]), "real proof rejected");
        emit log_named_uint("gas zisk proof", g - gasleft());
        require(!p.verifyProof(w, [good ^ 1]), "wrong statement accepted");
        w[100] = bytes32(uint256(w[100]) ^ 1);
        require(!p.verifyProof(w, [good]), "tampered proof accepted");
        // the sample's output fits in the first 32 bytes, so our wrapper can check it end to end
        ZiskProofVerifier z = new ZiskProofVerifier(p, root);
        bytes32 first;
        assembly { first := mload(add(pub, 32)) }
        eq(pub.length, 512);
        require(z.verify(key, first, proof), "wrapper rejected a real proof");
        require(!z.verify(key, first ^ bytes32(uint256(1)), proof), "other digest accepted");
        require(!z.verify(key ^ bytes32(uint256(1)), first, proof), "other program accepted");
        require(!z.verify(key, first, hex"00"));
    }
}
