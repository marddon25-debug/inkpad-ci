// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title ArcBundleSwapRouter - ONE-transaction bulk BUY or SELL from many bundle wallets for ANY Arc token (other
/// launchpads' tokens included), through the KyberSwap aggregator.
///
/// Every wallet signs its own order off-chain (EIP-712). One transaction - sent by anyone, normally one of the bundle's
/// own wallets - pulls each wallet's input, makes ONE aggregator swap for the whole bundle (the swap's recipient is this
/// router), and pays every wallet its pro-rata share of the output (the last wallet absorbs rounding dust; any input the
/// swap did not use is refunded pro-rata). Output always goes back to the wallet that put the input in.
///
/// ── WHAT EVERY WALLET SIGNS ───────────────────────────────────────────────────────────
/// token, side, its amount in, its least amount out, the fee rate, keccak256 of the EXACT swap calldata, the bundle id
/// (keccak256 of the ordered wallet list) and its nonce + deadline. So a submitter can't change the swap, the fee, any
/// amount, or the set of wallets - and can't peel one order off a bundle to break the rest (the bundle id differs).
///
/// ── WHAT IT CALLS ─────────────────────────────────────────────────────────────────────
/// Only `swapTarget` (the aggregator's router, fixed at deploy) with the signed calldata, after approving it for EXACTLY
/// the bundle's input (reset to 0 after). The aggregator pulls from msg.sender (this router) only, so the approvals
/// wallets gave this router can never be reached through it.
///
/// ── FEES ──────────────────────────────────────────────────────────────────────────────
/// The bundle fee (signed by every wallet, at most 20%) goes to the immutable `feeWallet`: buys pay it on the USDC in,
/// sells on the USDC out.
///
/// nonReentrant; SafeERC20; amounts MEASURED; no owner, no admin, no custody - it reverts if it ends a call holding any
/// token or USDC it did not start with.
contract ArcBundleSwapRouter is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_WALLETS = 50;
    uint256 public constant MAX_FEE_BPS = 2_000;

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address token,bool sell,uint256 amountIn,uint256 minOut,uint16 feeBps,bytes32 swapHash,bytes32 bundleId,uint256 nonce,uint256 deadline)"
    );

    IERC20 public immutable usdc;
    address public immutable feeWallet;
    /// The only contract this router ever calls with caller-supplied data (KyberSwap MetaAggregationRouterV2 on Arc).
    address public immutable swapTarget;
    mapping(address => uint256) public nonces;

    struct Order {
        address wallet;
        uint256 amountIn; // sell: tokens; buy: USDC (fee included)
        uint256 minOut; // sell: USDC after the fee; buy: tokens
        uint256 deadline;
        bytes sig;
    }

    struct Permit {
        uint256 value; // 0 = no permit (the wallet approved this router)
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct Route {
        address token;
        bool sell;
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
    error SwapFailed();
    error Leftover();
    error BadConfig();

    constructor(address usdc_, address feeWallet_, address swapTarget_) EIP712("UniPad Bundle Swap", "1") {
        if (usdc_.code.length == 0 || feeWallet_ == address(0) || swapTarget_.code.length == 0) revert BadConfig();
        usdc = IERC20(usdc_);
        feeWallet = feeWallet_;
        swapTarget = swapTarget_;
    }

    /// The bundle id every order of a call signs: the ordered wallet list.
    function bundleIdOf(address[] memory wallets) public pure returns (bytes32) {
        return keccak256(abi.encode(wallets));
    }

    function orderDigest(Route calldata rt, uint256 amountIn, uint256 minOut, bytes32 swapHash, bytes32 bundleId, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(ORDER_TYPEHASH, rt.token, rt.sell, amountIn, minOut, rt.feeBps, swapHash, bundleId, nonce, deadline))
        );
    }

    /// @notice Buy (rt.sell = false) or sell for every wallet in ONE aggregator swap. `swapData` must be built for the
    /// bundle's net input (buys: sum - fee; sells: the summed tokens) with this router as sender and recipient.
    function bundleSwap(Route calldata rt, Order[] calldata orders, Permit[] calldata permits, bytes calldata swapData)
        external
        nonReentrant
        returns (uint256 out)
    {
        uint256 n = orders.length;
        if (n == 0 || n > MAX_WALLETS || rt.token == address(0) || rt.token == address(usdc)) revert BadBundle();
        if (rt.feeBps > MAX_FEE_BPS) revert BadFee();
        if (!rt.sell && permits.length != n) revert BadBundle();
        bytes32 bundleId = _bundleId(orders);
        bytes32 swapHash = keccak256(swapData);
        IERC20 tin = rt.sell ? IERC20(rt.token) : usdc;
        IERC20 tout = rt.sell ? usdc : IERC20(rt.token);
        uint256 in0 = tin.balanceOf(address(this));
        uint256 out0 = tout.balanceOf(address(this));

        // 1) every wallet's input (measured)
        uint256[] memory got = new uint256[](n);
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            Order calldata o = orders[i];
            if (o.amountIn == 0) revert BadBundle();
            _verify(rt, o, swapHash, bundleId);
            if (!rt.sell) _permit(o.wallet, o.amountIn, permits[i]);
            uint256 b = tin.balanceOf(address(this));
            tin.safeTransferFrom(o.wallet, address(this), o.amountIn);
            got[i] = tin.balanceOf(address(this)) - b;
            sum += got[i];
        }

        // 2) buys pay the fee on the way in; then ONE swap of the whole bundle
        uint256 fee;
        uint256 spend = sum;
        if (!rt.sell) {
            fee = (sum * rt.feeBps) / BPS;
            if (fee != 0) usdc.safeTransfer(feeWallet, fee);
            spend = sum - fee;
        }
        tin.forceApprove(swapTarget, spend);
        (bool ok,) = swapTarget.call(swapData);
        if (!ok) revert SwapFailed();
        tin.forceApprove(swapTarget, 0);
        out = tout.balanceOf(address(this)) - out0;
        uint256 refund = tin.balanceOf(address(this)) - in0; // input the swap did not use

        // 3) sells pay the fee on the way out; then pro-rata payout (and any refund) by input
        if (rt.sell) {
            fee = (out * rt.feeBps) / BPS;
            if (fee != 0) usdc.safeTransfer(feeWallet, fee);
        }
        _payout(rt, orders, got, sum, out - (rt.sell ? fee : 0), refund, tin, tout);
        if (tin.balanceOf(address(this)) != in0 || tout.balanceOf(address(this)) != out0) revert Leftover();
        emit BundleTraded(rt.token, rt.sell, n, sum, out, fee);
    }

    function _payout(Route calldata rt, Order[] calldata orders, uint256[] memory got, uint256 sum, uint256 net, uint256 refund, IERC20 tin, IERC20 tout)
        private
    {
        uint256 n = orders.length;
        uint256 paid;
        uint256 back;
        for (uint256 i; i < n; ++i) {
            bool last = i + 1 == n;
            uint256 share = last ? net - paid : (net * got[i]) / sum;
            paid += share;
            if (share < orders[i].minOut) revert Slippage();
            if (share != 0) tout.safeTransfer(orders[i].wallet, share);
            if (refund != 0) {
                uint256 r = last ? refund - back : (refund * got[i]) / sum;
                back += r;
                if (r != 0) tin.safeTransfer(orders[i].wallet, r);
            }
            emit BundleShare(rt.token, orders[i].wallet, rt.sell, got[i], share);
        }
    }

    function _bundleId(Order[] calldata orders) private pure returns (bytes32) {
        address[] memory w = new address[](orders.length);
        for (uint256 i; i < orders.length; ++i) w[i] = orders[i].wallet;
        return keccak256(abi.encode(w));
    }

    function _verify(Route calldata rt, Order calldata o, bytes32 swapHash, bytes32 bundleId) private {
        if (o.deadline < block.timestamp) revert Expired();
        if (o.wallet == address(0) || o.wallet == address(this)) revert BadBundle();
        uint256 nonce = nonces[o.wallet]++;
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(ORDER_TYPEHASH, rt.token, rt.sell, o.amountIn, o.minOut, rt.feeBps, swapHash, bundleId, nonce, o.deadline))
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
