// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface IFeeRouterPad {
    function base() external view returns (address);
    function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, uint256 deadline) external returns (uint256);
}

interface IFeeRouterVenue {
    function quoteFor(address token) external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sellFor(address token, address payer, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
}

interface IFeeRouterLaunchRouter {
    function quoteFor(address token) external view returns (address);
    function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline) external returns (uint256);
}

interface IFeeRouterV2Router {
    function factory() external view returns (address);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) external pure returns (uint256);
}

interface IFeeRouterV2Factory {
    function getPair(address a, address b) external view returns (address);
}

interface IFeeRouterV2Pair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

/// @title PadFeeRouter - the app's own fee, taken ATOMICALLY in the same transaction as the trade
/// (owner decision 2026-10-17: "better to do one tx, and in everything, rather than one for free and another
/// for the platform").
///
/// One contract per chain wraps every venue the app trades a launch on: the pad's bonding CURVE
/// (`Launchpad.buy/sell`), the graduated token's Uniswap-v2-shape PAIR (swapped directly, no token custody), the
/// pad v3.2 Uniswap-v4 VENUE (`PadV4Venue.buy` / `sellFor`), and a live pad's v3 `LaunchRouter`. The fee is
/// charged ON TOP of every on-chain fee, always in the QUOTE asset: off the input on a buy, off the proceeds on a
/// sell. Min-out is checked on the NET amount the recipient gets; the router pulls exactly `amountIn` and never
/// more; and a fee recipient that cannot receive (a USDC/USDT blocklist) is ESCROWED, never a reverted trade.
///
/// `appFeeBps` is owner-settable (default 30 at deploy), HARD CAP 100 (1%). The router holds nothing between
/// calls except escrowed fees.
contract PadFeeRouter is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_APP_FEE_BPS = 100;
    address public immutable feeRecipient;
    uint16 public appFeeBps;
    /// asset => app fees whose transfer to `feeRecipient` failed, claimable via `claimEscrow`.
    mapping(address => uint256) public escrowedFee;
    /// asset => cumulative app fees taken (paid + escrowed), for the owner page.
    mapping(address => uint256) public appFeesTaken;

    event AppFeeSet(uint16 oldBps, uint16 newBps);
    event AppFeeTaken(address indexed asset, address indexed trader, uint256 amount);
    event FeeEscrowed(address indexed asset, uint256 amount);

    error BadFee();
    error Zero();
    error Slippage();
    error Expired();
    error BadPair();

    constructor(address feeRecipient_, uint16 appFeeBps_) Ownable(msg.sender) {
        if (feeRecipient_ == address(0)) revert Zero();
        if (appFeeBps_ > MAX_APP_FEE_BPS) revert BadFee();
        feeRecipient = feeRecipient_;
        appFeeBps = appFeeBps_;
    }

    /// @notice Owner: set the app fee, at most MAX_APP_FEE_BPS (1%).
    function setAppFeeBps(uint16 bps) external onlyOwner {
        if (bps > MAX_APP_FEE_BPS) revert BadFee();
        emit AppFeeSet(appFeeBps, bps);
        appFeeBps = bps;
    }

    /// @notice Uniform owner-page read: what is escrowed here for `recipient` in `asset` (only `feeRecipient` is
    /// ever owed anything here).
    function escrowedOf(address recipient, address asset) external view returns (uint256) {
        return recipient == feeRecipient ? escrowedFee[asset] : 0;
    }

    /// @notice Pay escrowed app fees in `asset` to `feeRecipient` (anyone may call).
    function claimEscrow(address asset) external nonReentrant {
        uint256 a = escrowedFee[asset];
        if (a == 0) revert Zero();
        escrowedFee[asset] = 0;
        IERC20(asset).safeTransfer(feeRecipient, a);
    }

    // ═════════════════════════════ the pad's bonding curve ═════════════════════════════

    function curveBuy(address pad, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        address q = IFeeRouterPad(pad).base();
        uint256 net = _takeIn(q, amountIn);
        // Everything the router holds beyond `net` (escrowed fees included) is not the caller's refund.
        uint256 q0 = IERC20(q).balanceOf(address(this)) - net;
        IERC20(q).forceApprove(pad, net);
        uint256 t0 = IERC20(token).balanceOf(address(this));
        IFeeRouterPad(pad).buy(token, net, minOut, deadline); // the pad checks the NET tokens >= minOut
        IERC20(q).forceApprove(pad, 0);
        out = IERC20(token).balanceOf(address(this)) - t0;
        IERC20(token).safeTransfer(to, out);
        uint256 refund = IERC20(q).balanceOf(address(this)) - q0; // the pad's supply-cap refund
        if (refund > 0) IERC20(q).safeTransfer(msg.sender, refund);
    }

    function curveSell(address pad, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 net)
    {
        address q = IFeeRouterPad(pad).base();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(token).forceApprove(pad, amountIn);
        uint256 q0 = IERC20(q).balanceOf(address(this));
        IFeeRouterPad(pad).sell(token, amountIn, 0, deadline);
        IERC20(token).forceApprove(pad, 0);
        net = _payOutNet(q, IERC20(q).balanceOf(address(this)) - q0, minOut, to);
    }

    // ═════════════════════════════ pad v3.2 Uniswap-v4 venue ═════════════════════════════

    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        address q = IFeeRouterVenue(venue).quoteFor(token);
        if (q == address(0)) revert Zero();
        uint256 net = _takeIn(q, amountIn);
        uint256 q0 = IERC20(q).balanceOf(address(this)) - net; // escrowed fees are not a refund
        IERC20(q).forceApprove(venue, net);
        out = IFeeRouterVenue(venue).buy(token, net, minOut, to, deadline); // the venue checks min-out on `to`
        IERC20(q).forceApprove(venue, 0);
        uint256 refund = IERC20(q).balanceOf(address(this)) - q0; // input the pool could not absorb
        if (refund > 0) IERC20(q).safeTransfer(msg.sender, refund);
    }

    /// The venue pulls the tokens straight from the seller (who approved the VENUE); this router never holds them.
    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 net)
    {
        address q = IFeeRouterVenue(venue).quoteFor(token);
        if (q == address(0)) revert Zero();
        // MEASURED, never the venue's word: `venue` is caller-chosen, and a reported amount would let a fake
        // venue pay itself out of escrowed fees (internal review F1).
        uint256 q0 = IERC20(q).balanceOf(address(this));
        IFeeRouterVenue(venue).sellFor(token, msg.sender, amountIn, 0, address(this), deadline);
        net = _payOutNet(q, IERC20(q).balanceOf(address(this)) - q0, minOut, to);
    }

    // ═════════════════════ a graduated token's Uniswap-v2-shape pair (no token custody) ═════════════════════

    /// @param router the chain's v2 Router02 (its `getAmountOut` carries the fork's LP fee) - the pair must be
    /// its factory's pair for (token, quote).
    function v2Buy(address router, address token, address quote, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        if (block.timestamp > deadline) revert Expired();
        address pair = _pair(router, token, quote);
        uint256 net = _takeIn(quote, amountIn);
        IERC20(quote).safeTransfer(pair, net);
        (uint256 rIn, uint256 rOut, bool t0) = _reserves(pair, quote);
        uint256 got = IERC20(quote).balanceOf(pair) - rIn;
        uint256 poolOut = IFeeRouterV2Router(router).getAmountOut(got, rIn, rOut);
        uint256 b0 = IERC20(token).balanceOf(to);
        // `t0` = the OUTPUT is token0 (internal review V2-1: these amounts were inverted - fixed and pinned by a test)
        IFeeRouterV2Pair(pair).swap(t0 ? poolOut : 0, t0 ? 0 : poolOut, to, ""); // the token's buy levy applies
        out = IERC20(token).balanceOf(to) - b0;
        if (out < minOut) revert Slippage();
    }

    function v2Sell(address router, address token, address quote, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 net)
    {
        if (block.timestamp > deadline) revert Expired();
        address pair = _pair(router, token, quote);
        IERC20(token).safeTransferFrom(msg.sender, pair, amountIn); // the token's sell levy applies here
        (uint256 rIn, uint256 rOut, bool t0) = _reserves(pair, token);
        uint256 got = IERC20(token).balanceOf(pair) - rIn;
        uint256 poolOut = IFeeRouterV2Router(router).getAmountOut(got, rIn, rOut);
        uint256 q0 = IERC20(quote).balanceOf(address(this));
        IFeeRouterV2Pair(pair).swap(t0 ? poolOut : 0, t0 ? 0 : poolOut, address(this), "");
        net = _payOutNet(quote, IERC20(quote).balanceOf(address(this)) - q0, minOut, to);
    }

    // ═════════════════════════════ a live pad's v3 LaunchRouter ═════════════════════════════

    function v3Buy(address launchRouter, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        address q = IFeeRouterLaunchRouter(launchRouter).quoteFor(token);
        uint256 net = _takeIn(q, amountIn);
        uint256 q0 = IERC20(q).balanceOf(address(this)) - net; // escrowed fees are not a refund
        IERC20(q).forceApprove(launchRouter, net);
        out = IFeeRouterLaunchRouter(launchRouter).buy(token, net, minOut, to, deadline);
        IERC20(q).forceApprove(launchRouter, 0);
        uint256 refund = IERC20(q).balanceOf(address(this)) - q0;
        if (refund > 0) IERC20(q).safeTransfer(msg.sender, refund);
    }

    function v3Sell(address launchRouter, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 net)
    {
        address q = IFeeRouterLaunchRouter(launchRouter).quoteFor(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(token).forceApprove(launchRouter, amountIn);
        uint256 q0 = IERC20(q).balanceOf(address(this)); // measured, as in v4Sell (internal review F1)
        IFeeRouterLaunchRouter(launchRouter).sell(token, amountIn, 0, address(this), deadline);
        IERC20(token).forceApprove(launchRouter, 0);
        net = _payOutNet(q, IERC20(q).balanceOf(address(this)) - q0, minOut, to);
    }

    // ═════════════════════════════ internals ═════════════════════════════

    /// Pull exactly `amountIn` of `q` from the caller and take the app fee off it; returns what trades.
    function _takeIn(address q, uint256 amountIn) internal returns (uint256 net) {
        if (amountIn == 0) revert Zero();
        IERC20(q).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 fee = (amountIn * appFeeBps) / 10000;
        if (fee > 0) _payFee(q, fee);
        net = amountIn - fee;
    }

    /// Take the app fee off `gross` proceeds, check the NET against `minOut`, pay it to `to`.
    function _payOutNet(address q, uint256 gross, uint256 minOut, address to) internal returns (uint256 net) {
        uint256 fee = (gross * appFeeBps) / 10000;
        net = gross - fee;
        if (net < minOut) revert Slippage();
        if (fee > 0) _payFee(q, fee);
        IERC20(q).safeTransfer(to, net);
    }

    function _payFee(address asset, uint256 amount) internal {
        appFeesTaken[asset] += amount;
        emit AppFeeTaken(asset, msg.sender, amount);
        (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(IERC20.transfer.selector, feeRecipient, amount));
        if (ok && (r.length == 0 || (r.length >= 32 && abi.decode(r, (bool))))) return;
        escrowedFee[asset] += amount;
        emit FeeEscrowed(asset, amount);
    }

    function _pair(address router, address token, address quote) internal view returns (address pair) {
        pair = IFeeRouterV2Factory(IFeeRouterV2Router(router).factory()).getPair(token, quote);
        if (pair == address(0)) revert BadPair();
    }

    /// (reserve of `tin`, reserve of the other side, whether the OUTPUT is token0)
    function _reserves(address pair, address tin) internal view returns (uint256 rIn, uint256 rOut, bool outIs0) {
        (uint112 r0, uint112 r1,) = IFeeRouterV2Pair(pair).getReserves();
        bool inIs0 = IFeeRouterV2Pair(pair).token0() == tin;
        (rIn, rOut, outIs0) = inIs0 ? (uint256(r0), uint256(r1), false) : (uint256(r1), uint256(r0), true);
    }
}
