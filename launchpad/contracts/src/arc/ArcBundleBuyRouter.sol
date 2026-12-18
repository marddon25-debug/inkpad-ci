// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {LaunchToken} from "../LaunchToken.sol";

/// The live Arc pad venue (PadV4Venue). `feeRouter()` is the app's PadFeeRouter; `quoteFor` the token's quote
/// asset; `buy` the direct venue buy used only when no fee router is wired.
interface IBundleVenue {
    function feeRouter() external view returns (address);
    function quoteFor(address token) external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
}

/// The app's PadFeeRouter. `v4Buy` pulls `amountIn` quote from msg.sender (this router), charges the app fee,
/// buys through the venue to `to`, and refunds any unused quote to msg.sender. The on-chain platform + creator
/// tax and the 0.3% app fee are all charged INSIDE this call - this router never re-implements them.
interface IBundleFeeRouter {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
}

/// @title ArcBundleBuyRouter - ONE-transaction atomic bundle BUY for the Arc pad. A single signature buys a launch
/// token through the CURRENT live venue's fee router and disperses the bought tokens pro-rata to N recipient wallets,
/// instead of N separate per-wallet buys. It works with ANY token the live venue trades (not only v2 launches),
/// because it goes through the venue's own buy path.
///
/// Mirrors ArcV4LauncherAS.launchAndBundle + ArcASLib.disperse: pull the sum of the per-recipient quote amounts in
/// ONE transferFrom (so the user makes ONE approval to this router), route the whole sum through the venue's fee
/// router as a single buy, then disperse the bought tokens pro-rata with the last recipient absorbing the rounding
/// dust (so the router keeps nothing). Per-recipient and global min-out are enforced, and a token's active max-wallet
/// cap is respected exactly as the launcher's disperse does.
///
/// ── FEES ───────────────────────────────────────────────────────────────────────────────
/// This router adds a FLAT bundle service fee of 2% per 10 recipients (feeBps = 200 * ceil(n/10), floor division on
/// the sum), paid to the immutable `feeWallet`. The on-chain 1% platform fee, the token's creator tax and the 0.3%
/// app fee are charged automatically inside `v4Buy` and are NOT re-implemented here.
///
/// ── SAFETY ─────────────────────────────────────────────────────────────────────────────
/// nonReentrant; SafeERC20; every approval is set and then returned to 0; no owner, no admin, no custody - the router
/// holds nothing between calls and reverts if it ends a call holding any token or any quote it did not start with.
/// The bundle fee schedule and `feeWallet` are immutable, so the service fee can never be raised or redirected.
contract ArcBundleBuyRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    /// The most recipients a single bundle may disperse to (bounds the loop + per-call gas).
    uint256 public constant MAX_RECIPIENTS = 50;
    /// The bundle service fee: 2% for every started block of 10 recipients, on the summed quote.
    uint16 public constant BUNDLE_FEE_BPS_PER_10 = 200; // 2%

    /// The quote asset of the Arc pad: USDC (6-dp), 0x3600...0000 on Arc mainnet.
    IERC20 public immutable usdc;
    /// Where the bundle service fee is paid. Immutable - never a redirect path.
    address public immutable feeWallet;

    event BundleBought(address indexed token, uint256 recipients, uint256 sumUsdc, uint256 totalOut);
    event BundleShare(address indexed token, address indexed recipient, uint256 usdcIn, uint256 tokensOut, uint256 gasStipend);

    error BadBundle();
    error Slippage();
    error RecipientExceedsMaxWallet();
    error LeftoverToken();
    error LeftoverUsdc();
    error BadConfig();
    error PermitValueTooLow();
    error PermitFailed();

    constructor(address usdc_, address feeWallet_) {
        if (usdc_ == address(0) || usdc_.code.length == 0 || feeWallet_ == address(0)) revert BadConfig();
        usdc = IERC20(usdc_);
        feeWallet = feeWallet_;
    }

    /// @notice The bundle service fee for `n` recipients on `sumUsdc`: 2% per started 10 recipients, floor division.
    function bundleFee(uint256 sumUsdc, uint256 n) public pure returns (uint256) {
        uint256 tiers = (n + 9) / 10; // ceil(n / 10)
        return (sumUsdc * (uint256(BUNDLE_FEE_BPS_PER_10) * tiers)) / BPS;
    }

    /// @notice Atomically buy `token` for the summed quote and disperse the bought tokens pro-rata to `recipients`.
    /// ONE USDC approval to this router covers it (sum + fee). The router keeps nothing. For wallets that have
    /// pre-approved this router; see `bundleBuyWithPermit` for the gasless-approval, true one-tx variant.
    /// @param venue        the live Arc pad venue to buy through.
    /// @param token        the launch token to buy.
    /// @param recipients   who receives the bought tokens (1..MAX_RECIPIENTS, each non-zero and != this router).
    /// @param usdcAmounts  per-recipient quote weight (each > 0); the buy uses their sum, the disperse is pro-rata.
    /// @param minTokensOut per-recipient minimum tokens out; their sum is the global min passed to the venue buy.
    /// @param deadline     buy deadline forwarded to the venue.
    /// @param gasPerRecipient USDC (6-dp) sent to EACH recipient as a gas stipend (Arc's gas token is USDC, so a
    ///        freshly-bundled wallet needs some to later approve/sell/sweep). <= 1e6 (1 USDC). 0 = no stipend.
    function bundleBuy(
        address venue,
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 deadline,
        uint256 gasPerRecipient
    ) external nonReentrant returns (uint256 totalOut) {
        return _bundleBuy(venue, token, recipients, usdcAmounts, minTokensOut, deadline, gasPerRecipient);
    }

    /// @notice TRUE ONE-TRANSACTION variant: the user signs an EIP-2612 USDC permit off-chain (gasless), then submits
    /// ONE on-chain tx. This applies the permit (granting this router the allowance) and then runs the IDENTICAL
    /// bundle path. `permitValue` must cover sum + fee. Arc USDC supports permit (name "USDC", version "2").
    /// If the permit call reverts but the router ALREADY holds a sufficient allowance (e.g. a front-run consumed the
    /// same permit, or the user pre-approved), the bundle still proceeds - a griefing front-run cannot brick it.
    function bundleBuyWithPermit(
        address venue,
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 deadline,
        uint256 gasPerRecipient,
        uint256 permitValue,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant returns (uint256 totalOut) {
        // The exact amount this bundle will pull: sum of quote + service fee + the per-recipient gas stipend. Full
        // validation happens in _bundleBuy; this pass only sizes the permit. A mismatch reverts there before funds move.
        uint256 len = usdcAmounts.length;
        uint256 sumUsdc;
        for (uint256 i; i < len; ++i) {
            sumUsdc += usdcAmounts[i];
        }
        // fee is on sumUsdc ONLY; the stipend (gasPerRecipient * n) is added untaxed.
        uint256 need = sumUsdc + bundleFee(sumUsdc, recipients.length) + gasPerRecipient * recipients.length;
        if (permitValue < need) revert PermitValueTooLow();

        // Apply the permit; tolerate a revert IFF the router already holds enough allowance (front-run / pre-approval).
        try IERC20Permit(address(usdc)).permit(msg.sender, address(this), permitValue, permitDeadline, v, r, s) {}
        catch {
            if (usdc.allowance(msg.sender, address(this)) < need) revert PermitFailed();
        }
        return _bundleBuy(venue, token, recipients, usdcAmounts, minTokensOut, deadline, gasPerRecipient);
    }

    /// The shared bundle body for both entrypoints: validate, pull sum + fee + stipend in one transferFrom, fee to
    /// `feeWallet`, one buy through the venue's fee router, pro-rata disperse (last absorbs dust) + per-recipient gas
    /// stipend, refund, zero-balance asserts.
    function _bundleBuy(
        address venue,
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 deadline,
        uint256 gasPerRecipient
    ) internal returns (uint256 totalOut) {
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_RECIPIENTS || usdcAmounts.length != n || minTokensOut.length != n) revert BadBundle();
        if (gasPerRecipient > 1e6) revert BadBundle(); // <= 1 USDC (6-dp) of gas stipend per wallet

        uint256 sumUsdc;
        uint256 sumMin;
        for (uint256 i; i < n; ++i) {
            address r = recipients[i];
            if (r == address(0) || r == address(this) || usdcAmounts[i] == 0) revert BadBundle();
            sumUsdc += usdcAmounts[i];
            sumMin += minTokensOut[i];
        }
        // sumUsdc > 0 is guaranteed: n >= 1 and every usdcAmounts[i] > 0.

        uint256 fee = bundleFee(sumUsdc, n); // fee is on sumUsdc ONLY, never on the stipend
        uint256 stipendTotal = gasPerRecipient * n;
        // MEASURED starting balances: the bundle must NET zero on this router; any pre-existing/donated balance is
        // left untouched and the end-of-call asserts hold against it (never swept, never a brick).
        uint256 usdc0 = usdc.balanceOf(address(this));
        uint256 token0 = IERC20(token).balanceOf(address(this));

        // ONE pull from the user: the whole bundle quote + the service fee + the per-recipient gas stipend.
        usdc.safeTransferFrom(msg.sender, address(this), sumUsdc + fee + stipendTotal);
        if (fee != 0) usdc.safeTransfer(feeWallet, fee);

        // ONE buy of the whole bundle through the venue's fee router (the on-chain + app fees are charged inside it).
        address fr = IBundleVenue(venue).feeRouter();
        if (fr != address(0)) {
            usdc.forceApprove(fr, sumUsdc);
            IBundleFeeRouter(fr).v4Buy(venue, token, sumUsdc, sumMin, address(this), deadline);
            usdc.forceApprove(fr, 0);
        } else {
            usdc.forceApprove(venue, sumUsdc);
            IBundleVenue(venue).buy(token, sumUsdc, sumMin, address(this), deadline);
            usdc.forceApprove(venue, 0);
        }
        // MEASURED tokens received (never the venue's reported figure): protects against a lying `venue`.
        totalOut = IERC20(token).balanceOf(address(this)) - token0;
        if (totalOut < sumMin) revert Slippage();

        _disperse(token, recipients, usdcAmounts, minTokensOut, sumUsdc, totalOut, gasPerRecipient);

        // Refund the bundle's own unused quote to the user (v4Buy refunds unspent input to this router). The stipend
        // has already left the router (sent to recipients in _disperse), so this refund is only the unspent BUY input.
        uint256 back = usdc.balanceOf(address(this));
        if (back > usdc0) usdc.safeTransfer(msg.sender, back - usdc0);
        // The router nets ZERO: it holds only whatever it started with (0 in normal operation).
        if (IERC20(token).balanceOf(address(this)) != token0) revert LeftoverToken();
        if (usdc.balanceOf(address(this)) != usdc0) revert LeftoverUsdc();

        emit BundleBought(token, n, sumUsdc, totalOut);
    }

    /// Pro-rata disperse of the bought tokens; the last recipient absorbs the rounding dust so the router keeps
    /// nothing. Per-recipient min-out and the token's active max-wallet cap are enforced exactly as ArcASLib.disperse.
    function _disperse(
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 sumUsdc,
        uint256 totalOut,
        uint256 gasPerRecipient
    ) private {
        uint256 n = recipients.length;
        uint256 dispersed;
        for (uint256 i; i < n; ++i) {
            uint256 share = i + 1 == n ? totalOut - dispersed : (totalOut * usdcAmounts[i]) / sumUsdc;
            dispersed += share;
            if (share < minTokensOut[i]) revert Slippage();
            // per-recipient: max-wallet check + token share + the gas stipend (split out to keep the stack shallow).
            _payShare(token, recipients[i], usdcAmounts[i], share, gasPerRecipient);
        }
    }

    /// Enforce the token's active max-wallet cap for `to`, send its token `share`, and the `gasPerRecipient` USDC
    /// stipend (a fresh wallet on Arc needs USDC - the gas token - to act on its new tokens). Split from the loop so
    /// the dispersal stays under the IR stack limit.
    function _payShare(address token, address to, uint256 usdcIn, uint256 share, uint256 gasPerRecipient) private {
        LaunchToken t = LaunchToken(token);
        if (t.maxWalletActive() && !t.limitExempt(to) && t.balanceOf(to) + share > t.maxWalletTokens()) {
            revert RecipientExceedsMaxWallet();
        }
        IERC20(token).safeTransfer(to, share);
        if (gasPerRecipient != 0) usdc.safeTransfer(to, gasPerRecipient);
        emit BundleShare(token, to, usdcIn, share, gasPerRecipient);
    }
}
