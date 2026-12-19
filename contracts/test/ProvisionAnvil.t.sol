// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";

/// Not a test of ours. Run with PROVISION=1 and ANVIL_RPC_URL set, it writes Zama's local
/// stand-in stack onto a running anvil so the demo chain can hold encrypted-token contracts.
/// Without PROVISION it does nothing.
contract ProvisionAnvil is TestFhevm {
    function test_provision() public {
        if (!vm.envOr("PROVISION", false)) return;
        fhevm.createSelectFork(getFhevmChain("anvil"));
    }
}
