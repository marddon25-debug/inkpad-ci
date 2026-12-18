// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title UniOraclePool: one price for a multi-chain token, on every chain
/// @notice A multi-chain UniPad token has ONE market: its home pool. On every other chain this contract fills trades
/// instantly at the home price, against inventory held here, and UniPad's keeper replays each fill onto the home pool
/// within seconds, so the home price (= every chain's price) moves exactly as if the trade had happened on home.
///
/// How a fill is priced:
///  - The taker brings a quote signed (EIP-712) by `signer`: the home pool's reserves in this chain's units, the index
///    of the last fill here that the home pool already includes (`mirrored`), a fee, a lifetime of seconds, a nonce.
///  - Fills made here since `mirrored` are applied on top of the signed reserves, so a trade here moves the price here
///    at once, exactly as the same trades on home would (x*y=k, fee off the input on buys, off the output on sells).
///  - A quote is good for one fill, by its taker, before it expires.
///
/// Who owns what:
///  - The inventory (tokens + this chain's gas coin) belongs to the LPs (`deposit` / `withdraw`, pro rata, like a v2
///    pair's liquidity, counted net of the keeper's obligations so LPs come and go while trading continues). The
///    trading price never comes from the inventory ratio.
///  - Each fill creates an obligation for the keeper, who executed it on home: after a buy the keeper owes the pool the
///    tokens paid out and is owed the gas coin taken in (minus the LP fee); after a sell the reverse. `settle` moves
///    the obligations of the fills it has mirrored (`settle(upTo)`), so the LPs' inventory returns to where it was plus
///    the LP fee. Obligations left unsettled for `OBLIGATION_TTL` lapse, and the LPs keep what the pool holds.
///
/// Limits: per fill, per window (outflows, in both assets), and the fill's price impact on the home pool (bigger
/// trades go to home). A leaked signer key can lose at most the window limits until someone pauses; the `guardian` (a
/// watchdog key that can ONLY pause) pauses on the first fill priced away from home. A leak never touches the token's
/// routes or the home lock. The owner pauses and unpauses, rotates the signer, keeper and guardian, and sets limits; it
/// cannot move inventory or obligations.
contract UniOraclePool is EIP712, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Quote {
        address taker;
        uint256 tokenReserve; // home pool's token reserve (token units)
        uint256 quoteReserve; // home pool's quote reserve, in this chain's gas coin (wei)
        uint64 mirrored; // fills here up to this index are already in the home reserves
        uint64 issuedAt;
        uint64 expiry;
        uint16 feeBps; // home fee + spread, charged on this fill
        uint8 side; // 1 = buy, 2 = sell: a quote is not an option on both directions
        uint256 maxIn; // the most this fill may put in (gas coin for a buy, tokens for a sell)
        uint256 nonce;
    }

    struct Limits {
        uint128 maxFillTokens; // tokens out (buy) or in (sell) per fill
        uint128 maxFillQuote; // gas coin in (buy) or out (sell) per fill
        uint128 windowTokensOut; // tokens paid out per window
        uint128 windowQuoteOut; // gas coin paid out per window
        uint32 window; // seconds
        uint32 maxTtl; // longest quote lifetime accepted, seconds
        uint16 maxImpactBps; // a fill's price impact on the home reserves, at most
        uint16 minFeeBps; // a quote's fee, at least
        uint16 lpFeeBps; // the part of the fee the LPs keep
    }

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address taker,uint256 tokenReserve,uint256 quoteReserve,uint64 mirrored,uint64 issuedAt,uint64 expiry,uint16 feeBps,uint8 side,uint256 maxIn,uint256 nonce)"
    );
    uint256 public constant OBLIGATION_TTL = 6 hours;
    uint256 internal constant BPS = 10_000;

    IERC20 public immutable token;
    address public signer;
    address public keeper;
    address public guardian;
    bool public paused;
    Limits public limits;

    uint64 public fills;
    uint64 public lastFillAt;
    mapping(uint64 => int256) public cumTokensOut; // after fill i: tokens out of the curve so far (sells negative)
    mapping(uint64 => int256) public cumQuoteIn; // after fill i: gas coin into the curve so far (sells negative)
    // obligations per fill, cumulative: after fill i the keeper owes the pool cumOwedTokens[i] tokens (< 0: the pool owes
    // the keeper) and the pool owes the keeper cumOwedQuote[i] gas coin (< 0: the keeper owes the pool)
    mapping(uint64 => int256) public cumOwedTokens;
    mapping(uint64 => int256) public cumOwedQuote;
    uint64 public settledUpTo;
    mapping(bytes32 => bool) public used;

    uint64 public windowAt; // when the buckets below were last updated
    uint128 public windowTokens; // outflow "in the bucket", draining linearly over `window` seconds
    uint128 public windowQuote;

    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;

    event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 fee, uint64 mirrored, address to);
    event Settled(uint64 upTo, int256 tokens, int256 quote);
    event ObligationsLapsed(int256 tokens, int256 quote);
    event Deposit(address indexed lp, uint256 tokens, uint256 quote, uint256 shares);
    event Withdraw(address indexed lp, uint256 tokens, uint256 quote, uint256 shares);
    event SignerSet(address signer);
    event KeeperSet(address keeper);
    event PausedSet(bool paused);
    event GuardianSet(address guardian);
    event LimitsSet(Limits limits);

    error Paused();
    error BadQuote(string why);
    error Slippage();
    error TooLarge(string what);
    error NoInventory();
    error NotKeeper();
    error Unsettled();
    error BadAmount();
    error SendFailed();
    error NotGuardian();

    constructor(IERC20 token_, address owner_, address signer_, address keeper_, Limits memory limits_)
        EIP712("UniOraclePool", "1")
        Ownable(owner_)
    {
        if (address(token_) == address(0) || signer_ == address(0) || keeper_ == address(0)) revert BadAmount();
        token = token_;
        signer = signer_;
        keeper = keeper_;
        _setLimits(limits_);
        emit SignerSet(signer_);
        emit KeeperSet(keeper_);
    }

    receive() external payable {
        revert BadAmount(); // gas coin only enters through buy / deposit / settle
    }

    // ───────────────────────────── trading ─────────────────────────────

    /// @notice Buy tokens with this chain's gas coin at the home price.
    function buy(Quote calldata q, bytes calldata sig, uint256 minOut, address to) external payable nonReentrant returns (uint256 out) {
        if (q.side != 1 || msg.value > q.maxIn) revert BadQuote("side");
        (uint256 T, uint256 Q) = _accept(q, sig);
        uint256 fee = (msg.value * q.feeBps) / BPS;
        uint256 inNet = msg.value - fee;
        out = (T * inNet) / (Q + inNet);
        if (out == 0 || out < minOut) revert Slippage();
        if (out > limits.maxFillTokens || msg.value > limits.maxFillQuote) revert TooLarge("fill");
        if (out * BPS > T * limits.maxImpactBps) revert TooLarge("impact");
        if (out > token.balanceOf(address(this))) revert NoInventory();
        _window(out, 0);
        uint256 lpFee = (msg.value * limits.lpFeeBps) / BPS;
        _record(int256(out), int256(inNet), int256(out), int256(msg.value - lpFee));
        token.safeTransfer(to, out);
        emit Fill(fills, msg.sender, true, msg.value, out, fee, q.mirrored, to);
    }

    /// @notice Sell tokens for this chain's gas coin at the home price.
    function sell(Quote calldata q, bytes calldata sig, uint256 amountIn, uint256 minOut, address to) external nonReentrant returns (uint256 out) {
        if (q.side != 2 || amountIn > q.maxIn) revert BadQuote("side");
        (uint256 T, uint256 Q) = _accept(q, sig);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 got = token.balanceOf(address(this)) - before;
        if (got == 0) revert BadAmount();
        uint256 gross = (Q * got) / (T + got);
        uint256 fee = (gross * q.feeBps) / BPS;
        out = gross - fee;
        if (out == 0 || out < minOut) revert Slippage();
        if (got > limits.maxFillTokens || out > limits.maxFillQuote) revert TooLarge("fill");
        if (got * BPS > T * limits.maxImpactBps) revert TooLarge("impact");
        if (out > address(this).balance) revert NoInventory();
        _window(0, out);
        uint256 lpFee = (gross * limits.lpFeeBps) / BPS;
        _record(-int256(got), -int256(gross), -int256(got), -int256(out + lpFee));
        _send(to, out);
        emit Fill(fills, msg.sender, false, got, out, fee, q.mirrored, to);
    }

    /// @notice The reserves a quote prices against right now: the signed home reserves plus every fill here the home
    /// pool does not include yet. Reverts like a fill would on a bad index.
    function reservesFor(uint256 tokenReserve, uint256 quoteReserve, uint64 mirrored) public view returns (uint256 T, uint256 Q) {
        if (mirrored > fills) revert BadQuote("mirrored");
        int256 t = int256(tokenReserve) - (cumTokensOut[fills] - cumTokensOut[mirrored]);
        int256 qq = int256(quoteReserve) + (cumQuoteIn[fills] - cumQuoteIn[mirrored]);
        if (t <= 0 || qq <= 0) revert BadQuote("reserves");
        return (uint256(t), uint256(qq));
    }

    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(QUOTE_TYPEHASH, q.taker, q.tokenReserve, q.quoteReserve, q.mirrored, q.issuedAt, q.expiry, q.feeBps, q.side, q.maxIn, q.nonce))
        );
    }

    function _accept(Quote calldata q, bytes calldata sig) internal returns (uint256 T, uint256 Q) {
        if (paused) revert Paused();
        if (q.taker != msg.sender) revert BadQuote("taker");
        if (block.timestamp < q.issuedAt || block.timestamp > q.expiry) revert BadQuote("expired");
        if (q.expiry - q.issuedAt > limits.maxTtl) revert BadQuote("ttl");
        if (q.feeBps < limits.minFeeBps || q.feeBps >= BPS) revert BadQuote("fee");
        bytes32 d = quoteDigest(q);
        if (used[d]) revert BadQuote("used");
        if (ECDSA.recover(d, sig) != signer) revert BadQuote("signer");
        used[d] = true;
        return reservesFor(q.tokenReserve, q.quoteReserve, q.mirrored);
    }

    function _record(int256 tokensOut, int256 quoteIn, int256 owedT, int256 owedQ) internal {
        uint64 id = fills + 1;
        cumTokensOut[id] = cumTokensOut[id - 1] + tokensOut;
        cumQuoteIn[id] = cumQuoteIn[id - 1] + quoteIn;
        cumOwedTokens[id] = cumOwedTokens[id - 1] + owedT;
        cumOwedQuote[id] = cumOwedQuote[id - 1] + owedQ;
        fills = id;
        lastFillAt = uint64(block.timestamp);
    }

    /// Outflow limits as leaky buckets (drain linearly over `window`): no reset edge to double up on. A burst is at
    /// most the cap; any `window` seconds see at most 2x the cap (a full bucket, then its refill).
    function _window(uint256 tokensOut, uint256 quoteOut) internal {
        uint256 w = limits.window;
        uint256 el = block.timestamp - windowAt;
        uint256 keep = el >= w ? 0 : w - el;
        uint256 t = (uint256(windowTokens) * keep) / w + tokensOut;
        uint256 q = (uint256(windowQuote) * keep) / w + quoteOut;
        if (t > limits.windowTokensOut || q > limits.windowQuoteOut) revert TooLarge("window");
        windowAt = uint64(block.timestamp);
        windowTokens = uint128(t);
        windowQuote = uint128(q);
    }

    // ───────────────────────────── the keeper's settlement ─────────────────────────────

    /// @notice Net obligations of the fills not settled yet (what `settle(fills)` would move).
    function owedTokens() public view returns (int256) {
        return cumOwedTokens[fills] - cumOwedTokens[settledUpTo];
    }

    function owedQuote() public view returns (int256) {
        return cumOwedQuote[fills] - cumOwedQuote[settledUpTo];
    }

    /// @notice Move exactly the net obligations of fills settledUpTo+1 .. upTo (the ones the keeper has mirrored on
    /// home), so fills arriving meanwhile never block settlement. Tokens the keeper owes are pulled from it (approve
    /// first); gas coin it owes comes as msg.value, exactly.
    function settle(uint64 upTo) external payable nonReentrant {
        if (msg.sender != keeper) revert NotKeeper();
        if (upTo <= settledUpTo || upTo > fills) revert BadAmount();
        int256 t = cumOwedTokens[upTo] - cumOwedTokens[settledUpTo];
        int256 q = cumOwedQuote[upTo] - cumOwedQuote[settledUpTo];
        settledUpTo = upTo;
        if (q < 0) {
            if (msg.value != uint256(-q)) revert BadAmount();
        } else if (msg.value != 0) revert BadAmount();
        if (t > 0) token.safeTransferFrom(msg.sender, address(this), uint256(t));
        else if (t < 0) token.safeTransfer(msg.sender, uint256(-t));
        if (q > 0) _send(msg.sender, uint256(q));
        emit Settled(upTo, t, q);
    }

    /// @notice Obligations the keeper left unsettled for OBLIGATION_TTL after the last fill lapse: the LPs keep what
    /// the pool holds (they sold or bought at the home price), and can withdraw. Anyone may call it.
    function lapseObligations() external {
        if (settledUpTo == fills) return;
        if (block.timestamp < uint256(lastFillAt) + OBLIGATION_TTL) revert Unsettled();
        emit ObligationsLapsed(owedTokens(), owedQuote());
        settledUpTo = fills;
    }

    // ───────────────────────────── liquidity ─────────────────────────────

    uint256 public constant DEAD_SHARES = 1e6; // locked forever by the first deposit (no share-price inflation)

    /// @notice The LPs' assets: what the pool holds, net of what it owes the keeper, plus what the keeper owes it.
    /// Obligations from fills not settled yet are counted, so LPs come and go while trading continues.
    function lpAssets() public view returns (uint256 tokens, uint256 quote) {
        int256 t = int256(token.balanceOf(address(this))) + owedTokens();
        int256 q = int256(address(this).balance) - owedQuote();
        tokens = t > 0 ? uint256(t) : 0;
        quote = q > 0 ? uint256(q) : 0;
    }

    /// What the pool must keep for the keeper: the worst case over every unsettled prefix (settle pays a prefix), so a
    /// withdrawal can never leave a `settle(upTo)` unpayable. Bounded to 64 unsettled fills (the keeper settles each
    /// tick); past that, withdrawals wait.
    function keeperReserve() public view returns (uint256 tokens, uint256 quote) {
        uint64 a = settledUpTo;
        if (fills - a > 64) revert Unsettled();
        int256 t0 = cumOwedTokens[a];
        int256 q0 = cumOwedQuote[a];
        int256 maxT;
        int256 maxQ;
        for (uint64 k = a + 1; k <= fills; k++) {
            int256 t = t0 - cumOwedTokens[k]; // tokens the pool owes the keeper up to k
            int256 q = cumOwedQuote[k] - q0; // gas coin the pool owes the keeper up to k
            if (t > maxT) maxT = t;
            if (q > maxQ) maxQ = q;
        }
        return (uint256(maxT), uint256(maxQ));
    }

    /// @notice Add inventory: tokens (approve first) and gas coin as msg.value. The first deposit sets the ratio and
    /// locks DEAD_SHARES; a later one gets shares for the smaller side and the excess of the other comes back, so a
    /// deposit off the pool's ratio is never a donation. `minShares` guards against the balances moving first.
    function deposit(uint256 tokens, uint256 minShares) external payable nonReentrant returns (uint256 shares) {
        (uint256 T, uint256 Q) = lpAssets();
        Q -= msg.value > Q ? Q : msg.value; // lpAssets already counts this deposit's gas coin
        uint256 before = token.balanceOf(address(this));
        if (tokens > 0) token.safeTransferFrom(msg.sender, address(this), tokens);
        uint256 got = token.balanceOf(address(this)) - before;
        if (got == 0 || msg.value == 0) revert BadAmount(); // inventory is always two-sided
        uint256 useT = got;
        uint256 useQ = msg.value;
        if (totalShares == 0) {
            shares = got + msg.value;
            if (shares <= DEAD_SHARES * 1000) revert BadAmount();
            totalShares = DEAD_SHARES;
            sharesOf[address(0xdead)] = DEAD_SHARES;
            shares -= DEAD_SHARES;
        } else {
            if (T == 0 || Q == 0) revert BadAmount();
            uint256 byT = (got * totalShares) / T;
            uint256 byQ = (msg.value * totalShares) / Q;
            shares = byT < byQ ? byT : byQ;
            useT = _ceilDiv(shares * T, totalShares);
            useQ = _ceilDiv(shares * Q, totalShares);
            if (useT > got) useT = got;
            if (useQ > msg.value) useQ = msg.value;
        }
        if (shares == 0 || shares < minShares) revert BadAmount();
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        if (got > useT) token.safeTransfer(msg.sender, got - useT);
        if (msg.value > useQ) _send(msg.sender, msg.value - useQ);
        emit Deposit(msg.sender, useT, useQ, shares);
    }

    /// @notice Take out a pro-rata share of the LPs' assets, any time (paused or not). The payout is capped at what the
    /// pool holds beyond the keeper's reserve; `minTokens` / `minQuote` make a capped payout revert instead (wait for
    /// the next settle to get the full share).
    function withdraw(uint256 shares, uint256 minTokens, uint256 minQuote) external nonReentrant returns (uint256 tokens, uint256 quote) {
        if (shares == 0 || shares > sharesOf[msg.sender]) revert BadAmount();
        (uint256 T, uint256 Q) = lpAssets();
        tokens = (T * shares) / totalShares;
        quote = (Q * shares) / totalShares;
        (uint256 rT, uint256 rQ) = keeperReserve();
        uint256 balT = token.balanceOf(address(this));
        uint256 balQ = address(this).balance;
        uint256 tFree = balT > rT ? balT - rT : 0;
        uint256 qFree = balQ > rQ ? balQ - rQ : 0;
        if (tokens > tFree) tokens = tFree;
        if (quote > qFree) quote = qFree;
        if (tokens < minTokens || quote < minQuote) revert Slippage();
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        if (tokens > 0) token.safeTransfer(msg.sender, tokens);
        if (quote > 0) _send(msg.sender, quote);
        emit Withdraw(msg.sender, tokens, quote, shares);
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }

    // ───────────────────────────── owner ─────────────────────────────

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice The guardian (or the owner) stops trading at once. Only the owner can resume.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        paused = true;
        emit PausedSet(true);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    function setSigner(address s) external onlyOwner {
        if (s == address(0)) revert BadAmount();
        signer = s;
        emit SignerSet(s);
    }

    function setKeeper(address k) external onlyOwner {
        if (k == address(0)) revert BadAmount();
        keeper = k;
        emit KeeperSet(k);
    }

    function setLimits(Limits calldata l) external onlyOwner {
        _setLimits(l);
    }

    function _setLimits(Limits memory l) internal {
        if (l.window == 0 || l.maxTtl == 0 || l.maxTtl > 60 || l.maxImpactBps == 0 || l.maxImpactBps > 2_000 || l.lpFeeBps > l.minFeeBps || l.minFeeBps >= BPS) {
            revert BadAmount();
        }
        limits = l;
        emit LimitsSet(l);
    }

    function _send(address to, uint256 amount) internal {
        if (to == address(0)) revert BadAmount();
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
    }
}
