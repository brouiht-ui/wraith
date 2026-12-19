// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Announcer} from "./Announcer.sol";

/// @notice Pays several one-time accounts in a single transaction. The intended use is one
/// real payment plus decoys that receive an encrypted zero. Every output is handled by the
/// same code with the same public data, and an encrypted zero is indistinguishable from any
/// other encrypted amount, so an observer cannot tell which output carries value.
///
/// The caller must have made this router an operator on the token (`setOperator`). The
/// caller can be an ordinary wallet or a one-time account.
contract SendRouter is ZamaMultiChainConfig {
    Announcer public immutable announcer;

    struct Output {
        address stealthAccount;
        bytes1 viewTag;
        bytes ciphertext; // ML-KEM-768, lets the recipient find and control the account
        bytes memo; // optional, encrypted off-chain under the shared secret
        externalEuint64 amount;
    }

    event Sent(address indexed token, address indexed from, uint256 outputs, uint256 stipendEach);

    error NoOutputs();
    error WrongStipendTotal(uint256 sent, uint256 expected);
    error StipendFailed(uint256 index);

    constructor(Announcer announcer_) {
        announcer = announcer_;
    }

    /// @param inputProof One proof covering every output's encrypted amount.
    /// @param stipendEach BNB forwarded to each output so its owner can pay a relayer later.
    /// Every output gets the same stipend; a different one would mark the real payment.
    function send(IERC7984 token, Output[] calldata outputs, bytes calldata inputProof, uint256 stipendEach)
        external
        payable
    {
        uint256 n = outputs.length;
        if (n == 0) revert NoOutputs();
        if (msg.value != stipendEach * n) revert WrongStipendTotal(msg.value, stipendEach * n);

        for (uint256 i; i < n; ++i) {
            Output calldata o = outputs[i];
            euint64 amount = FHE.fromExternal(o.amount, inputProof);
            FHE.allowTransient(amount, address(token));
            token.confidentialTransferFrom(msg.sender, o.stealthAccount, amount);
            announcer.announce(o.stealthAccount, o.viewTag, o.ciphertext, o.memo);
            if (stipendEach != 0) {
                (bool ok,) = o.stealthAccount.call{value: stipendEach}("");
                if (!ok) revert StipendFailed(i);
            }
        }
        emit Sent(address(token), msg.sender, n, stipendEach);
    }
}
