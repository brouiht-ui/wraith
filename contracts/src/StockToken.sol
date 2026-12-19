// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice TESTNET ONLY. A stand-in for a tokenized stock (or dollar) with an open faucet.
/// It has no backing and no value. Real tokenized stocks live on mainnet and may carry
/// transfer rules this token does not model.
contract StockToken is ERC20 {
    uint256 public constant FAUCET_MAX = 100_000e6;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        require(amount <= FAUCET_MAX, "faucet limit");
        _mint(to, amount);
    }
}
