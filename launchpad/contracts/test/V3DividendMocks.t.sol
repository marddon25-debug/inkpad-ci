// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IUniswapV3SwapCallback} from "../src/interfaces/IUniswapV3.sol";

// ═══════════════════════════════════════════════════════════════════════════════════════
//  STAND-INS FOR A V3 VENUE, AND AN HONEST STATEMENT OF WHAT THEY ARE
//
//  These are NOT a port of `UniswapV3Pool`. v3's real pricing is a tick-crossing loop over
//  storage that no mock reproduces, and pretending otherwise would make every number in
//  `V3Dividends.t.sol` an assertion about the mock. So fidelity is not their job:
//  `test/V3Dividends.t.sol`'s BSC-fork half runs the SAME router against Uniswap's own and
//  PancakeSwap's own factories, pools and quoters, and that is where "the price is right" is
//  established.
//
//  What these exist for is the half a fork cannot stage on demand: a fee-on-transfer payout
//  asset, a fee-on-transfer HOP asset, a pool whose book ends mid-swap, a quoter that
//  disagrees with its own pool, a pool that burns unbounded gas when priced, a pool whose
//  price is moved between the scan and the swap, and a caller forging a swap callback. Every
//  one of those is a SHAPE, and the shapes are exact even though the prices are toy.
//
//  FOUR behaviours are copied from the real pool deliberately, because the contract under
//  test depends on each of them:
//    1. output is transferred BEFORE the callback, and the input is checked AFTER it - which
//       is what gives a hostile output token a re-entrancy window;
//    2. a swap that runs out of book does NOT revert - it consumes part of the input and
//       reports the price limit as `sqrtPriceX96After`;
//    3. `swap` returns SIGNED deltas from the pool's side, positive for the leg it is owed;
//    4. THE PRICE THE POOL EXECUTES AT AND THE PRICE ITS `slot0` REPORTS ARE THE SAME PRICE,
//       and the pool takes its fee off the input the way `SwapMath` does. It is load-bearing:
//       the router bounds a conversion against a `slot0` READING rather than against a quote,
//       so a mock whose `slot0` was decorative would make every bound assertion vacuous.
//       These pools have infinite depth AT one price up to `maxIn`, which makes them the
//       impact-free case: a 0 bps bound must clear against them, and it is the fork half that
//       shows what impact does to that.
//
//       `nudgeSqrt` is what makes the pair of readings distinguishable, and that distinction
//       is the whole of R1: the router's bound is the slot0 the SCAN recorded, never the one
//       the swap reads, so a pool moved between the two must fail the bound rather than
//       redefine it. `setBurn` on the quoter is the same idea for gas - a mock quote costs
//       187,094 where a real candidate costs ~392,000, and a scan floor sized against the
//       cheap one is a floor no real scan fits inside.
// ═══════════════════════════════════════════════════════════════════════════════════════

uint160 constant MIN_SQRT_RATIO = 4295128739;
uint160 constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
uint256 constant Q96 = 1 << 96;

/// @dev A plain 18-decimal token that also RECORDS the gross of the last transfer it made.
/// That recording is what lets a test show the exact defect this router exists to remove: an
/// `amountOutMinimum` is checked against the number a pool sent, and `lastSent` is that
/// number, so a test can assert the periphery's bound would have passed while the recipient
/// was short.
contract SpyToken is ERC20 {
    uint256 public lastSent;
    /// bps taken off every transfer and burned. 0 = a plain ERC-20.
    uint16 public immutable feeBps;
    /// bps MINTED to the recipient on top of every transfer. The other direction, and the one
    /// a v3 pool will actually accept as an input: a pool's own check is
    /// `balanceBefore + amountIn <= balanceAfter`, which a token that delivers MORE passes and
    /// a token that delivers less cannot. Rebasing and reflection tokens land here.
    uint16 public bonusBps;
    bool private _inBonus;

    constructor(string memory n, string memory s, uint16 feeBps_) ERC20(n, s) {
        feeBps = feeBps_;
    }

    function setBonus(uint16 bps) external {
        bonusBps = bps;
    }

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }

    function _update(address from, address to, uint256 value) internal override {
        uint256 bonus;
        if (from != address(0) && to != address(0)) {
            lastSent = value;
            uint256 fee = (value * feeBps) / 10000;
            if (fee != 0) {
                super._update(from, address(0xdEaD), fee);
                value -= fee;
            }
            if (bonusBps != 0 && !_inBonus) bonus = (value * bonusBps) / 10000;
        }
        super._update(from, to, value);
        if (bonus != 0) {
            _inBonus = true;
            _mint(to, bonus);
            _inBonus = false;
        }
    }
}

