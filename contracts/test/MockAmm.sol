// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISwapVenue} from "../src/ISwapVenue.sol";

/// @notice Test-only constant-product pool for one pair, 0.25% fee.
contract MockAmm is ISwapVenue {
    IERC20 public immutable a;
    IERC20 public immutable b;

    constructor(IERC20 a_, IERC20 b_) {
        a = a_;
        b = b_;
    }

    function quote(IERC20 tokenIn, uint256 amountIn) public view returns (uint256) {
        IERC20 tokenOut = tokenIn == a ? b : a;
        uint256 rIn = tokenIn.balanceOf(address(this));
        uint256 rOut = tokenOut.balanceOf(address(this));
        uint256 inFee = amountIn * 9975;
        return (inFee * rOut) / (rIn * 10000 + inFee);
    }

    function swap(IERC20 tokenIn, IERC20 tokenOut, uint256 amountIn, uint256 minAmountOut)
        external
        returns (uint256 out)
    {
        require((tokenIn == a && tokenOut == b) || (tokenIn == b && tokenOut == a), "pair");
        out = quote(tokenIn, amountIn);
        require(out >= minAmountOut, "slippage");
        tokenIn.transferFrom(msg.sender, address(this), amountIn);
        tokenOut.transfer(msg.sender, out);
    }
}
