// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ILaunchpadBuy {
    function base() external view returns (address);
    function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) external returns (uint256);
    function feeRecipient() external view returns (address);
    function router() external view returns (address);
}

/// The pad and token reads `bundleBuyCurveMin` needs for its max-buy rule (all present on pad v3.1).
interface ILaunchpadCurveView {
    function curveOf(address token) external view returns (uint256 virtualBase, uint256 gradTarget);
    function tradeFeeBps() external view returns (uint16);
}

interface ILaunchTime {
    function launchTime() external view returns (uint64);
}

interface ILaunchRouter {
    // recipient-directed v3 buy: pulls the quote from the caller, swaps the pool, sends the
    // token (net of its buy tax) straight to `to`. Used for V3LP-mode bundles.
    function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) external returns (uint256);
    function quoteFor(address token) external view returns (address);
}

interface IWrappedNative {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/// @notice OPTIONAL, PAID multi-wallet opening bundle for a CURVE launch. In ONE transaction the
/// creator (a single signer) snaps up the opening supply across N recipient wallets - their own
/// burners, whose keys they keep - before the public can act, and the platform takes a fee that
/// is a percent of the bundled buy. Snipe-safe because the token address only exists once its
/// launch tx has landed, and atomic because all N curve buys settle in this one call.
///
/// Each `pad.buy` walks the curve up, so later recipients pay more - exactly a real bundle. The
/// tokens are handed to the recipients by a P2P transfer, which a LaunchToken does NOT tax (only
/// the venue leg is taxed), so a recipient receives the full amount its buy produced.
contract LaunchBundler is ReentrancyGuard {
    using SafeERC20 for IERC20;

    ILaunchpadBuy public immutable pad;
    ILaunchRouter public immutable router; // the pad's LaunchRouter, for V3LP-mode buys
    IERC20 public immutable base; // the wrapped native the curve is denominated in (WETH/WMON/WBNB)
    address public immutable feeRecipient;
    uint16 public constant MAX_FEE_BPS = 100; // hard cap: the app fee on a bundle can never exceed 1% (owner decision 2026-10-17)

    event Bundled(address indexed token, address indexed creator, uint256 wallets, uint256 spent, uint256 fee);
    /// A curve leg that did not run because an earlier leg filled (and graduated) the curve; its
    /// base went back to the caller with the rest of the change.
    event LegSkipped(address indexed token, uint256 indexed leg, address recipient, uint256 amount);

    constructor(address pad_) {
        pad = ILaunchpadBuy(pad_);
        router = ILaunchRouter(pad.router());
        base = IERC20(pad.base());
        feeRecipient = pad.feeRecipient();
    }

    /// @param token      the freshly-launched CURVE token
    /// @param recipients the wallets to spread the opening supply across (creator's burners)
    /// @param amounts    base (native) to spend per recipient; sum is the bundle size
    /// @param feeBps     platform fee, in bps of the base the bundle actually SPENT (<= MAX_FEE_BPS)
    /// @param deadline   passed through to each curve buy
    /// The caller sends `msg.value >= sum(amounts) + fee(sum)` in NATIVE; the bundler wraps it and
    /// returns, in native, everything the buys did not spend (fixes of 2026-10-15, below).
    ///
    /// FIX 1 (2026-10-15, found by the Tron port): `pad.buy` returns the GROSS curve output, but the
    /// pad keeps the creator tax (and any launch-tax premium) out of what it sends, so forwarding
    /// the return value overdrew this contract and every bundle on a taxed launch reverted. Each
    /// leg now forwards the token balance it actually RECEIVED (balanceOf delta).
    /// FIX 2: a leg that fills the curve is clamped and the pad refunds the unspent base to its
    /// payer - this contract - and the curve graduates, so any later leg reverted `NotCurve` and
    /// took the bundle down (or, as the last leg, the change stayed here). Legs after graduation
    /// are now SKIPPED (event LegSkipped), and all base left over (the clamp refund plus the
    /// skipped legs) is unwrapped and refunded to the caller, with the fee charged only on what
    /// was spent.
    function bundleBuyCurve(
        address token,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint16 feeBps,
        uint256 deadline
    ) external payable nonReentrant {
        uint256 n = recipients.length;
        require(n > 0 && n == amounts.length, "len");
        require(feeBps <= MAX_FEE_BPS, "fee>max");

        uint256 total;
        for (uint256 i; i < n; i++) {
            require(amounts[i] > 0, "amt0");
            require(recipients[i] != address(0), "rec0");
            total += amounts[i];
        }
        uint256 maxFee = (total * feeBps) / 10000;
        require(msg.value >= total + maxFee, "underpaid");

        // Wrap the buys + the most the fee can be; whatever is not used comes back below.
        IWrappedNative(address(base)).deposit{value: total + maxFee}();

        base.forceApprove(address(pad), total);
        IERC20 tok = IERC20(token);
        for (uint256 i; i < n; i++) {
            if (_graduated(token)) {
                emit LegSkipped(token, i, recipients[i], amounts[i]);
                continue;
            }
            uint256 before = tok.balanceOf(address(this));
            pad.buy(token, amounts[i], 0, deadline);
            uint256 got = tok.balanceOf(address(this)) - before; // net of the creator tax
            if (got > 0) tok.safeTransfer(recipients[i], got);
        }
        base.forceApprove(address(pad), 0); // leave no standing allowance

        // Base still here = the fee reserve + the clamp refund + the skipped legs.
        uint256 left = base.balanceOf(address(this));
        uint256 unspent = left > maxFee ? left - maxFee : 0;
        uint256 spent = unspent < total ? total - unspent : 0;
        uint256 fee = (spent * feeBps) / 10000; // <= maxFee
        if (fee > 0) base.safeTransfer(feeRecipient, fee);
        uint256 change = base.balanceOf(address(this));
        if (change > 0) IWrappedNative(address(base)).withdraw(change);

        uint256 refund = msg.value - total - maxFee + change;
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund");
        }
        emit Bundled(token, msg.sender, n, spent, fee);
    }

