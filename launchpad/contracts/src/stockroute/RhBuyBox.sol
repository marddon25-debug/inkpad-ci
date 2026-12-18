// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {RhBoxBase} from "./RhBoxBase.sol";
import {BuyOrder, BoxConfig, Venue, Felt} from "./lib/Types.sol";

/// @title RhBuyBox: one clone per buy order (design §5.2)
/// @notice Layerswap delivers USDG here (a counterfactual CREATE2 address). Before the deadline the keeper may buy the
///         stock with all of it (minus the capped fees) at no less than the order's floor and send every stock unit to
///         the user on Starknet in the same transaction. After the deadline anyone sends the USDG home as S-USDG.
contract RhBuyBox is RhBoxBase {
    uint8 internal constant BOUGHT = 1;
    uint8 internal constant REFUNDED = 2;

    event Bought(bytes32 indexed orderHash, uint256 amountIn, uint256 got, uint256 sent, uint256 fee, uint256 keeperFee, bytes32 messageId);
    event Refunded(bytes32 indexed orderHash, uint256 amount, uint256 keeperFee, bytes32 messageId);
    event Swept(bytes32 indexed orderHash, address indexed token, uint256 amount, bytes32 messageId);

    constructor(BoxConfig memory c) RhBoxBase(c) {}

    modifier checked(BuyOrder calldata o) {
        if (keccak256(abi.encode(o)) != key) revert BadOrder();
        if (!Felt.ok(o.snUser)) revert BadOrder();
        _;
    }

    function orderHash() external view returns (bytes32) {
        return key;
    }

    /// @notice Keeper (through the factory): buy and deliver, once, until the deadline. All or nothing.
    /// @param amountIn USDG the keeper swaps (the venue route is built for exactly this). It must consume at least the
    ///        order's guaranteed arrival: amountIn + fee + keeperFee >= minIn. Fees are on amountIn. Anything left over
    ///        (Layerswap upside the keeper did not use, a donation) stays for `sweep` to the user. Taking amountIn as a
    ///        parameter instead of the live balance means a 1-wei donation cannot invalidate the keeper's route (audit B1).
    function buy(
        BuyOrder calldata o,
        Venue calldata v,
        bytes calldata route,
        address keeper,
        address stockRouter,
        uint256 amountIn
    ) public payable virtual onlyFactory checked(o) returns (bytes32 id, uint256 got) {
        if (state != 0) revert Done();
        if (block.timestamp > o.deadline) revert TooLate();
        if (o.stock == USDG || o.minRate == 0 || o.feeBps > MAX_FEE_BPS || o.keeperFee > MAX_KEEPER_FEE) revert BadOrder();
        uint256 own = address(this).balance - msg.value;
        state = BOUGHT;

        uint256 bal = IERC20(USDG).balanceOf(address(this));
        if (bal < o.minIn) revert Short(bal, o.minIn);
        uint256 fee = amountIn * _feeBps(o.feeBps) / 10_000;
        uint256 used = amountIn + fee + o.keeperFee;
        if (amountIn == 0 || used > bal) revert Short(bal, used);
        if (used < o.minIn) revert Short(used, o.minIn);
        uint256 floor = Math.mulDiv(amountIn, o.minRate, 1e18);

        got = _swap(v, route, USDG, o.stock, amountIn);
        if (got < floor || got == 0) revert Slippage(got, floor);

        _pay(USDG, FEE_RECIPIENT, fee);
        _pay(USDG, keeper, o.keeperFee);
        // every stock unit here goes to the user (the fill plus anything donated before it)
        uint256 sent = IERC20(o.stock).balanceOf(address(this));
        id = _bridge(o.stock, stockRouter, o.snUser, sent, msg.value);
        emit Bought(key, amountIn, got, sent, fee, o.keeperFee, id);
        _refundEth(own, keeper);
    }

    /// @notice Anyone (through the factory), after the deadline, if never bought: the USDG goes home as S-USDG. The
    ///         caller gets at most the order's keeper fee (capped) for fronting gas and the Hyperlane fee.
    function refund(BuyOrder calldata o, address caller, address usdgRouter)
        public
        payable
        virtual
        onlyFactory
        checked(o)
        returns (bytes32 id)
    {
        if (state != 0) revert Done();
        if (block.timestamp <= o.deadline) revert TooEarly();
        uint256 own = address(this).balance - msg.value;
        uint256 bal = IERC20(USDG).balanceOf(address(this));
        uint256 kf = _min(o.keeperFee, MAX_KEEPER_FEE);
        // a refund that would bridge nothing must not make the box final: one donated micro-USDG could otherwise close
        // the paid refund path before the user's money arrives (audit 2026-12-11 M-2)
        if (bal <= kf) revert Nothing();
        state = REFUNDED;
        _pay(USDG, caller, kf);
        id = _bridge(USDG, usdgRouter, o.snUser, bal - kf, msg.value);
        emit Refunded(key, bal - kf, kf, id);
        _refundEth(own, caller);
    }

    /// @notice Anyone (through the factory), once the order is final: a late Layerswap delivery, a fill remainder or a
    ///         donation of USDG or the order's stock goes to the user the same way. A USDG sweep pays the caller the
    ///         order's keeper fee (capped), like a refund: every bridged USDG exit pays whoever fronts its Hyperlane fee
    ///         (audit 2026-12-11 M-2). A stock sweep pays nothing.
    function sweep(BuyOrder calldata o, address token, address router, address caller)
        public
        payable
        virtual
        onlyFactory
        checked(o)
        returns (bytes32 id)
    {
        if (state == 0) revert NotDone();
        if (token != USDG && token != o.stock) revert BadToken();
        uint256 own = address(this).balance - msg.value;
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 kf = token == USDG ? _min(o.keeperFee, MAX_KEEPER_FEE) : 0;
        if (bal <= kf) revert Nothing();
        _pay(USDG, caller, kf);
        id = _bridge(token, router, o.snUser, bal - kf, msg.value);
        emit Swept(key, token, bal - kf, id);
        _refundEth(own, caller);
    }
}