/// @dev A token whose transfer re-enters an arbitrary target. Used to prove the swap callback
/// cannot be driven from outside an in-flight swap, and that `nonReentrant` holds.
contract HookToken is ERC20 {
    address public target;
    bytes public payload;
    bool public armed;
    /// Swallow the re-entrant call's revert instead of propagating it. That is the shape that
    /// tells `nonReentrant` apart from the callback guard: a hook that propagates kills the
    /// outer conversion either way, and a hook that swallows lets the outer conversion finish
    /// ONLY if the inner call was refused before it could touch anything.
    bool public swallow;

    constructor() ERC20("Hook", "HOOK") {}

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }

    function arm(address t, bytes calldata p, bool swallow_) external {
        target = t;
        payload = p;
        armed = true;
        swallow = swallow_;
    }

    /// @dev THE CALLER OF THE RE-ENTRANT CALL IS THIS CONTRACT, not whoever set it up, so this
    /// contract is the one that has to hold the input and grant the allowance. Getting that
    /// wrong is exactly how the previous re-entrancy test passed without ever reaching the
    /// guard it was named after: the nested call died on a missing allowance instead.
    function approveFor(address token, address spender) external {
        IERC20(token).approve(spender, type(uint256).max);
    }

    /// Set by the harness when the re-entrant call comes back; the test asserts on it.
    bool public reenterOk;
    bytes public reenterData;
    bool public reentered;

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed && from != address(0)) {
            armed = false; // one shot, so the pool's own legs do not recurse
            reentered = true;
            (bool ok, bytes memory d) = target.call(payload);
            reenterOk = ok;
            reenterData = d;
            if (!ok && !swallow) {
                assembly {
                    revert(add(d, 0x20), mload(d))
                }
            }
        }
    }
}

/// @dev The registry. `getPool` is the only thing `V3DividendRouter` derives a pool address
/// from, so this mapping is the whole of "which pools exist" for the unit half of the suite.
///
/// ONE PER VENUE. The multi-venue half of the suite builds two of these with DIFFERENT fee
/// ladders, exactly as BNB Chain has (Uniswap enables 3000 and not 2500, PancakeSwap the
/// reverse), and asserts that a router carrying one shared ladder cannot deploy against
/// either.
contract MockV3Factory {
    mapping(uint24 => int24) public feeAmountTickSpacing;
    mapping(address => mapping(address => mapping(uint24 => address))) internal _pool;

    function enable(uint24 fee, int24 spacing) external {
        feeAmountTickSpacing[fee] = spacing;
    }

    function register(address pool) external {
        MockV3Pool p = MockV3Pool(pool);
        _pool[p.token0()][p.token1()][p.fee()] = pool;
        _pool[p.token1()][p.token0()][p.fee()] = pool;
    }

    function getPool(address a, address b, uint24 fee) external view returns (address) {
        return _pool[a][b][fee];
    }

    function createPool(address, address, uint24) external pure returns (address) {
        revert("not used");
    }

    function owner() external pure returns (address) {
        return address(0);
    }
}

