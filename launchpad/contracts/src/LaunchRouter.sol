// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./interfaces/IUniswapV3.sol";

interface ILaunchToken {
    function currentTaxBps() external view returns (uint16);
    function treasury() external view returns (address);
    function pair() external view returns (address);
}

interface ILaunchTokenPremiumPolicy {
    function baseTaxBps() external view returns (uint16);
    function ANTI_SNIPE_PLATFORM_BPS() external view returns (uint16);
    function platformRecipient() external view returns (address);
}

interface ILaunchpadQuotes {
    function quoteOf(address token) external view returns (address);
    function poolOf(address token) external view returns (address);
    function feeRecipient() external view returns (address);
    function tradeFeeBps() external view returns (uint16);
}

/// @title LaunchRouter
/// @notice Minimal exact-input swap router for trading launchpad tokens that
/// live on a Uniswap v3 pool (V3LP launches, and CURVE launches after they
/// graduate). The frontend wraps native -> base beforehand and unwraps after.
/// Stateless except for config; safe because every pool it touches is one the
/// launchpad itself recorded as that launch's venue, and the swap callback pays
/// nobody else.
contract LaunchRouter is ReentrancyGuard, IUniswapV3SwapCallback {
    using SafeERC20 for IERC20;

    /// @notice FEE PAYMENTS THAT COULD NOT BE DELIVERED, held here for their recipient (pad v3.2, Arc audit
    /// F-1 class): a quote token that blocklists a fee recipient (USDC/USDT) must never make a TRADE revert.
    /// recipient => quote asset => amount. Paid out only to that recipient, by anyone, via `claimEscrow`.
    mapping(address => mapping(address => uint256)) public escrowedOf;
    event FeeEscrowed(address indexed asset, address indexed to, uint256 amount);
    event EscrowClaimed(address indexed asset, address indexed to, uint256 amount);

    uint256 public constant SELL_TAX_POLICY_VERSION = 2;

    // v3 price limits (from TickMath) - swap "to the end of the book" in one direction
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// The v3 factory the launchpad builds on. Held for the deployment record and for
    /// callers that want to sanity-check the wiring; this contract never derives a pool
    /// from it, see `feeTier`.
    IUniswapV3Factory public immutable factory;
    IERC20 public immutable base; // canonical/default quote (curve + fallback)
    /// The tier a launch OPENS on, not the tier it ends up trading on. Graduation walks
    /// candidate fee tiers and keeps whichever it can put on the deterministic price
    /// (PoolSnapper.pickVenue), so `getPool(token, quote, feeTier)` names a pool the launch
    /// may have walked away from - and an exact-input swap into an abandoned pool consumes
    /// nothing, which is how deriving the venue from this number used to confiscate a
    /// trade. Kept only because the deploy scripts and the UI's quote math read it.
    uint24 public immutable feeTier;
    ILaunchpadQuotes public immutable launchpad; // the venue + quote record for every launch
    address public immutable platformRecipient; // the per-trade platform fee lands here
    uint16 public immutable platformFeeBps; // = launchpad.tradeFeeBps() (curve parity)

    struct SwapCtx {
        address token; // the launch whose recorded venue is allowed to be paid
        address inputToken; // what the router owes the pool
    }

    constructor(address factory_, address base_, uint24 feeTier_, address launchpad_) {
        factory = IUniswapV3Factory(factory_);
        base = IERC20(base_);
        feeTier = feeTier_;
        launchpad = ILaunchpadQuotes(launchpad_);
        // platform fee on pool trades mirrors the curve trade fee (10 bps by default)
        platformRecipient = ILaunchpadQuotes(launchpad_).feeRecipient();
        platformFeeBps = ILaunchpadQuotes(launchpad_).tradeFeeBps();
    }

    /// @dev The pairing asset for `token` - its V3LP quote, or the canonical base.
    function quoteFor(address token) public view returns (address) {
        address q = launchpad.quoteOf(token);
        return q == address(0) ? address(base) : q;
    }

    /// @notice The venue recorded for `token`, read from the launchpad rather than
    /// recomputed. Zero for anything this pad did not launch. A curve reports the pool it
    /// reserved at launch from the moment it launches, which is the address it WILL
    /// graduate onto if nobody blocks it, so this answers "where" and not "yet": trading
    /// takes the stricter test in `_venue`.
    function poolFor(address token) public view returns (address) {
        return launchpad.poolOf(token);
    }

    /// @dev Resolve the venue and refuse anything that cannot be tied back to a LIVE
    /// launch, rather than swapping into whatever happens to sit at a derived address.
    /// Two records written by the pad, and only by the pad, have to name the same pool:
    /// `poolOf` on the launchpad and `pair` on the token, which are set together at a
    /// V3LP launch and set together again at graduation, tier migration included. That
    /// agreement is not spoofable and not front-runnable: the launchpad is immutable
    /// here, and every address it can write came out of the v3 factory, where nobody but
    /// the factory can put code. Three states fail it, all of them cases where trading
    /// would have burned the caller: a token this pad never launched (both records zero),
    /// a curve still on its bonding phase (venue claimed at launch, `pair` still zero, so
    /// the pool is priced but holds no LP), and any future disagreement between the two.
    function _venue(address token) internal view returns (address pool) {
        pool = launchpad.poolOf(token);
        require(pool != address(0) && pool == ILaunchToken(token).pair(), "no pool");
    }

    /// @notice Buy `token` with `baseIn` base (pre-approved). Reverts under minOut.
    /// minTokensOut is checked against the tokens the buyer ACTUALLY receives
    /// (net of buy tax), not the pool's pre-tax output.
    function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        require(block.timestamp <= deadline, "expired");
        address q = quoteFor(token); // pay in the token's quote (WETH / USDC / USDT)
        address pool = _venue(token);
        IERC20(q).safeTransferFrom(msg.sender, address(this), baseIn);
        // platform fee on the quote input, at the rate snapshotted from the pad
        uint256 platformFee = (baseIn * platformFeeBps) / 10000;
        if (platformFee > 0) _payFee(q, platformRecipient, platformFee);
        uint256 swapIn = baseIn - platformFee;
        // buying token => spending quote. quote is token0 when token is token1,
        // so zeroForOne = quote is token0 = token is NOT token0.
        bool zeroForOne = IUniswapV3Pool(pool).token0() != token;
        uint256 balBefore = IERC20(token).balanceOf(to);
        _exactInput(token, pool, zeroForOne, swapIn, q, to);
        tokensOut = IERC20(token).balanceOf(to) - balBefore; // net of the token's buy tax
        require(tokensOut >= minTokensOut, "slippage");
    }

    /// @notice Sell `tokensIn` of `token` for base (pre-approved). Reverts under minOut.
    /// The swap output lands on the router so we can settle the token's sell tax
    /// (this is the V3-safe half of the tax - token-level fee-on-
    /// transfer would break the pool's accounting). Note: the sell tax applies to
    /// ALL sellers regardless of taxExempt status (taxExempt gates buys only); the
    /// base tax goes to the token treasury and the declared share of any launch premium
    /// goes to its platform recipient, matching the token's buy policy. Legacy tokens
    /// without the policy getters retain their existing treasury-only sell-tax routing.
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 baseOut)
    {
        require(block.timestamp <= deadline, "expired");
        address q = quoteFor(token); // proceeds paid in the token's quote
        address pool = _venue(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), tokensIn);
        // selling token => token is the input. zeroForOne when token is token0.
        bool zeroForOne = IUniswapV3Pool(pool).token0() == token;
        uint256 gross = _exactInput(token, pool, zeroForOne, tokensIn, token, address(this));
        uint256 platformFee = (gross * platformFeeBps) / 10000; // the per-trade platform fee
        if (platformFee > 0) _payFee(q, platformRecipient, platformFee);
        uint256 net = gross - platformFee;
        uint16 currentTaxBps = ILaunchToken(token).currentTaxBps();
        uint256 tax = (net * currentTaxBps) / 10000;
        (uint256 premium, address premiumRecipient) = _sellPremium(token, net, tax, currentTaxBps);
        if (premium > 0) _payFee(q, premiumRecipient, premium);
        if (tax > premium) _payFee(q, ILaunchToken(token).treasury(), tax - premium);
        baseOut = net - tax;
        require(baseOut >= minBaseOut, "slippage");
        IERC20(q).safeTransfer(to, baseOut);
    }

    /// @dev Pay a fee in `asset` to `to`, or - if the transfer fails (a blocklisted recipient, a token
    /// that returns false) - book it for `to` and carry on. The trade never reverts on a fee recipient.
    function _payFee(address asset, address to, uint256 amount) private {
        (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (ok && (r.length == 0 || (r.length >= 32 && abi.decode(r, (bool))))) return;
        escrowedOf[to][asset] += amount;
        emit FeeEscrowed(asset, to, amount);
    }

    /// @notice Pay out a fee escrow to the recipient it was booked for. Permissionless; it can only ever
    /// pay `to`. Reverts (retry later) while the transfer still fails.
    function claimEscrow(address asset, address to) external nonReentrant returns (uint256 amount) {
        amount = escrowedOf[to][asset];
        require(amount != 0, "nothing escrowed");
        escrowedOf[to][asset] = 0;
        IERC20(asset).safeTransfer(to, amount);
        emit EscrowClaimed(asset, to, amount);
    }

    /// @dev Redistribute the existing tax only; neither trader deductions nor slippage math
    /// change. A legacy token with no published premium policy must remain sellable, so a
    /// missing getter (or an unsupported policy) retains the original treasury-only route.
    function _sellPremium(address token, uint256 netQuote, uint256 totalTax, uint16 currentTaxBps)
        internal
        view
        returns (uint256 premium, address recipient)
    {
        if (totalTax == 0) return (0, address(0));
        (bool hasBase, uint256 baseTax) = _policyWord(token, ILaunchTokenPremiumPolicy.baseTaxBps.selector);
        if (!hasBase || baseTax > type(uint16).max) return (0, address(0));
        if (currentTaxBps <= baseTax) return (0, address(0));
        (bool hasShare, uint256 share) = _policyWord(token, ILaunchTokenPremiumPolicy.ANTI_SNIPE_PLATFORM_BPS.selector);
        if (!hasShare || share == 0 || share > 10_000) return (0, address(0));
        (bool hasRecipient, uint256 payee) = _policyWord(token, ILaunchTokenPremiumPolicy.platformRecipient.selector);
        if (!hasRecipient || payee == 0 || payee > type(uint160).max) return (0, address(0));
        // forge-lint: disable-next-line(unsafe-typecast)
        recipient = address(uint160(payee));
        premium = (netQuote * (uint256(currentTaxBps) - baseTax)) / 10_000;
        premium = (premium * share) / 10_000;
        if (premium > totalTax) premium = totalTax;
    }

    /// @dev A legacy fallback can succeed with empty data. Typed try/catch does not catch
    /// return-data decoding failures, so validate the optional ABI word before decoding it.
    function _policyWord(address token, bytes4 selector) private view returns (bool exists, uint256 value) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(selector));
        if (!ok || data.length < 32) return (false, 0);
        return (true, abi.decode(data, (uint256)));
    }

    /// @dev One exact-input swap; returns the output amount (negative delta on
    /// the opposite side). Isolated to keep buy/sell out of "stack too deep".
    ///
    /// All or nothing, because a v3 swap that runs out of book does not fail: it stops at
    /// the price limit, consumes only part of the input and reports it. This router is
    /// stateless and has no sweep, so whatever the pool declined stays here forever, and
    /// against a pool with no liquidity at all "part" is zero - the whole trade, kept. A
    /// caller who signed for a real minOut is merely reverted; one who signed for zero
    /// (a script, an aggregator, anyone taking the pool's word for the price) is robbed.
    /// The venue check upstream is what makes that unreachable in practice, this is what
    /// makes it impossible, and it is also the only reading of "exact input" under which
    /// the platform fee - already skimmed off the amount asked for - stays honest.
    function _exactInput(address token, address pool, bool zeroForOne, uint256 amountIn, address inputToken, address to)
        internal
        returns (uint256 outAmount)
    {
        (int256 a0, int256 a1) = IUniswapV3Pool(pool)
            .swap(
                to,
                zeroForOne,
                int256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
                abi.encode(SwapCtx(token, inputToken))
            );
        // Deltas are signed from the pool's side: the leg we pay is positive. The cast is
        // safe in both directions - a negative delta wraps to a number no amountIn can
        // reach, which also catches an amountIn that overflowed the int256 the pool takes.
        require(uint256(zeroForOne ? a0 : a1) == amountIn, "partial fill");
        outAmount = uint256(-(zeroForOne ? a1 : a0));
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external override {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    /// PancakeSwap v3 (and its forks) call `pancakeV3SwapCallback`, not the Uniswap name, so a
    /// swap this router routes through a Pancake v3 pool (BNB Chain, Monad-style Pancake forks)
    /// lands here instead. Same body, so one deployed router trades on either family - the pool
    /// it pays is authenticated by address, not by which callback name the pool happened to use.
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    function _swapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) internal {
        SwapCtx memory ctx = abi.decode(data, (SwapCtx));
        // This entry point is open, so `data` is attacker-chosen on a forged call: it may
        // say WHICH launch to authenticate against and nothing more. Being paid requires
        // being that launch's recorded venue, and the pad only ever records v3 factory
        // pools, so no address an attacker can deploy to will match. That single check
        // subsumes the "is this really a v3 pool" recompute it replaces, which asked the
        // factory the same question while pinned to one fee tier - and therefore rejected
        // the callback of every launch that graduated onto a fallback tier.
        address pool = launchpad.poolOf(ctx.token);
        require(pool != address(0) && msg.sender == pool, "callback: bad pool");
        uint256 owed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        IERC20(ctx.inputToken).safeTransfer(msg.sender, owed);
    }
}
