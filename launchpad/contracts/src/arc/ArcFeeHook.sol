// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

/// The three reads this hook makes of a launch's token. All three are STATIC for the token's life
/// except `platformFeeBps`, which can only ever be LOWERED (LaunchToken.lowerPlatformFee).
interface IPadFeeToken {
    function platformFeeBps() external view returns (uint16);
    function baseTaxBps() external view returns (uint16);
    function treasury() external view returns (address);
    function platformShareBps() external view returns (uint16);
}

/// @title ArcFeeHook - PadFeeHook (pad v3.2, src/v4/PadFeeHook.sol at 75dbd09) for Arc's ArcV4Launcher,
/// with ONE change: a fee payment the recipient cannot receive is escrowed instead of reverting the swap.
///
/// WHY ARC NEEDS IT (internal audit 2026-10-16, A-1/C-3, reproduced on real Arc state with eth_simulateV1):
/// Arc USDC (0x3600…) refuses any transfer to an address Circle has blocklisted ("Blocked address").
/// PadFeeHook pays the quote-side cut IN KIND with `poolManager.take(USDC, recipient, cut)` whenever the
/// PoolManager holds the USDC (always, on Arc), so once a launch's treasury (the creator by default) or
/// the platform recipient is blocklisted, every exact-input SELL and exact-output buy of the pool
/// reverts: a honeypot for every holder, triggerable by a blocklisting or by a receiver redirect. Here
/// `_payOut` tries the in-kind `take` and, if it reverts for any reason, escrows the cut as an ERC-6909
/// claim exactly as PadFeeHook already does for every launch-token cut. A reverted `take` rolls back its
/// own delta accounting and transfer (a normal call-frame revert, transient storage included), so the
/// fallback books the same amount once. Everything else is PadFeeHook byte-for-byte in behaviour.
/// The frozen PadFeeHook used on the other chains is unchanged; whether it should get the same change is
/// an open item for the external audit (it matters wherever a venue's quote can be blocklisted).
///
/// PadFeeHook's own description follows.
///
/// PadFeeHook - pad v3.2's Uniswap v4 hook: the platform fee (and the creator's steady tax) on
/// EVERY swap of a launch's pool, on any route.
///
/// WHY A HOOK (2026-10-16, measured): on a v4 pool the fee is part of the pool, so a trade through our
/// app, Uniswap's Universal Router, KyberSwap or any aggregator that reaches the pool pays it, and the
/// token stays a plain ERC-20 (no fee-on-transfer, so no aggregator mis-quotes a "tax token").
///
/// STATIC BY DESIGN. The fee is `token.platformFeeBps() + token.baseTaxBps()` of the swap's unspecified
/// amount, nothing else: no anti-snipe decay, no max-buy, no time or volume axis. A fee an outside
/// quoter can compute from two numbers is a fee KyberSwap's generic v4-fee model quotes correctly, which
/// is what keeps aggregator volume (the anti-snipe machinery stays on the bonding curve). The platform
/// part can only go DOWN (the token refuses a raise, hard cap 6%); the creator part is immutable.
///
/// WHERE THE FEE GOES. Platform -> `platform` (the pad's immutable fee recipient). Creator -> the
/// token's CURRENT `treasury()` (the creator, its RewardsVault, or the community pool the platform
/// owner's receiver powers installed). Quote-currency cuts are `take`n straight to the recipient when
/// the PoolManager holds the asset; everything else (any LAUNCH-TOKEN cut, whose transfer could meet a
/// wallet cap, and a quote cut on a pool too cold to pay in kind) is escrowed here as an ERC-6909 claim
/// and paid out as the real asset by the permissionless `redeemEscrow`. A swap can therefore never
/// revert because of who the recipient is.
///
/// WHO CAN USE IT. Only the venue (PadV4Venue) can initialize a pool with this hook
/// (`beforeInitialize`), and only for a token it registered first, so no one can open a look-alike pool
/// on our hook or pre-initialize a launch's pool at a hostile price. It holds no LP and has no function
/// that touches liquidity: the fee path cannot move LP or reserves.
contract ArcFeeHook is IHooks {
    uint256 internal constant BPS = 10_000;

    IPoolManager public immutable poolManager;
    address public immutable venue;
    address public immutable platform;

    /// BEFORE_INITIALIZE (1<<13) | AFTER_SWAP (1<<6) | AFTER_SWAP_RETURNS_DELTA (1<<2)
    uint160 public constant REQUIRED_FLAGS = uint160((1 << 13) | (1 << 6) | (1 << 2));

    /// The launch token of each pool this hook serves (registered by the venue before initialize).
    mapping(PoolId => address) public tokenOf;
    /// recipient => ERC-6909 currency id => amount held here on its behalf.
    mapping(address => mapping(uint256 => uint256)) public escrowedOf;
    /// Cumulative fees this hook has taken per launch token and fee currency (paid in kind + escrowed).
    struct Accrued {
        uint128 platform;
        uint128 creator;
    }
    /// token => fee currency (the token itself, or its quote) => cumulative fees.
    mapping(address => mapping(address => Accrued)) public accruedOf;
    /// token => its pool's other currency (the quote).
    mapping(address => address) public quoteOf;
    uint256 private _unlocking;

    event FeeTaken(PoolId indexed id, address indexed token, Currency currency, uint256 toPlatform, uint256 toCreator);
    event FeeEscrowed(Currency currency, address indexed to, uint256 amount);
    event EscrowRedeemed(Currency currency, address indexed to, uint256 amount);

    error NotPoolManager();
    error NotVenue();
    error AlreadyRegistered();
    error HookNotEnabled();
    error NothingEscrowed();
    error NotUnlocking();
    error NativeNotSupported();

    constructor(IPoolManager pm_, address venue_, address platform_) {
        poolManager = pm_;
        venue = venue_;
        platform = platform_;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    /// Self-check: a deployment whose address does not carry REQUIRED_FLAGS is unusable.
    function flagsOk() external view returns (bool) {
        return (uint160(address(this)) & uint160((1 << 14) - 1)) == REQUIRED_FLAGS;
    }

    /// @notice Bind `key`'s pool to `token`. Venue-only, once per pool, ERC-20 currencies only.
    function register(PoolKey calldata key, address token) external {
        if (msg.sender != venue) revert NotVenue();
        if (Currency.unwrap(key.currency0) == address(0)) revert NativeNotSupported();
        PoolId id = key.toId();
        if (tokenOf[id] != address(0)) revert AlreadyRegistered();
        tokenOf[id] = token;
        address c0 = Currency.unwrap(key.currency0);
        quoteOf[token] = c0 == token ? Currency.unwrap(key.currency1) : c0;
    }

    /// @notice What `recipient` can redeem here in `asset` (`redeemEscrow`): fees it could not receive in kind.
    function escrowedOfAsset(address recipient, address asset) external view returns (uint256) {
        return escrowedOf[recipient][uint256(uint160(asset))];
    }

    /// @notice One launch's fees for an owner page: cumulative taken (paid in kind + escrowed), per side and
    /// currency, and what is still unredeemed here for the platform and for the CURRENT creator receiver. The
    /// quote-side pending figures are the recipient's whole escrow in that quote (shared across its launches).
    function feesOf(address token)
        external
        view
        returns (
            uint256 platformInToken,
            uint256 creatorInToken,
            uint256 platformInQuote,
            uint256 creatorInQuote,
            uint256 pendingPlatformToken,
            uint256 pendingCreatorToken,
            uint256 pendingPlatformQuote,
            uint256 pendingCreatorQuote
        )
    {
        address q = quoteOf[token];
        Accrued memory t = accruedOf[token][token];
        Accrued memory u = accruedOf[token][q];
        address tr = IPadFeeToken(token).treasury();
        return (
            t.platform,
            t.creator,
            u.platform,
            u.creator,
            escrowedOf[platform][uint256(uint160(token))],
            escrowedOf[tr][uint256(uint160(token))],
            escrowedOf[platform][uint256(uint160(q))],
            escrowedOf[tr][uint256(uint160(q))]
        );
    }

    /// @notice The fee a swap of `token`'s pool pays right now, in bps of the unspecified amount.
    function feeBpsOf(address token) public view returns (uint256 platformBps, uint256 creatorBps) {
        platformBps = IPadFeeToken(token).platformFeeBps();
        creatorBps = IPadFeeToken(token).baseTaxBps();
    }

    // ── hook callbacks ────────────────────────────────────────────────────────────────

    function beforeInitialize(address sender, PoolKey calldata key, uint160) external view override onlyPoolManager returns (bytes4) {
        if (sender != venue || tokenOf[key.toId()] == address(0)) revert NotVenue();
        return IHooks.beforeInitialize.selector;
    }

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        PoolId id = key.toId();
        address token = tokenOf[id];
        // exact-input -> unspecified is the OUTPUT side; exact-output -> the INPUT side.
        bool exactInput = params.amountSpecified < 0;
        (Currency unspecified, int128 amt) = exactInput
            ? (params.zeroForOne ? key.currency1 : key.currency0, params.zeroForOne ? delta.amount1() : delta.amount0())
            : (params.zeroForOne ? key.currency0 : key.currency1, params.zeroForOne ? delta.amount0() : delta.amount1());
        uint256 gross = uint256(int256(amt > 0 ? amt : -amt));
        if (gross == 0) return (IHooks.afterSwap.selector, 0);
        (uint256 pBps, uint256 cBps) = feeBpsOf(token);
        uint256 toPlatform = (gross * pBps) / BPS;
        uint256 toCreator = (gross * cBps) / BPS;
        uint256 total = toPlatform + toCreator;
        if (total == 0) return (IHooks.afterSwap.selector, 0);
        if (toCreator != 0) {
            // the platform's share of the creator's cut (owner decision 2026-10-17, locker setting, cap 50%)
            uint256 share = (toCreator * IPadFeeToken(token).platformShareBps()) / BPS;
            toCreator -= share;
            toPlatform += share;
        }

        bool isToken = Currency.unwrap(unspecified) == token;
        bool inKind = !isToken && unspecified.balanceOf(address(poolManager)) >= total;
        if (toPlatform > 0) _payOut(unspecified, platform, toPlatform, inKind);
        if (toCreator > 0) _payOut(unspecified, IPadFeeToken(token).treasury(), toCreator, inKind);
        Accrued storage acc = accruedOf[token][Currency.unwrap(unspecified)];
        acc.platform += uint128(toPlatform);
        acc.creator += uint128(toCreator);
        emit FeeTaken(id, token, unspecified, toPlatform, toCreator);
        // The swapper bears `total` (less out on exact-input, more in on exact-output); the pool's
        // own balances are exact.
        return (IHooks.afterSwap.selector, int128(int256(total)));
    }

    function _payOut(Currency c, address to, uint256 amount, bool inKind) private {
        // In kind when the recipient can receive it; otherwise (a Circle-blocklisted recipient, or any
        // other transfer failure) escrowed below, never a reverted swap.
        if (inKind) {
            try poolManager.take(c, to, amount) {
                return;
            } catch {}
        }
        poolManager.mint(address(this), c.toId(), amount);
        escrowedOf[to][c.toId()] += amount;
        emit FeeEscrowed(c, to, amount);
    }

    /// @notice Pay out everything held here for `to` in `currency`, as the real ERC-20. Permissionless;
    /// it can only ever pay the address the entry names. Reverts (retry later) only if the PoolManager
    /// does not yet physically hold the currency, or if `to` is a wallet-capped holder of the launch
    /// token during its cap window - neither ever blocks a swap.
    function redeemEscrow(Currency currency, address to) external returns (uint256 amount) {
        uint256 cid = currency.toId();
        amount = escrowedOf[to][cid];
        if (amount == 0) revert NothingEscrowed();
        escrowedOf[to][cid] = 0;
        _unlocking = 1;
        poolManager.unlock(abi.encode(Currency.unwrap(currency), to, amount));
        _unlocking = 0;
        emit EscrowRedeemed(currency, to, amount);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        if (_unlocking == 0) revert NotUnlocking();
        (address currency, address to, uint256 amount) = abi.decode(data, (address, address, uint256));
        Currency c = Currency.wrap(currency);
        poolManager.burn(address(this), c.toId(), amount);
        poolManager.take(c, to, amount);
        return "";
    }

    // ── IHooks surface we deliberately do NOT use (the address carries none of these bits) ──
    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata) external pure override returns (bytes4, BeforeSwapDelta, uint24) { revert HookNotEnabled(); }
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
}
