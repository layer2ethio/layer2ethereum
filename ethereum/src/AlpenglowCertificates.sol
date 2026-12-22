// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {BLS} from "./BLS.sol";

/// @notice Checks Solana Alpenglow finality certificates against a recorded validator set.
///
/// The set is a Merkle tree over (BLS key, stake), the sum of all keys and the runtime's total
/// stake. A certificate names the validators that did NOT sign. Signer key = sum - absentees,
/// signer stake = recorded stake - absentee stake.
library AlpenglowCertificates {
    error BadSet();
    error BadAbsentees();
    error BadSignature();
    error NotEnoughStake();
    error BadProofOfPossession();

    uint256 internal constant DEPTH = 11;

    struct Set {
        bytes32 root;
        uint64 total; // runtime total stake of the epoch, the denominator
        uint64 recorded; // stake of the validators in the tree
        uint32 count;
        bytes aggregate; // 96 bytes
    }

    struct Validator {
        uint256 index;
        bytes key; // 96 bytes
        uint64 stake;
    }

    /// @dev A validator that signed with a key other than the recorded one (it rotated its key
    /// after the runtime froze the set). The key is added with ZERO stake, and only with a proof
    /// of possession, so it can repair an aggregate but never add voting weight.
    struct ExtraKey {
        bytes key; // 96 bytes
        bytes popPrefix; // message bytes before the compressed key
        bytes pop; // G2, 256 bytes
    }

    struct Aggregate {
        bytes signature; // G2, 256 bytes
        Validator[] absent; // ascending index
        bytes32[] siblings; // multiproof nodes, bottom up, left to right
        ExtraKey[] extra;
    }

    /// Fast finality is one aggregate (80 percent). Slow finality is a notarization and a
    /// finalization (60 percent each).
    struct Certificate {
        bool fast;
        Aggregate notar;
        Aggregate finalize; // unused when fast
    }

    function check(Set memory s, uint16 shredVersion, uint64 slot, bytes32 blockId, Certificate calldata c)
        internal
        view
    {
        if (s.root == 0) revert BadSet();
        bytes memory notar = abi.encodePacked(uint8(1), _le64(slot), blockId, _le16(shredVersion));
        _aggregate(s, notar, c.notar, c.fast ? 80 : 60);
        if (!c.fast) {
            _aggregate(s, abi.encodePacked(uint8(2), _le64(slot), _le16(shredVersion)), c.finalize, 60);
        }
    }

    function _aggregate(Set memory s, bytes memory message, Aggregate calldata a, uint256 percent) private view {
        bytes memory key = BLS.g1From96(s.aggregate);
        uint256 stake = s.recorded;
        uint256 n = a.absent.length;
        if (n > 0) {
            bytes32[] memory leaves = new bytes32[](n);
            uint256[] memory at = new uint256[](n);
            bytes memory sum = new bytes(128);
            for (uint256 i; i < n; i++) {
                Validator calldata v = a.absent[i];
                if (v.index >= s.count || (i > 0 && v.index <= at[i - 1]) || v.key.length != 96) revert BadAbsentees();
                at[i] = v.index;
                leaves[i] = keccak256(abi.encodePacked(uint8(0), v.key, v.stake));
                stake -= v.stake;
                sum = BLS.g1Add(sum, BLS.g1From96(v.key));
            }
            if (_multiRoot(at, leaves, a.siblings) != s.root) revert BadAbsentees();
            key = BLS.g1Add(key, BLS.g1Neg(sum));
        }
        if (stake * 100 < uint256(s.total) * percent) revert NotEnoughStake();
        for (uint256 i; i < a.extra.length; i++) {
            bytes memory k = BLS.g1From96(a.extra[i].key);
            bytes memory h = BLS.hashToG2(bytes.concat(a.extra[i].popPrefix, BLS.compress(k)), BLS.POP_DST);
            if (!BLS.verify(k, h, a.extra[i].pop)) revert BadProofOfPossession();
            key = BLS.g1Add(key, k);
        }
        if (!BLS.verify(key, BLS.hashToG2(message, BLS.SIG_DST), a.signature)) revert BadSignature();
    }

    /// @dev Root of a DEPTH level tree from some leaves (ascending) and the missing siblings.
    function _multiRoot(uint256[] memory at, bytes32[] memory h, bytes32[] calldata sib)
        private
        pure
        returns (bytes32)
    {
        uint256 n = at.length;
        uint256 used;
        for (uint256 lvl; lvl < DEPTH; lvl++) {
            uint256 w;
            for (uint256 i; i < n; i++) {
                uint256 k = at[i];
                bytes32 l;
                bytes32 r;
                if (k & 1 == 1) {
                    (l, r) = (sib[used++], h[i]);
                } else if (i + 1 < n && at[i + 1] == k + 1) {
                    (l, r) = (h[i], h[++i]);
                } else {
                    (l, r) = (h[i], sib[used++]);
                }
                at[w] = k >> 1;
                h[w++] = keccak256(abi.encodePacked(uint8(1), l, r));
            }
            n = w;
        }
        if (used != sib.length || n != 1 || at[0] != 0) revert BadAbsentees();
        return h[0];
    }

    function _le64(uint64 v) private pure returns (bytes8) {
        v = ((v & 0xFF00FF00FF00FF00) >> 8) | ((v & 0x00FF00FF00FF00FF) << 8);
        v = ((v & 0xFFFF0000FFFF0000) >> 16) | ((v & 0x0000FFFF0000FFFF) << 16);
        return bytes8((v >> 32) | (v << 32));
    }

    function _le16(uint16 v) private pure returns (bytes2) {
        return bytes2((v >> 8) | (v << 8));
    }
}
