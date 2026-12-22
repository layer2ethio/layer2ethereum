// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IProofVerifier} from "./IProofVerifier.sol";
import {PilfflonkVerifier} from "./vendor/PilfflonkVerifier.sol";

/// @notice ZisK final proofs (pilfflonk over BLS12-381, EIP-2537 precompiles). No BN254.
contract ZiskProofVerifier is IProofVerifier {
    PilfflonkVerifier public immutable snark;
    /// @notice Verification key of ZisK's recursion for this release, not chosen by the prover.
    bytes32 public immutable recursionRoot;
    uint256 private constant R = 52435875175126190479447740508185965837690552500527637822603658699938581184513;

    constructor(PilfflonkVerifier snark_, bytes32 recursionRoot_) {
        snark = snark_;
        recursionRoot = recursionRoot_;
    }

    /// @dev ZisK hashes 64 public words of 32 bits, each as 8 little endian bytes. Our programs
    /// write a 32 byte digest and leave the other words zero.
    function verify(bytes32 programKey, bytes32 digest, bytes calldata proof) external view returns (bool) {
        if (proof.length != 7360) return false;
        (bytes32 a, bytes32 b) = _spread(digest);
        uint256 h = uint256(sha256(abi.encodePacked(programKey, a, b, new bytes(448), recursionRoot))) % R;
        bytes32[230] memory words = abi.decode(proof, (bytes32[230]));
        return snark.verifyProof(words, [h]);
    }

    /// @dev b0 b1 b2 b3 | b4.. -> b0 b1 b2 b3 0 0 0 0 | b4 .. for 32 bytes.
    function _spread(bytes32 d) internal pure returns (bytes32 a, bytes32 b) {
        uint256 x = uint256(d);
        uint256 hi;
        uint256 lo;
        for (uint256 i; i < 4; i++) {
            hi = (hi << 64) | (((x >> (224 - 32 * i)) & 0xffffffff) << 32);
            lo = (lo << 64) | (((x >> (96 - 32 * i)) & 0xffffffff) << 32);
        }
        return (bytes32(hi), bytes32(lo));
    }
}
