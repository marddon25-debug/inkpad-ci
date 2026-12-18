// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// The live Arc pad venue (PadV4Venue shape). `buy`/`sell` are the direct paths used when no fee router is wired.
interface ITradeVenue {
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

/// The app's PadFeeRouter. `v4Buy` pulls the quote from msg.sender and refunds unused input to it; `v4Sell` has the
/// VENUE pull the tokens from msg.sender (who must have approved the venue) and pays the net quote to `to`.
interface ITradeFeeRouter {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

/// @title ArcBundleTradeRouter - ONE-transaction bulk BUY or SELL from many bundle wallets at once.
///
/// Every wallet signs its own order off-chain (EIP-712, gasless). One transaction - sent by anyone, normally one of
/// the bundle's own wallets - then pulls each wallet's input, makes ONE swap through the venue for the whole bundle,
/// and pays every wallet its pro-rata share of the output (the last wallet absorbs rounding dust, so the router keeps
/// nothing). The output always goes back to the wallet that put the input in.
///
///   SELL: each wallet has approved this router for the token once; its order names the exact token amount and the
///         least USDC (after the bundle fee) it accepts.
///   BUY:  each wallet's USDC is pulled with an EIP-2612 permit (Arc USDC supports it) or a prior approval; its order
///         names the USDC it spends (fee included) and the least tokens it accepts.
///
/// ── AUTHORIZATION ─────────────────────────────────────────────────────────────────────
/// An order binds token, venue, fee router, side, amount, min-out, fee rate, the wallet's nonce and a deadline. Only
/// the wallet's own signature can move its funds; a submitter can neither change a parameter nor replay an order
/// (per-wallet nonce, consumed on use). An approval alone is NOT enough - nobody can force a wallet to trade.
///
/// ── FEES ──────────────────────────────────────────────────────────────────────────────
/// The bundle service fee goes to the immutable `feeWallet`. The order's `feeBps` must be at least 2% per started
/// 10 wallets in the call and at most 20%, so the platform minimum can't be skipped. Buys pay it on the USDC in,
/// sells on the USDC out. The on-chain platform fee, creator tax and app fee are charged inside the venue path.
///
/// ── SAFETY ────────────────────────────────────────────────────────────────────────────
/// nonReentrant; SafeERC20; amounts are MEASURED (never a venue's word); approvals are returned to 0; no owner, no
/// admin, no custody - the router reverts if it ends a call holding any token or USDC it did not start with.
contract ArcBundleTradeRouter is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    /// The most wallets one call may trade for (bounds the loops and the per-tx gas: 50 x ~90k + one swap).
    uint256 public constant MAX_WALLETS = 50;
    /// The platform minimum: 2% for every started block of 10 wallets in the call.
    uint256 public constant FEE_BPS_PER_10 = 200;
    uint256 public constant MAX_FEE_BPS = 2_000;

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address token,address venue,address feeRouter,bool sell,uint256 amountIn,uint256 minOut,uint16 feeBps,uint256 nonce,uint256 deadline)"
    );

    /// Arc USDC (6-dp), the pad's quote asset and the gas token.
    IERC20 public immutable usdc;
    /// Where the bundle service fee is paid. Immutable - never a redirect path.
    address public immutable feeWallet;
    /// Per-wallet order nonce; an order must carry the current value and consumes it.
    mapping(address => uint256) public nonces;

    struct Order {
        address wallet;
        uint256 amountIn; // sell: tokens; buy: USDC (fee included)
        uint256 minOut; // sell: USDC after the fee; buy: tokens
        uint256 deadline;
        bytes sig; // the wallet's EIP-712 signature over the order
    }

    /// An EIP-2612 USDC permit for a buy order. `value == 0` = no permit (the wallet pre-approved this router).
    struct Permit {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct Route {
        address venue;
        address feeRouter; // 0 = trade on the venue directly
        address token;
        uint16 feeBps;
    }

    event BundleTraded(address indexed token, bool indexed sell, uint256 wallets, uint256 amountIn, uint256 amountOut, uint256 fee);
    event BundleShare(address indexed token, address indexed wallet, bool indexed sell, uint256 amountIn, uint256 amountOut);

    error BadBundle();
    error BadFee();
    error BadSignature();
    error Expired();
    error Slippage();
    error PermitFailed();
    error Leftover();
    error BadConfig();

    constructor(address usdc_, address feeWallet_) EIP712("UniPad Bundle", "1") {
        if (usdc_ == address(0) || usdc_.code.length == 0 || feeWallet_ == address(0)) revert BadConfig();
        usdc = IERC20(usdc_);
        feeWallet = feeWallet_;
    }

    /// The least fee (bps) a call trading for `n` wallets must carry.
    function minFeeBps(uint256 n) public pure returns (uint256) {
        return FEE_BPS_PER_10 * ((n + 9) / 10);
    }

    /// The EIP-712 digest a wallet signs for an order (also what the app shows / signs locally).
    function orderDigest(Route calldata rt, bool sell, uint256 amountIn, uint256 minOut, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(ORDER_TYPEHASH, rt.token, rt.venue, rt.feeRouter, sell, amountIn, minOut, rt.feeBps, nonce, deadline))
        );
    }

    /// The EIP-712 domain separator (for clients that sign without reading eip712Domain()).
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ══════════════════════════════════════════ SELL ══════════════════════════════════════════

    /// @notice Sell for every wallet in ONE swap; each wallet gets its pro-rata USDC (after the fee).
    function bundleSell(Route calldata rt, Order[] calldata orders) external nonReentrant returns (uint256 proceeds) {
        uint256 n = _checkCall(rt, orders.length);
        IERC20 token = IERC20(rt.token);
        uint256 tok0 = token.balanceOf(address(this));
        uint256 usdc0 = usdc.balanceOf(address(this));

        // 1) pull every wallet's tokens (MEASURED: a transfer-taxed token credits less than it moves)
        uint256[] memory got = new uint256[](n);
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            Order calldata o = orders[i];
            _verify(rt, o, true);
            uint256 b = token.balanceOf(address(this));
            token.safeTransferFrom(o.wallet, address(this), o.amountIn);
            got[i] = token.balanceOf(address(this)) - b;
            sum += got[i];
        }
        if (sum == 0) revert BadBundle();

        // 2) ONE sell of the whole bundle. Either way the VENUE pulls the tokens from this router.
        token.forceApprove(rt.venue, sum);
        if (rt.feeRouter != address(0)) {
            ITradeFeeRouter(rt.feeRouter).v4Sell(rt.venue, rt.token, sum, 0, address(this), block.timestamp);
        } else {
            ITradeVenue(rt.venue).sell(rt.token, sum, 0, address(this), block.timestamp);
        }
        token.forceApprove(rt.venue, 0);
        if (token.balanceOf(address(this)) != tok0) revert Leftover(); // the pool must take every token

        // 3) fee, then pro-rata payout by tokens contributed
        proceeds = usdc.balanceOf(address(this)) - usdc0;
        uint256 fee = (proceeds * rt.feeBps) / BPS;
        if (fee != 0) usdc.safeTransfer(feeWallet, fee);
        uint256 net = proceeds - fee;
        uint256 paid;
        for (uint256 i; i < n; ++i) {
            uint256 share = i + 1 == n ? net - paid : (net * got[i]) / sum;
            paid += share;
            if (share < orders[i].minOut) revert Slippage();
            if (share != 0) usdc.safeTransfer(orders[i].wallet, share);
            emit BundleShare(rt.token, orders[i].wallet, true, got[i], share);
        }
        if (usdc.balanceOf(address(this)) != usdc0) revert Leftover();
        emit BundleTraded(rt.token, true, n, sum, proceeds, fee);
    }

    // ══════════════════════════════════════════ BUY ═══════════════════════════════════════════

    /// @notice Buy for every wallet in ONE swap; each wallet gets its pro-rata tokens. `permits[i]` funds order i
    /// (value 0 = the wallet already approved this router). A permit that was front-run is tolerated while the
    /// allowance it granted is still there.
    function bundleBuy(Route calldata rt, Order[] calldata orders, Permit[] calldata permits)
        external
        nonReentrant
        returns (uint256 totalOut)
    {
        uint256 n = _checkCall(rt, orders.length);
        if (permits.length != n) revert BadBundle();
        IERC20 token = IERC20(rt.token);
        uint256 tok0 = token.balanceOf(address(this));
        uint256 usdc0 = usdc.balanceOf(address(this));

        // 1) pull every wallet's USDC (fee included in its amount)
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            Order calldata o = orders[i];
            if (o.amountIn == 0) revert BadBundle();
            _verify(rt, o, false);
            _permit(o.wallet, o.amountIn, permits[i]);
            usdc.safeTransferFrom(o.wallet, address(this), o.amountIn);
            sum += o.amountIn;
        }

        // 2) fee, then ONE buy of the whole bundle to this router
        uint256 fee = (sum * rt.feeBps) / BPS;
        if (fee != 0) usdc.safeTransfer(feeWallet, fee);
        uint256 spend = sum - fee;
        address spender = rt.feeRouter != address(0) ? rt.feeRouter : rt.venue;
        usdc.forceApprove(spender, spend);
        if (rt.feeRouter != address(0)) {
            ITradeFeeRouter(rt.feeRouter).v4Buy(rt.venue, rt.token, spend, 0, address(this), block.timestamp);
        } else {
            ITradeVenue(rt.venue).buy(rt.token, spend, 0, address(this), block.timestamp);
        }
        usdc.forceApprove(spender, 0);
        totalOut = token.balanceOf(address(this)) - tok0;
        uint256 refund = usdc.balanceOf(address(this)) - usdc0; // input the pool could not absorb

        // 3) pro-rata tokens (and any refund) by USDC put in
        uint256 given;
        uint256 back;
        for (uint256 i; i < n; ++i) {
            bool last = i + 1 == n;
            uint256 share = last ? totalOut - given : (totalOut * orders[i].amountIn) / sum;
            given += share;
            if (share < orders[i].minOut) revert Slippage();
            if (share != 0) token.safeTransfer(orders[i].wallet, share);
            if (refund != 0) {
                uint256 r = last ? refund - back : (refund * orders[i].amountIn) / sum;
                back += r;
                if (r != 0) usdc.safeTransfer(orders[i].wallet, r);
            }
            emit BundleShare(rt.token, orders[i].wallet, false, orders[i].amountIn, share);
        }
        if (token.balanceOf(address(this)) != tok0 || usdc.balanceOf(address(this)) != usdc0) revert Leftover();
        emit BundleTraded(rt.token, false, n, sum, totalOut, fee);
    }

    // ═══════════════════════════════════════ internals ════════════════════════════════════════

    function _checkCall(Route calldata rt, uint256 n) private view returns (uint256) {
        if (n == 0 || n > MAX_WALLETS || rt.venue == address(0) || rt.token == address(0) || rt.token == address(usdc)) {
            revert BadBundle();
        }
        if (rt.feeBps < minFeeBps(n) || rt.feeBps > MAX_FEE_BPS) revert BadFee();
        return n;
    }

    function _verify(Route calldata rt, Order calldata o, bool sell) private {
        if (o.deadline < block.timestamp) revert Expired();
        if (o.wallet == address(0) || o.wallet == address(this)) revert BadBundle();
        uint256 nonce = nonces[o.wallet]++;
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(ORDER_TYPEHASH, rt.token, rt.venue, rt.feeRouter, sell, o.amountIn, o.minOut, rt.feeBps, nonce, o.deadline))
        );
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, o.sig);
        if (err != ECDSA.RecoverError.NoError || signer != o.wallet) revert BadSignature();
    }

    function _permit(address wallet, uint256 need, Permit calldata p) private {
        if (p.value == 0) return;
        try IERC20Permit(address(usdc)).permit(wallet, address(this), p.value, p.deadline, p.v, p.r, p.s) {}
        catch {
            if (usdc.allowance(wallet, address(this)) < need) revert PermitFailed();
        }
    }
}
