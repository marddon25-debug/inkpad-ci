// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Launchpad} from "./Launchpad.sol";

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/// @title PresaleVault
/// @notice A fair-launch presale layer on top of the {Launchpad} bonding curve.
///
/// Devs prepare a launch (full tax / anti-snipe / LP config) and open a presale.
/// Early buyers deposit the base asset BEFORE the token exists; a reserved slice
/// of supply (dev-set, ≤ {MAX_RESERVED_BPS}) is set aside for them. At finalize
/// the vault, in ONE atomic transaction:
///   1. calls `launchpad.launch(config)` - the vault is the token creator, and
///   2. immediately buys off the fresh bonding curve with the ENTIRE raise.
/// Because both happen at block 0 before any public buyer can act, no sniper can
/// front-run the pooled buy - every early buyer gets the SAME average price
/// (raise ÷ tokens bought), and later public buyers pay a strictly higher curve
/// price. The raise becomes the curve's real liquidity. Contributors then claim
/// their pro-rata share, released linearly over an unlock ramp (anti-dump).
///
/// Fund-flow choice (per product spec): the raise seeds liquidity, there is NO
/// softcap and NO refund on under-subscription - whatever is raised launches at
/// the deadline. `emergencyRefund` exists ONLY as a stuck-funds safety valve for
/// the case where finalize can never succeed (it becomes callable well after the
/// deadline and only while the presale was never finalized).
///
/// Anti-snipe measures enforced here + carried into the launch:
///   • pooled single average price (inherent to the atomic bootstrap buy)
///   • optional wallet allowlist - the dev uploads wallets in bulk and only those
///     addresses may contribute (this contract)
///   • per-wallet contribution cap (this contract)
///   • contributor unlock ramp - linear vest of the allocation (this contract)
///   • the launch-tax schedule + max-buy-window (carried in the LaunchParams and
///     enforced by the Launchpad on PUBLIC buyers; the creator/vault is exempt).
contract PresaleVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // Bonding-curve constants - MUST match Launchpad's internal curve constants.
    // Used to derive the base hard-cap that fills exactly `reservedCap` tokens.
    uint256 internal constant CURVE_VIRTUAL_BASE = 2 ether;
    uint256 internal constant CURVE_VIRTUAL_TOKEN = 1_000_000_000 ether;

    uint16 public constant MAX_RESERVED_BPS = 2500; // ≤25% of supply may be reserved
    uint32 public constant MAX_HORIZON = 120 days; // a presale can't be scheduled further out
    uint32 public constant MAX_UNLOCK_RAMP = 7 days; // contributor vest ramp ceiling
    uint256 public constant REFUND_GRACE = 7 days; // stuck-funds valve opens deadline + this

    Launchpad public immutable launchpad;
    IERC20 public immutable base; // the curve base asset (WETH on every supported chain)
    uint256 public immutable totalSupply_; // Launchpad.TOTAL_SUPPLY, cached

    struct Presale {
        address dev; // creator/owner of the prepared launch
        address token; // 0 until finalized, then the deployed token
        uint16 reservedBps; // share of supply reserved for early buyers (≤ MAX_RESERVED_BPS)
        uint64 deadline; // presale closes here; finalize allowed at/after (or when full)
        uint32 unlockRamp; // seconds the claimable allocation vests over (0 = instant)
        bool finalized;
        uint64 finalizedAt; // vest clock start
        uint32 maxBuyWindow; // anti-snipe: public per-tx buy cap window at open (secs; 0 = off)
        uint16 maxBuyBps; // anti-snipe: public per-tx buy cap (bps of supply; 0 = off)
        bool whitelistOnly; // allowlist gate: only whitelisted wallets may contribute
        uint32 whitelistCount; // how many wallets are currently allowed (exact, dedup'd)
        uint256 reservedCap; // max tokens the presale can buy (reservedBps of supply)
        uint256 baseHardcap; // max base the pool accepts (buys exactly reservedCap at the curve)
        uint256 perWalletCap; // max base per wallet (0 = no cap)
        uint256 totalRaised; // base collected
        uint256 reservedTokens; // tokens the bootstrap buy actually acquired (set at finalize)
        Launchpad.LaunchParams params; // the exact launch config to fire at finalize
    }

    uint256 public nextId = 1;
    mapping(uint256 => Presale) internal presales;
    mapping(uint256 => mapping(address => uint256)) public contributed; // id => wallet => base in
    mapping(uint256 => mapping(address => uint256)) public claimed; // id => wallet => tokens claimed
    mapping(uint256 => mapping(address => bool)) public whitelisted; // id => wallet => may contribute

    error BadMode();
    error BadQuote();
    error BadReserved();
    error FeeSplitNotAllowed();
    error CreationFeeNotZero();
    error BadDeadline();
    error BadRamp();
    error BadMaxBuy();
    error BadTax();
    error CurveMismatch();
    error NotFound();
    error Closed();
    error AlreadyFinalized();
    error NotReady();
    error ZeroAmount();
    error CapFull();
    error NotFinalized();
    error NothingToClaim();
    error TooEarly();
    error NothingToRefund();
    error NotDev();
    error NotWhitelisted();
    error NotGated();

    event PresaleCreated(uint256 indexed id, address indexed dev, uint16 reservedBps, uint256 baseHardcap, uint64 deadline);
    event Contributed(uint256 indexed id, address indexed wallet, uint256 amount, uint256 totalRaised);
    event Finalized(uint256 indexed id, address indexed token, uint256 totalRaised, uint256 reservedTokens);
    event Claimed(uint256 indexed id, address indexed wallet, uint256 tokens);
    event Refunded(uint256 indexed id, address indexed wallet, uint256 amount);
    event WhitelistUpdated(uint256 indexed id, uint256 changed, bool allowed, uint32 whitelistCount);
    event OpenedToPublic(uint256 indexed id);

    constructor(address launchpad_) {
        launchpad = Launchpad(launchpad_);
        base = IERC20(address(Launchpad(launchpad_).base()));
        totalSupply_ = Launchpad(launchpad_).TOTAL_SUPPLY();
        // Fail-closed on curve-constant drift: the base-hardcap math hardcodes the
        // launchpad's curve virtual-token reserve (== TOTAL_SUPPLY by design). If a
        // future launchpad rescales supply without this vault being updated to match,
        // revert at deploy rather than silently mis-sizing the reserved cap.
        if (CURVE_VIRTUAL_TOKEN != totalSupply_) revert CurveMismatch();
    }

    // =====================================================================
    //                              CREATE
    // =====================================================================

    /// @notice Open a presale for a prepared curve launch. `reservedBps` of supply
    /// is reserved for early buyers; the base hard-cap is derived so the pooled buy
    /// fills at most that many tokens. Only CURVE launches, no fee-split (the vault's
    /// own bootstrap buy would otherwise leak the launch tax to the RewardsVault).
    function createPresale(
        Launchpad.LaunchParams calldata p,
        uint16 reservedBps,
        uint256 perWalletCap,
        uint64 deadline,
        uint32 unlockRamp,
        uint32 maxBuyWindow,
        uint16 maxBuyBps,
        bool whitelistOnly
    ) external returns (uint256 id) {
        if (p.mode != Launchpad.Mode.CURVE) revert BadMode();
        // Mirror Launchpad's BaseOnly rule up-front. A curve launch must pair against the
        // canonical base; a presale opened with any other quote would collect deposits and
        // then revert forever inside finalize(), freezing them until the refund grace.
        if (!(p.quote == address(0) || p.quote == address(base))) revert BadQuote();
        if (reservedBps == 0 || reservedBps > MAX_RESERVED_BPS) revert BadReserved();
        if (p.holdersBps != 0 || p.marketingBps != 0) revert FeeSplitNotAllowed();
        if (launchpad.creationFee() != 0) revert CreationFeeNotZero();
        if (deadline <= block.timestamp || deadline > block.timestamp + MAX_HORIZON) revert BadDeadline();
        if (unlockRamp > MAX_UNLOCK_RAMP) revert BadRamp();
        // Validate the max-buy anti-snipe UP-FRONT against the exact bounds Launchpad.armMaxBuy
        // enforces. Otherwise a config that armMaxBuy rejects (bps<10, bps>10000, window>MAX, or a
        // cap without a window) would only fail inside finalize() - after funds are collected -
        // reverting the whole launch and freezing contributions until the refund grace. Mirrors
        // Launchpad's MIN_MAXBUY_BPS (10) the same way we mirror its curve constants.
        if (maxBuyWindow != 0 || maxBuyBps != 0) {
            if (maxBuyWindow == 0 || maxBuyWindow > launchpad.MAX_MAXBUY_WINDOW()) revert BadMaxBuy();
            if (maxBuyBps < 10 || maxBuyBps > 10000) revert BadMaxBuy();
        }
        // Same reasoning for the TAX axis: mirror Launchpad.launch's tax checks up-front so a config
        // launch() would reject can't open, collect contributions, then permanently revert finalize().
        uint16 cap = p.category == Launchpad.Category.MEME ? launchpad.MEME_TAX_CAP() : launchpad.UTILITY_TAX_CAP();
        if (p.taxBps > cap) revert BadTax();
        if (p.launchTaxBps > launchpad.MAX_LAUNCH_TAX()) revert BadTax();
        if (!(p.launchTaxBps == 0 || p.launchTaxBps >= p.taxBps)) revert BadTax();
        if (p.launchTaxDuration > launchpad.MAX_LAUNCH_TAX_DURATION()) revert BadTax();
        if ((p.launchTaxBps > p.taxBps) != (p.launchTaxDuration > 0)) revert BadTax();

        uint256 reservedCap = (totalSupply_ * reservedBps) / 10000;
        uint256 baseHardcap = _baseForTokens(reservedCap);

        id = nextId++;
        Presale storage s = presales[id];
        s.dev = msg.sender;
        s.reservedBps = reservedBps;
        s.deadline = deadline;
        s.unlockRamp = unlockRamp;
        s.maxBuyWindow = maxBuyWindow;
        s.maxBuyBps = maxBuyBps;
        s.whitelistOnly = whitelistOnly;
        s.reservedCap = reservedCap;
        s.baseHardcap = baseHardcap;
        s.perWalletCap = perWalletCap;
        s.params = p;
        emit PresaleCreated(id, msg.sender, reservedBps, baseHardcap, deadline);
    }

    /// @dev Base (before the trade fee) that the curve charges to buy exactly
    /// `tokensOut` from a fresh curve, grossed up for the platform trade fee - so a
    /// raise ≤ this can never buy more than `tokensOut` tokens. Floored (never over).
    function _baseForTokens(uint256 tokensOut) internal view returns (uint256) {
        // effIn = k/(vToken - tokensOut) - vBase   (exact base to move the curve by tokensOut)
        uint256 k = CURVE_VIRTUAL_BASE * CURVE_VIRTUAL_TOKEN;
        uint256 newVBase = Math.ceilDiv(k, CURVE_VIRTUAL_TOKEN - tokensOut);
        uint256 effIn = newVBase - CURVE_VIRTUAL_BASE;
        uint16 feeBps = launchpad.tradeFeeBps();
        // gross up: baseIn * (1 - fee) = effIn  =>  baseIn = effIn * 10000 / (10000 - fee)
        return feeBps == 0 ? effIn : (effIn * 10000) / (10000 - feeBps);
    }

    // =====================================================================
    //                             WHITELIST
    // =====================================================================

    /// @notice Bulk add/remove wallets on a presale's allowlist. Send them in batches
    /// (one SSTORE per NEW wallet) - the app chunks large lists across several txs.
    /// Only the dev, only before finalize. Already-correct entries are skipped, so the
    /// count stays exact even if a batch is re-sent or contains duplicates.
    /// @dev Removing a wallet only blocks FUTURE contributions; base already deposited
    /// stays credited and claimable - a dev can never strip an existing allocation.
    function setWhitelist(uint256 id, address[] calldata wallets, bool allowed) external returns (uint256 changed) {
        Presale storage s = presales[id];
        if (s.dev == address(0)) revert NotFound();
        if (msg.sender != s.dev) revert NotDev();
        if (s.finalized) revert AlreadyFinalized();
        mapping(address => bool) storage wl = whitelisted[id];
        for (uint256 i; i < wallets.length; ++i) {
            address w = wallets[i];
            if (w == address(0) || wl[w] == allowed) continue; // skip zero + no-ops
            wl[w] = allowed;
            unchecked {
                ++changed;
            }
        }
        if (changed != 0) {
            s.whitelistCount = allowed ? s.whitelistCount + uint32(changed) : s.whitelistCount - uint32(changed);
        }
        emit WhitelistUpdated(id, changed, allowed, s.whitelistCount);
    }

    /// @notice Drop the allowlist gate and let anyone contribute. One-way ON PURPOSE:
    /// a dev can widen access mid-presale but can never re-gate it and lock people out.
    function openToPublic(uint256 id) external {
        Presale storage s = presales[id];
        if (s.dev == address(0)) revert NotFound();
        if (msg.sender != s.dev) revert NotDev();
        if (s.finalized) revert AlreadyFinalized();
        if (!s.whitelistOnly) revert NotGated();
        s.whitelistOnly = false;
        emit OpenedToPublic(id);
    }

    // =====================================================================
    //                            CONTRIBUTE
    // =====================================================================

    /// @notice Contribute ERC-20 base (pre-approved). Accepts up to the remaining
    /// hard-cap room and the per-wallet cap; excess `amount` beyond the room is
    /// simply not pulled (approve-and-transferFrom exact).
    function contribute(uint256 id, uint256 amount) external nonReentrant {
        uint256 take = _accept(id, msg.sender, amount);
        base.safeTransferFrom(msg.sender, address(this), take);
        _credit(id, msg.sender, take);
    }

    /// @notice Contribute native coin - wrapped into base (WETH) internally. Any
    /// portion not accepted (hard-cap / per-wallet room) is refunded as native.
    function contributeETH(uint256 id) external payable nonReentrant {
        uint256 take = _accept(id, msg.sender, msg.value);
        IWETH(address(base)).deposit{value: take}();
        _credit(id, msg.sender, take);
        uint256 refund = msg.value - take;
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund failed");
        }
    }

    /// @dev Validate the presale is open and compute the acceptable amount.
    function _accept(uint256 id, address wallet, uint256 amount) internal view returns (uint256 take) {
        Presale storage s = presales[id];
        if (s.dev == address(0)) revert NotFound();
        if (s.finalized || block.timestamp >= s.deadline) revert Closed();
        if (s.whitelistOnly && !whitelisted[id][wallet]) revert NotWhitelisted();
        if (amount == 0) revert ZeroAmount();
        uint256 room = s.baseHardcap - s.totalRaised;
        if (s.perWalletCap != 0) {
            uint256 walletRoom = s.perWalletCap > contributed[id][wallet] ? s.perWalletCap - contributed[id][wallet] : 0;
            if (walletRoom < room) room = walletRoom;
        }
        take = amount < room ? amount : room;
        if (take == 0) revert CapFull();
    }

    function _credit(uint256 id, address wallet, uint256 take) internal {
        Presale storage s = presales[id];
        contributed[id][wallet] += take;
        s.totalRaised += take;
        emit Contributed(id, wallet, take, s.totalRaised);
    }

    // =====================================================================
    //                             FINALIZE
    // =====================================================================

    /// @notice Fire the launch and bootstrap-buy the reserved allocation in one tx.
    /// Callable by anyone once the deadline has passed OR the hard-cap is full.
    /// Always launches (no softcap / no refund on under-subscription).
    function finalize(uint256 id) external nonReentrant returns (address token) {
        Presale storage s = presales[id];
        if (s.dev == address(0)) revert NotFound();
        if (s.finalized) revert AlreadyFinalized();
        if (block.timestamp < s.deadline && s.totalRaised < s.baseHardcap) revert NotReady();

        s.finalized = true;
        s.finalizedAt = uint64(block.timestamp);

        // 1) create the token (vault is the creator ⇒ exempt from the launch-tax
        //    sink leak and the max-buy window on its own bootstrap buy).
        token = launchpad.launch(s.params);
        s.token = token;
        // Arm the anti-snipe max-buy window that gates PUBLIC buyers at open (set
        // before the bootstrap buy, while tokensSold == 0; vault/creator is exempt).
        if (s.maxBuyWindow != 0) launchpad.armMaxBuy(token, s.maxBuyWindow, s.maxBuyBps);

        // 2) atomically buy the pooled allocation with the entire raise. Because the
        //    vault is the creator, the curve's launch-tax on this buy is routed back
        //    to the vault (no fee-split ⇒ taxSink == creator == this), so the vault
        //    keeps the full tokensOut and early buyers pay no launch tax.
        uint256 raise = s.totalRaised;
        if (raise > 0) {
            base.forceApprove(address(launchpad), raise);
            s.reservedTokens = launchpad.buy(token, raise, 0, block.timestamp);
            base.forceApprove(address(launchpad), 0);
        }
        emit Finalized(id, token, raise, s.reservedTokens);
    }

    // =====================================================================
    //                               CLAIM
    // =====================================================================

    /// @notice Claim the caller's vested share of the reserved allocation.
    function claim(uint256 id) external nonReentrant returns (uint256 amount) {
        Presale storage s = presales[id];
        if (!s.finalized) revert NotFinalized();
        amount = _claimable(s, id, msg.sender);
        if (amount == 0) revert NothingToClaim();
        claimed[id][msg.sender] += amount;
        IERC20(s.token).safeTransfer(msg.sender, amount);
        emit Claimed(id, msg.sender, amount);
    }

    /// @dev Vested-minus-claimed tokens for `wallet`. Pro-rata by contribution,
    /// released linearly over `unlockRamp` from finalize.
    function _claimable(Presale storage s, uint256 id, address wallet) internal view returns (uint256) {
        if (s.totalRaised == 0 || s.reservedTokens == 0) return 0;
        uint256 alloc = Math.mulDiv(s.reservedTokens, contributed[id][wallet], s.totalRaised);
        uint256 vested;
        if (s.unlockRamp == 0) {
            vested = alloc;
        } else {
            uint256 elapsed = block.timestamp - s.finalizedAt;
            vested = elapsed >= s.unlockRamp ? alloc : (alloc * elapsed) / s.unlockRamp;
        }
        uint256 already = claimed[id][wallet];
        return vested > already ? vested - already : 0;
    }

    // =====================================================================
    //                          EMERGENCY REFUND
    // =====================================================================

    /// @notice Stuck-funds safety valve: if a presale is never finalized, its
    /// contributors can withdraw their full deposit once the deadline + grace has
    /// passed. NOT a softcap refund - it is unreachable once `finalize` succeeds.
    function emergencyRefund(uint256 id) external nonReentrant returns (uint256 amount) {
        Presale storage s = presales[id];
        if (s.dev == address(0)) revert NotFound();
        if (s.finalized) revert AlreadyFinalized();
        if (block.timestamp <= uint256(s.deadline) + REFUND_GRACE) revert TooEarly();
        amount = contributed[id][msg.sender];
        if (amount == 0) revert NothingToRefund();
        contributed[id][msg.sender] = 0;
        s.totalRaised -= amount;
        base.safeTransfer(msg.sender, amount);
        emit Refunded(id, msg.sender, amount);
    }

    // =====================================================================
    //                               VIEWS
    // =====================================================================

    struct PresaleView {
        address dev;
        address token;
        uint16 reservedBps;
        uint64 deadline;
        uint32 unlockRamp;
        bool finalized;
        uint64 finalizedAt;
        uint32 maxBuyWindow;
        uint16 maxBuyBps;
        bool whitelistOnly;
        uint32 whitelistCount;
        uint256 reservedCap;
        uint256 baseHardcap;
        uint256 perWalletCap;
        uint256 totalRaised;
        uint256 reservedTokens;
    }

    function getPresale(uint256 id) external view returns (PresaleView memory v) {
        Presale storage s = presales[id];
        v = PresaleView(
            s.dev, s.token, s.reservedBps, s.deadline, s.unlockRamp, s.finalized, s.finalizedAt,
            s.maxBuyWindow, s.maxBuyBps, s.whitelistOnly, s.whitelistCount,
            s.reservedCap, s.baseHardcap, s.perWalletCap, s.totalRaised, s.reservedTokens
        );
    }

    /// @notice The launch config a presale will fire (name/symbol/taxes/anti-snipe).
    function getParams(uint256 id) external view returns (Launchpad.LaunchParams memory) {
        return presales[id].params;
    }

    /// @notice Tokens `wallet` can claim from presale `id` right now.
    function claimable(uint256 id, address wallet) external view returns (uint256) {
        Presale storage s = presales[id];
        if (!s.finalized) return 0;
        return _claimable(s, id, wallet);
    }

    /// @notice A wallet's total allocation (vested + unvested) once finalized.
    function allocationOf(uint256 id, address wallet) external view returns (uint256) {
        Presale storage s = presales[id];
        if (!s.finalized || s.totalRaised == 0) return 0;
        return Math.mulDiv(s.reservedTokens, contributed[id][wallet], s.totalRaised);
    }

    /// @notice Whether `wallet` is allowed to contribute to presale `id` right now
    /// (true for everyone once the gate is off). Lets the UI disable the button early
    /// instead of surfacing a revert.
    function canContribute(uint256 id, address wallet) external view returns (bool) {
        Presale storage s = presales[id];
        if (s.dev == address(0) || s.finalized || block.timestamp >= s.deadline) return false;
        return !s.whitelistOnly || whitelisted[id][wallet];
    }

    receive() external payable {} // accept WETH.withdraw refunds if ever added
}
