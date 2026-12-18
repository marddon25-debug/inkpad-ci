// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolId} from "v4-core/src/types/PoolId.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

interface IUniPoolHookView {
    function anchorOf(PoolId id) external view returns (uint160 openSqrtPriceX96, uint160 spotSqrtPriceX96);
    function cfgOf(PoolId id) external view returns (address owner, uint24 lpFeePips, uint16 platformBps, uint16 ownerBps, uint16 volBoostBps, uint24 volCapPips, bool registered);
    function admin() external view returns (address);
    function platformRecipient() external view returns (address);
}

/// @title UniBook - shared, self-running order books on UniPools.
/// @notice One book per UniPool. ANYONE deposits tokens and/or quote (USDC) and gets shares; the contract itself lays
///         the book's ladders out of that shared inventory, in the shape the pool owner chose, around the pool's
///         price - no keeper, no orders to manage. Fills, the spread they pay and the makers' part of the taker fee
///         accrue to the shared inventory; `withdraw` pays any depositor their share of both assets.
///
///         SHAPE (per side, any time, by the pool owner or the platform admin): number of levels, distance of the
///         first level from the price, step between levels, size curve (flat / growing / shrinking with distance),
///         share of the inventory deployed per block, plus absolute price bands (never sell below / buy above).
///
///         PRICE: asks hang above max(block-open price, spot), bids below min(block-open, spot). The block-open price
///         is recorded by UniPoolHook before the block's first swap, so no swap inside the block can drag the bids up
///         or the asks down; the book never quotes better than the pool's own price minus its spread.
///
///         ONE LADDER PER BLOCK: each side's level sizes are fixed from the inventory at the block's first touch, and
///         fills consume it in order. Splitting a trade into pieces inside a block walks the same ladder; the next
///         block lays a fresh ladder at the new price.
/// @dev    Inventories are tracked internally (never `balanceOf`), and every pull is measured, so a donation or a
///         fee-on-transfer token cannot skew shares. Prices are quote raw units per token raw unit, scaled 1e36.
contract UniBook {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant P = 1e36;
    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant DEAD_SHARES = 1_000;
    uint16 public constant MAX_TAKER_FEE_BPS = 1_000;
    uint8 public constant MAX_LEVELS = 24;

    uint8 public constant FLAT = 0;
    uint8 public constant GROW = 1;
    uint8 public constant SHRINK = 2;

    IUniPoolHookView public immutable hook;

    struct Side {
        uint8 levels;
        uint16 firstBps; // distance of level 0 from the anchor
        uint16 stepBps; // added per further level
        uint8 curve; // FLAT / GROW / SHRINK
        uint16 deployBps; // share of the side's inventory laid out per block
    }

    struct Fees {
        uint16 takerFeeBps; // charged on the taker's output
        uint16 platformCutBps; // share of the fee to the platform (admin-set)
        uint16 ownerCutBps; // share of the fee to the pool owner; the rest stays with the depositors
    }

    struct Book {
        address token;
        address quote;
        bool tokenIsC0;
        bool paused;
        Side ask;
        Side bid;
        Fees fees;
        uint256 minAskX36; // asks never below (0 = off)
        uint256 maxBidX36; // bids never above (0 = off)
        // packed: a fill writes three slots (inventories; epoch + asks used; this block's sizes), not seven
        uint128 tokenBal;
        uint128 quoteBal;
        uint256 totalShares;
        uint64 epoch;
        uint192 usedAsk;
        uint128 snapAsk; // tokens laid out this block
        uint128 snapBid; // quote laid out this block
        uint256 usedBid;
    }

    mapping(uint256 => Book) internal _books;
    mapping(uint256 => mapping(address => uint256)) public sharesOf;
    /// fee cuts owed per recipient per asset (held here, outside every book's inventory)
    mapping(address => mapping(address => uint256)) public owed;
    uint256 private _lock = 1;

    event BookCreated(uint256 indexed bookId, address token, address quote);
    event ShapeSet(uint256 indexed bookId, Side ask, Side bid, uint256 minAskX36, uint256 maxBidX36);
    event FeesSet(uint256 indexed bookId, Fees fees);
    event Paused(uint256 indexed bookId, bool paused);
    event Deposited(uint256 indexed bookId, address indexed who, uint256 tokenIn, uint256 quoteIn, uint256 shares);
    event Withdrawn(uint256 indexed bookId, address indexed who, uint256 tokenOut, uint256 quoteOut, uint256 shares);
    event Filled(uint256 indexed bookId, address indexed taker, bool buy, uint256 amountIn, uint256 amountOut, uint256 fee);
    event Claimed(address indexed to, address asset, uint256 amount);

    error NotAllowed();
    error BadBook();
    error BadShape();
    error FeeTooHigh();
    error Slippage(uint256 out, uint256 minOut);
    error Locked();
    error TransferFailed();
    error PausedBook();
    error Nothing();

    constructor(IUniPoolHookView hook_) {
        hook = hook_;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Locked();
        _lock = 2;
        _;
        _lock = 1;
    }

    // ═════════════════════════════════════ admin / owner ═════════════════════════════════════

    function _owner(uint256 bookId) internal view returns (address o) {
        (o,,,,,,) = hook.cfgOf(PoolId.wrap(bytes32(bookId)));
    }

    function _onlyEditor(uint256 bookId) internal view {
        if (msg.sender != _owner(bookId) && msg.sender != hook.admin()) revert NotAllowed();
    }

    /// Open a book on a UniPool (the pool owner or the platform admin). `bookId` is the pool's id; `token` / `quote`
    /// are its two currencies.
    function createBook(address currency0, address currency1, int24 tickSpacing, bool tokenIsC0, Side calldata ask, Side calldata bid, Fees calldata fees)
        external
        returns (uint256 bookId)
    {
        // the pool id IS keccak(PoolKey): recomputing it proves these are the pool's own currencies
        PoolId pool = PoolId.wrap(keccak256(abi.encode(currency0, currency1, uint24(0x800000), tickSpacing, address(hook))));
        bookId = uint256(PoolId.unwrap(pool));
        (,,,,,, bool registered) = hook.cfgOf(pool);
        if (!registered || _books[bookId].token != address(0) || currency0 >= currency1) revert BadBook();
        _onlyEditor(bookId);
        Book storage b = _books[bookId];
        (b.token, b.quote, b.tokenIsC0) = tokenIsC0 ? (currency0, currency1, true) : (currency1, currency0, false);
        _setShape(b, ask, bid);
        _setFees(b, fees, true);
        emit BookCreated(bookId, b.token, b.quote);
        emit ShapeSet(bookId, ask, bid, 0, 0);
        emit FeesSet(bookId, b.fees);
    }

    function setShape(uint256 bookId, Side calldata ask, Side calldata bid, uint256 minAskX36, uint256 maxBidX36) external {
        _onlyEditor(bookId);
        Book storage b = _book(bookId);
        _setShape(b, ask, bid);
        (b.minAskX36, b.maxBidX36) = (minAskX36, maxBidX36);
        // a new shape applies from the next block's ladder (this block's stays as laid out)
        emit ShapeSet(bookId, ask, bid, minAskX36, maxBidX36);
    }

    /// The taker fee and the owner's cut: the pool owner or the admin. The platform's cut: the admin only.
    function setFees(uint256 bookId, Fees calldata fees) external {
        _onlyEditor(bookId);
        Book storage b = _book(bookId);
        _setFees(b, fees, msg.sender == hook.admin());
        emit FeesSet(bookId, b.fees);
    }

    function setPaused(uint256 bookId, bool paused) external {
        _onlyEditor(bookId);
        _book(bookId).paused = paused;
        emit Paused(bookId, paused);
    }

    function _setShape(Book storage b, Side calldata ask, Side calldata bid) internal {
        _checkSide(ask, false);
        _checkSide(bid, true);
        (b.ask, b.bid) = (ask, bid);
    }

    function _checkSide(Side calldata s, bool isBid) internal pure {
        if (s.levels > MAX_LEVELS || s.curve > SHRINK || s.deployBps > BPS) revert BadShape();
        // the deepest bid must stay above zero
        if (isBid && s.levels != 0 && uint256(s.firstBps) + uint256(s.stepBps) * (s.levels - 1) >= BPS) revert BadShape();
    }

    function _setFees(Book storage b, Fees calldata f, bool isAdmin) internal {
        if (f.takerFeeBps > MAX_TAKER_FEE_BPS || uint256(f.platformCutBps) + f.ownerCutBps > BPS) revert FeeTooHigh();
        uint16 platformCut = isAdmin ? f.platformCutBps : b.fees.platformCutBps;
        if (uint256(platformCut) + f.ownerCutBps > BPS) revert FeeTooHigh();
        b.fees = Fees({takerFeeBps: f.takerFeeBps, platformCutBps: platformCut, ownerCutBps: f.ownerCutBps});
    }

    function _book(uint256 bookId) internal view returns (Book storage b) {
        b = _books[bookId];
        if (b.token == address(0)) revert BadBook();
    }

    // ═════════════════════════════════════ prices ═════════════════════════════════════

    /// (block-open, spot) price of the token in quote, X36.
    function prices(uint256 bookId) public view returns (uint256 openX36, uint256 spotX36) {
        Book storage b = _book(bookId);
        (uint160 o, uint160 s) = hook.anchorOf(PoolId.wrap(bytes32(bookId)));
        (openX36, spotX36) = (_px(o, b.tokenIsC0), _px(s, b.tokenIsC0));
    }

    function _px(uint160 sqrtP, bool tokenIsC0) internal pure returns (uint256) {
        if (sqrtP == 0) return 0;
        uint256 p10 = FullMath.mulDiv(FullMath.mulDiv(sqrtP, sqrtP, Q96), P, Q96); // currency1 per currency0, X36
        if (tokenIsC0) return p10;
        return p10 == 0 ? type(uint256).max : FullMath.mulDiv(P, P, p10);
    }

    // ═════════════════════════════════════ shared inventory ═════════════════════════════════════

    /// Deposit either asset or both; shares are priced at the LOWER of the block-open and spot price for the token,
    /// so a depositor can never buy shares cheap off a price moved inside the block.
    function deposit(uint256 bookId, uint256 tokenAmount, uint256 quoteAmount, uint256 minShares) external nonReentrant returns (uint256 shares) {
        Book storage b = _book(bookId);
        uint256 tIn = tokenAmount == 0 ? 0 : _pull(b.token, msg.sender, tokenAmount);
        uint256 qIn = quoteAmount == 0 ? 0 : _pull(b.quote, msg.sender, quoteAmount);
        (uint256 o, uint256 s) = prices(bookId);
        uint256 px = o < s ? o : s;
        uint256 value = qIn + FullMath.mulDiv(tIn, px, P);
        if (b.totalShares == 0) {
            if (value <= DEAD_SHARES) revert Nothing();
            shares = value - DEAD_SHARES;
            sharesOf[bookId][address(0)] = DEAD_SHARES; // first-depositor inflation guard
            b.totalShares = DEAD_SHARES;
        } else {
            uint256 vaultValue = b.quoteBal + FullMath.mulDiv(b.tokenBal, px, P);
            if (vaultValue == 0) revert BadBook();
            shares = FullMath.mulDiv(value, b.totalShares, vaultValue);
        }
        if (shares == 0 || shares < minShares) revert Slippage(shares, minShares);
        b.totalShares += shares;
        sharesOf[bookId][msg.sender] += shares;
        b.tokenBal = _u128(b.tokenBal + tIn);
        b.quoteBal = _u128(b.quoteBal + qIn);
        emit Deposited(bookId, msg.sender, tIn, qIn, shares);
    }

    /// Withdraw a share of BOTH assets, pro rata (no price involved).
    function withdraw(uint256 bookId, uint256 shares, uint256 minToken, uint256 minQuote, address to)
        external
        nonReentrant
        returns (uint256 tokenOut, uint256 quoteOut)
    {
        Book storage b = _book(bookId);
        uint256 mine = sharesOf[bookId][msg.sender];
        if (shares == 0 || shares > mine) revert Nothing();
        tokenOut = FullMath.mulDiv(b.tokenBal, shares, b.totalShares);
        quoteOut = FullMath.mulDiv(b.quoteBal, shares, b.totalShares);
        if (tokenOut < minToken || quoteOut < minQuote) revert Slippage(tokenOut + quoteOut, minToken + minQuote);
        sharesOf[bookId][msg.sender] = mine - shares;
        b.totalShares -= shares;
        b.tokenBal -= uint128(tokenOut);
        b.quoteBal -= uint128(quoteOut);
        if (tokenOut != 0) _push(b.token, to, tokenOut);
        if (quoteOut != 0) _push(b.quote, to, quoteOut);
        emit Withdrawn(bookId, msg.sender, tokenOut, quoteOut, shares);
    }

    // ═════════════════════════════════════ the ladder ═════════════════════════════════════

    struct Ladder {
        uint256 anchorX36;
        uint256 snap;
        uint256 used;
        uint256 cap; // what the inventory can actually pay out on this side
    }

    function _ladder(Book storage b, bool buy, uint256 openX36, uint256 spotX36) internal view returns (Ladder memory l) {
        bool fresh = b.epoch != block.number;
        if (buy) {
            l.anchorX36 = openX36 > spotX36 ? openX36 : spotX36;
            l.snap = fresh ? uint256(b.tokenBal) * b.ask.deployBps / BPS : b.snapAsk;
            l.used = fresh ? 0 : b.usedAsk;
            l.cap = b.tokenBal;
        } else {
            l.anchorX36 = openX36 < spotX36 ? openX36 : spotX36;
            l.snap = fresh ? uint256(b.quoteBal) * b.bid.deployBps / BPS : b.snapBid;
            l.used = fresh ? 0 : b.usedBid;
            l.cap = b.quoteBal;
        }
    }

    function _weight(Side memory s, uint256 i) internal pure returns (uint256 w, uint256 total) {
        uint256 n = s.levels;
        if (s.curve == GROW) return (i + 1, n * (n + 1) / 2);
        if (s.curve == SHRINK) return (n - i, n * (n + 1) / 2);
        return (1, n);
    }

    function _levelPrice(Book storage b, bool buy, uint256 anchorX36, uint256 i) internal view returns (uint256 p) {
        if (buy) {
            p = anchorX36 * (BPS + b.ask.firstBps + b.ask.stepBps * i) / BPS;
            if (p < b.minAskX36) p = b.minAskX36;
        } else {
            p = anchorX36 * (BPS - b.bid.firstBps - b.bid.stepBps * i) / BPS;
            if (b.maxBidX36 != 0 && p > b.maxBidX36) p = b.maxBidX36;
        }
    }

    /// Walk the ladder for `amountIn`. buy: quote in, tokens out (asks); sell: tokens in, quote out (bids).
    /// Returns the gross output (before the taker fee), the input it consumes, and the ladder units consumed.
    function _walk(Book storage b, bool buy, uint256 amountIn, Ladder memory l)
        internal
        view
        returns (uint256 outGross, uint256 used)
    {
        if (l.anchorX36 == 0 || l.anchorX36 == type(uint256).max) return (0, 0);
        Side memory s = buy ? b.ask : b.bid;
        uint256 left = amountIn;
        uint256 cum;
        uint256 pos = l.used; // ladder units already taken this block (tokens on asks, quote on bids)
        for (uint256 i; i < s.levels && left != 0; ++i) {
            (uint256 w, uint256 W) = _weight(s, i);
            uint256 start = cum;
            cum += l.snap * w / W;
            if (pos >= cum) continue;
            uint256 avail = cum - (pos > start ? pos : start);
            if (outGross + avail > l.cap) avail = l.cap > outGross ? l.cap - outGross : 0;
            if (avail == 0) break;
            uint256 p = _levelPrice(b, buy, l.anchorX36, i);
            if (p == 0) break;
            uint256 take;
            uint256 cost;
            if (buy) {
                // tokens, paying quote at p (rounded UP against the taker)
                take = FullMath.mulDiv(left, P, p);
                if (take > avail) take = avail;
                if (take == 0) break;
                cost = FullMath.mulDivRoundingUp(take, p, P);
                if (cost > left) {
                    take -= 1;
                    cost = FullMath.mulDivRoundingUp(take, p, P);
                }
            } else {
                // quote, paid for tokens at p (tokens rounded UP against the taker)
                take = FullMath.mulDiv(left, p, P);
                if (take > avail) take = avail;
                if (take == 0) break;
                cost = FullMath.mulDivRoundingUp(take, P, p);
            }
            if (take == 0 || cost > left) break;
            left -= cost;
            used += cost;
            outGross += take;
            pos += take;
        }
    }

    /// What `amountIn` would buy/sell right now: (net output after the taker fee, input consumed). Unused input is
    /// refunded by `swap`.
    function quote(uint256 bookId, bool buy, uint256 amountIn) external view returns (uint256 out, uint256 used) {
        Book storage b = _book(bookId);
        if (b.paused) return (0, 0);
        (uint256 o, uint256 s) = prices(bookId);
        uint256 outGross;
        (outGross, used) = _walk(b, buy, amountIn, _ladder(b, buy, o, s));
        out = outGross - outGross * b.fees.takerFeeBps / BPS;
    }

    /// The live ladder for display: prices (X36) and remaining sizes per level (tokens on asks, quote on bids).
    function ladder(uint256 bookId, bool buy) external view returns (uint256[] memory pricesX36, uint256[] memory remaining) {
        Book storage b = _book(bookId);
        (uint256 o, uint256 s) = prices(bookId);
        Ladder memory l = _ladder(b, buy, o, s);
        Side memory sd = buy ? b.ask : b.bid;
        pricesX36 = new uint256[](sd.levels);
        remaining = new uint256[](sd.levels);
        uint256 cum;
        for (uint256 i; i < sd.levels; ++i) {
            (uint256 w, uint256 W) = _weight(sd, i);
            uint256 start = cum;
            cum += l.snap * w / W;
            pricesX36[i] = _levelPrice(b, buy, l.anchorX36, i);
            remaining[i] = l.used >= cum ? 0 : cum - (l.used > start ? l.used : start);
        }
    }

    // ═════════════════════════════════════ fills ═════════════════════════════════════

    /// Fill against the book. buy = pay quote, get tokens. Pulls `amountIn` from the caller, fills what the ladder
    /// offers, refunds the unused input to `refundTo`, and pays the output (after the taker fee) to `to`.
    function swap(uint256 bookId, bool buy, uint256 amountIn, uint256 minOut, address to, address refundTo)
        external
        nonReentrant
        returns (uint256 out, uint256 used)
    {
        Book storage b = _book(bookId);
        if (b.paused) revert PausedBook();
        (address tin, address tout) = buy ? (b.quote, b.token) : (b.token, b.quote);
        uint256 got = _pull(tin, msg.sender, amountIn); // measured: a taxed token lands short
        (uint256 o, uint256 s) = prices(bookId);
        Ladder memory l = _ladder(b, buy, o, s);
        if (b.epoch != block.number) {
            // first touch this block: lay both sides' ladders from the inventory as it stands now
            b.epoch = uint64(block.number);
            b.usedAsk = 0;
            (b.snapAsk, b.snapBid) = (uint128(uint256(b.tokenBal) * b.ask.deployBps / BPS), uint128(uint256(b.quoteBal) * b.bid.deployBps / BPS));
            if (b.usedBid != 0) b.usedBid = 0;
        }
        uint256 outGross;
        (outGross, used) = _walk(b, buy, got, l);
        uint256 fee = outGross * b.fees.takerFeeBps / BPS;
        out = outGross - fee;
        if (out < minOut) revert Slippage(out, minOut);
        uint256 feePlatform = fee * b.fees.platformCutBps / BPS;
        uint256 feeOwner = fee * b.fees.ownerCutBps / BPS;
        // the depositors keep (fee - feePlatform - feeOwner): it never leaves the inventory
        uint256 leaving = out + feePlatform + feeOwner;
        if (buy) {
            b.usedAsk += uint192(outGross);
            (b.tokenBal, b.quoteBal) = (b.tokenBal - uint128(leaving), _u128(uint256(b.quoteBal) + used));
        } else {
            b.usedBid += outGross;
            (b.quoteBal, b.tokenBal) = (b.quoteBal - uint128(leaving), _u128(uint256(b.tokenBal) + used));
        }
        if (feePlatform != 0) owed[hook.platformRecipient()][tout] += feePlatform;
        if (feeOwner != 0) owed[_owner(bookId)][tout] += feeOwner;
        if (out != 0) _push(tout, to, out);
        if (got > used) _push(tin, refundTo, got - used);
        emit Filled(bookId, msg.sender, buy, used, out, fee);
    }

    function claim(address asset) external nonReentrant returns (uint256 amount) {
        return _claim(msg.sender, asset);
    }

    /// Pays a recipient its fee cuts (permissionless: the money only goes to the recipient).
    function claimFor(address recipient, address asset) external nonReentrant returns (uint256 amount) {
        return _claim(recipient, asset);
    }

    function _claim(address to, address asset) internal returns (uint256 amount) {
        amount = owed[to][asset];
        if (amount == 0) revert Nothing();
        owed[to][asset] = 0;
        _push(asset, to, amount);
        emit Claimed(to, asset, amount);
    }

    // ═════════════════════════════════════ views ═════════════════════════════════════

    function bookOf(uint256 bookId)
        external
        view
        returns (address token, address quote_, bool tokenIsC0, bool paused, Side memory ask, Side memory bid, Fees memory fees, uint256 tokenBal, uint256 quoteBal, uint256 totalShares)
    {
        Book storage b = _book(bookId);
        return (b.token, b.quote, b.tokenIsC0, b.paused, b.ask, b.bid, b.fees, b.tokenBal, b.quoteBal, b.totalShares);
    }

    function bands(uint256 bookId) external view returns (uint256 minAskX36, uint256 maxBidX36) {
        Book storage b = _book(bookId);
        return (b.minAskX36, b.maxBidX36);
    }

    // ═════════════════════════════════════ token plumbing ═════════════════════════════════════

    function _u128(uint256 x) internal pure returns (uint128) {
        if (x > type(uint128).max) revert BadBook();
        return uint128(x);
    }

    function _pull(address token, address from, uint256 amount) internal returns (uint256 received) {
        uint256 b0 = _bal(token);
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
        received = _bal(token) - b0;
    }

    function _push(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function _bal(address token) internal view returns (uint256) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || r.length < 32) revert TransferFailed();
        return abi.decode(r, (uint256));
    }
}
