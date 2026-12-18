// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// The PadFeeRouter's Uniswap-v4 venue legs (src/PadFeeRouter.sol): the same route the site's trade box uses.
interface ITwapFeeRouter {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface ITwapVenue {
    function quoteFor(address token) external view returns (address);
}

/// Permit2's AllowanceTransfer pull (the user grants this contract an allowance on Permit2; it never holds a balance).
interface ITwapPermit2 {
    function transferFrom(address from, address to, uint160 amount, address token) external;
}

/// @title UniTwapExecutor - a TWAP that runs with the tab closed, and never takes custody.
/// @notice The maker signs ONE EIP-712 TwapOrder (total, slices, spacing, start, deadline, price limit, keeper fee cap) and
///         gives this contract a Permit2 allowance. Anyone (UniPad's keeper, which holds a gas key only) may then execute
///         slice i, and the contract enforces, on chain, that:
///           - i is exactly the next unfilled slice (each slice once, in order), and i < slices
///           - start + i * interval <= block.timestamp < start + (i + 1) * interval, and <= deadline: each slice runs
///             in its own window, so a late keeper can never bunch slices; a slice whose window passed is only
///             skipped (skipMissed: nothing moves), never run late
///           - the slice moves exactly totalIn / slices (the last slice takes the remainder), pulled from the maker's
///             wallet in this transaction, never more, never earlier
///           - the maker's effective price, ALL fees included (the router's app fee and the keeper fee), is at or better
///             than the signed limit: the swap's own min-out reverts otherwise
///         Bought tokens go straight to the maker; a sell's proceeds pass through this contract only within the same
///         transaction. Funds stay in the maker's wallet until each slice pulls its share; between slices this contract
///         holds nothing. The maker can cancel an order, or every order below a nonce, at any time.
///         What the limit does NOT protect: it is a worst-case price, not a fair one. A keeper (or any MEV searcher) may
///         pick any second of a slice's window and sandwich the fill up to the limit, taking the slack between the
///         market and the limit. The UI must sign a tight limit and present it as the maker's acceptable worst case.
///         The Permit2 allowance belongs to (maker, token, this contract), not to one order: cancel() stops one order,
///         invalidateNonces() stops every older one, and the UI grants only what the open orders need.
///         Fee-on-transfer quotes fail closed (the maker's measured receipt is checked against the limit).
/// @dev No owner, no admin, no upgrade, no pause: there is nothing to administer and nothing anyone can redirect.
contract UniTwapExecutor is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// The keeper fee a maker can sign for, at most (0.5%). The UI signs a far smaller one.
    uint16 public constant MAX_KEEPER_FEE_BPS = 50;
    /// limitPrice is quote raw units per 1e36 token raw units: a pad token priced at ~1e-6 USDC trades near 1 raw
    /// USDC unit per 1e18 token wei, so a 1e18 scale would leave the maker a limit in ~100% steps; 1e36 gives 18 digits.
    uint256 public constant PRICE_ONE = 1e36;

    bytes32 public constant TWAP_ORDER_TYPEHASH = keccak256(
        "TwapOrder(address maker,address token,address quote,address venue,bool sell,uint256 totalIn,uint32 slices,uint32 interval,uint64 start,uint64 deadline,uint256 limitPrice,uint16 keeperFeeBps,uint256 nonce)"
    );

    /// @param limitPrice quote raw units per 1e36 token raw units (PRICE_ONE). A buy never pays more, a sell never receives less,
    ///        both measured on what reaches the maker after every fee.
    struct TwapOrder {
        address maker;
        address token;
        address quote;
        address venue;
        bool sell;
        uint256 totalIn;
        uint32 slices;
        uint32 interval;
        uint64 start;
        uint64 deadline;
        uint256 limitPrice;
        uint16 keeperFeeBps;
        uint256 nonce;
    }

    ITwapFeeRouter public immutable router;
    ITwapPermit2 public immutable permit2;

    /// slices filled per order hash
    mapping(bytes32 => uint32) public filled;
    mapping(bytes32 => bool) public cancelled;
    /// every order of `maker` with a nonce below this is void
    mapping(address => uint256) public minNonce;

