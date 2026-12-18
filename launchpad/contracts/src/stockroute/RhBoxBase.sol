// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {
    SN_DOMAIN,
    Venue,
    BoxConfig,
    IHypCollateral,
    ILayerswapDepository,
    IRhRouteCaps
} from "./lib/Types.sol";
import {KyberCheck} from "./lib/KyberCheck.sol";

interface IRouteFee {
    function feeBps() external view returns (uint16);
}

/// @title RhBoxBase: what every route-B box (EIP-1167 clone) shares
/// @notice A box holds one order's funds at a CREATE2 address committed to that order. Only its factory (RhStockRoute)
///         can call it, and every way value leaves is fixed here, not by the caller:
///           - over a Hyperlane collateral route to the order's Starknet user;
///           - the capped platform fee to the immutable FEE_RECIPIENT, the capped keeper fee to the keeper/caller;
///           - into a swap venue, at most `amountIn` through an exact approval that is reset afterwards;
///           - into the Layerswap Depository with the order's (lsId, lsReceiver, amount);
///           - a rescue the Starknet user asked for (an EVM address of theirs, or their own Layerswap swap).
///         The implementation is locked (key = 1); clones are initialised by the factory in their creation transaction.
abstract contract RhBoxBase {
    using SafeERC20 for IERC20;

    uint32 internal constant SN = SN_DOMAIN;

    address public immutable FACTORY;
    address public immutable USDG;
    address public immutable FEE_RECIPIENT;
    uint16 public immutable MAX_FEE_BPS;
    uint256 public immutable MAX_KEEPER_FEE;
    address public immutable LS_DEPOSITORY;
    uint256 public immutable SURPLUS_MIN;

    /// order hash (buy/sell box) or Starknet user (home box); set once
    bytes32 internal key;
    /// 0 open, 1 done (bought / sold), 2 refunded / returned
    uint8 public state;

    event Rescued(address indexed token, address indexed payTo, uint256 amount);
    event RescuedToLayerswap(bytes32 indexed lsId, address receiver, uint256 amount);

    error OnlyFactory();
    error Done();
    error NotDone();
    error BadOrder();
    error TooEarly();
    error TooLate();
    error Nothing();
    error BadToken();
    error BadVenue();
    error SwapFailed();
    error Overspent(uint256 spent, uint256 allowed);
    error Slippage(uint256 got, uint256 floor);
    error Short(uint256 have, uint256 need);
    error DepositMismatch(uint256 pulled, uint256 expected);
    error TooBig(uint256 amount, uint256 cap);
    error EthRefundFailed();

    constructor(BoxConfig memory c) {
        FACTORY = msg.sender;
        USDG = c.usdg;
        FEE_RECIPIENT = c.feeRecipient;
        MAX_FEE_BPS = c.maxFeeBps;
        MAX_KEEPER_FEE = c.maxKeeperFee;
        LS_DEPOSITORY = c.lsDepository;
        SURPLUS_MIN = c.surplusMin;
        key = bytes32(uint256(1)); // lock the implementation
    }

    modifier onlyFactory() {
        if (msg.sender != FACTORY) revert OnlyFactory();
        _;
    }

    /// @dev IGP overpayment refunds land here (the box is the Hyperlane refund address); `_refundEth` passes them on.
    receive() external payable {}

    function init(bytes32 k) external onlyFactory {
        if (key != bytes32(0) || k == bytes32(0)) revert Done();
        key = k;
    }

    // ───────────────────────────── rescue (factory: RhStockRoute.executeRescue) ─────────────────────────────

    /// @notice Every listed token balance to the EVM address the Starknet user named (after RESCUE_DELAY).
    function rescueTo(address[] calldata tokens, address payTo) public virtual onlyFactory {
        for (uint256 i; i < tokens.length; ++i) {
            address t = tokens[i];
            if (t == address(0)) continue;
            uint256 bal = IERC20(t).balanceOf(address(this));
            if (bal == 0) continue;
            IERC20(t).safeTransfer(payTo, bal);
            emit Rescued(t, payTo, bal);
        }
    }

    /// @notice USDG into the Starknet user's own Layerswap swap (after RESCUE_DELAY).
    function rescueLayerswap(bytes32 lsId, address receiver, uint256 amount) public virtual onlyFactory {
        uint256 bal = IERC20(USDG).balanceOf(address(this));
        if (amount == 0 || amount > bal) revert Short(bal, amount);
        _deposit(lsId, receiver, amount);
        emit RescuedToLayerswap(lsId, receiver, amount);
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev `amountIn` of `tokenIn` -> `tokenOut` on an allowlisted venue. Every venue is Kyber (RhStockRoute.addVenue
    ///      accepts no other kind: audit round 2 L-3), so the calldata is always decoded and checked. The approval is
    ///      exact and reset; the balance deltas decide: never more than `amountIn` spent, and the output delta is
    ///      returned (callers apply the floor).
    function _swap(Venue calldata v, bytes calldata route, address tokenIn, address tokenOut, uint256 amountIn)
        internal
        returns (uint256 got)
    {
        KyberCheck.check(route, tokenIn, tokenOut, address(this), amountIn);
        uint256 in0 = IERC20(tokenIn).balanceOf(address(this));
        uint256 out0 = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(v.approveTarget, amountIn);
        (bool ok,) = v.router.call(route);
        if (!ok) revert SwapFailed();
        IERC20(tokenIn).forceApprove(v.approveTarget, 0);
        uint256 in1 = IERC20(tokenIn).balanceOf(address(this));
        if (in1 + amountIn < in0) revert Overspent(in0 - in1, amountIn);
        got = IERC20(tokenOut).balanceOf(address(this)) - out0; // a venue that takes the output token reverts here
    }

    /// @dev Everything of `token` the caller asked to send, over its collateral route to `snUser` on Starknet. The
    ///      caller fronts the Hyperlane fee as msg.value; an overpayment comes back to this box and then to the caller.
    function _bridge(address token, address router, bytes32 snUser, uint256 amount, uint256 fee)
        internal
        returns (bytes32 id)
    {
        IERC20(token).forceApprove(router, amount);
        id = IHypCollateral(router).transferRemote{value: fee}(SN, snUser, amount);
        IERC20(token).forceApprove(router, 0);
    }

    /// @dev Exactly `amount` USDG into the Layerswap swap `lsId`; the Depository must pull exactly that. At most the
    ///      factory's live `maxLsDeposit`: Layerswap's swap record has no refund-address field the browser could check,
    ///      so one deposit is what a compromised frontend (or a refund sent elsewhere) can cost a user (owner decision).
    function _deposit(bytes32 lsId, address receiver, uint256 amount) internal {
        uint256 cap = IRhRouteCaps(FACTORY).maxLsDeposit();
        if (amount > cap) revert TooBig(amount, cap);
        uint256 b0 = IERC20(USDG).balanceOf(address(this));
        IERC20(USDG).forceApprove(LS_DEPOSITORY, amount);
        ILayerswapDepository(LS_DEPOSITORY).depositERC20(lsId, USDG, receiver, amount);
        IERC20(USDG).forceApprove(LS_DEPOSITORY, 0);
        uint256 pulled = b0 - IERC20(USDG).balanceOf(address(this));
        if (pulled != amount) revert DepositMismatch(pulled, amount);
    }

    /// @dev The route's Hyperlane fee to Starknet, or max (= "can't afford it") if the quote itself fails.
    function _quote(address router) internal view returns (uint256) {
        try IHypCollateral(router).quoteGasPayment(SN) returns (uint256 q) {
            return q;
        } catch {
            return type(uint256).max;
        }
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (amount != 0) IERC20(token).safeTransfer(to, amount);
    }

    /// @dev The ETH this call brought in and did not spend (msg.value minus the Hyperlane fee actually kept) back to
    ///      `to`. `own` = this box's ETH before the call; ETH that was here before stays.
    function _refundEth(uint256 own, address to) internal {
        uint256 b = address(this).balance;
        if (b > own) {
            (bool ok,) = to.call{value: b - own}("");
            if (!ok) revert EthRefundFailed();
        }
    }

    /// The platform fee rate of a fill: the route's current rate, never more than the order's own signed `feeBps`.
    function _feeBps(uint16 signed) internal view returns (uint256) {
        return _min(signed, IRouteFee(FACTORY).feeBps());
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
