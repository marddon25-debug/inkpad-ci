// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title ArcBundleFunder - ONE-transaction "fee + fund every bundle wallet". Unlike ArcBundleBuyRouter (which buys
/// and disperses, so the router is the on-chain buyer), this contract ONLY pays the platform fee and sends each
/// bundle wallet its USDC in one tx; each wallet THEN signs its own buy, so EVERY wallet is the real on-chain buyer.
///
/// On Arc USDC is both the buy quote AND the gas token, so each wallet is funded with `amounts[i]` (its buy budget)
/// PLUS `gasPerRecipient` (gas headroom). ONE USDC approval covers the whole bundle (sum + fee + gas*n).
///
/// ── FEES ───────────────────────────────────────────────────────────────────────────────
/// Flat service fee of 2% per started 10 recipients (feeBps = 200 * ceil(n/10), floor division), on sum(amounts)
/// ONLY - never on the gas headroom - paid to the immutable `feeWallet`.
///
/// ── SAFETY ─────────────────────────────────────────────────────────────────────────────
/// nonReentrant; SafeERC20; no owner, no admin, no custody - every USDC pulled is paid straight out (fee + per-wallet
/// funding) and the contract reverts if it ends a call holding any USDC it did not start with. The fee schedule and
/// `feeWallet` are immutable, so the service fee can never be raised or redirected.
contract ArcBundleFunder is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    /// No venue loop here (pure transfers), so a higher cap than ArcBundleBuyRouter.
    uint256 public constant MAX_RECIPIENTS = 100;
    /// 2% per started 10 recipients.
    uint16 public constant BUNDLE_FEE_BPS_PER_10 = 200;

    /// The quote/gas asset of the Arc pad: USDC (6-dp), 0x3600...0000 on Arc mainnet.
    IERC20 public immutable usdc;
    /// Where the service fee is paid. Immutable - never a redirect path.
    address public immutable feeWallet;

    event Funded(address indexed payer, uint256 recipients, uint256 sum, uint256 fee, uint256 gasPerRecipient);
    event WalletFunded(address indexed recipient, uint256 amount);

    error BadBundle();
    error BadConfig();
    error PermitValueTooLow();
    error PermitFailed();
    error LeftoverUsdc();

    constructor(address usdc_, address feeWallet_) {
        if (usdc_ == address(0) || usdc_.code.length == 0 || feeWallet_ == address(0)) revert BadConfig();
        usdc = IERC20(usdc_);
        feeWallet = feeWallet_;
    }

    /// @notice The service fee for `n` recipients on `sum`: 2% per started 10 recipients, floor division.
    function bundleFee(uint256 sum, uint256 n) public pure returns (uint256) {
        uint256 tiers = (n + 9) / 10; // ceil(n / 10)
        return (sum * (uint256(BUNDLE_FEE_BPS_PER_10) * tiers)) / BPS;
    }

    /// @notice Pay the fee and fund every wallet in one tx. Each recipient receives `amounts[i] + gasPerRecipient`.
    /// For wallets/EOAs that pre-approved this contract; see `fundWithPermit` for the gasless-approval, one-tx variant.
    function fund(address[] calldata recipients, uint256[] calldata amounts, uint256 gasPerRecipient)
        external
        nonReentrant
    {
        _fund(recipients, amounts, gasPerRecipient);
    }

    /// @notice TRUE ONE-TRANSACTION variant: the payer signs an EIP-2612 USDC permit off-chain, then submits ONE tx.
    /// `permitValue` must cover sum + fee + gas*n. If the permit call reverts but the contract already holds a
    /// sufficient allowance (front-run / pre-approval), the funding still proceeds.
    function fundWithPermit(
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256 gasPerRecipient,
        uint256 permitValue,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        // Size the permit: sum(amounts) + fee(on sum only) + the gas headroom. Full validation is in _fund.
        uint256 len = amounts.length;
        uint256 sum;
        for (uint256 i; i < len; ++i) {
            sum += amounts[i];
        }
        uint256 need = sum + bundleFee(sum, recipients.length) + gasPerRecipient * recipients.length;
        if (permitValue < need) revert PermitValueTooLow();

        try IERC20Permit(address(usdc)).permit(msg.sender, address(this), permitValue, permitDeadline, v, r, s) {}
        catch {
            if (usdc.allowance(msg.sender, address(this)) < need) revert PermitFailed();
        }
        _fund(recipients, amounts, gasPerRecipient);
    }

    /// Shared body: validate, ONE pull of (sum + fee + gas*n), fee to `feeWallet`, then `amounts[i] + gas` to each
    /// recipient. The contract nets ZERO USDC (it holds only whatever it started with).
    function _fund(address[] calldata recipients, uint256[] calldata amounts, uint256 gasPerRecipient) internal {
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_RECIPIENTS || amounts.length != n) revert BadBundle();
        if (gasPerRecipient > 1e6) revert BadBundle(); // <= 1 USDC (6-dp) of gas headroom per wallet

        uint256 sum;
        for (uint256 i; i < n; ++i) {
            if (recipients[i] == address(0) || recipients[i] == address(this) || amounts[i] == 0) revert BadBundle();
            sum += amounts[i];
        }
        // sum > 0 is guaranteed: n >= 1 and every amounts[i] > 0.

        uint256 fee = bundleFee(sum, n); // on sum ONLY, never on the gas headroom
        uint256 usdc0 = usdc.balanceOf(address(this)); // MEASURED: the call must net zero on this contract

        usdc.safeTransferFrom(msg.sender, address(this), sum + fee + gasPerRecipient * n);
        if (fee != 0) usdc.safeTransfer(feeWallet, fee);
        for (uint256 i; i < n; ++i) {
            uint256 a = amounts[i] + gasPerRecipient;
            usdc.safeTransfer(recipients[i], a);
            emit WalletFunded(recipients[i], a);
        }
        // Everything pulled was paid out: fee + Σ(amounts[i] + gas) == sum + fee + gas*n.
        if (usdc.balanceOf(address(this)) != usdc0) revert LeftoverUsdc();
        emit Funded(msg.sender, n, sum, fee, gasPerRecipient);
    }
}
