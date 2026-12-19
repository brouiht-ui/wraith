// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Where a batch's single public trade is executed. An adapter over a real exchange
/// (PancakeSwap on BNB) implements this; tests use a mock pool.
interface ISwapVenue {
    /// Pulls `amountIn` of `tokenIn` from the caller and sends the caller at least
    /// `minAmountOut` of `tokenOut`, or reverts.
    function swap(IERC20 tokenIn, IERC20 tokenOut, uint256 amountIn, uint256 minAmountOut)
        external
        returns (uint256 amountOut);
}