    /// `getLaunch(token).graduated`, read as the 9th word of the static LaunchView head: the same
    /// slot on pads with and without the later `gradV2` field (it was appended after `graduated`).
    function _graduated(address token) private view returns (bool g) {
        (bool ok, bytes memory r) = address(pad).staticcall(abi.encodeWithSignature("getLaunch(address)", token));
        if (ok && r.length >= 9 * 32) {
            assembly {
                g := mload(add(r, 288))
            }
        }
    }

    // =========================================================================
    //   2026-10-15: FOLLOW-UP CHUNKS WITH SLIPPAGE FLOORS (200-wallet bundles)
    // =========================================================================

    /// The pad's `MaxBuy()` error, as the probe below sees it.
    bytes4 private constant MAX_BUY_SEL = bytes4(keccak256("MaxBuy()"));
    /// The pad's MAX_MAXBUY_WINDOW: no max-buy window outlives a day from launch.
    uint256 private constant MAX_MAXBUY_WINDOW = 1 days;

    /// `probeBuy` always ends in a revert; this one means "the pad accepted the buy".
    error ProbeOk(uint256 gross);

    /// @notice A curve bundle CHUNK with an on-chain floor on every leg - the follow-up to an
    /// opening `launchAndBuy` / `launchCurveAndBuy` when a creator spreads a buy over more
    /// wallets than one launch transaction holds (up to 200). The caller quotes each leg on
    /// the live curve just before signing and passes `minTokensOut[i]` (the NET tokens the
    /// recipient must receive, after the pad's creator tax and any launch-tax premium).
    ///
    /// Differences from `bundleBuyCurve`, all deliberate:
    /// - every leg has a REQUIRED floor ("floor0"); the pad checks it on the net and the
    ///   bundler re-checks it on what it actually received and forwards;
    /// - NO leg is skipped: if an earlier leg graduates the curve, the next leg's `pad.buy`
    ///   reverts `NotCurve` and so does the whole chunk (the caller re-quotes). Only the LAST
    ///   leg may graduate it, and its clamp refund comes back like in `bundleBuyCurve`;
    /// - MAX-BUY: the chunk counts as ONE buy for the pad's anti-snipe max-buy rule. The pad
    ///   caps each `buy` CALL, and every leg here is a separate call from the same payer (this
    ///   contract), so without this rule one transaction could take N x the cap by spreading
    ///   it over N wallets. While a window can be open (the first day after launch), the chunk's
    ///   TOTAL base is first tried as a single pad buy in a reverted sub-call (`probeBuy`); if
    ///   the pad refuses that buy with `MaxBuy`, the chunk reverts "maxbuy-tx". (The pad does
    ///   not expose the window, so the pad itself is asked.) The creator is NOT exempt here:
    ///   the payer is this contract, as for `bundleBuyCurve` legs; the creator's exemption is
    ///   the opening `launchAndBuy`, which is the pad's own path.
    /// Fee, refund and native handling are exactly `bundleBuyCurve`'s.
    function bundleBuyCurveMin(
        address token,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256[] calldata minTokensOut,
        uint16 feeBps,
        uint256 deadline
    ) external payable nonReentrant {
        uint256 n = recipients.length;
        require(n > 0 && n == amounts.length && n == minTokensOut.length, "len");
        require(feeBps <= MAX_FEE_BPS, "fee>max");

        uint256 total;
        for (uint256 i; i < n; i++) {
            require(amounts[i] > 0, "amt0");
            require(minTokensOut[i] > 0, "floor0");
            require(recipients[i] != address(0), "rec0");
            total += amounts[i];
        }
        uint256 maxFee = (total * feeBps) / 10000;
        require(msg.value >= total + maxFee, "underpaid");

        IWrappedNative(address(base)).deposit{value: total + maxFee}();
        base.forceApprove(address(pad), total);
        _maxBuyAsOne(token, total, deadline);

        IERC20 tok = IERC20(token);
        for (uint256 i; i < n; i++) {
            uint256 before = tok.balanceOf(address(this));
            pad.buy(token, amounts[i], minTokensOut[i], deadline); // the pad checks the NET
            uint256 got = tok.balanceOf(address(this)) - before;
            require(got >= minTokensOut[i], "min");
            tok.safeTransfer(recipients[i], got);
        }
        base.forceApprove(address(pad), 0);

        // Base still here = the fee reserve + the last leg's clamp refund (if it graduated).
        uint256 left = base.balanceOf(address(this));
        uint256 unspent = left > maxFee ? left - maxFee : 0;
        uint256 spent = unspent < total ? total - unspent : 0;
        uint256 fee = (spent * feeBps) / 10000;
        if (fee > 0) base.safeTransfer(feeRecipient, fee);
        uint256 change = base.balanceOf(address(this));
        if (change > 0) IWrappedNative(address(base)).withdraw(change);

        uint256 refund = msg.value - total - maxFee + change;
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund");
        }
        emit Bundled(token, msg.sender, n, spent, fee);
    }

    /// @dev The max-buy rule of `bundleBuyCurveMin`. Skipped once no window can be open (the
    /// pad caps a window at a day from launch; `launchTime` is stamped in the launch tx, the
    /// same block as the pad's `createdAt`). The probe never pays for a graduation: when the
    /// total would reach the curve's target, it is clamped to just under it (1 ppm + 2 wei
    /// of base short), which is where the chunk's last leg would be clamped anyway.
    function _maxBuyAsOne(address token, uint256 total, uint256 deadline) private {
        (bool okT, bytes memory t) = token.staticcall(abi.encodeWithSelector(ILaunchTime.launchTime.selector));
        if (okT && t.length >= 32 && block.timestamp >= uint256(abi.decode(t, (uint64))) + MAX_MAXBUY_WINDOW) return;

        uint256 amt = total;
        (bool okL, bytes memory r) = address(pad).staticcall(abi.encodeWithSignature("getLaunch(address)", token));
        if (okL && r.length >= 16 * 32) {
            uint256 realBase;
            assembly {
                realBase := mload(add(r, 512)) // LaunchView word 16 (1-based): realBase
            }
            (, uint256 target) = ILaunchpadCurveView(address(pad)).curveOf(token);
            uint256 f = ILaunchpadCurveView(address(pad)).tradeFeeBps();
            // pad v3.2 charges the launch's OWN rate (`LaunchToken.platformFeeBps`, lower-only),
            // which can sit below the pad's default. The clamp only has to stay UNDER the target,
            // and an under-estimated fee only ever shrinks `amt`, so take the smaller of the two.
            (bool okF, bytes memory fb) = token.staticcall(abi.encodeWithSignature("platformFeeBps()"));
            if (okF && fb.length >= 32) {
                uint256 tf = abi.decode(fb, (uint256));
                if (tf < f) f = tf;
            }
            uint256 effIn = total - (total * f) / 10000;
            if (target > realBase && realBase + effIn >= target) {
                uint256 need = target - realBase; // effIn that would graduate it
                uint256 under = need - need / 1e6;
                under = under > 2 ? under - 2 : 0;
                amt = (under * 10000) / (10000 - f);
            }
        }
        if (amt == 0) return;
        try this.probeBuy(token, amt, deadline) {
            revert("probe"); // unreachable: probeBuy always reverts
        } catch (bytes memory e) {
            bytes4 sel;
            if (e.length >= 4) {
                assembly {
                    sel := mload(add(e, 32))
                }
            }
            if (sel == ProbeOk.selector) return;
            if (sel == MAX_BUY_SEL) revert("maxbuy-tx");
            assembly {
                revert(add(e, 32), mload(e)) // anything else (NotCurve, Expired...) bubbles
            }
        }
    }

    /// @notice Internal probe of `bundleBuyCurveMin`, external only so it can be called (and
    /// rolled back) as a sub-call. Buys `amount` as one pad buy and ALWAYS reverts.
    function probeBuy(address token, uint256 amount, uint256 deadline) external {
        require(msg.sender == address(this), "self");
        uint256 gross = pad.buy(token, amount, 0, deadline);
        revert ProbeOk(gross);
    }

    /// @notice `bundleBuyV3LP` (native base, through the pad's router) with a REQUIRED per-leg
    /// floor: `minTokensOut[i]` is what recipient i must receive, net of the token's buy tax,
    /// checked by the router on every leg - so a re-quoted follow-up chunk on a V3LP launch is
    /// protected the way `bundleBuyV3LPFrom` protects Arc's.
    function bundleBuyV3LPMin(
        address token,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256[] calldata minTokensOut,
        uint16 feeBps,
        uint256 deadline
    ) external payable nonReentrant {
        uint256 n = recipients.length;
        require(n > 0 && n == amounts.length && n == minTokensOut.length, "len");
        require(feeBps <= MAX_FEE_BPS, "fee>max");
        require(router.quoteFor(token) == address(base), "quote!=base");

        uint256 total;
        for (uint256 i; i < n; i++) {
            require(amounts[i] > 0, "amt0");
            require(minTokensOut[i] > 0, "floor0");
            require(recipients[i] != address(0), "rec0");
            total += amounts[i];
        }
        uint256 fee = (total * feeBps) / 10000;
        require(msg.value >= total + fee, "underpaid");

        IWrappedNative(address(base)).deposit{value: total + fee}();
        if (fee > 0) base.safeTransfer(feeRecipient, fee);

        base.forceApprove(address(router), total);
        for (uint256 i; i < n; i++) {
            router.buy(token, amounts[i], minTokensOut[i], recipients[i], deadline);
        }
        base.forceApprove(address(router), 0);

        uint256 refund = msg.value - total - fee;
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund");
        }
        emit Bundled(token, msg.sender, n, total, fee);
    }

    /// Native arrives here only from the wrapped native's `withdraw` (the change above).
    receive() external payable {
        require(msg.sender == address(base), "native");
    }

    /// @notice V3LP-mode opening bundle: buy the opening supply across N recipients through the
    /// pad's router, which sends each buy's tokens (net of the token's buy tax) STRAIGHT to a
    /// recipient. Each buy walks the pool price up, exactly like the curve version. NATIVE PATH:
    /// the launch must be paired against the base (WETH/WMON/WBNB) - the caller sends
    /// sum(amounts) + fee in native and the bundler wraps it. (A stock/stable-quoted V3LP would
    /// need the creator to supply that quote token; not this entrypoint.)
    function bundleBuyV3LP(
        address token,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint16 feeBps,
        uint256 deadline
    ) external payable nonReentrant {
        uint256 n = recipients.length;
        require(n > 0 && n == amounts.length, "len");
        require(feeBps <= MAX_FEE_BPS, "fee>max");
        require(router.quoteFor(token) == address(base), "quote!=base");

        uint256 total;
        for (uint256 i; i < n; i++) {
            require(amounts[i] > 0, "amt0");
            require(recipients[i] != address(0), "rec0");
            total += amounts[i];
        }
        uint256 fee = (total * feeBps) / 10000;
        require(msg.value >= total + fee, "underpaid");

        IWrappedNative(address(base)).deposit{value: total + fee}();
        if (fee > 0) base.safeTransfer(feeRecipient, fee);

        base.forceApprove(address(router), total);
        for (uint256 i; i < n; i++) {
            router.buy(token, amounts[i], 0, recipients[i], deadline);
        }
        base.forceApprove(address(router), 0);

        uint256 refund = msg.value - total - fee;
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund");
        }
        emit Bundled(token, msg.sender, n, total, fee);
    }

    /// @notice The same V3LP opening bundle, but PULLING an ERC-20 base instead of wrapping
    /// native. Not a convenience: on Arc the base asset IS the gas token (Circle USDC at
    /// 0x3600...), which exposes no `deposit()`, so `bundleBuyV3LP` above cannot run there at
    /// all - simulated on mainnet it reverts "Blocked address". The bundler is deployed on Arc
    /// and, until this entry point exists, is dead weight.
    /// @dev `minTokensOut` is per-leg and REQUIRED. `bundleBuyV3LP` passes 0 on every leg,
    /// which is "fill me at any price" repeated N times; an Arc sandwich took 86% of a canary
    /// signed exactly that way on 2026-09-16. New code does not inherit that.
    function bundleBuyV3LPFrom(
        address token,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256[] calldata minTokensOut,
        uint16 feeBps,
        uint256 deadline
    ) external nonReentrant {
        uint256 n = recipients.length;
        require(n > 0 && n == amounts.length && n == minTokensOut.length, "len");
        require(feeBps <= MAX_FEE_BPS, "fee>max");
        require(router.quoteFor(token) == address(base), "quote!=base");

        uint256 total;
        for (uint256 i; i < n; i++) {
            require(amounts[i] > 0, "amt0");
            require(minTokensOut[i] > 0, "floor0");
            require(recipients[i] != address(0), "rec0");
            total += amounts[i];
        }
        uint256 fee = (total * feeBps) / 10000;

        base.safeTransferFrom(msg.sender, address(this), total + fee);
        if (fee > 0) base.safeTransfer(feeRecipient, fee);

        base.forceApprove(address(router), total);
        for (uint256 i; i < n; i++) {
            router.buy(token, amounts[i], minTokensOut[i], recipients[i], deadline);
        }
        base.forceApprove(address(router), 0); // never leave a standing allowance

        emit Bundled(token, msg.sender, n, total, fee);
    }
}
