// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SN_DOMAIN, VENUE_KYBER, Venue, Felt, IHypCollateral} from "./lib/Types.sol";
import {KyberCheck} from "./lib/KyberCheck.sol";

/// What the desk reads from the deployed RhStockRoute (it never writes to it and holds no role in it).
interface IRhRouteView {
    function USDG() external view returns (address);
    function MAILBOX() external view returns (address);
    function routeOf(address token) external view returns (address);
    function venue(uint8 id) external view returns (Venue memory);
}

/// @title RhSolverDesk: the solver's helper on Robinhood Chain for the STARKPad stocks fast lane (design S, spec §4)
/// @notice No owner, no admin, no upgrade, no standing approval. Every function moves only the CALLER's funds and gives
///         everything back to the caller, to the Starknet account the caller names (as a lock in route B's collateral
///         router) or to that collateral router (`repair`). A stranger can only spend the stranger's own money here.
///
///         `buyAndLock` is one transaction: pull the solver's USDG, swap it for the stock on the route's Kyber venue,
///         round the amount DOWN so that its lowest 40 bits equal the Starknet order id's lowest 40 bits (the order tag
///         the Starknet escrow checks in `fill_buy`), lock exactly that in the route's collateral router for the
///         solver's Starknet account, return the dust. One event ties the order id to the purchase, the tagged lock
///         and the Hyperlane message id.
///
///         BALANCE NEUTRAL: after every call the desk's stock, USDG and ETH balances equal what they were before it
///         (forced ETH and donated tokens are never paid out to the next caller). So whatever the desk holds between
///         calls was sent by a stranger, and `sweep` (anyone, to the immutable SWEEP_TO) cannot touch a caller's funds.
///
///         VENUE: the swap goes to the venue RhStockRoute lists under VENUE_ID, which must be a Kyber venue and
///         enabled there; the calldata is decoded by the same KyberCheck the route's boxes use and the same balance
///         deltas decide (never more than `amountIn` spent, output measured, exact approval reset). Venue ids are
///         add-only in the route and can only be disabled, so the target never changes; a venue the route's guardian
///         disabled is refused here too.
contract RhSolverDesk is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint32 public constant SN = SN_DOMAIN;
    /// Width of the order tag carried in a locked amount (StockEscrow.TAG_BITS).
    uint256 public constant TAG_BITS = 40;
    uint256 public constant TAG_MASK = (1 << TAG_BITS) - 1;

    IRhRouteView public immutable ROUTE;
    address public immutable USDG;
    address public immutable MAILBOX;
    /// Receives only what strangers sent to the desk (`sweep`).
    address public immutable SWEEP_TO;
    /// The route's Kyber venue this desk swaps on.
    uint8 public immutable VENUE_ID;

    /// keccak256(abi.encode(caller, orderId)) => a buy was made. A convenience against two instances sharing one key;
    /// nothing depends on it for user safety (spec §4).
    mapping(bytes32 => bool) public done;

    event Bought(
        bytes32 indexed orderId,
        address indexed solver,
        address indexed stock,
        uint256 usdgIn,
        uint256 got,
        uint256 locked,
        bytes32 messageId,
        bytes32 snRecipient
    );
    event Sold(bytes32 indexed orderId, address indexed solver, address indexed stock, uint256 amount, uint256 got);
    event Donated(address indexed solver, address indexed stock, uint256 usdgIn, uint256 donated, address router);
    event Swept(address indexed token, uint256 amount, address caller);

    error BadConfig();
    error BadRecipient();
    error BadToken();
    error NoRoute();
    error VenueOff();
    error BadVenue();
    error AlreadyBought();
    error ZeroAmount();
    error PullMismatch(uint256 pulled, uint256 expected);
    error SwapFailed();
    error Overspent(uint256 spent, uint256 allowed);
    error BelowTag(uint256 got, uint256 tag);
    error Slippage(uint256 got, uint256 floor);
    error Nothing();
    error EthSendFailed();

    constructor(address route, uint8 venueId, address sweepTo) {
        if (route.code.length == 0 || sweepTo == address(0)) revert BadConfig();
        ROUTE = IRhRouteView(route);
        USDG = IRhRouteView(route).USDG();
        MAILBOX = IRhRouteView(route).MAILBOX();
        if (USDG.code.length == 0 || MAILBOX.code.length == 0) revert BadConfig();
        Venue memory v = IRhRouteView(route).venue(venueId);
        if (v.kind != VENUE_KYBER || v.router.code.length == 0 || v.approveTarget == address(0)) revert BadVenue();
        VENUE_ID = venueId;
        SWEEP_TO = sweepTo;
    }

    /// @dev Hyperlane's gas paymaster refunds an overpaid fee to the caller of `transferRemote` (this contract); the
    ///      refund is passed on inside the same call as part of the ETH delta.
    receive() external payable {}

    // ───────────────────────────── views ─────────────────────────────

    function doneFor(address solver, bytes32 orderId) external view returns (bool) {
        return done[keccak256(abi.encode(solver, orderId))];
    }

    function tagOf(bytes32 orderId) public pure returns (uint256) {
        return uint256(orderId) & TAG_MASK;
    }

    /// @notice The largest amount not above `got` whose lowest 40 bits equal the order's tag (0 if `got` < tag).
    function lockable(bytes32 orderId, uint256 got) public pure returns (uint256) {
        uint256 tag = tagOf(orderId);
        if (got < tag) return 0;
        return got - ((got - tag) & TAG_MASK);
    }

    // ───────────────────────────── solver ─────────────────────────────

    /// @notice Buy `stock` with `usdgIn` of the caller's USDG and lock the tagged amount for `snRecipient` on Starknet.
    /// @param orderId the Starknet order id (a felt, as bytes32)
    /// @param minStock floor on the LOCKED amount (after the tag rounding)
    /// @param route Kyber `swap` calldata for exactly (USDG -> stock, usdgIn, receiver = this desk)
    /// @param snRecipient the solver's Starknet account (the only account the escrow accepts as the mint recipient)
    /// @dev msg.value pays the Hyperlane fee of the lock; whatever is not spent comes back to the caller.
    function buyAndLock(
        bytes32 orderId,
        address stock,
        uint256 usdgIn,
        uint256 minStock,
        bytes calldata route,
        bytes32 snRecipient
    ) external payable nonReentrant returns (bytes32 messageId, uint256 locked) {
        if (!Felt.ok(snRecipient)) revert BadRecipient();
        address router = _router(stock);
        bytes32 k = keccak256(abi.encode(msg.sender, orderId));
        if (done[k]) revert AlreadyBought();
        done[k] = true;

        uint256 e0 = address(this).balance - msg.value;
        uint256 s0 = IERC20(stock).balanceOf(address(this));
        uint256 u0 = IERC20(USDG).balanceOf(address(this));

        _pull(USDG, usdgIn, u0);
        uint256 got = _swap(USDG, stock, usdgIn, route);
        uint256 tag = uint256(orderId) & TAG_MASK;
        if (got < tag) revert BelowTag(got, tag);
        locked = got - ((got - tag) & TAG_MASK);
        if (locked == 0) revert ZeroAmount();
        if (locked < minStock) revert Slippage(locked, minStock);

        IERC20(stock).forceApprove(router, locked);
        messageId = IHypCollateral(router).transferRemote{value: msg.value}(SN, snRecipient, locked);
        IERC20(stock).forceApprove(router, 0);

        _settle(stock, s0);
        _settle(USDG, u0);
        _settleEth(e0);
        emit Bought(orderId, msg.sender, stock, usdgIn, got, locked, messageId, snRecipient);
    }

    /// @notice Sell `amount` of the caller's `stock` for USDG, all of it paid to the caller. No replay guard: a sale
    ///         that had to be split, or the unwind of a stranded buy, calls it again for the same order id.
    function sell(bytes32 orderId, address stock, uint256 amount, uint256 minUsdg, bytes calldata route)
        external
        nonReentrant
        returns (uint256 got)
    {
        _router(stock);
        uint256 s0 = IERC20(stock).balanceOf(address(this));
        uint256 u0 = IERC20(USDG).balanceOf(address(this));
        _pull(stock, amount, s0);
        got = _swap(stock, USDG, amount, route);
        if (got < minUsdg) revert Slippage(got, minUsdg);
        _settle(USDG, u0);
        _settle(stock, s0);
        emit Sold(orderId, msg.sender, stock, amount, got);
    }

    /// @notice Buy `stock` with the caller's USDG and DONATE it to the route's collateral router: a plain ERC-20
    ///         transfer, so collateral rises and nothing is minted, no message is sent and no release room changes.
    ///         The backing repair of spec §5.7. Anyone may call it; it only gives the caller's money to the collateral.
    function repair(address stock, uint256 usdgIn, uint256 minStock, bytes calldata route)
        external
        nonReentrant
        returns (uint256 donated)
    {
        address router = _router(stock);
        uint256 s0 = IERC20(stock).balanceOf(address(this));
        uint256 u0 = IERC20(USDG).balanceOf(address(this));
        _pull(USDG, usdgIn, u0);
        donated = _swap(USDG, stock, usdgIn, route);
        if (donated == 0) revert ZeroAmount();
        if (donated < minStock) revert Slippage(donated, minStock);
        IERC20(stock).safeTransfer(router, donated);
        _settle(stock, s0);
        _settle(USDG, u0);
        emit Donated(msg.sender, stock, usdgIn, donated, router);
    }

    // ───────────────────────────── anyone ─────────────────────────────

    /// @notice Everything of `token` (address(0) = ETH) the desk holds goes to SWEEP_TO. Because every other function
    ///         leaves the desk's balances where they were, this is only ever what a stranger sent here.
    function sweep(address token) external nonReentrant {
        uint256 bal;
        if (token == address(0)) {
            bal = address(this).balance;
            if (bal == 0) revert Nothing();
            (bool ok,) = SWEEP_TO.call{value: bal}("");
            if (!ok) revert EthSendFailed();
        } else {
            bal = IERC20(token).balanceOf(address(this));
            if (bal == 0) revert Nothing();
            IERC20(token).safeTransfer(SWEEP_TO, bal);
        }
        emit Swept(token, bal, msg.sender);
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev The route's collateral router of `stock`. USDG has a route too but is never a stock here.
    function _router(address stock) private view returns (address router) {
        if (stock == USDG) revert BadToken();
        router = ROUTE.routeOf(stock);
        if (router == address(0)) revert NoRoute();
    }

    /// @dev Exactly `amount` of `token` from the caller (a token that keeps part of a transfer is refused).
    function _pull(address token, uint256 amount, uint256 before) private {
        if (amount == 0) revert ZeroAmount();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 pulled = IERC20(token).balanceOf(address(this)) - before;
        if (pulled != amount) revert PullMismatch(pulled, amount);
    }

    /// @dev `amountIn` of `tokenIn` -> `tokenOut` on the route's Kyber venue, exactly as RhBoxBase._swap: calldata
    ///      checked by KyberCheck (receiver = this), exact approval, reset, never more than `amountIn` spent, and the
    ///      output is the balance delta. What KyberCheck leaves unchecked (flags, srcReceivers, callTarget, targetData)
    ///      is bounded only by the caller's floor.
    function _swap(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata route) private returns (uint256 got) {
        Venue memory v = ROUTE.venue(VENUE_ID);
        if (!v.enabled) revert VenueOff();
        if (v.kind != VENUE_KYBER) revert BadVenue();
        KyberCheck.check(route, tokenIn, tokenOut, address(this), amountIn);
        uint256 in0 = IERC20(tokenIn).balanceOf(address(this));
        uint256 out0 = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(v.approveTarget, amountIn);
        (bool ok,) = v.router.call(route);
        if (!ok) revert SwapFailed();
        IERC20(tokenIn).forceApprove(v.approveTarget, 0);
        uint256 in1 = IERC20(tokenIn).balanceOf(address(this));
        if (in1 + amountIn < in0) revert Overspent(in0 - in1, amountIn);
        got = IERC20(tokenOut).balanceOf(address(this)) - out0; // a venue that takes the output token reverts here
    }

    /// @dev Everything of `token` above `before` back to the caller; a balance below `before` reverts (underflow).
    function _settle(address token, uint256 before) private {
        uint256 extra = IERC20(token).balanceOf(address(this)) - before;
        if (extra != 0) IERC20(token).safeTransfer(msg.sender, extra);
    }

    function _settleEth(uint256 before) private {
        uint256 extra = address(this).balance - before;
        if (extra != 0) {
            (bool ok,) = msg.sender.call{value: extra}("");
            if (!ok) revert EthSendFailed();
        }
    }
}
