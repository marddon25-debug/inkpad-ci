// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {LaunchToken} from "../LaunchToken.sol";
import {LaunchTokenDeployer} from "../lib/LaunchTokenDeployer.sol";
import {TimelockLocker} from "../TimelockLocker.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3MintCallback} from "../interfaces/IUniswapV3.sol";
import {TickMath} from "../libraries/TickMath.sol";
import {LiquidityMath} from "../libraries/LiquidityMath.sol";
import {ArcAllocationVault} from "./ArcAllocationVault.sol";

interface IArcLaunchRouter {
    function buy(address token, uint256 quoteIn, uint256 minTokensOut, address to, uint256 deadline)
        external
        returns (uint256 tokensOut);

    function factory() external view returns (address);
    function base() external view returns (address);
    function feeTier() external view returns (uint24);
    function launchpad() external view returns (address);
    function platformRecipient() external view returns (address);
    function platformFeeBps() external view returns (uint16);
}

/// @title ArcV3Launcher
/// @notice SUPERSEDED (2026-10-16) by src/arc/ArcV4Launcher.sol, which meets the platform rules this
/// contract cannot: LP locked forever (this one's LOCK mode releases after >= 90 days) and an on-chain
/// platform fee of 0-6% per launch on every route (Uniswap v3 tiers stop at 1%). Do not deploy.
///
/// Experimental Arc V3 launch path: a fixed 1B-supply token is placed single-sided in a
/// bounded Uniswap-v3 range against Arc USDC, then an optional opening USDC buy executes in
/// the same transaction. This independent V3 prototype does not reproduce ARGUS's V4
/// architecture, depend on its launcher bytecode, or establish deployment readiness.
///
/// Arc is deliberately separate from Launchpad.sol. That contract's curve and graduation
/// accounting require an 18-decimal wrapped base. Arc's canonical ERC-20 USDC interface is
/// 6 decimals and Arc has no wrapped-native asset, so weakening the existing Base18 invariant
/// would make every curve launch unsafe. This contract has no bonding curve: Uniswap v3 is
/// the curve, with start/end market caps converted into decimal-aware ticks.
///
/// ── SUPPLY KEPT ASIDE (allocations, 2026-10-16) ──────────────────────────────────────
/// `launchWithAllocations` lets a creator keep up to `allocCapBps` (default 20%, never above
/// HARD_ALLOC_CAP_BPS = 30%) of the supply out of the pool for up to MAX_ALLOCATIONS wallets
/// (team, treasury, airdrop, marketing). Each allocation is unlocked (delivered in the launch
/// transaction), a cliff (all at one date) or linear vesting (cliff + duration); locked ones sit
/// in `allocVault`, claimable only by their beneficiary on schedule. Everything else is seeded
/// exactly as `launch` seeds it, at the SAME per-token opening price (the range is priced from
/// the fully diluted cap over TOTAL_SUPPLY, so a smaller pool only means a thinner one).
/// Allocations get no tax, limit or allowlist exemption and never touch the LP.
///
/// Turning allocations ON is gated: a launch with allocations must carry an EIP-712
/// `AllocationPermit` signed by `allocSigner` (the platform's server, after the passkey check),
/// bound to this chain, this launcher, the creator, the exact allocation list, the token's
/// name/symbol and a salt, a deadline and a single-use nonce. The owner's own launches need no
/// permit and may use up to the hard cap. Disclosure is NOT gated: every allocation is emitted
/// on chain and readable from `allocVault.grantsOf(token)` by anyone.
contract ArcV3Launcher is Ownable2Step, ReentrancyGuard, EIP712, IUniswapV3MintCallback {
    using SafeERC20 for IERC20;

    enum LpMode {
        LOCK,
        BURN
    }

    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        uint16 taxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        LpMode lpMode;
        uint32 lockDuration;
        uint256 startMarketCapUsdc; // raw 6-decimal USDC; 3_000e6 = $3,000
        uint256 endMarketCapUsdc; // raw 6-decimal USDC; 69_000e6 = $69,000
    }

    /// lock: 0 NONE, 1 CLIFF, 2 LINEAR (ArcAllocationVault.Lock). `cliff` is a unix time:
    /// CLIFF unlocks everything then; LINEAR vests from max(cliff, launch) over `duration`.
    struct Allocation {
        address recipient;
        uint16 bps; // of TOTAL_SUPPLY
        uint8 lock;
        uint64 cliff;
        uint64 duration;
    }

    struct AllocationPermit {
        bytes32 salt;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    struct Launch {
        address creator;
        address pool;
        LpMode lpMode;
        // 4th word on purpose: TimelockLocker's receiver powers read `getLaunch(token)` word 4
        // as the launch's quote, exactly as on the pad (`LaunchView.quote`).
        address quote;
        int24 tickLower;
        int24 tickUpper;
        uint64 unlockTime;
        uint64 createdAt;
        uint256 startMarketCapUsdc;
        uint256 endMarketCapUsdc;
        uint256 initialBuyUsdc;
        uint16 allocatedBps; // supply kept aside at launch (0 = everything pooled)
    }

    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    uint24 public constant FEE_TIER = 10_000; // prototype's fixed 1% V3 pool
    uint256 public constant MIN_START_CAP_USDC = 100e6;
    uint256 public constant MAX_END_CAP_USDC = 10_000_000_000e6;
    uint256 public constant MIN_LOCK = 90 days;
    uint16 public constant MAX_TAX_BPS = 200;
    uint16 public constant MAX_LAUNCH_TAX_BPS = 3_000;
    uint32 public constant MAX_LAUNCH_TAX_DURATION = 7 days;
    address public constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint256 public constant MAX_ALLOCATIONS = 20;
    uint16 public constant HARD_ALLOC_CAP_BPS = 3_000;
    uint16 public constant DEFAULT_ALLOC_CAP_BPS = 2_000;
    uint64 public constant MAX_ALLOC_LOCK = 10 * 365 days;
    /// The platform server's permit key (held only as a deploy secret). Rotatable by the owner.
    address public constant INITIAL_ALLOC_SIGNER = 0x9563F5922Cc843f5a9fD898891ED39057289D7FE;
    bytes32 public constant ALLOCATION_TYPEHASH =
        keccak256("Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)");
    bytes32 public constant PERMIT_TYPEHASH = keccak256(
        "AllocationPermit(address creator,Allocation[] allocations,bytes32 salt,string name,string symbol,uint256 nonce,uint256 deadline)Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)"
    );

    IUniswapV3Factory public immutable factory;
    IERC20 public immutable usdc;
    address public immutable feeRecipient;
    uint16 public immutable tradeFeeBps;
    uint16 public immutable tokenFeeBps;
    uint256 public immutable creationFeeUsdc;
    TimelockLocker public immutable locker;
    ArcAllocationVault public immutable allocVault;

    address public router;
    address public allocSigner;
    uint16 public allocCapBps;
    mapping(uint256 => bool) public allocNonceUsed;
    mapping(address => Launch) internal launches;
    mapping(address => bool) public isOurPool;
    address[] public allTokens;

    // A factory-created pool is not enough authentication: an old valid pool could otherwise
    // call the open callback during a later launch. Only the pool currently inside mint(),
    // for the one token budget it was given, may receive anything.
    address private activeMintPool;
    address private activeMintToken;
    uint256 private activeMintBudget;

    error WrongChain();
    error BadConfig();
    error BadTax();
    error BadRange();
    error RouterNotReady();
    error RouterAlreadySet();
    error LaunchesAlreadyOpen();
    error PoolAlreadyExists();
    error BadMintCallback();
    error QuoteOwedDuringSeed();
    error QuoteTransferMismatch();
    error Slippage();
    error Expired();
    error NativeValueUnsupported();
    error BadAllocation();
    error AllocationCap();
    error PermitExpired();
    error PermitUsed();
    error BadPermit();

    event RouterWired(address indexed router);
    event AllocSignerSet(address indexed signer);
    event AllocCapSet(uint16 bps);
    /// One per launch with allocations; the per-wallet detail is `ArcAllocationVault.AllocationGranted`.
    event SupplyKeptAside(
        address indexed token, uint16 totalBps, uint256 count, bytes32 salt, uint256 permitNonce, bool ownerLaunch
    );
    event ArcLaunched(
        address indexed token,
        address indexed creator,
        address indexed pool,
        int24 tickLower,
        int24 tickUpper,
        uint256 startMarketCapUsdc,
        uint256 endMarketCapUsdc,
        uint256 initialBuyUsdc,
        uint256 initialTokensOut,
        LpMode lpMode,
        uint64 unlockTime,
        string name,
        string symbol,
        string metadataURI
    );

    constructor(
        address factory_,
        address usdc_,
        address feeRecipient_,
        uint16 tradeFeeBps_,
        uint16 tokenFeeBps_,
        uint256 creationFeeUsdc_,
        uint16 creatorLpFeeBps_
    ) Ownable(msg.sender) EIP712("ArcV3Launcher", "1") {
        if (block.chainid != 5042 && block.chainid != 5_042_002) revert WrongChain();
        if (
            factory_ == address(0) || usdc_ != ARC_USDC || feeRecipient_ == address(0) || factory_.code.length == 0
                || usdc_.code.length == 0 || tradeFeeBps_ > 100 || tokenFeeBps_ > 200 || creatorLpFeeBps_ > 10_000
        ) revert BadConfig();
        if (IERC20Metadata(usdc_).decimals() != 6) revert BadConfig();
        if (IUniswapV3Factory(factory_).feeAmountTickSpacing(FEE_TIER) <= 0) revert BadConfig();

        factory = IUniswapV3Factory(factory_);
        usdc = IERC20(usdc_);
        feeRecipient = feeRecipient_;
        tradeFeeBps = tradeFeeBps_;
        tokenFeeBps = tokenFeeBps_;
        creationFeeUsdc = creationFeeUsdc_;
        locker = new TimelockLocker(address(this), feeRecipient_, creatorLpFeeBps_, msg.sender);
        allocVault = new ArcAllocationVault(address(this));
        allocSigner = INITIAL_ALLOC_SIGNER;
        allocCapBps = DEFAULT_ALLOC_CAP_BPS;
    }

    /// @notice Set or rotate the permit signer (zero = only the owner can launch allocations).
    function setAllocSigner(address signer) external onlyOwner {
        allocSigner = signer;
        emit AllocSignerSet(signer);
    }

    /// @notice The cap on supply kept aside for non-owner launches, within the hard cap.
    function setAllocCapBps(uint16 bps) external onlyOwner {
        if (bps > HARD_ALLOC_CAP_BPS) revert AllocationCap();
        allocCapBps = bps;
        emit AllocCapSet(bps);
    }

    /// @notice Complete the circular launcher/router wiring before the first token opens.
    /// The router proves every immutable it snapshotted; a router for another pad, quote,
    /// factory, fee tier, or treasury cannot be installed by mistake.
    function wireRouter(address router_) external onlyOwner {
        if (router != address(0)) revert RouterAlreadySet();
        if (allTokens.length != 0) revert LaunchesAlreadyOpen();
        if (router_.code.length == 0) revert BadConfig();
        IArcLaunchRouter r = IArcLaunchRouter(router_);
        if (
            r.factory() != address(factory) || r.base() != address(usdc) || r.feeTier() != FEE_TIER
                || r.launchpad() != address(this) || r.platformRecipient() != feeRecipient
                || r.platformFeeBps() != tradeFeeBps
        ) revert BadConfig();
        router = router_;
        emit RouterWired(router_);
    }

    /// @notice Launch and optionally execute the creator's opening USDC buy atomically.
    /// The caller approves `initialBuyUsdc + creationFeeUsdc` to this launcher first.
    function launch(LaunchParams calldata p, uint256 initialBuyUsdc, uint256 minTokensOut, uint256 deadline)
        external
        payable
        nonReentrant
        returns (address token, address pool, uint256 initialTokensOut)
    {
        return _launch(p, new Allocation[](0), initialBuyUsdc, minTokensOut, deadline);
    }

    /// @notice `launch`, keeping `allocs` of the supply out of the pool (see the header).
    /// Non-owner callers need a valid `permit` from `allocSigner`; the owner's launches ignore it.
    function launchWithAllocations(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline
    ) external nonReentrant returns (address token, address pool, uint256 initialTokensOut) {
        if (allocs.length == 0) revert BadAllocation();
        bool ownerLaunch = msg.sender == owner();
        uint256 nonce;
        if (!ownerLaunch) {
            _usePermit(p, allocs, permit);
            nonce = permit.nonce;
        }
        uint16 total = _checkAllocations(allocs, ownerLaunch ? HARD_ALLOC_CAP_BPS : allocCapBps);
        (token, pool, initialTokensOut) = _launch(p, allocs, initialBuyUsdc, minTokensOut, deadline);
        emit SupplyKeptAside(token, total, allocs.length, permit.salt, nonce, ownerLaunch);
    }

    /// @notice EIP-712 struct hash of an allocation list, as the permit signs it.
    function allocationsHash(Allocation[] calldata allocs) public pure returns (bytes32) {
        bytes32[] memory h = new bytes32[](allocs.length);
        for (uint256 i; i < allocs.length; ++i) {
            Allocation calldata a = allocs[i];
            h[i] = keccak256(abi.encode(ALLOCATION_TYPEHASH, a.recipient, a.bps, a.lock, a.cliff, a.duration));
        }
        return keccak256(abi.encodePacked(h));
    }

    /// @notice The digest `allocSigner` signs for `creator` (exposed for the server and tests).
    function permitDigest(
        address creator,
        Allocation[] calldata allocs,
        bytes32 salt,
        string calldata name,
        string calldata symbol,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    PERMIT_TYPEHASH,
                    creator,
                    allocationsHash(allocs),
                    salt,
                    keccak256(bytes(name)),
                    keccak256(bytes(symbol)),
                    nonce,
                    deadline
                )
            )
        );
    }

    function _usePermit(LaunchParams calldata p, Allocation[] calldata allocs, AllocationPermit calldata permit)
        private
    {
        if (block.timestamp > permit.deadline) revert PermitExpired();
        if (allocNonceUsed[permit.nonce]) revert PermitUsed();
        bytes32 digest = permitDigest(msg.sender, allocs, permit.salt, p.name, p.symbol, permit.nonce, permit.deadline);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, permit.signature);
        if (err != ECDSA.RecoverError.NoError || signer == address(0) || signer != allocSigner) revert BadPermit();
        allocNonceUsed[permit.nonce] = true;
    }

    /// Shape checks that need no token yet. Returns the total kept aside, in bps of supply.
    function _checkAllocations(Allocation[] calldata allocs, uint16 cap) private view returns (uint16 total) {
        uint256 n = allocs.length;
        if (n > MAX_ALLOCATIONS) revert BadAllocation();
        uint256 sum;
        uint256 horizon = block.timestamp + MAX_ALLOC_LOCK;
        for (uint256 i; i < n; ++i) {
            Allocation calldata a = allocs[i];
            address r = a.recipient;
            // Nobody who is exempt from the token's tax or limits, and nothing that is plumbing:
            // an allocation must be an ordinary holder, bound by every rule a buyer is.
            if (
                r == address(0) || r == DEAD || r == address(this) || r == address(locker) || r == address(allocVault)
                    || r == router || r == feeRecipient || r == address(usdc) || a.bps == 0
            ) revert BadAllocation();
            for (uint256 j; j < i; ++j) {
                if (allocs[j].recipient == r) revert BadAllocation();
            }
            if (a.lock == uint8(ArcAllocationVault.Lock.NONE)) {
                if (a.cliff != 0 || a.duration != 0) revert BadAllocation();
            } else if (a.lock == uint8(ArcAllocationVault.Lock.CLIFF)) {
                if (a.cliff <= block.timestamp || a.cliff > horizon || a.duration != 0) revert BadAllocation();
            } else if (a.lock == uint8(ArcAllocationVault.Lock.LINEAR)) {
                if (a.duration == 0 || a.duration > MAX_ALLOC_LOCK || a.cliff > horizon) revert BadAllocation();
            } else {
                revert BadAllocation();
            }
            sum += a.bps;
        }
        if (sum > cap) revert AllocationCap();
        total = uint16(sum);
    }

    /// Deliver the unlocked allocations, move the locked ones into the vault, record all of
    /// them there. Runs after the pool exists and before it is seeded. Returns tokens set aside.
    function _keepAside(address token, address pool, Allocation[] memory allocs) private returns (uint256 aside) {
        uint256 n = allocs.length;
        ArcAllocationVault.Grant[] memory grants = new ArcAllocationVault.Grant[](n);
        uint256 locked;
        for (uint256 i; i < n; ++i) {
            Allocation memory a = allocs[i];
            if (a.recipient == token || a.recipient == pool) revert BadAllocation();
            uint256 amount = (TOTAL_SUPPLY * a.bps) / 10_000;
            aside += amount;
            ArcAllocationVault.Lock lk = ArcAllocationVault.Lock(a.lock);
            uint64 start = lk == ArcAllocationVault.Lock.NONE
                ? uint64(block.timestamp)
                : (lk == ArcAllocationVault.Lock.LINEAR && a.cliff < block.timestamp ? uint64(block.timestamp) : a.cliff);
            grants[i] = ArcAllocationVault.Grant({
                beneficiary: a.recipient,
                lock: lk,
                bps: a.bps,
                start: start,
                duration: a.duration,
                amount: uint128(amount),
                claimed: lk == ArcAllocationVault.Lock.NONE ? uint128(amount) : 0
            });
            if (lk == ArcAllocationVault.Lock.NONE) IERC20(token).safeTransfer(a.recipient, amount);
            else locked += amount;
        }
        if (locked != 0) IERC20(token).safeTransfer(address(allocVault), locked);
        allocVault.register(token, grants);
    }

    function _launch(
        LaunchParams calldata p,
        Allocation[] memory allocs,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline
    ) private returns (address token, address pool, uint256 initialTokensOut) {
        // Arc native-USDC deposits use an 18-decimal msg.value and a 6-decimal ERC-20 view.
        // That dual-interface path needs a live Arc integration proof before it is enabled.
        // The production-safe path today is the ordinary 6-decimal ERC-20 approval.
        if (msg.value != 0) revert NativeValueUnsupported();
        if (block.timestamp > deadline) revert Expired();
        if (router == address(0)) revert RouterNotReady();
        _validate(p);

        uint256 quoteBefore = usdc.balanceOf(address(this));
        uint256 totalQuote = initialBuyUsdc + creationFeeUsdc;
        if (totalQuote != 0) {
            usdc.safeTransferFrom(msg.sender, address(this), totalQuote);
            if (usdc.balanceOf(address(this)) != quoteBefore + totalQuote) revert QuoteTransferMismatch();
        }
        if (creationFeeUsdc != 0) usdc.safeTransfer(feeRecipient, creationFeeUsdc);

        token = LaunchTokenDeployer.deploy(
            p.name,
            p.symbol,
            TOTAL_SUPPLY,
            msg.sender,
            p.metadataURI,
            p.taxBps,
            p.launchTaxBps,
            p.launchTaxDuration,
            msg.sender
        );
        LaunchToken t = LaunchToken(token);
        t.setPolicy(feeRecipient, tokenFeeBps, 0);
        t.setExempt(address(locker), true);
        t.setExempt(router, true);

        if (factory.getPool(token, address(usdc), FEE_TIER) != address(0)) revert PoolAlreadyExists();
        pool = factory.createPool(token, address(usdc), FEE_TIER);
        (int24 tickLower, int24 tickUpper, uint160 startSqrt, bool tokenIsToken0) =
            _range(token, p.startMarketCapUsdc, p.endMarketCapUsdc);
        IUniswapV3Pool(pool).initialize(startSqrt);
        isOurPool[pool] = true;

        // Supply kept aside leaves before seeding; the price above is unchanged by it.
        uint16 allocatedBps;
        uint256 pooled = TOTAL_SUPPLY;
        if (allocs.length != 0) {
            uint256 aside = _keepAside(token, pool, allocs);
            pooled -= aside;
            allocatedBps = uint16((aside * 10_000) / TOTAL_SUPPLY);
        }

        uint160 sqrtLower = TickMath.getSqrtRatioAtTick(tickLower);
        uint160 sqrtUpper = TickMath.getSqrtRatioAtTick(tickUpper);
        uint128 liquidity = tokenIsToken0
            ? LiquidityMath.getLiquidityForAmount0(sqrtLower, sqrtUpper, pooled)
            : LiquidityMath.getLiquidityForAmount1(sqrtLower, sqrtUpper, pooled);
        if (liquidity == 0) revert BadRange();

        address recipient = p.lpMode == LpMode.LOCK ? address(locker) : DEAD;
        activeMintPool = pool;
        activeMintToken = token;
        activeMintBudget = pooled;
        (uint256 used0, uint256 used1) =
            IUniswapV3Pool(pool).mint(recipient, tickLower, tickUpper, liquidity, bytes(""));
        activeMintPool = address(0);
        activeMintToken = address(0);
        activeMintBudget = 0;

        uint256 quoteUsed = tokenIsToken0 ? used1 : used0;
        if (quoteUsed != 0) revert QuoteOwedDuringSeed();
        uint256 tokenUsed = tokenIsToken0 ? used0 : used1;
        if (tokenUsed == 0 || tokenUsed > pooled) revert BadRange();
        uint256 dust = IERC20(token).balanceOf(address(this));
        if (dust != 0) IERC20(token).safeTransfer(DEAD, dust);

        uint64 unlockTime;
        if (p.lpMode == LpMode.LOCK) {
            uint256 duration = p.lockDuration < MIN_LOCK ? MIN_LOCK : p.lockDuration;
            if (duration > type(uint64).max - block.timestamp) revert BadRange();
            unlockTime = uint64(block.timestamp + duration);
            locker.register(token, pool, tickLower, tickUpper, msg.sender, unlockTime);
        }

        launches[token] = Launch({
            creator: msg.sender,
            pool: pool,
            lpMode: p.lpMode,
            quote: address(usdc),
            tickLower: tickLower,
            tickUpper: tickUpper,
            unlockTime: unlockTime,
            createdAt: uint64(block.timestamp),
            startMarketCapUsdc: p.startMarketCapUsdc,
            endMarketCapUsdc: p.endMarketCapUsdc,
            initialBuyUsdc: initialBuyUsdc,
            allocatedBps: allocatedBps
        });
        allTokens.push(token);
        t.setPair(pool);

        if (initialBuyUsdc != 0) {
            usdc.forceApprove(router, initialBuyUsdc);
            initialTokensOut = IArcLaunchRouter(router).buy(token, initialBuyUsdc, minTokensOut, msg.sender, deadline);
            usdc.forceApprove(router, 0);
        } else if (minTokensOut != 0) {
            revert Slippage();
        }
        if (usdc.balanceOf(address(this)) != quoteBefore) revert QuoteTransferMismatch();

        emit ArcLaunched(
            token,
            msg.sender,
            pool,
            tickLower,
            tickUpper,
            p.startMarketCapUsdc,
            p.endMarketCapUsdc,
            initialBuyUsdc,
            initialTokensOut,
            p.lpMode,
            unlockTime,
            p.name,
            p.symbol,
            p.metadataURI
        );
    }

    function _validate(LaunchParams calldata p) private pure {
        if (bytes(p.name).length == 0 || bytes(p.symbol).length == 0) revert BadConfig();
        if (p.taxBps > MAX_TAX_BPS || p.launchTaxBps > MAX_LAUNCH_TAX_BPS) revert BadTax();
        if (p.launchTaxBps != 0 && p.launchTaxBps < p.taxBps) revert BadTax();
        if (p.launchTaxDuration > MAX_LAUNCH_TAX_DURATION) revert BadTax();
        if ((p.launchTaxBps > p.taxBps) != (p.launchTaxDuration > 0)) revert BadTax();
        if (
            p.startMarketCapUsdc < MIN_START_CAP_USDC || p.endMarketCapUsdc <= p.startMarketCapUsdc
                || p.endMarketCapUsdc > MAX_END_CAP_USDC
        ) revert BadRange();
    }

    /// @notice Decimal-aware tick preview used by the create UI and deployment tests.
    function previewRange(address token, uint256 startMarketCapUsdc, uint256 endMarketCapUsdc)
        external
        view
        returns (int24 tickLower, int24 tickUpper, uint160 startSqrt, bool tokenIsToken0)
    {
        return _range(token, startMarketCapUsdc, endMarketCapUsdc);
    }

    function _range(address token, uint256 startCap, uint256 endCap)
        private
        view
        returns (int24 tickLower, int24 tickUpper, uint160 startSqrt, bool tokenIsToken0)
    {
        if (token == address(0) || token == address(usdc) || startCap == 0 || endCap <= startCap) {
            revert BadRange();
        }
        int24 spacing = factory.feeAmountTickSpacing(FEE_TIER);
        if (spacing <= 0) revert BadRange();
        tokenIsToken0 = token < address(usdc);

        uint160 rawStart =
            tokenIsToken0 ? _encodeSqrtPrice(startCap, TOTAL_SUPPLY) : _encodeSqrtPrice(TOTAL_SUPPLY, startCap);
        uint160 rawEnd = tokenIsToken0 ? _encodeSqrtPrice(endCap, TOTAL_SUPPLY) : _encodeSqrtPrice(TOTAL_SUPPLY, endCap);
        int24 startTick = TickMath.getTickAtSqrtRatio(rawStart);
        int24 endTick = TickMath.getTickAtSqrtRatio(rawEnd);

        if (tokenIsToken0) {
            tickLower = _alignDown(startTick, spacing);
            tickUpper = _alignUp(endTick, spacing);
            startSqrt = TickMath.getSqrtRatioAtTick(tickLower);
        } else {
            tickLower = _alignDown(endTick, spacing);
            tickUpper = _alignUp(startTick, spacing);
            startSqrt = TickMath.getSqrtRatioAtTick(tickUpper);
        }
        if (tickLower < TickMath.MIN_TICK || tickUpper > TickMath.MAX_TICK || tickLower >= tickUpper) {
            revert BadRange();
        }
    }

    function _encodeSqrtPrice(uint256 reserve1, uint256 reserve0) private pure returns (uint160) {
        if (reserve0 == 0 || reserve1 == 0) revert BadRange();
        uint256 sqrtX96;
        if (reserve0 <= (type(uint256).max >> 64) && reserve1 <= (reserve0 << 64)) {
            sqrtX96 = Math.sqrt(Math.mulDiv(reserve1, 1 << 192, reserve0));
        } else {
            sqrtX96 = (Math.sqrt(reserve1) * (1 << 96)) / Math.sqrt(reserve0);
        }
        if (sqrtX96 < TickMath.MIN_SQRT_RATIO || sqrtX96 >= TickMath.MAX_SQRT_RATIO) revert BadRange();
        return uint160(sqrtX96);
    }

    function _alignDown(int24 tick, int24 spacing) private pure returns (int24) {
        int24 remainder = tick % spacing;
        if (remainder < 0) remainder += spacing;
        return tick - remainder;
    }

    function _alignUp(int24 tick, int24 spacing) private pure returns (int24) {
        int24 down = _alignDown(tick, spacing);
        return down == tick ? tick : down + spacing;
    }

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external override {
        if (msg.sender != activeMintPool || activeMintToken == address(0)) revert BadMintCallback();
        IUniswapV3Pool pool = IUniswapV3Pool(msg.sender);
        address token0 = pool.token0();
        address token1 = pool.token1();
        bool tokenIsToken0 = token0 == activeMintToken;
        if (!((tokenIsToken0 && token1 == address(usdc)) || (token0 == address(usdc) && token1 == activeMintToken))) {
            revert BadMintCallback();
        }
        uint256 tokenOwed = tokenIsToken0 ? amount0Owed : amount1Owed;
        uint256 quoteOwed = tokenIsToken0 ? amount1Owed : amount0Owed;
        if (quoteOwed != 0 || tokenOwed > activeMintBudget) revert BadMintCallback();
        activeMintBudget -= tokenOwed;
        IERC20(activeMintToken).safeTransfer(msg.sender, tokenOwed);
    }

    function quoteOf(address token) external view returns (address) {
        return launches[token].pool == address(0) ? address(0) : address(usdc);
    }

    function poolOf(address token) external view returns (address) {
        return launches[token].pool;
    }

    function getLaunch(address token) external view returns (Launch memory) {
        return launches[token];
    }

    /// @notice Pad parity for TimelockLocker's receiver powers: Arc launches have no RewardsVault,
    /// so the tax receiver is the token's own treasury (`LaunchToken.setTaxReceiver`).
    function vaultOf(address) external pure returns (address) {
        return address(0);
    }

    function tokenCount() external view returns (uint256) {
        return allTokens.length;
    }

    /// @dev An empty owner would freeze locker/launcher handover recovery. Use Ownable2Step.
    function renounceOwnership() public view override onlyOwner {
        revert BadConfig();
    }
}
