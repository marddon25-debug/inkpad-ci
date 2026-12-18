// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {BuyOrder, BoxConfig, Venue} from "../../src/stockroute/lib/Types.sol";

/// TEST-ONLY sketch of the v2 capital-backed fast lane, to prove it plugs into the v1 factory as a lane (no new factory,
/// no factory change). NOT production code and NOT audited: it exists so the lane interface is exercised end to end.
///   buy:    the keeper fronts the USDG shortfall (Layerswap has not delivered yet) and buys at once;
///   sweep:  when the user's Layerswap USDG lands, the fronter is repaid first, the rest goes to the user;
///   rescue: the fronter is repaid first (a real v2 must also decide what a rescue owes the fronter if Layerswap failed).
contract SketchFrontBuyBox is RhBuyBox {
    using SafeERC20 for IERC20;

    address public fronter;
    uint256 public owed;

    constructor(BoxConfig memory c) RhBuyBox(c) {}

    function buy(
        BuyOrder calldata o,
        Venue calldata v,
        bytes calldata route,
        address keeper,
        address stockRouter,
        uint256 amountIn
    ) public payable override onlyFactory checked(o) returns (bytes32 id, uint256 got) {
        uint256 bal = IERC20(USDG).balanceOf(address(this));
        uint256 need = amountIn + amountIn * o.feeBps / 10_000 + o.keeperFee;
        if (need < o.minIn) need = o.minIn;
        if (bal < need) {
            uint256 f = need - bal;
            IERC20(USDG).safeTransferFrom(keeper, address(this), f); // the keeper approved this (predicted) box
            (fronter, owed) = (keeper, f);
        }
        return super.buy(o, v, route, keeper, stockRouter, amountIn);
    }

    function sweep(BuyOrder calldata o, address token, address router, address caller)
        public
        payable
        override
        onlyFactory
        checked(o)
        returns (bytes32 id)
    {
        if (token == USDG && owed != 0) {
            uint256 bal = IERC20(USDG).balanceOf(address(this));
            uint256 r = bal < owed ? bal : owed;
            owed -= r;
            IERC20(USDG).safeTransfer(fronter, r);
            if (bal == r) return bytes32(0);
        }
        return super.sweep(o, token, router, caller);
    }
}
