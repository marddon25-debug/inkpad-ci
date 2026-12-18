// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {RateLimit} from "./RateLimit.sol";

interface IExpressPrice {
    function priceOf(address token) external view returns (uint256 price, uint256 updatedAt, bool fresh);
}

interface IExpressDesk {
    function attested(address user) external view returns (bool);
    function open(address token) external view returns (bool);
}

interface IExpressMirror {
    function hub() external view returns (address);
}

interface IExpressHub {
    function listed(address token) external view returns (bool);
    function quoteRedeemTo(address token, uint256 amount, address to) external view returns (uint256);
    function redeem(address token, uint256 amount, address to) external payable returns (bytes32);
    function fastMint(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig) external;
}

/// @title MirrorExpress
/// @notice Buy and sell Uni stocks on Arc at the on-chain price, no pool and no platform liquidity.
///         Everything it holds came from trades: the Uni tokens a buy receives were minted 1:1 against
///         a real stock token locked in the home-chain vault, bought with earlier buyers' USDC; the USDC
///         a sale receives is earlier buyers' USDC.
///
///           buy : USDC in, Uni token out. Instant while it holds the token; otherwise (when the owner
///                 has turned bot fills on) the buy waits as an ESCROW order at the price of the moment,
///                 paying the fill fee: the operator draws its USDC (with part of the fee, for route costs)
///                 under a daily limit,
///                 buys and locks the real stock, and the mint lands here and fills it. Unfilled after
///                 `timeout`, the buyer takes all of it back, from insurance if it was drawn.
///           sell: Uni token in, USDC out. Instant while it holds USDC; otherwise an escrow order the
///                 same way (USDC comes back when the operator sells the real token).
///
///         The operator (a bot) keeps it stocked: it takes the FREE USDC (never what an order holds) to
///         buy real tokens on the home chain and deposits them to mint here, and redeems FREE Uni tokens
///         to the owner-set home address to sell for USDC. Both are bounded by one daily USD limit, so a
///         stolen operator key moves at most that. Escrowed and owed amounts are never reachable by the
///         operator or the owner.
contract MirrorExpress is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RateLimit for RateLimit.Bucket;

    uint16 public constant MAX_FEE_BPS = 100;
    uint32 public constant MAX_TIMEOUT = 1 days;

    uint16 public constant MAX_FILL_FEE_BPS = 500; // a bot-filled buy: at most 5%
    uint32 public constant MIN_FILL_WINDOW = 30 minutes; // the operator never draws an order about to time out

    struct Order {
        address user;
        address token;
        bool buy;
        bool done;
        uint64 placedAt;
        uint64 deadline; // cancellable from here: fixed when placed, so a timeout change can't touch it
        uint128 escrow; // what the user put in: USDC (buy) or Uni tokens (sell)
        uint128 owed; // what they get: Uni tokens (buy) or USDC after fee (sell)
        uint128 fee; // USDC
        uint128 drawn; // a waiting buy's USDC out with the operator, buying the real stock (0 = none)
    }

    IERC20 public immutable usdc;
    IExpressPrice public immutable oracle;
    IExpressDesk public immutable desk; // the one place eligibility lives (attest / open tokens)

    address public owner;
    address public pendingOwner;
    address public guardian;
    address public operator;
    address public feeRecipient;
    address public homeDest; // where redeemed real tokens are released (the operator's home-chain wallet)
    uint16 public feeBps;
    uint32 public timeout = 3 hours;
    uint128 public maxOrderUsdc; // per trade
    bool public halted;
    mapping(address => bool) public listedToken;

    Order[] public orders;
    /// @notice Who referred an order's trader (0 = nobody): REF_SHARE_BPS of its fee goes to them.
    mapping(uint256 => address) public refOf;
    /// @notice USDC a payee couldn't be sent at once (e.g. a blocklisted address): theirs to `claim`.
    ///         So no seller or referrer can make a payout revert and block trading for others.
    mapping(address => uint256) public claimable;
    uint256 public claimableTotal;
    uint16 public constant REF_SHARE_BPS = 2_000; // 20% of UniPad's fee, never to the trader themself
    // Waiting sells per token, oldest first: a later buy is filled from them (P2P, users' money only).
    uint256 public constant MAX_CROSS = 16;
    uint256 public constant MIN_WAIT_USDC = 10e6; // a waiting sell is at least $10: dust can't clog the queue
    mapping(address => uint256[]) internal sellQueue;
    mapping(address => uint256) public sellHead;
    // Escrow and debts, never free: held = what pending orders put in, owed = what they're due.
    uint256 public usdcHeld; // pending buys' USDC
    uint256 public usdcOwed; // pending sells' USDC (incl. fee)
    mapping(address => uint256) public tokenHeld; // pending sells' tokens
    mapping(address => uint256) public tokenOwed; // pending buys' tokens

    RateLimit.Bucket public operatorLimit; // USD (USDC raw) per window the operator may move out

    // Bot-filled buys (v3, the owner's call 2026-10-29: "escrow + bot, fee-insured"). A buy that can't
    // fill now waits in escrow at the price of the moment, paying fillFeeBps; the operator draws its USDC
    // (with drawCostBps of the fee, for route costs) to buy and lock the real stock, and the mint lands
    // here and settles it. insuranceBps of the fee left here stays as `insurance`: a drawn order that
    // times out is refunded in full from it. drawnOut may exceed what insurance covers by at most maxUncovered.
    uint16 public fillFeeBps; // 0 = buys never wait
    uint16 public drawCostBps = 5_000; // share of a fill fee drawn with the principal, for the route's costs
    uint16 public insuranceBps = 5_000; // share of the fee left here kept as insurance
    uint128 public maxUncovered;
    uint256 public insurance; // USDC, tied: only refunds and IOUs (or its excess, to the owner) leave it
    uint256 public drawnOut; // USDC out with the operator for waiting buys
    mapping(address => uint256) public iou; // a refund insurance couldn't pay yet: paid from it as it refills
    uint256 public iouTotal;
    // Stock reserved for drawn buys: bought with THEIR USDC, so no other waiting buy can take it.
    mapping(address => uint256) public drawnOwed;
    // Stock still due for drawn buys that were refunded from insurance: it is insurance's if it lands,
    // never free (the operator redeems it home to sell, and the USDC comes back to insurance).
    mapping(address => uint256) public lateOwed;

    event Traded(uint256 indexed id, address indexed user, address indexed token, bool buy, uint256 tokenAmount, uint256 usdcAmount, uint256 fee, bool instant);
    event OrderPlaced(uint256 indexed id, address indexed user, address indexed token, bool buy, uint256 escrow, uint256 owed);
    event OrderCancelled(uint256 indexed id);
    event Crossed(uint256 indexed sellId, uint256 indexed buyId, uint256 tokenAmount, uint256 usdcAmount);
    event RefPaid(uint256 indexed id, address indexed ref, uint256 amount);
    event Credited(address indexed to, uint256 amount);
    event Claimed(address indexed to, uint256 amount);
    event Taken(address indexed to, uint256 usdcAmount);
    event Redeemed(address indexed token, uint256 amount, address dest);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event ConfigSet(address operator, address homeDest, address feeRecipient, uint16 feeBps, uint32 timeout, uint128 maxOrderUsdc);
    event Listed(address indexed token, bool listed);
    event Halted(bool halted);
    event OperatorLimitSet(uint128 capacity, uint96 ratePerSec, bool applied);
    event OwnershipTransferred(address indexed from, address indexed to);
    event Drawn(uint256 indexed id, uint256 usdcAmount);
    event Repaid(uint256 indexed id, uint256 usdcAmount);
    event InsuranceIn(address indexed from, uint256 amount);
    event InsuranceOut(address indexed to, uint256 amount);
    event InsuranceRefund(uint256 indexed id, uint256 paid, uint256 owedLater);
    event FillSet(uint16 fillFeeBps, uint16 drawCostBps, uint16 insuranceBps, uint128 maxUncovered);

    error OnlyOwner();
    error OnlyOperator();
    error OnlyGuardian();
    error IsHalted();
    error NotListed();
    error NotAttested();
    error NoPrice();
    error ZeroAmount();
    error TooLarge(uint256 max);
    error TooSmall(uint256 min);
    error Slippage(uint256 out, uint256 min);
    error NotInstant();
    error NotFillable();
    error NotYours();
    error TooEarly(uint256 at);
    error Done();
    error NotFree(uint256 free);
    error BadParams();
    error RefundFailed();
    error NotCovered(uint256 room);
    error TooLate(uint256 deadline);

    constructor(address usdc_, address oracle_, address desk_, address owner_, address operator_, address homeDest_, address feeRecipient_, uint16 feeBps_, uint128 maxOrderUsdc_) {
        if (feeBps_ > MAX_FEE_BPS || usdc_ == address(0) || oracle_ == address(0) || desk_ == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert BadParams();
        usdc = IERC20(usdc_);
        oracle = IExpressPrice(oracle_);
        desk = IExpressDesk(desk_);
        owner = owner_;
        guardian = owner_;
        operator = operator_;
        homeDest = homeDest_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        maxOrderUsdc = maxOrderUsdc_;
        emit OwnershipTransferred(address(0), owner_);
        emit ConfigSet(operator_, homeDest_, feeRecipient_, feeBps_, timeout, maxOrderUsdc_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert OnlyOperator();
        _;
    }

    // ------------------------------------------------------------------ reads

    /// @notice USDC raw for `amount` raw of `token` at the on-chain price (USD 1e8 per whole token).
    function valueOf(address token, uint256 amount) public view returns (uint256 usdcAmount, bool fresh) {
        (uint256 p,, bool f) = oracle.priceOf(token);
        if (p == 0) return (0, false);
        return ((amount * p) / 10 ** (uint256(IERC20Metadata(token).decimals()) + 2), f);
    }

    function _price(address token) internal view returns (uint256 p, uint256 den) {
        bool f;
        (p,, f) = oracle.priceOf(token);
        if (!f || p == 0) revert NoPrice();
        den = 10 ** (uint256(IERC20Metadata(token).decimals()) + 2);
    }

    function freeUsdc() public view returns (uint256) {
        uint256 b = usdc.balanceOf(address(this));
        uint256 tied = usdcHeld + usdcOwed + claimableTotal + insurance;
        return b > tied ? b - tied : 0;
    }

    function freeTokens(address token) public view returns (uint256) {
        uint256 b = IERC20(token).balanceOf(address(this));
        uint256 tied = tokenHeld[token] + tokenOwed[token] + lateOwed[token];
        return b > tied ? b - tied : 0;
    }

    function orderCount() external view returns (uint256) {
        return orders.length;
    }

    /// @notice What a buy of `usdcIn` (fee included) gets now, and whether it would fill at once.
    function quoteBuy(address token, uint256 usdcIn) external view returns (uint256 out, uint256 fee, bool instant) {
        (uint256 p, uint256 den) = _price(token);
        fee = (usdcIn * feeBps) / 10_000;
        out = ((usdcIn - fee) * den) / p;
        uint256 avail = freeTokens(token);
        instant = avail >= out || _crossable(token, out - avail, usdcIn - fee);
        // it would wait for the bot: priced with the fill fee
        if (!instant && waitingBuys()) {
            fee = (usdcIn * fillFeeBps) / 10_000;
            out = ((usdcIn - fee) * den) / p;
        }
    }

    /// @notice Whether a buy that can't fill now may wait for the operator's bot.
    function waitingBuys() public view returns (bool) {
        return fillFeeBps > 0 && operator != address(0);
    }

    /// @notice What a sale of `amount` gets now (after fee), and whether it would fill at once.
    function quoteSell(address token, uint256 amount) external view returns (uint256 out, uint256 fee, bool instant) {
        (uint256 p, uint256 den) = _price(token);
        uint256 gross = (amount * p) / den;
        fee = (gross * feeBps) / 10_000;
        out = gross - fee;
        instant = freeUsdc() >= gross;
    }

    // ------------------------------------------------------------------ trading

    function _gate(address token, uint256 usdcValue) internal view {
        if (halted) revert IsHalted();
        if (!listedToken[token]) revert NotListed();
        if (!desk.open(token) && !desk.attested(msg.sender)) revert NotAttested();
        if (usdcValue == 0) revert ZeroAmount();
        if (usdcValue > maxOrderUsdc) revert TooLarge(maxOrderUsdc);
    }

    /// @notice Buy with `usdcIn` USDC (fee included; approve first). `queue`: wait as an escrow order
    ///         if it can't fill now (else revert). Returns the order id.
    function buy(address token, uint256 usdcIn, uint256 minOut, bool queue) external nonReentrant returns (uint256 id) {
        return _buy(token, usdcIn, minOut, queue, address(0));
    }

    /// @notice `buy`, with the address that referred the buyer (20% of the fee; ignored if it's the buyer).
    function buyWithRef(address token, uint256 usdcIn, uint256 minOut, bool queue, address ref) external nonReentrant returns (uint256 id) {
        return _buy(token, usdcIn, minOut, queue, ref);
    }

    function _buy(address token, uint256 usdcIn, uint256 minOut, bool queue, address ref) internal returns (uint256 id) {
        _gate(token, usdcIn);
        (uint256 p, uint256 den) = _price(token);
        uint256 fee = (usdcIn * feeBps) / 10_000;
        uint256 out = ((usdcIn - fee) * den) / p;
        uint256 avail = freeTokens(token);
        bool instant = avail >= out;
        // not enough free stock: take it from waiting SELLS (paying them from this buyer's USDC)
        bool cross = !instant && _crossable(token, out - avail, usdcIn - fee);
        instant = instant || cross;
        if (!instant) {
            // waits in escrow for the bot to buy and lock the real stock (fill fee, price fixed now)
            if (!queue || !waitingBuys()) revert NotInstant();
            if (usdcIn < MIN_WAIT_USDC) revert TooSmall(MIN_WAIT_USDC);
            fee = (usdcIn * fillFeeBps) / 10_000;
            out = ((usdcIn - fee) * den) / p;
        }
        if (out == 0 || out < minOut) revert Slippage(out, minOut);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        id = orders.length;
        orders.push(Order(msg.sender, token, true, instant, uint64(block.timestamp), uint64(block.timestamp + timeout), uint128(usdcIn), uint128(out), uint128(fee), 0));
        if (ref != address(0) && ref != msg.sender) refOf[id] = ref;
        if (cross) _cross(token, out - avail, id);
        if (instant) {
            _payFee(id, fee);
            IERC20(token).safeTransfer(msg.sender, out);
            emit Traded(id, msg.sender, token, true, out, usdcIn, fee, true);
        } else {
            usdcHeld += usdcIn;
            tokenOwed[token] += out;
            emit OrderPlaced(id, msg.sender, token, true, usdcIn, out);
        }
    }

    /// @notice Sell `amount` Uni tokens (approve first) for at least `minUsdc` after the fee.
    function sell(address token, uint256 amount, uint256 minUsdc, bool queue) external nonReentrant returns (uint256 id) {
        return _sell(token, amount, minUsdc, queue, address(0));
    }

    /// @notice `sell`, with the address that referred the seller (20% of the fee; ignored if it's the seller).
    function sellWithRef(address token, uint256 amount, uint256 minUsdc, bool queue, address ref) external nonReentrant returns (uint256 id) {
        return _sell(token, amount, minUsdc, queue, ref);
    }

    function _sell(address token, uint256 amount, uint256 minUsdc, bool queue, address ref) internal returns (uint256 id) {
        (uint256 p, uint256 den) = _price(token);
        uint256 gross = (amount * p) / den;
        _gate(token, gross);
        uint256 fee = (gross * feeBps) / 10_000;
        uint256 out = gross - fee;
        if (out == 0 || out < minUsdc) revert Slippage(out, minUsdc);
        bool instant = freeUsdc() >= gross;
        if (!instant && !queue) revert NotInstant();
        if (!instant && gross < MIN_WAIT_USDC) revert TooSmall(MIN_WAIT_USDC);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        id = orders.length;
        orders.push(Order(msg.sender, token, false, instant, uint64(block.timestamp), uint64(block.timestamp + timeout), uint128(amount), uint128(out), uint128(fee), 0));
        if (ref != address(0) && ref != msg.sender) refOf[id] = ref;
        if (instant) {
            _payFee(id, fee);
            usdc.safeTransfer(msg.sender, out);
            emit Traded(id, msg.sender, token, false, amount, out, fee, true);
        } else {
            tokenHeld[token] += amount;
            usdcOwed += gross;
            sellQueue[token].push(id);
            emit OrderPlaced(id, msg.sender, token, false, amount, out);
        }
    }

    /// @dev The part of waiting sell `o` that `t` tokens of it are worth: (seller's USDC, fee). Its
    ///      last part takes exactly what's left, so rounding never leaves dust behind.
    function _slice(Order storage o, uint256 t) internal view returns (uint256 paid, uint256 feePart) {
        if (t == o.escrow) return (o.owed, o.fee);
        return ((uint256(o.owed) * t) / o.escrow, (uint256(o.fee) * t) / o.escrow);
    }

    /// @dev Can waiting sells (oldest first, at most MAX_CROSS) supply `need` tokens for at most
    ///      `budget` USDC? Each seller is paid at the price fixed when they sold; if the price has
    ///      fallen since, the buyer's USDC may not cover them, and nothing is crossed.
    function _crossable(address token, uint256 need, uint256 budget) internal view returns (bool) {
        uint256[] storage q = sellQueue[token];
        uint256 n;
        for (uint256 i = sellHead[token]; i < q.length && n < MAX_CROSS; i++) {
            Order storage o = orders[q[i]];
            if (o.done) continue;
            n++;
            uint256 t = need < o.escrow ? need : o.escrow;
            (uint256 paid, uint256 feePart) = _slice(o, t);
            if (paid + feePart > budget) return false;
            budget -= paid + feePart;
            need -= t;
            if (need == 0) return true;
        }
        return false;
    }

    function _cross(address token, uint256 need, uint256 buyId) internal {
        uint256[] storage q = sellQueue[token];
        uint256 n;
        for (uint256 i = sellHead[token]; i < q.length && n < MAX_CROSS && need > 0; i++) {
            Order storage o = orders[q[i]];
            if (o.done) continue;
            n++;
            uint256 t = need < o.escrow ? need : o.escrow;
            (uint256 paid, uint256 feePart) = _slice(o, t);
            o.escrow -= uint128(t);
            o.owed -= uint128(paid);
            o.fee -= uint128(feePart);
            tokenHeld[token] -= t;
            usdcOwed -= paid + feePart;
            need -= t;
            if (o.escrow == 0) o.done = true;
            _pushOrCredit(o.user, paid);
            _payFee(q[i], feePart); // the seller's fee, split with the seller's referrer
            emit Crossed(q[i], buyId, t, paid);
        }
        while (sellHead[token] < q.length && orders[q[sellHead[token]]].done) sellHead[token]++;
    }

    /// @notice Fill a waiting order once what it's due is here. Anyone (the operator's bot does).
    function settle(uint256 id) external nonReentrant {
        _settle(id);
    }

    function _settle(uint256 id) internal {
        Order storage o = orders[id];
        if (o.done) revert Done();
        o.done = true;
        if (o.buy) {
            // first come: fillable once the balance (less what sellers escrowed) covers it. Instant buys
            // only ever use what is beyond ALL debts, so they can't take a waiting order's tokens.
            // an undrawn buy can't take stock bought for a drawn one (or owed to insurance)
            uint256 reserved = tokenHeld[o.token] + lateOwed[o.token] + (o.drawn > 0 ? 0 : drawnOwed[o.token]);
            if (IERC20(o.token).balanceOf(address(this)) < reserved + o.owed) revert NotFillable();
            uint256 fee = o.fee;
            if (o.drawn > 0) {
                drawnOwed[o.token] -= o.owed;
                // what was drawn bought the stock that just landed; the rest of the fee is still here
                drawnOut -= o.drawn;
                fee = uint256(o.escrow) - o.drawn;
                usdcHeld -= fee;
            } else {
                usdcHeld -= o.escrow; // filled from stock already here: the principal becomes free USDC
            }
            tokenOwed[o.token] -= o.owed;
            uint256 cut = (fee * insuranceBps) / 10_000;
            if (cut > 0) {
                insurance += cut;
                emit InsuranceIn(address(this), cut);
            }
            _payFee(id, fee - cut);
            IERC20(o.token).safeTransfer(o.user, o.owed);
            emit Traded(id, o.user, o.token, true, o.owed, o.escrow, o.fee, false);
        } else {
            if (usdc.balanceOf(address(this)) < usdcHeld + claimableTotal + insurance + uint256(o.owed) + o.fee) revert NotFillable();
            usdcOwed -= uint256(o.owed) + o.fee;
            tokenHeld[o.token] -= o.escrow;
            _payFee(id, o.fee);
            usdc.safeTransfer(o.user, o.owed);
            emit Traded(id, o.user, o.token, false, o.escrow, o.owed, o.fee, false);
        }
    }

    /// @notice Take a waiting order back, all of it, once `timeout` has passed unfilled.
    function cancel(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.done) revert Done();
        if (msg.sender != o.user) revert NotYours();
        if (block.timestamp < o.deadline) revert TooEarly(o.deadline);
        o.done = true;
        if (o.buy && o.drawn > 0) {
            // the operator spent its USDC and the stock never landed: refunded in full, what's still here
            // plus the drawn part from insurance (what insurance can't pay yet is an IOU paid as it refills)
            uint256 out = o.drawn;
            uint256 left = uint256(o.escrow) - out;
            drawnOut -= out;
            usdcHeld -= left;
            tokenOwed[o.token] -= o.owed;
            drawnOwed[o.token] -= o.owed;
            lateOwed[o.token] += o.owed;
            uint256 room = insurance > iouTotal ? insurance - iouTotal : 0;
            uint256 paid = out < room ? out : room;
            insurance -= paid;
            if (paid < out) {
                iou[o.user] += out - paid;
                iouTotal += out - paid;
            }
            emit InsuranceRefund(id, paid, out - paid);
            usdc.safeTransfer(o.user, left + paid);
        } else if (o.buy) {
            usdcHeld -= o.escrow;
            tokenOwed[o.token] -= o.owed;
            usdc.safeTransfer(o.user, o.escrow);
        } else {
            tokenHeld[o.token] -= o.escrow;
            usdcOwed -= uint256(o.owed) + o.fee;
            IERC20(o.token).safeTransfer(o.user, o.escrow);
        }
        emit OrderCancelled(id);
    }

    /// @dev Order `id`'s fee: REF_SHARE_BPS to its referrer (if any), the rest to the fee wallet.
    function _payFee(uint256 id, uint256 fee) internal {
        if (fee == 0) return;
        address ref = refOf[id];
        uint256 cut = ref == address(0) ? 0 : (fee * REF_SHARE_BPS) / 10_000;
        if (cut > 0) {
            _pushOrCredit(ref, cut);
            emit RefPaid(id, ref, cut);
        }
        usdc.safeTransfer(feeRecipient, fee - cut);
    }

    /// @dev Pay `to` now; if the transfer fails (blocklisted, …) credit it to `claimable` instead.
    function _pushOrCredit(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory r) = address(usdc).call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (ok && (r.length == 0 || abi.decode(r, (bool)))) return;
        claimable[to] += amount;
        claimableTotal += amount;
        emit Credited(to, amount);
    }

    /// @notice Collect USDC that couldn't be sent to you at once, to `to` (any address you choose).
    function claim(address to) external nonReentrant {
        uint256 a = claimable[msg.sender];
        if (a == 0) revert ZeroAmount();
        claimable[msg.sender] = 0;
        claimableTotal -= a;
        usdc.safeTransfer(to, a);
        emit Claimed(msg.sender, a);
    }

    // ------------------------------------------------------------------ operator (keeps it stocked)

    /// @notice Free USDC to the operator, to buy real tokens on the home chain (they come back here as
    ///         a mint). Never touches what orders hold or are owed.
    function take(uint256 amount) external onlyOperator nonReentrant {
        uint256 f = freeUsdc();
        if (amount == 0 || amount > f) revert NotFree(f);
        operatorLimit.consume(amount);
        usdc.safeTransfer(operator, amount);
        emit Taken(operator, amount);
    }

    /// @notice Redeem free Uni tokens to `homeDest` (set by the owner) on the home chain, to sell for
    ///         USDC that comes back here. Pay the CCIP fee as msg.value (the excess is returned).
    function redeem(address token, uint256 amount) external payable onlyOperator nonReentrant {
        if (!listedToken[token]) revert NotListed();
        // free stock, or stock that landed for a refunded drawn buy (sold home; the USDC goes to insurance)
        uint256 late = lateOwed[token];
        uint256 lateHere = IERC20(token).balanceOf(address(this));
        lateHere = lateHere > tokenHeld[token] + tokenOwed[token] ? lateHere - tokenHeld[token] - tokenOwed[token] : 0;
        if (late > lateHere) late = lateHere;
        uint256 f = freeTokens(token) + late;
        if (amount == 0 || amount > f) revert NotFree(f);
        uint256 fromLate = amount < late ? amount : late;
        lateOwed[token] -= fromLate;
        // charged at the on-chain price, rounded UP: an unpriced mirror can't be moved out for free
        (uint256 p,,) = oracle.priceOf(token);
        if (p == 0) revert NoPrice();
        uint256 den = 10 ** (uint256(IERC20Metadata(token).decimals()) + 2);
        operatorLimit.consume((amount * p + den - 1) / den);
        IExpressHub hub = IExpressHub(IExpressMirror(token).hub());
        uint256 fee = hub.quoteRedeemTo(token, amount, homeDest);
        if (msg.value < fee) revert BadParams();
        hub.redeem{value: fee}(token, amount, homeDest);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            if (!ok) revert RefundFailed();
        }
        emit Redeemed(token, amount, homeDest);
    }

    /// @notice How much more USDC the operator may draw for waiting buys: insurance not owed
    ///         as IOUs, plus maxUncovered, less what is already out (the daily limit applies too).
    function drawRoom() public view returns (uint256) {
        uint256 cover = (insurance > iouTotal ? insurance - iouTotal : 0) + maxUncovered;
        return cover > drawnOut ? cover - drawnOut : 0;
    }

    /// @notice Draw waiting buy `id`'s USDC (its principal and drawCostBps of its fee, for the route's
    ///         costs; the rest of the fee stays here) to buy and lock its real stock on the home chain. The mint lands here and `settle`s it; unfilled by the timeout,
    ///         the buyer is refunded in full from insurance.
    function draw(uint256 id) external onlyOperator nonReentrant {
        if (halted || fillFeeBps == 0) revert IsHalted();
        Order storage o = orders[id];
        if (o.done || !o.buy || o.drawn > 0) revert Done();
        if (block.timestamp + MIN_FILL_WINDOW > o.deadline) revert TooLate(o.deadline);
        uint256 amount = uint256(o.escrow) - o.fee + (uint256(o.fee) * drawCostBps) / 10_000;
        uint256 room = drawRoom();
        if (amount > room) revert NotCovered(room);
        operatorLimit.consume(amount);
        o.drawn = uint128(amount);
        drawnOwed[o.token] += o.owed;
        usdcHeld -= amount;
        drawnOut += amount;
        usdc.safeTransfer(operator, amount);
        emit Drawn(id, amount);
    }

    /// @notice Put what a drawn order drew back (the bot couldn't buy the stock): it waits in
    ///         escrow again, cancellable by its buyer as before. Anyone may pay it.
    function repay(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.done || o.drawn == 0) revert Done();
        uint256 amount = o.drawn;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        o.drawn = 0;
        drawnOwed[o.token] -= o.owed;
        drawnOut -= amount;
        usdcHeld += amount;
        emit Repaid(id, amount);
    }

    /// @notice Mint a real-stock deposit made out to this contract, at once (the hub's fast voucher),
    ///         and fill waiting buy `settleId` from it (type(uint256).max: none). The operator only, so its
    ///         voucher can't be replayed to fill a different order.
    function fastMint(address token, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig, uint256 settleId) external onlyOperator nonReentrant {
        if (!listedToken[token]) revert NotListed();
        IExpressHub(IExpressMirror(token).hub()).fastMint(token, address(this), amount, depositId, deadline, sig);
        if (settleId != type(uint256).max) _settle(settleId);
    }

    /// @notice Write off stock owed to insurance that will never land (the bot's purchase failed and
    ///         its USDC went back to insurance instead). The operator only.
    function clearLate(address token, uint256 amount) external onlyOperator {
        lateOwed[token] -= amount;
    }

    /// @notice Add USDC to insurance (e.g. the operator returning a refunded order's principal).
    function fundInsurance(uint256 amount) external nonReentrant {
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        insurance += amount;
        emit InsuranceIn(msg.sender, amount);
    }

    /// @notice Move FREE USDC into insurance (e.g. what a late-landed stock later sold for).
    function freeToInsurance(uint256 amount) external nonReentrant {
        if (msg.sender != owner && msg.sender != operator) revert OnlyOperator();
        uint256 f = freeUsdc();
        if (amount > f) revert NotFree(f);
        insurance += amount;
        emit InsuranceIn(address(this), amount);
    }

    /// @notice Collect what insurance owes you for a refund it couldn't pay in full, as far as it can.
    function claimIou(address to) external nonReentrant {
        uint256 a = iou[msg.sender];
        if (a > insurance) a = insurance;
        if (a == 0) revert ZeroAmount();
        iou[msg.sender] -= a;
        iouTotal -= a;
        insurance -= a;
        usdc.safeTransfer(to, a);
        emit Claimed(msg.sender, a);
    }

    // ------------------------------------------------------------------ admin

    function list(address[] calldata tokens, bool on) external onlyOwner {
        for (uint256 i; i < tokens.length; i++) {
            if (on && !IExpressHub(IExpressMirror(tokens[i]).hub()).listed(tokens[i])) revert NotListed();
            listedToken[tokens[i]] = on;
            emit Listed(tokens[i], on);
        }
    }

    function setConfig(address operator_, address homeDest_, address feeRecipient_, uint16 feeBps_, uint32 timeout_, uint128 maxOrderUsdc_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS || timeout_ == 0 || timeout_ > MAX_TIMEOUT || feeRecipient_ == address(0)) revert BadParams();
        operator = operator_;
        homeDest = homeDest_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        timeout = timeout_;
        maxOrderUsdc = maxOrderUsdc_;
        emit ConfigSet(operator_, homeDest_, feeRecipient_, feeBps_, timeout_, maxOrderUsdc_);
    }

    /// @notice The operator's daily limit. Lowering applies at once; raising waits RateLimit.DELAY.
    function setOperatorLimit(uint128 capacity, uint96 ratePerSec) external onlyOwner {
        emit OperatorLimitSet(capacity, ratePerSec, operatorLimit.configure(capacity, ratePerSec));
    }

    /// @notice The guardian can only lower it (at once).
    function tightenOperatorLimit(uint128 capacity, uint96 ratePerSec) external {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        operatorLimit.tighten(capacity, ratePerSec);
        emit OperatorLimitSet(capacity, ratePerSec, true);
    }

    function applyOperatorLimit() external {
        operatorLimit.applyPending();
        emit OperatorLimitSet(operatorLimit.capacity, operatorLimit.rate, true);
    }

    function operatorLimitAvailable() external view returns (uint256) {
        return operatorLimit.available();
    }

    /// @notice Bot-filled buys: the fill fee (0 = off), its share the operator draws for route costs,
    ///         the share of the rest kept as insurance, and how far draws may run beyond insurance.
    function setFill(uint16 fillFeeBps_, uint16 drawCostBps_, uint16 insuranceBps_, uint128 maxUncovered_) external onlyOwner {
        if (fillFeeBps_ > MAX_FILL_FEE_BPS || drawCostBps_ > 10_000 || insuranceBps_ > 10_000) revert BadParams();
        fillFeeBps = fillFeeBps_;
        drawCostBps = drawCostBps_;
        insuranceBps = insuranceBps_;
        maxUncovered = maxUncovered_;
        emit FillSet(fillFeeBps_, drawCostBps_, insuranceBps_, maxUncovered_);
    }

    /// @notice The guardian can only turn waiting buys off or lower maxUncovered (at once).
    function tightenFill(bool off, uint128 maxUncovered_) external {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        if (off) fillFeeBps = 0;
        if (maxUncovered_ < maxUncovered) maxUncovered = maxUncovered_;
        emit FillSet(fillFeeBps, drawCostBps, insuranceBps, maxUncovered);
    }

    /// @notice The owner can take out insurance beyond everything it may have to pay (all USDC out
    ///         with the operator and every IOU).
    function releaseInsurance(address to, uint256 amount) external onlyOwner nonReentrant {
        uint256 need = drawnOut + iouTotal;
        uint256 excess = insurance > need ? insurance - need : 0;
        if (amount > excess) revert NotFree(excess);
        insurance -= amount;
        usdc.safeTransfer(to, amount);
        emit InsuranceOut(to, amount);
    }

    /// @notice The owner can take out what is FREE (never escrow or debts).
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        uint256 f = token == address(usdc) ? freeUsdc() : freeTokens(token);
        if (amount > f) revert NotFree(f);
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    function setHalted(bool h) external {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        halted = h;
        emit Halted(h);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    receive() external payable {} // a CCIP fee refund from the hub (none when the fee is quoted exactly)
}
