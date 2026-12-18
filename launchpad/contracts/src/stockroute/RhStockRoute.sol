// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {
    SN_DOMAIN,
    VENUE_KYBER,
    KIND_BUY,
    KIND_SELL,
    KIND_HOME,
    ACTION_PAY_TO_EVM,
    ACTION_LAYERSWAP,
    LANE_STANDARD,
    BuyOrder,
    SellOrder,
    Venue,
    BoxConfig,
    Felt,
    IHypCollateral,
    IHypMailboxLike
} from "./lib/Types.sol";
import {SStockGuardIsm} from "./SStockGuardIsm.sol";
import {RhBoxBase} from "./RhBoxBase.sol";
import {RhBuyBox} from "./RhBuyBox.sol";
import {RhSellBox} from "./RhSellBox.sol";
import {RhHomeBox} from "./RhHomeBox.sol";

/// @title RhStockRoute: STARKPad stock route B on Robinhood Chain - factory, registry, rescue receiver (design §5.1)
/// @notice Opens each order's box (EIP-1167 clone at a CREATE2 address committed to the order) and drives it:
///           keeper     openAndBuy / openAndSell before the order's deadline, at no worse than the user's floors;
///           anyone     refundBuy / returnSell / sweepBuy / sweepSell / flushHome / executeRescue: the value goes only
///                      to the order's Starknet user (or where that user asked, for a rescue). The five exits that
///                      bridge to Starknet are keeper-only for EXIT_GRACE after the order can no longer fill, then open
///                      to anyone: a stranger cannot push a box into a Robinhood -> Starknet lane the keeper is holding
///                      back from (stale validators) before the user had time to ask for a rescue (audit H1);
///           Starknet   a rescue request is a Hyperlane message from the user's own Starknet account (`handle`),
///                      executable by anyone after RESCUE_DELAY unless the guardian vetoes it (a veto only delays).
///         Lanes: every order names a box lane. Lane 0 (the standard box) is fixed at deploy. The owner may add a lane
///         later (add-only; e.g. a v2 capital-backed fast lane); its code is fixed when added and only runs for orders
///         that name it, so it can never touch a lane-0 box. A lane only gates keeper fills: refunds, returns, sweeps
///         and rescues always work.
///         Admin powers (owner: routes, venues, keepers - all add-only or bounded; guardian: switch off a keeper or a
///         venue, veto a rescue) cannot move, redirect or release user funds. Collateral routers are Hyperlane's pinned
///         v12.2.0 HypERC20Collateral bytecode, deployed here with SStockGuardIsm and then renounced.
contract RhStockRoute is ReentrancyGuard {
    uint32 public constant SN = SN_DOMAIN;
    /// Sanity bounds on the deploy-time parameters (the owner's choices sit inside them; design §14 D5, D7).
    uint16 public constant FEE_BPS_BOUND = 1_000;
    uint256 public constant KEEPER_FEE_BOUND = 10e6;
    uint64 public constant MIN_RESCUE_DELAY = 30 minutes;
    uint64 public constant MAX_RESCUE_DELAY = 5 hours; // below Layerswap's 6 h expiry of an undeposited swap
    /// A PAY_TO_EVM rescue stays executable (repeatably, always to the same payTo) this long after notBefore, so nobody
    /// can strand a token by executing it first with a short `extra` list (audit R2). Bounded so an old request cannot
    /// keep catching later deliveries forever.
    uint64 public constant RESCUE_WINDOW = 1 days;
    /// Ceiling for `maxLsDeposit` (USDG, 6 dp); Layerswap's own sell max read 68,580 on 2026-12-09.
    uint256 public constant LS_DEPOSIT_BOUND = 100_000e6;
    /// Bounds of EXIT_GRACE. The upper bound is what makes "anyone can always send it home" true in finite time.
    uint64 public constant MIN_EXIT_GRACE = 1 hours;
    uint64 public constant MAX_EXIT_GRACE = 7 days;
    /// Ceiling of RESCUE_DELAY_EVM (a PAY_TO_EVM rescue has no Layerswap expiry to stay under).
    uint64 public constant MAX_RESCUE_DELAY_EVM = 3 days;

    struct Config {
        address usdg;
        address mailbox;
        address feeRecipient;
        uint16 maxFeeBps;
        uint256 maxKeeperFee;
        address lsDepository;
        bytes32 collateralCodeHash;
        uint64 rescueDelay;
        uint256 gasToStarknet;
        uint256 surplusMin;
        address owner;
        address guardian;
        address pauser;
        uint64 maxPause;
        uint64 loosenDelay;
        uint256 maxLsDeposit;
        /// After an order can no longer fill, its bridging exits are keeper-only for this long (audit H1).
        uint64 exitGrace;
        /// Delay of a PAY_TO_EVM rescue (>= rescueDelay): the one rescue no cap bounds (audit L-1).
        uint64 rescueDelayEvm;
        /// The platform fee at deploy, in bps of the USDG traded; <= maxFeeBps. The owner changes it with `setFeeBps`.
        uint16 feeBps;
    }

    /// A public notice that `amount` of a token sits in a home box since `since` (see noteHome).
    struct HomeNotice {
        uint64 since;
        uint192 amount;
    }

    struct Rescue {
        uint8 kind;
        uint8 action;
        address payTo;
        bytes32 lsId;
        address lsReceiver;
        uint256 lsAmount;
        uint64 lsExpiry;
        uint64 notBefore;
        bool vetoed;
    }

    /// A box lane after lane 0. `on` gates only keeper fills (openAndBuy / openAndSell).
    struct Lane {
        address buyImpl;
        address sellImpl;
        bool on;
    }

    address public immutable USDG;
    address public immutable MAILBOX;
    address public immutable FEE_RECIPIENT;
    uint16 public immutable MAX_FEE_BPS;
    uint256 public immutable MAX_KEEPER_FEE;
    address public immutable LS_DEPOSITORY;
    bytes32 public immutable COLLATERAL_CODE_HASH;
    uint64 public immutable RESCUE_DELAY;
    uint64 public immutable RESCUE_DELAY_EVM;
    uint64 public immutable EXIT_GRACE;
    uint256 public immutable GAS_TO_STARKNET;
    uint256 public immutable SURPLUS_MIN;
    SStockGuardIsm public immutable ISM;
    address public immutable BUY_IMPL;
    address public immutable SELL_IMPL;
    address public immutable HOME_IMPL;

    address public owner;
    address public pendingOwner;
    address public guardian;
    mapping(address => bool) public keeper;
    /// every keeper that is switched on (the deploy kit's `check` compares it with the expected list; audit L-2)
    address[] internal keeperList;
    /// routes deployed so far (`check` fails on one it does not know)
    uint256 public routeCount;
    mapping(address box => mapping(address token => HomeNotice)) public homeNotice;
    /// add-only; set ONLY by deployRoute
    mapping(address token => address router) public routeOf;
    mapping(address router => bool) public isRouter;
    mapping(uint8 => Venue) internal venues;
    mapping(address => bool) public isVenueTarget;
    mapping(address box => Rescue) public rescueOf;
    /// rescueSeq before the live request was accepted; a veto restores it (a vetoed forged max seq cannot lock the box)
    mapping(address box => uint64) internal seqBeforeRescue;
    /// Highest rescue `seq` accepted per box. Anyone relays, so anyone picks the delivery order of a user's messages:
    /// only a strictly newer request counts (audit R1).
    mapping(address box => uint64) public rescueSeq;
    /// lanes after 0; lane 0 is the immutable BUY_IMPL / SELL_IMPL, `lane0Off` its fill switch
    mapping(uint8 => Lane) internal lanes;
    mapping(address => bool) public isLaneImpl;
    bool public lane0Off;
    /// Most USDG one box may deposit into Layerswap (a sale or a Layerswap rescue). Owner sets it within
    /// LS_DEPOSIT_BOUND; the guardian can only lower it. A sale above it fails and the stock goes back as S-.
    uint256 public maxLsDeposit;
    /// The platform fee now, in bps (<= MAX_FEE_BPS). A fill charges min(this, the feeBps the user signed): a raise
    /// never reaches an order that was signed before it, a cut reaches every open order at once.
    uint16 public feeBps;

    event RouteDeployed(address indexed token, address indexed router, bytes32 snToken, address hook, uint128 capacity, uint64 window);
    event KeeperSet(address indexed keeper, bool on);
    event VenueAdded(uint8 indexed id, address router, address approveTarget, uint8 kind);
    event VenueDisabled(uint8 indexed id);
    event BoxOpened(bytes32 indexed key, address indexed box, uint8 kind);
    event RescueRequested(address indexed box, bytes32 indexed snUser, uint8 kind, uint8 action, address payTo, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, uint64 seq, uint64 notBefore);
    event RescueVetoed(address indexed box);
    event RescueExecuted(address indexed box, uint8 kind, uint8 action, address payTo);
    event GuardianSet(address guardian);
    event FeeSet(uint16 feeBps);
    event HomeNoticed(address indexed box, bytes32 indexed snUser, address indexed token, uint256 amount, uint64 openAt);
    event LaneAdded(uint8 indexed lane, address buyImpl, address sellImpl);
    event LaneSet(uint8 indexed lane, bool on);
    event MaxLsDepositSet(uint256 maxLsDeposit);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error BadConfig();
    error Unauthorized();
    error NotKeeper();
    error VenueOff();
    error BadVenue();
    error NoRoute();
    error RouteExists();
    error WrongCode();
    error DeployFailed();
    error RouteCheck(uint8 code);
    error OnlyMailbox();
    error WrongOrigin();
    error BadRescue();
    error NotYourOrder();
    error NotExpired();
    error NoRescue();
    error Vetoed();
    error TooEarly();
    error TooLate();
    error Stale();
    error NoLane();
    error LaneOff();
    error RescuePending();
    error GraceKeeperOnly(uint256 openAt);
    error NoticePending();
    error Nothing();

    constructor(Config memory c) {
        if (c.usdg.code.length == 0 || c.mailbox.code.length == 0 || c.lsDepository.code.length == 0) revert BadConfig();
        if (c.maxFeeBps > FEE_BPS_BOUND || (c.maxFeeBps != 0 && c.feeRecipient == address(0))) revert BadConfig();
        if (c.maxKeeperFee > KEEPER_FEE_BOUND || c.collateralCodeHash == bytes32(0) || c.surplusMin == 0) revert BadConfig();
        if (c.rescueDelay < MIN_RESCUE_DELAY || c.rescueDelay > MAX_RESCUE_DELAY) revert BadConfig();
        if (c.gasToStarknet == 0 || c.gasToStarknet > 10_000_000) revert BadConfig();
        if (c.owner == address(0) || c.guardian == address(0) || c.owner == c.guardian) revert BadConfig();
        if (c.exitGrace < MIN_EXIT_GRACE || c.exitGrace > MAX_EXIT_GRACE) revert BadConfig();
        if (c.rescueDelayEvm < c.rescueDelay || c.rescueDelayEvm > MAX_RESCUE_DELAY_EVM) revert BadConfig();
        if (c.maxLsDeposit == 0 || c.maxLsDeposit > LS_DEPOSIT_BOUND) revert BadConfig();
        USDG = c.usdg;
        MAILBOX = c.mailbox;
        FEE_RECIPIENT = c.feeRecipient;
        MAX_FEE_BPS = c.maxFeeBps;
        MAX_KEEPER_FEE = c.maxKeeperFee;
        LS_DEPOSITORY = c.lsDepository;
        COLLATERAL_CODE_HASH = c.collateralCodeHash;
        RESCUE_DELAY = c.rescueDelay;
        RESCUE_DELAY_EVM = c.rescueDelayEvm;
        if (c.feeBps > c.maxFeeBps) revert BadConfig();
        feeBps = c.feeBps;
        emit FeeSet(c.feeBps);
        EXIT_GRACE = c.exitGrace;
        GAS_TO_STARKNET = c.gasToStarknet;
        SURPLUS_MIN = c.surplusMin;
        maxLsDeposit = c.maxLsDeposit;
        owner = c.owner;
        guardian = c.guardian;
        ISM = new SStockGuardIsm(c.mailbox, c.owner, c.guardian, c.pauser, c.maxPause, c.loosenDelay);
        BoxConfig memory bc = BoxConfig(c.usdg, c.feeRecipient, c.maxFeeBps, c.maxKeeperFee, c.lsDepository, c.surplusMin);
        BUY_IMPL = address(new RhBuyBox(bc));
        SELL_IMPL = address(new RhSellBox(bc));
        HOME_IMPL = address(new RhHomeBox(bc));
        emit OwnershipTransferred(address(0), c.owner);
        emit GuardianSet(c.guardian);
        emit MaxLsDepositSet(c.maxLsDeposit);
    }

    // ───────────────────────────── views ─────────────────────────────

    function buyHash(BuyOrder calldata o) public pure returns (bytes32) {
        return keccak256(abi.encode(o));
    }

    function sellHash(SellOrder calldata o) public pure returns (bytes32) {
        return keccak256(abi.encode(o));
    }

    function homeSalt(bytes32 snUser) public pure returns (bytes32) {
        return keccak256(abi.encodePacked("home", snUser));
    }

    function buyBoxOf(BuyOrder calldata o) external view returns (address) {
        return Clones.predictDeterministicAddress(buyImplOf(o.lane), buyHash(o));
    }

    function sellBoxOf(SellOrder calldata o) external view returns (address) {
        return Clones.predictDeterministicAddress(sellImplOf(o.lane), sellHash(o));
    }

    /// @notice The buy box implementation of `lane` (reverts for a lane that was never added).
    function buyImplOf(uint8 lane) public view returns (address impl) {
        if (lane == LANE_STANDARD) return BUY_IMPL;
        impl = lanes[lane].buyImpl;
        if (impl == address(0)) revert NoLane();
    }

    function sellImplOf(uint8 lane) public view returns (address impl) {
        if (lane == LANE_STANDARD) return SELL_IMPL;
        impl = lanes[lane].sellImpl;
        if (impl == address(0)) revert NoLane();
    }

    /// @notice Whether keepers may fill orders of `lane` now.
    function laneOn(uint8 lane) public view returns (bool) {
        return lane == LANE_STANDARD ? !lane0Off : lanes[lane].on;
    }

    function laneOf(uint8 id) external view returns (Lane memory) {
        if (id == LANE_STANDARD) return Lane(BUY_IMPL, SELL_IMPL, !lane0Off);
        return lanes[id];
    }

    function homeBoxOf(bytes32 snUser) external view returns (address) {
        return Clones.predictDeterministicAddress(HOME_IMPL, homeSalt(snUser));
    }

    function venue(uint8 id) external view returns (Venue memory) {
        return venues[id];
    }

    /// @notice Every keeper that is switched on.
    function keepers() external view returns (address[] memory) {
        return keeperList;
    }

    /// @notice Hyperlane recipient ISM for rescue messages.
    function interchainSecurityModule() external view returns (address) {
        return address(ISM);
    }

    /// @notice Hyperlane's creation code + constructor args: HypERC20Collateral(token, 1, 1, MAILBOX).
    function collateralInitCode(bytes calldata code, address token) public view returns (bytes memory) {
        return abi.encodePacked(code, abi.encode(token, uint256(1), uint256(1), MAILBOX));
    }

    /// @notice Where `token`'s collateral router is (or will be): CREATE2 from this contract, salt = the token.
    function routerAddress(bytes calldata code, address token) public view returns (address) {
        if (keccak256(code) != COLLATERAL_CODE_HASH) revert WrongCode();
        bytes32 h = keccak256(collateralInitCode(code, token));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _routeSalt(token), h)))));
    }

    /// @notice Collateral that backs S- supply: the router's token balance minus Hyperlane LP assets (v12 collateral
    ///         routers are also ERC-4626 LP vaults; LP deposits are not backing). The watchdog compares it with the
    ///         S- total_supply on Starknet (I7).
    function backing(address token) external view returns (uint256) {
        address r = routeOf[token];
        if (r == address(0)) return 0;
        uint256 bal = IERC20(token).balanceOf(r);
        uint256 lp = IHypCollateral(r).totalAssets();
        return bal > lp ? bal - lp : 0;
    }

    // ───────────────────────────── keeper ─────────────────────────────

    /// @param amountIn USDG to swap (the route is built for it); see RhBuyBox.buy.
    function openAndBuy(BuyOrder calldata o, uint8 venueId, uint256 amountIn, bytes calldata route)
        external
        payable
        nonReentrant
        returns (address box, bytes32 messageId)
    {
        if (!keeper[msg.sender]) revert NotKeeper();
        if (!laneOn(o.lane)) revert LaneOff();
        Venue memory v = venues[venueId];
        if (!v.enabled) revert VenueOff();
        address r = routeOf[o.stock];
        if (r == address(0)) revert NoRoute();
        bytes32 h = buyHash(o);
        box = _open(buyImplOf(o.lane), h, h, KIND_BUY);
        _noRescue(box);
        (messageId,) = RhBuyBox(payable(box)).buy{value: msg.value}(o, v, route, msg.sender, r, amountIn);
    }

    function openAndSell(SellOrder calldata o, uint8 venueId, bytes calldata route)
        external
        payable
        nonReentrant
        returns (address box, bytes32 surplusMessageId)
    {
        if (!keeper[msg.sender]) revert NotKeeper();
        if (!laneOn(o.lane)) revert LaneOff();
        Venue memory v;
        if (o.token != USDG) {
            v = venues[venueId];
            if (!v.enabled) revert VenueOff();
        }
        if (routeOf[o.token] == address(0)) revert NoRoute();
        bytes32 h = sellHash(o);
        box = _open(sellImplOf(o.lane), h, h, KIND_SELL);
        _noRescue(box);
        (,, surplusMessageId) = RhSellBox(payable(box)).sell{value: msg.value}(o, v, route, msg.sender, routeOf[USDG]);
    }

    /// @notice Keeper, for any sell order (before or after its deadline, lane on or off): the release of exactly
    ///         `o.amount` to the order's sell box may use the router's sale reserve (SStockGuardIsm), whenever it lands.
    ///         It only picks which part of the router's hourly capacity that release draws on; nothing moves here. After
    ///         the deadline a released box can only go back to its user (`returnSell`), so a late announcement is how a
    ///         burned sale above the public part gets home (audit round 2 H-1).
    function expectRelease(SellOrder calldata o) external {
        if (!keeper[msg.sender]) revert NotKeeper();
        ISM.expect(_route(o.token), Clones.predictDeterministicAddress(sellImplOf(o.lane), sellHash(o)), o.amount);
    }

    // ───────────────────────────── anyone ─────────────────────────────
    // Keeper-only until EXIT_GRACE after the order can no longer fill (`_grace`), then anyone. Whatever happens to the
    // keeper, the latest time a stranger can send a box home is known in advance; a rescue (below) is open all along.

    /// @notice After the deadline, an unbought buy box's USDG goes home as S-USDG (minus at most the keeper fee).
    function refundBuy(BuyOrder calldata o) external payable nonReentrant returns (bytes32) {
        _grace(o.deadline);
        address r = _route(USDG);
        bytes32 h = buyHash(o);
        address box = _open(buyImplOf(o.lane), h, h, KIND_BUY);
        _noRescue(box);
        return RhBuyBox(payable(box)).refund{value: msg.value}(o, msg.sender, r);
    }

    /// @notice After the deadline (or the Layerswap expiry), an unsold sell box's token goes back as S-.
    function returnSell(SellOrder calldata o) external payable nonReentrant returns (bytes32) {
        _grace(o.deadline < o.lsExpiry ? o.deadline : o.lsExpiry);
        address r = _route(o.token);
        bytes32 h = sellHash(o);
        address box = _open(sellImplOf(o.lane), h, h, KIND_SELL);
        _noRescue(box);
        return RhSellBox(payable(box)).giveBack{value: msg.value}(o, msg.sender, r);
    }

    function sweepBuy(BuyOrder calldata o, address token) external payable nonReentrant returns (bytes32) {
        _grace(o.deadline);
        address r = _route(token);
        bytes32 h = buyHash(o);
        address box = _open(buyImplOf(o.lane), h, h, KIND_BUY);
        _noRescue(box);
        return RhBuyBox(payable(box)).sweep{value: msg.value}(o, token, r, msg.sender);
    }

    function sweepSell(SellOrder calldata o, address token) external payable nonReentrant returns (bytes32) {
        _grace(o.deadline < o.lsExpiry ? o.deadline : o.lsExpiry);
        address r = _route(token);
        bytes32 h = sellHash(o);
        address box = _open(sellImplOf(o.lane), h, h, KIND_SELL);
        _noRescue(box);
        return RhSellBox(payable(box)).sweep{value: msg.value}(o, token, r, msg.sender);
    }

    /// @notice Anyone: put on record that a home box holds `token` now. A home box has no deadline, so this notice is
    ///         its clock: EXIT_GRACE later anyone may `flushHome` the amount it covered. One notice per box and token at
    ///         a time (nobody can restart the clock); a flush clears it. A USDG notice needs at least SURPLUS_MIN in the
    ///         box: a dust notice placed before a Layerswap refund would otherwise make the refund wait two graces
    ///         (audit round 2 L-1).
    function noteHome(bytes32 snUser, address token) external {
        if (!Felt.ok(snUser)) revert BadRescue();
        _route(token);
        address box = Clones.predictDeterministicAddress(HOME_IMPL, homeSalt(snUser));
        if (homeNotice[box][token].since != 0) revert NoticePending();
        uint256 bal = IERC20(token).balanceOf(box);
        if (bal == 0 || (token == USDG && bal < SURPLUS_MIN)) revert Nothing();
        _note(box, snUser, token, bal);
    }

    /// @notice Layerswap refunds of a sell land in the user's home box. A keeper sends the whole balance home at any
    ///         time. Anyone else: only what a `noteHome` notice has covered for EXIT_GRACE; what arrived later is put
    ///         on notice by the same call and can follow EXIT_GRACE after it.
    function flushHome(bytes32 snUser, address token) external payable nonReentrant returns (bytes32 id) {
        if (!Felt.ok(snUser)) revert BadRescue();
        address r = _route(token);
        address box = _open(HOME_IMPL, homeSalt(snUser), snUser, KIND_HOME);
        _noRescue(box);
        uint256 max = type(uint256).max;
        if (!keeper[msg.sender]) {
            HomeNotice memory n = homeNotice[box][token];
            if (n.since == 0 || block.timestamp <= uint256(n.since) + EXIT_GRACE) revert GraceKeeperOnly(uint256(n.since) + EXIT_GRACE);
            max = n.amount;
        }
        delete homeNotice[box][token];
        id = RhHomeBox(payable(box)).flush{value: msg.value}(token, r, msg.sender, max);
        uint256 left = IERC20(token).balanceOf(box);
        if (left != 0) _note(box, snUser, token, left);
    }

    // ───────────────────────────── rescue (design §5.7) ─────────────────────────────

    /// @notice Hyperlane recipient: a rescue request dispatched by the order's own Starknet account.
    ///         body = abi.encode(uint8 kind, bytes order, uint8 action, address payTo, bytes32 lsId, address lsReceiver,
    ///         uint256 lsAmount, uint64 lsExpiry, uint64 seq); kind 1 buy (order = abi.encode(BuyOrder)), 2 sell
    ///         (abi.encode(SellOrder)), 3 home (abi.encode(bytes32 snUser)). `seq` must exceed every earlier request's
    ///         for the box (the browser uses max(rescueSeq(box) + 1, unix ms)). LAYERSWAP: `lsExpiry` is the user's
    ///         swap expiry and must still be open when the request becomes executable. It becomes executable
    ///         RESCUE_DELAY after it lands (LAYERSWAP; one deposit, capped by maxLsDeposit) or RESCUE_DELAY_EVM after
    ///         (PAY_TO_EVM; no cap applies, so the guardian and the watchdog get longer). A request is accepted at any
    ///         time (even before the order's deadline) and, while pending, stops keeper fills and every permissionless
    ///         exit for that box, so nobody can push the value into a Robinhood -> Starknet lane the user is avoiding
    ///         (review B-F1). It executes only after the order expired and RESCUE_DELAY passed. A stale one reverts.
    function handle(uint32 origin, bytes32 sender, bytes calldata body) external nonReentrant {
        if (msg.sender != MAILBOX) revert OnlyMailbox();
        if (origin != SN) revert WrongOrigin();
        (
            uint8 kind,
            bytes memory order,
            uint8 action,
            address payTo,
            bytes32 lsId,
            address lsReceiver,
            uint256 lsAmount,
            uint64 lsExpiry,
            uint64 seq
        ) = abi.decode(body, (uint8, bytes, uint8, address, bytes32, address, uint256, uint64, uint64));
        (address box, bytes32 user,,,,) = _rescueTarget(kind, order, false);
        if (user != sender) revert NotYourOrder();
        if (seq <= rescueSeq[box]) revert Stale();
        uint64 nb = uint64(block.timestamp) + (action == ACTION_PAY_TO_EVM ? RESCUE_DELAY_EVM : RESCUE_DELAY);
        if (action == ACTION_PAY_TO_EVM) {
            if (payTo == address(0)) revert BadRescue();
        } else if (action == ACTION_LAYERSWAP) {
            if (lsReceiver == address(0) || lsAmount == 0 || lsExpiry < nb) revert BadRescue();
        } else {
            revert BadRescue();
        }
        seqBeforeRescue[box] = rescueSeq[box];
        rescueSeq[box] = seq;
        rescueOf[box] = Rescue(kind, action, payTo, lsId, lsReceiver, lsAmount, lsExpiry, nb, false);
        emit RescueRequested(box, user, kind, action, payTo, lsId, lsReceiver, lsAmount, lsExpiry, seq, nb);
    }

    /// @notice Anyone, after RESCUE_DELAY and unless vetoed: moves the box's balances exactly as the user asked.
    ///         PAY_TO_EVM sends USDG and the order's token, plus any `extra` tokens the caller lists, to the user's
    ///         `payTo`; it can run again (same payTo) until RESCUE_WINDOW after notBefore. LAYERSWAP deposits once,
    ///         and only while the user's swap is unexpired.
    function executeRescue(uint8 kind, bytes calldata order, address[] calldata extra) external nonReentrant {
        (address box,, bytes32 salt, bytes32 k, address impl, address tokenA) = _rescueTarget(kind, order, true);
        Rescue memory r = rescueOf[box];
        if (r.notBefore == 0 || r.kind != kind) revert NoRescue();
        if (r.vetoed) revert Vetoed();
        if (block.timestamp < r.notBefore) revert TooEarly();
        if (r.action == ACTION_PAY_TO_EVM) {
            if (block.timestamp > r.notBefore + RESCUE_WINDOW) revert TooLate();
        } else {
            if (block.timestamp > r.lsExpiry) revert TooLate();
            delete rescueOf[box];
        }
        _open(impl, salt, k, kind);
        if (r.action == ACTION_PAY_TO_EVM) {
            address[] memory ts = new address[](2 + extra.length);
            ts[0] = USDG;
            ts[1] = tokenA == USDG ? address(0) : tokenA;
            for (uint256 i; i < extra.length; ++i) {
                ts[2 + i] = extra[i];
            }
            RhBoxBase(payable(box)).rescueTo(ts, r.payTo);
            // a notice must not outlive the balance it covered (it would let a later arrival skip EXIT_GRACE)
            if (kind == KIND_HOME) {
                for (uint256 i; i < ts.length; ++i) {
                    delete homeNotice[box][ts[i]];
                }
            }
        } else {
            RhBoxBase(payable(box)).rescueLayerswap(r.lsId, r.lsReceiver, r.lsAmount);
            if (kind == KIND_HOME) delete homeNotice[box][USDG];
        }
        emit RescueExecuted(box, kind, r.action, r.payTo);
    }

    /// @notice Guardian or the guard's pauser (the watchdog's hot key; audit L-1), before `notBefore`: blocks a request
    ///         the watchdog could not match to a real Starknet dispatch from the user. Only delays: the box's seq goes
    ///         back to its value before that request, the user can send a new one, and fills, refund/return/flush/sweep
    ///         reopen. A leaked pauser key can therefore only slow rescues down until the guardian revokes it
    ///         (SStockGuardIsm.setPauser(0)).
    function vetoRescue(address box) external {
        if (msg.sender != guardian && msg.sender != ISM.pauser()) revert Unauthorized();
        Rescue storage r = rescueOf[box];
        if (r.notBefore == 0) revert NoRescue();
        if (block.timestamp >= r.notBefore) revert TooLate();
        r.vetoed = true;
        rescueSeq[box] = seqBeforeRescue[box]; // the user's next request is never locked out by a forged huge seq
        emit RescueVetoed(box);
    }

    // ───────────────────────────── admin ─────────────────────────────

    /// @notice The ONLY way a route enters `routeOf`: pinned Hyperlane collateral bytecode, our ISM, the S- token on
    ///         Starknet enrolled, then ownership renounced, then its rate-limit bucket registered. Add-only.
    function deployRoute(
        address token,
        bytes32 snToken,
        bytes calldata collateralCode,
        address hook,
        uint128 capacity,
        uint64 window
    ) external nonReentrant returns (address router) {
        if (msg.sender != owner) revert Unauthorized();
        if (keccak256(collateralCode) != COLLATERAL_CODE_HASH) revert WrongCode();
        if (routeOf[token] != address(0)) revert RouteExists();
        if (token.code.length == 0 || _reserved(token) || isVenueTarget[token]) revert BadConfig();
        if (!Felt.ok(snToken) || (hook != address(0) && hook.code.length == 0)) revert BadConfig();

        bytes memory init = collateralInitCode(collateralCode, token);
        bytes32 salt = _routeSalt(token);
        assembly ("memory-safe") {
            router := create2(0, add(init, 0x20), mload(init), salt)
        }
        if (router == address(0)) revert DeployFailed();

        IHypCollateral c = IHypCollateral(router);
        c.initialize(hook, address(ISM), address(this));
        c.enrollRemoteRouter(SN, snToken); // enroll first: v12 refuses destination gas for an unknown domain
        c.setDestinationGas(SN, GAS_TO_STARKNET);
        c.renounceOwnership();

        if (c.owner() != address(0)) revert RouteCheck(1);
        if (c.interchainSecurityModule() != address(ISM)) revert RouteCheck(2);
        if (c.hook() != hook) revert RouteCheck(3);
        if (c.routers(SN) != snToken) revert RouteCheck(4);
        if (c.destinationGas(SN) != GAS_TO_STARKNET) revert RouteCheck(5);
        if (c.wrappedToken() != token) revert RouteCheck(6);
        if (c.feeRecipient() != address(0)) revert RouteCheck(7);
        if (c.mailbox() != MAILBOX) revert RouteCheck(8);

        ISM.registerRouter(router, capacity, window);
        routeOf[token] = router;
        isRouter[router] = true;
        ++routeCount;
        emit RouteDeployed(token, router, snToken, hook, capacity, window);
    }

    /// @notice Owner switches a keeper on or off; the guardian can only switch one off. Neither the guardian nor the
    ///         owner can ever be a keeper (D4, audit L-3: the keys that veto, disable and configure are not the hot key
    ///         that fills). The guard refuses a keeper as its pauser (round 2 L-5); the reverse order (making the
    ///         current pauser a keeper) is refused by the deploy kit's `wire` and `check`, not here (runtime size).
    function setKeeper(address k, bool on) external {
        if (msg.sender != owner && !(msg.sender == guardian && !on)) revert Unauthorized();
        if (on && (k == address(0) || k == guardian || k == owner)) revert BadConfig();
        if (keeper[k] != on) {
            keeper[k] = on;
            if (on) {
                keeperList.push(k);
            } else {
                uint256 n = keeperList.length;
                for (uint256 i; i < n; ++i) {
                    if (keeperList[i] == k) {
                        keeperList[i] = keeperList[n - 1];
                        keeperList.pop();
                        break;
                    }
                }
            }
        }
        emit KeeperSet(k, on);
    }

    /// @notice A new venue id (ids are add-only). Kyber only: every swap's calldata is decoded and checked (KyberCheck);
    ///         a balance-delta-only venue can never be added (audit round 2 L-3). Its targets can never be a token,
    ///         router or core contract here.
    function addVenue(uint8 id, Venue calldata v) external {
        if (msg.sender != owner) revert Unauthorized();
        if (venues[id].router != address(0)) revert BadVenue();
        if (v.kind != VENUE_KYBER) revert BadVenue();
        if (v.router.code.length == 0 || v.approveTarget.code.length == 0) revert BadVenue();
        if (_reserved(v.router) || _reserved(v.approveTarget) || v.router == USDG || v.approveTarget == USDG) revert BadVenue();
        if (routeOf[v.router] != address(0) || routeOf[v.approveTarget] != address(0)) revert BadVenue();
        if (isRouter[v.router] || isRouter[v.approveTarget]) revert BadVenue();
        venues[id] = Venue(v.router, v.approveTarget, v.kind, true);
        isVenueTarget[v.router] = true;
        isVenueTarget[v.approveTarget] = true;
        emit VenueAdded(id, v.router, v.approveTarget, v.kind);
    }

    function disableVenue(uint8 id) external {
        if (msg.sender != owner && msg.sender != guardian) revert Unauthorized();
        if (venues[id].router == address(0)) revert BadVenue();
        venues[id].enabled = false;
        emit VenueDisabled(id);
    }

    /// @notice Owner: a new box lane (add-only; its code never changes). The factory deploys the implementations itself
    ///         from `buyCode` / `sellCode` (creation code taking one `BoxConfig` constructor argument), so they are bound
    ///         to this factory and to its immutable USDG, fee recipient, fee caps and Layerswap depository. Empty code
    ///         reuses lane 0's implementation for that side. A new lane starts switched off.
    function addLane(uint8 lane, bytes calldata buyCode, bytes calldata sellCode)
        external
        nonReentrant
        returns (address buyImpl, address sellImpl)
    {
        if (msg.sender != owner) revert Unauthorized();
        if (lane == LANE_STANDARD || lanes[lane].buyImpl != address(0)) revert BadConfig();
        if (buyCode.length == 0 && sellCode.length == 0) revert BadConfig();
        buyImpl = buyCode.length == 0 ? BUY_IMPL : _deployImpl(buyCode, keccak256(abi.encode(lane, KIND_BUY)));
        sellImpl = sellCode.length == 0 ? SELL_IMPL : _deployImpl(sellCode, keccak256(abi.encode(lane, KIND_SELL)));
        lanes[lane] = Lane(buyImpl, sellImpl, false);
        emit LaneAdded(lane, buyImpl, sellImpl);
    }

    /// @notice Owner switches a lane's keeper fills on or off; the guardian can only switch one off.
    function setLane(uint8 lane, bool on) external {
        if (msg.sender != owner && !(msg.sender == guardian && !on)) revert Unauthorized();
        if (lane == LANE_STANDARD) {
            lane0Off = !on;
        } else {
            if (lanes[lane].buyImpl == address(0)) revert NoLane();
            lanes[lane].on = on;
        }
        emit LaneSet(lane, on);
    }

    /// @notice Owner sets the per-deposit Layerswap cap (within LS_DEPOSIT_BOUND); the guardian may only lower it.
    function setMaxLsDeposit(uint256 v) external {
        if (msg.sender != owner && !(msg.sender == guardian && v <= maxLsDeposit)) revert Unauthorized();
        if (v == 0 || v > LS_DEPOSIT_BOUND) revert BadConfig();
        maxLsDeposit = v;
        emit MaxLsDepositSet(v);
    }

    /// Owner, at once, 0 to MAX_FEE_BPS. No order pays more than the feeBps in its own signed hash.
    function setFeeBps(uint16 bps) external {
        if (msg.sender != owner) revert Unauthorized();
        if (bps > MAX_FEE_BPS) revert BadConfig();
        feeBps = bps;
        emit FeeSet(bps);
    }

    function setGuardian(address g) external {
        if (msg.sender != owner) revert Unauthorized();
        if (g == address(0) || keeper[g] || g == owner) revert BadConfig(); // audit L-3
        guardian = g;
        emit GuardianSet(g);
    }

    function transferOwnership(address to) external {
        if (msg.sender != owner) revert Unauthorized();
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert Unauthorized();
        if (msg.sender == guardian || keeper[msg.sender]) revert BadConfig(); // audit L-3: owner != guardian != keeper
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev Keeper-only until EXIT_GRACE after `end` (the last second the order could fill); then anyone.
    function _grace(uint256 end) private view {
        if (!keeper[msg.sender] && block.timestamp <= end + EXIT_GRACE) revert GraceKeeperOnly(end + EXIT_GRACE);
    }

    function _note(address box, bytes32 snUser, address token, uint256 amount) private {
        homeNotice[box][token] = HomeNotice(uint64(block.timestamp), uint192(amount));
        emit HomeNoticed(box, snUser, token, amount, uint64(block.timestamp) + EXIT_GRACE);
    }

    function _routeSalt(address token) private pure returns (bytes32) {
        return bytes32(uint256(uint160(token)));
    }

    function _route(address token) private view returns (address r) {
        r = routeOf[token];
        if (r == address(0)) revert NoRoute();
    }

    /// @dev Addresses that may be neither a venue target nor a routed token.
    function _reserved(address a) private view returns (bool) {
        return a == address(0) || a == MAILBOX || a == address(this) || a == address(ISM)
            || a == BUY_IMPL || a == SELL_IMPL || a == HOME_IMPL || a == LS_DEPOSITORY || isRouter[a] || isLaneImpl[a];
    }

    function _deployImpl(bytes calldata code, bytes32 salt) private returns (address impl) {
        bytes memory init = abi.encodePacked(
            code, abi.encode(BoxConfig(USDG, FEE_RECIPIENT, MAX_FEE_BPS, MAX_KEEPER_FEE, LS_DEPOSITORY, SURPLUS_MIN))
        );
        assembly ("memory-safe") {
            impl := create2(0, add(init, 0x20), mload(init), salt)
        }
        if (impl == address(0) || RhBoxBase(payable(impl)).FACTORY() != address(this)) revert DeployFailed();
        isLaneImpl[impl] = true;
    }

    function _open(address impl, bytes32 salt, bytes32 k, uint8 kind) private returns (address box) {
        box = Clones.predictDeterministicAddress(impl, salt);
        if (box.code.length == 0) {
            Clones.cloneDeterministic(impl, salt);
            RhBoxBase(payable(box)).init(k);
            emit BoxOpened(k, box, kind);
        }
    }

    /// @dev The box a rescue `order` names, its Starknet user, and how to open it. `requireExpired`: the order's
    ///      deadline (sell: or Layerswap expiry) must have passed.
    /// @notice True while a user's rescue request for `box` is live (accepted, not vetoed, not past its window or its
    ///         Layerswap expiry). Keeper fills and permissionless exits for the box revert with RescuePending meanwhile.
    function rescuePending(address box) public view returns (bool) {
        Rescue storage r = rescueOf[box];
        if (r.notBefore == 0 || r.vetoed) return false;
        return r.action == ACTION_PAY_TO_EVM ? block.timestamp <= r.notBefore + RESCUE_WINDOW : block.timestamp <= r.lsExpiry;
    }

    function _noRescue(address box) private view {
        if (rescuePending(box)) revert RescuePending();
    }

    function _rescueTarget(uint8 kind, bytes memory order, bool requireExpired)
        private
        view
        returns (address box, bytes32 user, bytes32 salt, bytes32 k, address impl, address tokenA)
    {
        if (kind == KIND_BUY) {
            BuyOrder memory o = abi.decode(order, (BuyOrder));
            if (requireExpired && block.timestamp <= o.deadline) revert NotExpired();
            (user, tokenA, impl) = (o.snUser, o.stock, buyImplOf(o.lane));
            salt = keccak256(abi.encode(o));
            k = salt;
        } else if (kind == KIND_SELL) {
            SellOrder memory o = abi.decode(order, (SellOrder));
            if (requireExpired && block.timestamp <= o.deadline && block.timestamp <= o.lsExpiry) revert NotExpired();
            (user, tokenA, impl) = (o.snUser, o.token, sellImplOf(o.lane));
            salt = keccak256(abi.encode(o));
            k = salt;
        } else if (kind == KIND_HOME) {
            user = abi.decode(order, (bytes32));
            impl = HOME_IMPL;
            salt = homeSalt(user);
            k = user;
        } else {
            revert BadRescue();
        }
        if (!Felt.ok(user)) revert BadRescue();
        box = Clones.predictDeterministicAddress(impl, salt);
    }
}