/// @dev One pool, at ONE price, with the venue's fee taken off the input.
///
/// The price is held as `sqrtPriceX96` - the number a real pool reports and the number the
/// router now bounds against - and the executed rate is DERIVED from it, so the two can never
/// drift apart by construction. `setRate(n, d)` is kept as the test-facing dial ("one `a` buys
/// n/d of `b`") and converted here; that is the only place the toy prices live.
///
/// Depth is a cliff at `maxIn` rather than a curve: input beyond it is NOT consumed, exactly
/// as a v3 pool that runs out of initialised ticks stops at the price limit rather than
/// reverting.
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;

    /// token1 per token0, as a real pool holds it.
    uint160 public sqrtPriceX96 = uint160(Q96);
    /// Book depth. See the note above.
    uint256 public maxIn = type(uint256).max;
    /// Reverts on `swap` and inside the quoter, like an uninitialised pool ("LOK") or an
    /// initialised one holding zero liquidity.
    bool public dead;
    /// Makes the QUOTER report a full fill for an input this pool will only partly consume.
    /// A real QuoterV2 cannot do this, because it simulates the real swap; it is here to test
    /// the `PartialFill` backstop independently of the filter that normally prevents it.
    bool public hideDepth;
    /// Makes pricing this pool burn gas without bound, the shape of a pool stuffed with
    /// pathological tick data.
    bool public grief;
    /// PANCAKESWAP'S ABI, NOT UNISWAP'S: `slot0`'s sixth word is a `uint32` there, because
    /// Pancake packs a protocol fee per token into it. Measured live at chain id 56, the
    /// PancakeSwap TSLAB/USDT 2500 pool returns 0x0c800c80 in that word. Decoding it as
    /// Uniswap's `uint8` REVERTS, which is why the router declares `slot0` with one return
    /// value; this flag is how the unit half proves that rather than taking it on trust.
    bool public pancakeAbi;

    constructor(address a, address b, uint24 fee_) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        fee = fee_;
    }

    /// @notice "one `a` buys n/d of `b`", converted into the sqrt price a pool would hold.
    function setRate(address a, uint256 n, uint256 d) public {
        // price is always token1 per token0, so invert when the caller quoted it the other way
        (uint256 num, uint256 den) = a == token0 ? (n, d) : (d, n);
        sqrtPriceX96 = uint160(Math.sqrt(Math.mulDiv(num, Q96 * Q96, den)));
    }

    function setSqrtPrice(uint160 p) external {
        sqrtPriceX96 = p;
    }

    /// @notice Move the price by `bps` on the SQUARE ROOT, the way an attacker moving a pool
    /// between the scan that chose it and the swap that uses it would.
    function nudgeSqrt(int256 bps) external {
        sqrtPriceX96 = uint160(uint256(int256(uint256(sqrtPriceX96)) * (10000 + bps) / 10000));
    }

    function setDepth(uint256 m) external {
        maxIn = m;
    }

    function setDead(bool v) external {
        dead = v;
    }

    function setHideDepth(bool v) external {
        hideDepth = v;
    }

    function setGrief(bool v) external {
        grief = v;
    }

    function setPancakeAbi(bool v) external {
        pancakeAbi = v;
    }

    function liquidity() external view returns (uint128) {
        return dead ? 0 : type(uint128).max;
    }

    /// @dev Two ABIs, one storage layout, chosen by `pancakeAbi`. The Uniswap shape is the
    /// default; the Pancake shape writes a value into the sixth word that does not fit a
    /// `uint8`, so a caller typed for Uniswap reverts in its own ABI decoder.
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint32, bool) {
        return (dead ? 0 : sqrtPriceX96, int24(0), 0, 0, 0, pancakeAbi ? uint32(0x0c800c80) : uint32(0), !dead);
    }

    /// @dev What this pool would do with `amountIn`, shared by `swap` and the quoter so the
    /// two can never silently disagree - the property a real QuoterV2 gets by simulating. The
    /// fee comes off the input first, exactly as `SwapMath.computeSwapStep` does it.
    function preview(uint256 amountIn, bool zeroForOne) public view returns (uint256 consumed, uint256 out) {
        consumed = amountIn > maxIn ? maxIn : amountIn;
        uint256 net = Math.mulDiv(consumed, 1e6 - fee, 1e6);
        uint256 p = sqrtPriceX96;
        out = zeroForOne
            ? Math.mulDiv(Math.mulDiv(net, p, Q96), p, Q96)
            : Math.mulDiv(Math.mulDiv(net, Q96, p), Q96, p);
    }

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1) {
        require(!dead, "LOK");
        require(amountSpecified > 0, "exact-output not modelled");
        (address tIn, address tOut) = zeroForOne ? (token0, token1) : (token1, token0);
        (uint256 consumed, uint256 out) = preview(uint256(amountSpecified), zeroForOne);
        require(consumed > 0 && out > 0, "AS");

        // Real order: pay the output, THEN read the input balance, THEN call back, THEN
        // check. The window between the output transfer and the check is where a hostile
        // output token gets to run.
        IERC20(tOut).transfer(recipient, out);
        uint256 before = IERC20(tIn).balanceOf(address(this));
        amount0 = zeroForOne ? int256(consumed) : -int256(out);
        amount1 = zeroForOne ? -int256(out) : int256(consumed);
        _fireCallback(amount0, amount1, data);
        require(IERC20(tIn).balanceOf(address(this)) >= before + consumed, "IIA");
        sqrtPriceLimitX96; // the mock does not walk a curve; see the file note
    }

    /// @dev The one line that differs between the two venues, isolated so the rest of the
    /// pool is literally the same code for both.
    function _fireCallback(int256 amount0, int256 amount1, bytes calldata data) internal virtual {
        IUniswapV3SwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
    }
}

