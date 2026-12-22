// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The only thing the bridge knows about zero knowledge proofs: a program identity, a
/// 32 byte digest that program committed to, and proof bytes. Swapping proof systems means
/// deploying another implementation of this interface.
interface IProofVerifier {
    /// @return true when `proof` shows that the program `programKey` finished and output `digest`.
    function verify(bytes32 programKey, bytes32 digest, bytes calldata proof) external view returns (bool);
}
