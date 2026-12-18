// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhSellBox} from "./RhSellBox.sol";
import {SellOrder, BoxConfig, Venue} from "./lib/Types.sol";

/// @title RhSolverSellBox: the sell box of the STARKPad stocks fast lane (design S), a route-B LANE
/// @notice Why it exists. Route B's guard (SStockGuardIsm) splits each router's release capacity into a public part and
///         a sale reserve, and the reserve answers only to a release that a keeper announced for a sell order's BOX
///         (`RhStockRoute.expectRelease`). A fast-lane solver that released the stock of a sale to its own address
///         could therefore only ever use the public part, which anyone can keep empty for cents. This box lets the
///         solver's settlement use the same keeper-announced path as a site sale, with no change to RhStockRoute:
///         the owner adds it as a lane (`addLane(lane, "", creationCode)`), the solver names the box of its order as
///         the Robinhood recipient of the escrow's burn (`StockEscrow.fill_sell(.., rh_recipient = box, ..)`), and a
///         route keeper runs `RhKeeperRelay.sellOrRevert` (announce + release + sale in one transaction).
///
///         What differs from the standard sell box: the user was already paid on Starknet by the solver, so the stock
///         in this box is the solver's. The sale therefore pays the USDG proceeds to the Robinhood address the order
///         names (`lsReceiver`, here: the solver's float address) instead of a Layerswap swap, and charges no platform
///         fee (the escrow charged it on Starknet). Everything else is the standard box: only the factory calls it,
///         the order is committed in the box address, the sale happens once and at no less than `minOut`, and after the
///         deadline the stock goes back to `snUser` (the solver's Starknet account) as S- tokens.
///
///         The order's fields, as this lane reads them:
///           snUser     the solver's Starknet account (returns, sweeps and rescues go there)
///           token      the stock; amount = the escrowed amount the fill burned
///           minOut     the solver's USDG floor for the sale
///           keeperFee  USDG to the executing keeper, at most MAX_KEEPER_FEE (may be 0)
///           feeBps     must be 0; lsAmount must be 0; lsAll must be false
///           deadline, lsExpiry   the sale is allowed while both are open (the announcement uses the earlier one)
///           lsId       the Starknet order id (a felt as bytes32); only logged, ties the sale to the fill
///           lsReceiver the Robinhood address that receives the proceeds
contract RhSolverSellBox is RhSellBox {
    event SolverSold(
        bytes32 indexed orderHash,
        bytes32 indexed snOrderId,
        address indexed payTo,
        uint256 amountIn,
        uint256 got,
        uint256 keeperFee
    );

    constructor(BoxConfig memory c) RhSellBox(c) {}

    /// @notice Keeper (through the factory): sell exactly the released amount and pay the proceeds to `o.lsReceiver`.
    ///         Once, while both deadlines are open. All or nothing.
    function sell(SellOrder calldata o, Venue calldata v, bytes calldata route, address keeper, address)
        public
        payable
        override
        onlyFactory
        checked(o)
        returns (uint256 got, uint256 dep, bytes32 surplusId)
    {
        if (state != 0) revert Done();
        if (block.timestamp > o.deadline || block.timestamp > o.lsExpiry) revert TooLate();
        if (
            o.token == USDG || o.amount == 0 || o.lsReceiver == address(0) || o.keeperFee > MAX_KEEPER_FEE
                || o.feeBps != 0 || o.lsAmount != 0 || o.lsAll
        ) revert BadOrder();
        uint256 own = address(this).balance - msg.value;
        state = SOLD;

        uint256 bal = IERC20(o.token).balanceOf(address(this));
        if (bal < o.amount) revert Short(bal, o.amount); // the release has not landed (yet)
        got = _swap(v, route, o.token, USDG, o.amount);
        if (got < o.minOut) revert Slippage(got, o.minOut);
        if (got < o.keeperFee) revert Short(got, o.keeperFee);
        _pay(USDG, keeper, o.keeperFee);
        dep = got - o.keeperFee;
        _pay(USDG, o.lsReceiver, dep); // only this sale's proceeds: USDG a stranger sent here waits for `sweep`
        surplusId = bytes32(0);
        emit SolverSold(key, o.lsId, o.lsReceiver, o.amount, got, o.keeperFee);
        _refundEth(own, keeper);
    }
}