/// @dev A pool that calls back under PANCAKESWAP'S name and reports PancakeSwap's `slot0`.
/// Byte-for-byte the same protocol with one different selector and one wider word, which is
/// exactly the trap: a router that implements only Uniswap's callback reverts inside every
/// swap this pool starts, and a router that decodes Uniswap's `slot0` cannot even read its
/// price.
contract MockPancakeV3Pool is MockV3Pool {
    constructor(address a, address b, uint24 fee_) MockV3Pool(a, b, fee_) {
        pancakeAbi = true;
    }

    function _fireCallback(int256 amount0, int256 amount1, bytes calldata data) internal override {
        IPancakeCallback(msg.sender).pancakeV3SwapCallback(amount0, amount1, data);
    }
}

interface IPancakeCallback {
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/// @dev QuoterV2's shape: NOT view, reverts when it cannot price, and reports
/// `sqrtPriceX96After` so a caller can tell a complete fill from a truncated one.
contract MockQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    address public immutable factory;
    uint256 public calls;

    /// @dev Gas this quoter burns per candidate, so a test can stage a scan that costs what a
    /// REAL scan costs. A mock quote is ~187k cheaper than the real thing, which is exactly
    /// how `scanFloor()` came to publish a number no real scan fits inside: the unit test that
    /// "proved" the self-heal proved it against a scan that cost nothing.
    uint256 public burnGas;

    constructor(address f) {
        factory = f;
    }

    function setBurn(uint256 g) external {
        burnGas = g;
    }

    /// @dev Burn approximately `burnGas` in THIS frame, one storage-shaped step at a time.
    function _burn() internal view {
        uint256 target = burnGas;
        if (target == 0) return;
        uint256 start = gasleft();
        uint256 x = 1;
        while (start - gasleft() < target) {
            x = uint256(keccak256(abi.encode(x, start)));
        }
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory p)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)
    {
        calls++;
        _burn();
        address a = MockV3Factory(factory).getPool(p.tokenIn, p.tokenOut, p.fee);
        require(a != address(0), "no pool");
        MockV3Pool pool = MockV3Pool(a);
        // The real quoter's own failure mode for a pool that gives it nothing to parse.
        require(!pool.dead(), "Unexpected error");
        if (pool.grief()) {
            // Burn everything we were given, the way a pool stuffed with pathological tick
            // data burns it: one storage-shaped step at a time, with no bound this caller
            // can see. A capped call turns it into one skipped tier.
            uint256 x = 1;
            for (uint256 i; i < 1e9; i++) {
                x = uint256(keccak256(abi.encode(x, i)));
            }
            revert("griefed");
        }
        bool zeroForOne = pool.token0() == p.tokenIn;
        uint160 limit = p.sqrtPriceLimitX96 == 0
            ? (zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1)
            : p.sqrtPriceLimitX96;
        (uint256 consumed, uint256 out) = pool.preview(p.amountIn, zeroForOne);
        require(out > 0, "AS");
        bool truncated = consumed < p.amountIn && !pool.hideDepth();
        return (out, truncated ? limit : pool.sqrtPriceX96(), 0, 0);
    }
}

/// @dev A quoter that belongs to a DIFFERENT factory. One test: a venue whose pricer does not
/// belong to the same v3 deployment as its pools must not deploy.
contract ForeignQuoter {
    address public immutable factory;

    constructor(address f) {
        factory = f;
    }

    function quoteExactInputSingle(MockQuoterV2.QuoteExactInputSingleParams memory)
        external
        pure
        returns (uint256, uint160, uint32, uint256)
    {
        return (1, 1 << 96, 0, 0);
    }
}

/// @dev The pad, asked for one thing.
contract MockPad {
    address public factory;

    constructor(address f) {
        factory = f;
    }
}
