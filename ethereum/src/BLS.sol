// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice BLS12-381 helpers over the EIP-2537 precompiles. Points use the precompile encoding:
/// 64 byte field elements, G1 = 128 bytes, G2 = 256 bytes, infinity = zeros.
library BLS {
    error PrecompileFailed(address at);

    // p, high 16 bytes and low 32 bytes
    uint256 internal constant P_HI = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
    uint256 internal constant P_LO = 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;

    bytes internal constant SIG_DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";
    bytes internal constant POP_DST = "BLS_POP_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";

    function _call(address at, bytes memory input, uint256 outLen) private view returns (bytes memory out) {
        bool ok;
        out = new bytes(outLen);
        assembly {
            ok := staticcall(gas(), at, add(input, 32), mload(input), add(out, 32), outLen)
            ok := and(ok, eq(returndatasize(), outLen))
        }
        if (!ok) revert PrecompileFailed(at);
    }

    /// @notice 96 byte affine point (x || y, 48 bytes each) to the precompile encoding.
    function g1From96(bytes memory k) internal pure returns (bytes memory o) {
        require(k.length == 96, "key length");
        o = new bytes(128);
        assembly {
            let s := add(k, 32)
            let d := add(o, 32)
            mstore(d, shr(128, mload(s)))
            mstore(add(d, 32), mload(add(s, 16)))
            mstore(add(d, 64), shr(128, mload(add(s, 48))))
            mstore(add(d, 96), mload(add(s, 64)))
        }
    }

    function g1Add(bytes memory a, bytes memory b) internal view returns (bytes memory) {
        return _call(address(0x0b), bytes.concat(a, b), 128);
    }

    /// @notice -P. Infinity stays infinity.
    function g1Neg(bytes memory a) internal pure returns (bytes memory o) {
        o = bytes.concat(a);
        assembly {
            let hi := mload(add(a, 96))
            let lo := mload(add(a, 128))
            if or(hi, lo) {
                let nlo := sub(P_LO, lo)
                mstore(add(o, 96), sub(sub(P_HI, hi), gt(lo, P_LO)))
                mstore(add(o, 128), nlo)
            }
        }
    }

    function isInfinity(bytes memory a) internal pure returns (bool z) {
        assembly {
            z := iszero(or(or(mload(add(a, 32)), mload(add(a, 64))), or(mload(add(a, 96)), mload(add(a, 128)))))
        }
    }

    /// @notice ZCash compressed form of a G1 point: x with flag bits.
    function compress(bytes memory a) internal pure returns (bytes memory o) {
        uint256 xhi;
        uint256 xlo;
        uint256 yhi;
        uint256 ylo;
        assembly {
            xhi := mload(add(a, 32))
            xlo := mload(add(a, 64))
            yhi := mload(add(a, 96))
            ylo := mload(add(a, 128))
        }
        // (p - 1) / 2
        uint256 hhi = 0x0d0088f51cbff34d258dd3db21a5d66b;
        uint256 hlo = 0xb23ba5c279c2895fb39869507b587b120f55ffff58a9ffffdcff7fffffffd555;
        bool larger = yhi > hhi || (yhi == hhi && ylo > hlo);
        o = abi.encodePacked(uint128(xhi | (1 << 127) | (larger ? 1 << 125 : 0)), xlo);
    }

    /// @notice RFC 9380 hash_to_curve for G2 with SHA-256.
    function hashToG2(bytes memory message, bytes memory dst) internal view returns (bytes memory) {
        bytes memory dstPrime = abi.encodePacked(dst, uint8(dst.length));
        bytes32 b0 = sha256(abi.encodePacked(new bytes(64), message, uint16(256), uint8(0), dstPrime));
        bytes32[8] memory b;
        b[0] = sha256(abi.encodePacked(b0, uint8(1), dstPrime));
        for (uint256 i = 1; i < 8; i++) {
            b[i] = sha256(abi.encodePacked(b0 ^ b[i - 1], uint8(i + 1), dstPrime));
        }
        bytes memory q0 = _call(address(0x11), bytes.concat(_modP(b[0], b[1]), _modP(b[2], b[3])), 256);
        bytes memory q1 = _call(address(0x11), bytes.concat(_modP(b[4], b[5]), _modP(b[6], b[7])), 256);
        return _call(address(0x0d), bytes.concat(q0, q1), 256);
    }

    /// @dev 512 bit value mod p through MODEXP with exponent 1.
    function _modP(bytes32 hi, bytes32 lo) private view returns (bytes memory) {
        return _call(
            address(0x05),
            abi.encodePacked(uint256(64), uint256(1), uint256(64), hi, lo, uint8(1), P_HI, P_LO),
            64
        );
    }

    /// @notice e(key, H) == e(G1, signature). The pairing precompile checks that all points are in
    /// the prime order groups.
    function verify(bytes memory key, bytes memory h, bytes memory signature) internal view returns (bool) {
        require(signature.length == 256, "signature length");
        if (isInfinity(key)) return false;
        bytes memory r = _call(address(0x0f), bytes.concat(key, h, NEG_G1, signature), 32);
        return abi.decode(r, (uint256)) == 1;
    }

    bytes internal constant NEG_G1 =
        hex"0000000000000000000000000000000017f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb"
        hex"00000000000000000000000000000000114d1d6855d545a8aa7d76c8cf2e21f267816aef1db507c96655b9d5caac42364e6f38ba0ecb751bad54dcd6b939c2ca";
}