    event SliceFilled(bytes32 indexed orderHash, address indexed maker, uint32 index, uint256 amountIn, uint256 amountOut, uint256 keeperFee, address keeper);
    event SliceSkipped(bytes32 indexed orderHash, address indexed maker, uint32 index);
    event OrderCancelled(bytes32 indexed orderHash, address indexed maker);
    event NoncesInvalidated(address indexed maker, uint256 minNonce);

    error BadSignature();
    error OrderCancelledOrVoid();
    error WrongSlice();
    error TooEarly();
    error Missed();
    error NotMissed();
    error Expired();
    error BadOrder();
    error NotMaker();
    error WrongQuote();
    error LimitNotMet();

    constructor(ITwapFeeRouter router_, ITwapPermit2 permit2_) EIP712("UniTwapExecutor", "1") {
        if (address(router_) == address(0) || address(permit2_) == address(0)) revert BadOrder();
        router = router_;
        permit2 = permit2_;
    }

    function hashOrder(TwapOrder calldata o) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            TWAP_ORDER_TYPEHASH, o.maker, o.token, o.quote, o.venue, o.sell, o.totalIn, o.slices, o.interval, o.start, o.deadline, o.limitPrice, o.keeperFeeBps, o.nonce
        )));
    }

    /// The amount slice `i` moves (the last slice takes the division's remainder, so the total is exact).
    function sliceAmount(TwapOrder calldata o, uint32 i) public pure returns (uint256) {
        uint256 base = o.totalIn / o.slices;
        return i == o.slices - 1 ? o.totalIn - base * (o.slices - 1) : base;
    }

    /// The earliest time slice `i` may run.
    function sliceTime(TwapOrder calldata o, uint32 i) public pure returns (uint256) {
        return uint256(o.start) + uint256(i) * o.interval;
    }

    /// Execute the next slice of a signed order. Callable by anyone; the keeper fee (if signed) goes to the caller.
    function executeSlice(TwapOrder calldata o, bytes calldata signature, uint32 i) external nonReentrant returns (uint256 out) {
        bytes32 h = _check(o, signature, i);
        filled[h] = i + 1; // effects first: a reentrant or repeated call meets WrongSlice

        uint256 amountIn = sliceAmount(o, i);
        address tokenIn = o.sell ? o.token : o.quote;
        // every refund below is a delta against these, so a balance stranded here by someone else is never paid out
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        permit2.transferFrom(o.maker, address(this), _u160(amountIn), tokenIn);

        uint256 fee;
        if (!o.sell) {
            // BUY: the keeper fee comes off the input; the rest buys, straight into the maker's wallet. The limit is
            // enforced HERE on the tokens the maker actually received for the GROSS input (every fee included), never
            // on the venue's or the router's word: a bad venue that delivers less reverts the whole slice.
            fee = (amountIn * o.keeperFeeBps) / 10_000;
            uint256 net = amountIn - fee;
            uint256 minOut = Math.mulDiv(amountIn, PRICE_ONE, o.limitPrice, Math.Rounding.Ceil);
            uint256 m0 = IERC20(o.token).balanceOf(o.maker);
            IERC20(o.quote).forceApprove(address(router), net);
            router.v4Buy(o.venue, o.token, net, minOut, o.maker, o.deadline);
            IERC20(o.quote).forceApprove(address(router), 0);
            out = IERC20(o.token).balanceOf(o.maker) - m0;
            if (out < minOut) revert LimitNotMet();
            if (fee > 0) IERC20(o.quote).safeTransfer(msg.sender, fee);
            // input the pool could not absorb comes back to the maker, never stays here
            uint256 qNow = IERC20(o.quote).balanceOf(address(this));
            if (qNow > inBefore) IERC20(o.quote).safeTransfer(o.maker, qNow - inBefore);
        } else {
            // SELL: the venue pulls the tokens from this contract (approved for exactly this slice); the proceeds arrive
            // here, the keeper fee comes off them, the rest goes to the maker - all in this transaction. The limit is
            // enforced HERE on the measured proceeds after the keeper fee, never on the venue's or the router's word.
            uint256 atLimit = Math.mulDiv(amountIn, o.limitPrice, PRICE_ONE, Math.Rounding.Ceil);
            uint256 minOut = Math.mulDiv(atLimit, 10_000, 10_000 - o.keeperFeeBps, Math.Rounding.Ceil);
            uint256 q0 = IERC20(o.quote).balanceOf(address(this));
            IERC20(o.token).forceApprove(o.venue, amountIn);
            router.v4Sell(o.venue, o.token, amountIn, minOut, address(this), o.deadline);
            IERC20(o.token).forceApprove(o.venue, 0);
            uint256 got = IERC20(o.quote).balanceOf(address(this)) - q0; // measured, never the router's word
            fee = (got * o.keeperFeeBps) / 10_000;
            out = got - fee;
            if (out < atLimit) revert LimitNotMet();
            if (fee > 0) IERC20(o.quote).safeTransfer(msg.sender, fee);
            uint256 m0 = IERC20(o.quote).balanceOf(o.maker);
            IERC20(o.quote).safeTransfer(o.maker, out);
            // a fee-on-transfer quote would land under the limit: measured at the maker, refused
            if (IERC20(o.quote).balanceOf(o.maker) - m0 < atLimit) revert LimitNotMet();
            // a token the venue did not pull (a partial fill) goes back to the maker: only this slice's own remainder
            uint256 tNow = IERC20(o.token).balanceOf(address(this));
            if (tNow > inBefore) IERC20(o.token).safeTransfer(o.maker, tNow - inBefore);
        }
        emit SliceFilled(h, o.maker, i, amountIn, out, fee, msg.sender);
    }

    /// A slice whose window passed unexecuted: advance past it, moving nothing (anyone may call; it only records what
    /// already happened, so the next slice can run in ITS window instead of the order stalling).
    function skipMissed(TwapOrder calldata o, uint32 i) external {
        bytes32 h = hashOrder(o);
        if (i != filled[h] || i >= o.slices) revert WrongSlice();
        if (block.timestamp < sliceTime(o, i) + o.interval) revert NotMissed();
        filled[h] = i + 1;
        emit SliceSkipped(h, o.maker, i);
    }

    /// Cancel one order (the maker only). Slices already filled stay filled; no further slice can run.
    function cancel(TwapOrder calldata o) external {
        if (msg.sender != o.maker) revert NotMaker();
        bytes32 h = hashOrder(o);
        cancelled[h] = true;
        emit OrderCancelled(h, o.maker);
    }

    /// Void every order of the caller with a nonce below `newMin` (one transaction cancels them all).
    function invalidateNonces(uint256 newMin) external {
        if (newMin <= minNonce[msg.sender]) revert BadOrder();
        minNonce[msg.sender] = newMin;
        emit NoncesInvalidated(msg.sender, newMin);
    }

    function _check(TwapOrder calldata o, bytes calldata signature, uint32 i) internal view returns (bytes32 h) {
        if (o.slices == 0 || o.interval == 0 || o.totalIn < o.slices || o.limitPrice == 0 || o.keeperFeeBps > MAX_KEEPER_FEE_BPS) revert BadOrder();
        if (o.maker == address(0) || o.token == address(0) || o.venue == address(0) || o.token == o.quote) revert BadOrder();
        if (ITwapVenue(o.venue).quoteFor(o.token) != o.quote || o.quote == address(0)) revert WrongQuote();
        h = hashOrder(o);
        if (cancelled[h] || o.nonce < minNonce[o.maker]) revert OrderCancelledOrVoid();
        if (i != filled[h] || i >= o.slices) revert WrongSlice();
        if (block.timestamp < sliceTime(o, i)) revert TooEarly();
        if (block.timestamp >= sliceTime(o, i) + o.interval) revert Missed(); // half-open: two slices never share a second
        if (block.timestamp > o.deadline) revert Expired();
        if (!SignatureChecker.isValidSignatureNow(o.maker, h, signature)) revert BadSignature();
    }

    function _u160(uint256 v) private pure returns (uint160) {
        if (v > type(uint160).max) revert BadOrder();
        return uint160(v);
    }
}
