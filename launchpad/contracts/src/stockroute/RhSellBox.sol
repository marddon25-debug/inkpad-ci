// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhBoxBase} from "./RhBoxBase.sol";
import {SellOrder, BoxConfig, Venue, Felt} from "./lib/Types.sol";

/// @title RhSellBox: one clone per sell order (design §5.3)
/// @notice The user's S- burn on Starknet releases the real stock here. Before the deadline and the Layerswap expiry the
///         keeper sells all of it at no less than `minOut`, pays the capped fees and deposits into the user's checked
///         Layerswap swap (USDC to the user on Starknet). After either deadline, anyone sends the stock back as S-.
contract RhSellBox is RhBoxBase {
    uint8 internal constant SOLD = 1;
    uint8 internal constant RETURNED = 2;

    event Sold(bytes32 indexed orderHash, uint256 amountIn, uint256 got, uint256 fee, uint256 keeperFee, uint256 deposited, bytes32 surplusMessageId);
    event Returned(bytes32 indexed orderHash, uint256 amount, bytes32 messageId);
    event Swept(bytes32 indexed orderHash, address indexed token, uint256 amount, bytes32 messageId);

    constructor(BoxConfig memory c) RhBoxBase(c) {}

    modifier checked(SellOrder calldata o) {
        if (keccak256(abi.encode(o)) != key) revert BadOrder();
        if (!Felt.ok(o.snUser)) revert BadOrder();
        _;
    }

    function orderHash() external view returns (bytes32) {
        return key;
    }

    /// @notice Keeper (through the factory): sell, pay the capped fees, deposit into the order's Layerswap swap. Once,
    ///         while both deadlines are open. All or nothing. msg.value (optional) pays the Hyperlane fee of a surplus
    ///         S-USDG return; without it, or below SURPLUS_MIN, a surplus waits for `sweep`.
    function sell(SellOrder calldata o, Venue calldata v, bytes calldata route, address keeper, address usdgRouter)
        public
        payable
        virtual
        onlyFactory
        checked(o)
        returns (uint256 got, uint256 dep, bytes32 surplusId)
    {
        if (state != 0) revert Done();
        if (block.timestamp > o.deadline || block.timestamp > o.lsExpiry) revert TooLate();
        if (
            o.feeBps > MAX_FEE_BPS || o.keeperFee > MAX_KEEPER_FEE || o.lsAmount == 0 || o.lsReceiver == address(0)
                || o.amount == 0
        ) revert BadOrder();
        uint256 own = address(this).balance - msg.value;
        state = SOLD;

        uint256 bal = IERC20(o.token).balanceOf(address(this));
        if (bal < o.amount) revert Short(bal, o.amount); // the release has not landed (yet)
        // exactly the released amount: a donation can't invalidate the keeper's route (audit B1); extra goes to `sweep`
        got = o.token == USDG ? o.amount : _swap(v, route, o.token, USDG, o.amount);
        if (got < o.minOut) revert Slippage(got, o.minOut);
        uint256 fee = got * _feeBps(o.feeBps) / 10_000;
        if (got < fee + o.keeperFee + o.lsAmount) revert Short(got, fee + o.keeperFee + o.lsAmount);
        uint256 net = got - fee - o.keeperFee;

        _pay(USDG, FEE_RECIPIENT, fee);
        _pay(USDG, keeper, o.keeperFee);
        dep = o.lsAll ? net : o.lsAmount;
        _deposit(o.lsId, o.lsReceiver, dep);

        uint256 s = IERC20(USDG).balanceOf(address(this));
        if (s >= SURPLUS_MIN && msg.value != 0 && usdgRouter != address(0) && msg.value >= _quote(usdgRouter)) {
            surplusId = _bridge(USDG, usdgRouter, o.snUser, s, msg.value);
        }
        emit Sold(key, o.amount, got, fee, o.keeperFee, dep, surplusId);
        _refundEth(own, keeper);
    }

    /// @notice Anyone (through the factory), once the sale can no longer happen (past the deadline or the Layerswap
    ///         expiry) and it did not: every unit of the token goes back to the user as S-. No fee on this path.
    function giveBack(SellOrder calldata o, address caller, address tokenRouter)
        public
        payable
        virtual
        onlyFactory
        checked(o)
        returns (bytes32 id)
    {
        if (state != 0) revert Done();
        if (block.timestamp <= o.deadline && block.timestamp <= o.lsExpiry) revert TooEarly();
        uint256 own = address(this).balance - msg.value;
        uint256 bal = IERC20(o.token).balanceOf(address(this));
        if (bal == 0) revert Nothing();
        state = RETURNED;
        id = _bridge(o.token, tokenRouter, o.snUser, bal, msg.value);
        emit Returned(key, bal, id);
        _refundEth(own, caller);
    }

    /// @notice Anyone (through the factory), once final: a sub-threshold surplus, a late release or a donation of USDG
    ///         or the order's token goes to the user. A USDG sweep pays the caller the order's keeper fee (capped): every
    ///         bridged USDG exit pays whoever fronts its Hyperlane fee (audit 2026-12-11 M-2). A stock sweep pays nothing.
    function sweep(SellOrder calldata o, address token, address router, address caller)
        public
        payable
        virtual
        onlyFactory
        checked(o)
        returns (bytes32 id)
    {
        if (state == 0) revert NotDone();
        if (token != USDG && token != o.token) revert BadToken();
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
