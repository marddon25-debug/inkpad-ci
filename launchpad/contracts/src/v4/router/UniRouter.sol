// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

interface IUniV2Pair {
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IUniV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// A UniPad venue: PadV4Venue / ArcV4 venue / LaunchRouter shape. It pulls `amountIn` from the caller and pays `to`.
/// Routing a UniPad token THROUGH its venue (not around it to the pool) keeps the creator tax and the venue's own
/// settlement (a v3 pad token's sell tax is settled by its LaunchRouter, not by the token).
/// UniBook (src/v4/unipool/UniBook.sol): a shared, self-running order book on a UniPool.
interface IUniBook {
    function swap(uint256 bookId, bool buy, uint256 amountIn, uint256 minOut, address to, address refundTo)
        external
        returns (uint256 out, uint256 used);
}

interface IUniPadVenue {
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

/// The two Permit2 entry points the router uses (AllowanceTransfer).
interface IPermit2Lite {
    struct PermitDetails {
        address token;
        uint160 amount;
        uint48 expiration;
        uint48 nonce;
    }

    struct PermitSingle {
        PermitDetails details;
        address spender;
        uint256 sigDeadline;
    }

    function permit(address owner, PermitSingle calldata permitSingle, bytes calldata signature) external;
    function transferFrom(address from, address to, uint160 amount, address token) external;
}

/// @title UniRouter - UniPad's own swap router.
/// @notice Exact-in split + multi-hop routes across Uniswap v4 pools (any hook), v3 and v2 forks and UniPad venues,
///         and exact-out on single paths. The platform fee goes straight from the payer (fee on input) or out of the
///         proceeds (fee on output) to the immutable fee wallet, at `feeBps` (admin-set any time, hard cap 1%).
/// @dev    Lean by construction, which is where the gas under Universal Router comes from:
///         - the input moves ONCE, payer -> pool (v2 pair / v3 callback / PoolManager settle), never via the router;
///         - consecutive v4 hops, and every split leg, run inside ONE PoolManager unlock, so intermediate v4 amounts
///           are deltas, not transfers;
///         - no command interpreter: one typed struct, decoded once;
///         - one storage read of admin state (fee packed with the admin), and no event of its own (the PoolManager /
///           ERC-20 / ERC-6909 events already record every leg and every fee).
///         The router holds nothing between transactions. Every amount it forwards is MEASURED where a token can
///         charge a transfer tax (v2 input = pair balance - reserve; amounts parked on the router = its balance), and
///         min-out can be checked on the recipient's balance delta (`F_MEASURE_OUT`) for taxed outputs.
contract UniRouter is IUnlockCallback {
    // ── hop kinds ──
    uint8 internal constant V2 = 0;
    uint8 internal constant V3 = 1;
    uint8 internal constant V4 = 2;
    uint8 internal constant VENUE = 3;
    uint8 internal constant BOOK = 4;
    /// An allowlisted aggregator / venue called with prebuilt calldata (`pool` = target, `hooks` = spender to approve
    /// or 0 for the target, `hookData` = calldata). Its output must land on this router; it is measured, never trusted.
    uint8 internal constant EXTERNAL = 5;
    uint256 public constant VERSION = 2;

    // ── route flags ──
    /// fee taken from the OUTPUT (sells into USDC), else from the input
    uint8 public constant F_FEE_ON_OUT = 1;
    /// pull the payer's input through Permit2 (else plain ERC-20 allowance to this router)
    uint8 public constant F_PERMIT2 = 2;
    /// min-out checked on the recipient's balance delta (a token that taxes transfers out of the pool)
    uint8 public constant F_MEASURE_OUT = 4;
    /// the route touches a v4 pool: run it inside one PoolManager unlock
    uint8 public constant F_UNLOCK = 8;

    uint256 internal constant BPS = 10_000;
    uint16 public constant MAX_FEE_BPS = 100;

    // where the current amount sits
    uint8 internal constant AT_PAYER = 0;
    uint8 internal constant AT_ROUTER = 1;
    uint8 internal constant IN_PM = 2;
    uint8 internal constant AT_PAIR = 3;
    uint8 internal constant AT_DEST = 4;

    // transient slots
    uint256 internal constant T_LOCK = 0x5e1f1e57;
    uint256 internal constant T_POOL = 0x5e1f1e58; // the v3 pool whose callback is expected
    uint256 internal constant T_PAYER = 0x5e1f1e59;
    uint256 internal constant T_PERMIT2 = 0x5e1f1e5a;
    uint256 internal constant T_FEE_IN = 0x5e1f1e5b; // input fee still to settle into the PoolManager
    uint256 internal constant T_HOLD = 0x5e1f1e5c; // the last v4 hop keeps its output in the PoolManager

    IPoolManager public immutable poolManager;
    IPermit2Lite public immutable permit2;
    address public immutable feeWallet;
    /// The admin sets the router fee at any time (0 allowed, capped at 1%). Packed with the admin into ONE slot,
    /// so a trade pays a single storage read for it. A trader is protected from a change landing just before
    /// their swap by their own min-out.
    address public admin;
    uint16 public feeBps;
    address public pendingAdmin;

    struct Hop {
        uint8 kind;
        /// V2: the pair; V3: the pool; VENUE: the venue; V4: unused (the key is fee/tickSpacing/hooks)
        address pool;
        address tokenOut;
        /// V2: the pair's LP fee in bps (30 = Uniswap); V4: the pool's fee (pips); VENUE / BOOK: 1 = buy, 0 = sell
        /// (BOOK: `pool` is the UniBook, `hookData` = abi.encode(bookId))
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    struct Leg {
        /// net input this leg trades; the LAST leg's value is ignored and takes the remainder (no dust)
        uint256 amountIn;
        Hop[] hops;
    }

    struct Route {
        address tokenIn; // address(0) = native (v4 pools only)
        address tokenOut;
        uint256 amountIn; // gross: the fee on input is taken from this
        uint256 minOut; // net to `to`, after every fee
        address to;
        uint256 deadline;
        uint8 flags;
        Leg[] legs;
    }

    struct ExactOut {
        address tokenIn;
        address tokenOut;
        uint256 amountOut; // net to `to`
        uint256 maxIn; // gross, fee included
        address to;
        uint256 deadline;
        uint8 flags;
        Hop[] hops; // one path: all V4, all V2, or a single V3 hop
    }

    error Expired();
    error Slippage(uint256 out, uint256 minOut);
    error TooMuchIn(uint256 inAmount, uint256 maxIn);
    error BadRoute();
    error Locked();
    error NotPoolManager();
    error NotPool();
    error TransferFailed();
    error FeeTooHigh();
    error NotAdmin();
    error NotTarget();

    event FeeBpsSet(uint16 bps);
    event AdminSet(address admin);
    event TargetSet(address target, bool allowed);

    /// EXTERNAL-hop targets the admin allows. NEVER a token or Permit2: users approve THIS router, so an arbitrary
    /// call target would let a route make the router `transferFrom` any of them. Only aggregators that pull from their
    /// own caller (this router) belong here.
    mapping(address => bool) public isTarget;

    constructor(IPoolManager pm, IPermit2Lite p2, address feeWallet_, uint16 feeBps_, address admin_, address[] memory targets_) {
        if (feeBps_ > MAX_FEE_BPS || feeWallet_ == address(0)) revert FeeTooHigh();
        poolManager = pm;
        permit2 = p2;
        feeWallet = feeWallet_;
        feeBps = feeBps_;
        admin = admin_;
        emit AdminSet(admin_);
        for (uint256 i; i < targets_.length; ++i) _setTarget(targets_[i], true);
    }

    function setTarget(address target, bool allowed) external {
        if (msg.sender != admin) revert NotAdmin();
        _setTarget(target, allowed);
    }

    function _setTarget(address target, bool allowed) internal {
        // the obvious footguns, refused outright (the allowlist is still the real guard)
        if (allowed && (target == address(permit2) || target == address(poolManager) || target == address(this) || target.code.length == 0)) {
            revert NotTarget();
        }
        isTarget[target] = allowed;
        emit TargetSet(target, allowed);
    }

    function setFeeBps(uint16 bps) external {
        if (msg.sender != admin) revert NotAdmin();
        if (bps > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = bps;
        emit FeeBpsSet(bps);
    }

    function transferAdmin(address to) external {
        if (msg.sender != admin) revert NotAdmin();
        pendingAdmin = to;
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAdmin();
        admin = msg.sender;
        pendingAdmin = address(0);
        emit AdminSet(msg.sender);
    }

    receive() external payable {}

    // ═════════════════════════════════════ entry points ═════════════════════════════════════

    /// Exact input over one or more split legs. Returns the net amount `to` received.
    function swap(Route calldata r) external payable returns (uint256 out) {
        _enter();
        if (block.timestamp > r.deadline) revert Expired();
        uint256 nLegs = r.legs.length;
        if (nLegs == 0 || r.amountIn == 0) revert BadRoute();
        if (r.tokenIn == address(0) ? msg.value != r.amountIn : msg.value != 0) revert BadRoute();
        _tstore(T_PAYER, uint256(uint160(msg.sender)));
        if (r.flags & F_PERMIT2 != 0) _tstore(T_PERMIT2, 1);

        bool feeOut = r.flags & F_FEE_ON_OUT != 0;
        bool unlock = r.flags & F_UNLOCK != 0;
        uint16 bps = feeBps;
        uint256 fee;
        uint256 net = r.amountIn;
        if (!feeOut && bps != 0) {
            fee = (r.amountIn * bps) / BPS;
            net -= fee;
            // On a v4 route the fee rides along with the first settle (the gross moves ONCE) and stays in the
            // PoolManager as this router's claim, swept to the fee wallet in batches (`sweepFees`). Elsewhere it
            // goes straight from the payer to the fee wallet.
            if (unlock && r.legs[0].hops[0].kind == V4) _tstore(T_FEE_IN, fee);
            else if (fee != 0) _pay(r.tokenIn, r.tokenIn == address(0) ? AT_ROUTER : AT_PAYER, msg.sender, feeWallet, fee);
        }
        // fee on the output of an all-v4 route: the output never leaves the PoolManager until it is split
        bool hold = feeOut && unlock && _allEndV4(r.legs);
        if (hold) _tstore(T_HOLD, 1);
        address dest = feeOut && !hold ? address(this) : r.to;
        bool measure = r.flags & F_MEASURE_OUT != 0;
        uint256 before = measure && dest == r.to ? _balanceOf(r.tokenOut, r.to) : 0;

        if (unlock) {
            // the route is handed to the callback as the RAW calldata it arrived in: no re-encode, no memory copy
            uint256 f2;
            (out, f2) = abi.decode(poolManager.unlock(abi.encodePacked(uint8(0), net, dest, msg.data[4:])), (uint256, uint256));
            if (hold) fee = f2;
        } else {
            out = _runLegs(r, net, dest);
        }

        if (hold) {
            if (measure) out = _balanceOf(r.tokenOut, r.to) - before;
        } else if (feeOut) {
            out = _balanceOf(r.tokenOut, address(this)); // measured: the router holds nothing at rest
            if (bps != 0) {
                fee = (out * bps) / BPS;
                out -= fee;
                if (fee != 0) _send(r.tokenOut, feeWallet, fee);
            }
            uint256 b0 = r.flags & F_MEASURE_OUT != 0 ? _balanceOf(r.tokenOut, r.to) : 0;
            _send(r.tokenOut, r.to, out);
            if (r.flags & F_MEASURE_OUT != 0) out = _balanceOf(r.tokenOut, r.to) - b0;
        } else if (measure) {
            out = _balanceOf(r.tokenOut, dest) - before;
        }
        if (out < r.minOut) revert Slippage(out, r.minOut);
        _exit();
    }

    /// Exact output on one path. Returns the gross input pulled (fee included).
    function swapExactOut(ExactOut calldata e) external payable returns (uint256 amountIn) {
        _enter();
        if (block.timestamp > e.deadline) revert Expired();
        uint256 n = e.hops.length;
        if (n == 0 || e.amountOut == 0 || msg.value != 0 || e.tokenIn == address(0)) revert BadRoute();
        _tstore(T_PAYER, uint256(uint160(msg.sender)));
        if (e.flags & F_PERMIT2 != 0) _tstore(T_PERMIT2, 1);
        uint16 bps = feeBps;
        bool feeOut = e.flags & F_FEE_ON_OUT != 0;
        // fee on output: the path must deliver the gross that leaves `amountOut` after the fee (rounded up)
        uint256 want = feeOut && bps != 0 ? _divUp(e.amountOut * BPS, BPS - bps) : e.amountOut;
        address dest = feeOut ? address(this) : e.to;
        uint8 k = e.hops[0].kind;
        uint256 poolIn;
        uint256 fee;
        if (k == V4) {
            for (uint256 i = 1; i < n; ++i) if (e.hops[i].kind != V4) revert BadRoute();
            // the fee (either side) is settled inside the unlock as this router's PoolManager claim
            (poolIn, fee) = abi.decode(poolManager.unlock(abi.encodePacked(uint8(1), want, e.to, msg.data[4:])), (uint256, uint256));
            amountIn = feeOut ? poolIn : poolIn + fee;
            if (amountIn > e.maxIn) revert TooMuchIn(amountIn, e.maxIn);
            _exit();
            return amountIn;
        } else if (k == V2) {
            poolIn = _v2ExactOut(e, want, dest);
        } else if (k == V3 && n == 1) {
            poolIn = _v3ExactOut(e.hops[0], e.tokenIn, want, dest);
        } else {
            revert BadRoute();
        }
        if (bps != 0) {
            if (feeOut) {
                fee = want - e.amountOut;
                if (fee != 0) _send(e.tokenOut, feeWallet, fee);
                _send(e.tokenOut, e.to, e.amountOut);
            } else {
                // fee is `bps` of the gross input: gross = poolIn / (1 - bps)
                fee = _divUp(poolIn * BPS, BPS - bps) - poolIn;
                if (fee != 0) _pay(e.tokenIn, AT_PAYER, msg.sender, feeWallet, fee);
            }
        } else if (feeOut) {
            _send(e.tokenOut, e.to, e.amountOut);
        }
        amountIn = feeOut ? poolIn : poolIn + fee;
        if (amountIn > e.maxIn) revert TooMuchIn(amountIn, e.maxIn);
        _exit();
    }

    /// Apply a Permit2 signature for this router (the one-time, gasless "pre-signed approval"). A permit someone
    /// already front-ran is not an error: the allowance it set is in place either way.
    function permit2Permit(IPermit2Lite.PermitSingle calldata p, bytes calldata sig) external {
        try permit2.permit(msg.sender, p, sig) {} catch {}
    }

    /// Several calls in one transaction (permit + swap). Non-payable on purpose: msg.value is never re-used.
    function multicall(bytes[] calldata calls) external returns (bytes[] memory results) {
        results = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory res) = address(this).delegatecall(calls[i]);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(res, 32), mload(res))
                }
            }
            results[i] = res;
        }
    }

    /// Anything left here by mistake goes to the fee wallet (the router holds nothing at rest). Permissionless.
    function rescue(address token) external {
        if (token == address(0)) {
            (bool ok,) = feeWallet.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed();
        } else {
            _send(token, feeWallet, _balanceOf(token, address(this)));
        }
    }

    // ═════════════════════════════════════ v4 plumbing ═════════════════════════════════════

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager) || _tload(T_LOCK) == 0) revert NotPoolManager();
        // [op:1][amount:32][dest:20][abi.encode(Route | ExactOut)] - built by swap / swapExactOut from their own
        // calldata, and only the PoolManager (inside OUR unlock) can call back here.
        uint256 amount = uint256(bytes32(data[1:33]));
        address dest = address(bytes20(data[33:53]));
        if (uint8(data[0]) == 0) {
            Route calldata r;
            assembly ("memory-safe") {
                let base := add(data.offset, 53)
                r := add(base, calldataload(base))
            }
            uint256 out = _runLegs(r, amount, dest);
            uint256 feeIn = _tload(T_FEE_IN);
            if (feeIn != 0) {
                // a first leg that traded nothing never reached its settle: settle the fee on its own
                _tstore(T_FEE_IN, 0);
                _settle(r.tokenIn, r.tokenIn == address(0) ? AT_ROUTER : AT_PAYER, feeIn);
                poolManager.mint(address(this), uint256(uint160(r.tokenIn)), feeIn);
            }
            if (_tload(T_HOLD) == 0) return abi.encode(out, uint256(0));
            // every leg's output is still PoolManager credit: split it, user and fee
            _tstore(T_HOLD, 0);
            uint256 fee = (out * feeBps) / BPS;
            poolManager.take(Currency.wrap(r.tokenOut), r.to, out - fee);
            if (fee != 0) poolManager.mint(address(this), uint256(uint160(r.tokenOut)), fee);
            return abi.encode(out - fee, fee);
        }
        if (uint8(data[0]) == 2) return _sweep(data[53:]);
        ExactOut calldata e;
        assembly ("memory-safe") {
            let base := add(data.offset, 53)
            e := add(base, calldataload(base))
        }
        (uint256 poolIn, uint256 fee) = _v4ExactOut(e, amount, dest);
        return abi.encode(poolIn, fee);
    }

    /// Pay this router's accrued PoolManager fee claims out to the fee wallet. Permissionless: the only
    /// destination is the immutable fee wallet.
    function sweepFees(address[] calldata currencies) external {
        _enter();
        poolManager.unlock(abi.encodePacked(uint8(2), uint256(0), address(0), abi.encode(currencies)));
        _exit();
    }

    function _sweep(bytes calldata raw) internal returns (bytes memory) {
        address[] memory cs = abi.decode(raw, (address[]));
        for (uint256 i; i < cs.length; ++i) {
            uint256 id = uint256(uint160(cs[i]));
            // 1 wei stays behind: the claim slot never returns to zero, so the next trade's fee is a 2.9k-gas update,
            // not a 20k-gas fresh slot
            uint256 amt = poolManager.balanceOf(address(this), id);
            if (amt <= 1) continue;
            amt -= 1;
            poolManager.burn(address(this), id, amt);
            poolManager.take(Currency.wrap(cs[i]), feeWallet, amt);
        }
        return "";
    }

    /// Fees accrued in the PoolManager and not yet swept, per currency.
    function accruedFees(address currency) external view returns (uint256) {
        return poolManager.balanceOf(address(this), uint256(uint160(currency)));
    }

    function _allEndV4(Leg[] calldata legs) internal pure returns (bool) {
        for (uint256 i; i < legs.length; ++i) {
            Hop[] calldata h = legs[i].hops;
            if (h.length == 0 || h[h.length - 1].kind != V4) return false;
        }
        return true;
    }

    function _v4Swap(Hop calldata h, address tokenIn, int256 amountSpecified) internal returns (uint256 inAmt, uint256 outAmt) {
        bool zf1 = tokenIn < h.tokenOut;
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(zf1 ? tokenIn : h.tokenOut),
            currency1: Currency.wrap(zf1 ? h.tokenOut : tokenIn),
            fee: h.fee,
            tickSpacing: h.tickSpacing,
            hooks: IHooks(h.hooks)
        });
        BalanceDelta d = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: zf1,
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: zf1 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            h.hookData
        );
        (int128 dIn, int128 dOut) = zf1 ? (d.amount0(), d.amount1()) : (d.amount1(), d.amount0());
        inAmt = uint256(int256(-dIn));
        outAmt = uint256(int256(dOut));
    }

    /// Pay `amount` of `token` (sitting at `loc`) INTO the PoolManager's credit.
    function _settle(address token, uint8 loc, uint256 amount) internal {
        if (token == address(0)) {
            poolManager.settle{value: amount}();
            return;
        }
        poolManager.sync(Currency.wrap(token));
        _pay(token, loc, _payer(), address(poolManager), amount);
        poolManager.settle();
    }

    function _v4ExactOut(ExactOut calldata e, uint256 want, address to) internal returns (uint256 poolIn, uint256 fee) {
        uint256 n = e.hops.length;
        uint256 need = want;
        // walk backwards: each hop must deliver what the next one consumes
        for (uint256 i = n; i > 0; --i) {
            Hop calldata h = e.hops[i - 1];
            address tin = i == 1 ? e.tokenIn : e.hops[i - 2].tokenOut;
            (uint256 inAmt,) = _v4Swap(h, tin, int256(need));
            need = inAmt;
        }
        poolIn = need;
        uint16 bps = feeBps;
        if (e.flags & F_FEE_ON_OUT != 0) {
            // `want` already carries the fee on top of amountOut
            fee = want - e.amountOut;
            _settle(e.tokenIn, AT_PAYER, poolIn);
            poolManager.take(Currency.wrap(e.tokenOut), to, e.amountOut);
            if (fee != 0) poolManager.mint(address(this), uint256(uint160(e.tokenOut)), fee);
        } else {
            fee = bps == 0 ? 0 : _divUp(poolIn * BPS, BPS - bps) - poolIn;
            _settle(e.tokenIn, AT_PAYER, poolIn + fee);
            if (fee != 0) poolManager.mint(address(this), uint256(uint160(e.tokenIn)), fee);
            poolManager.take(Currency.wrap(e.tokenOut), to, want);
        }
    }

    // ═════════════════════════════════════ exact-in engine ═════════════════════════════════════

    function _runLegs(Route calldata r, uint256 net, address dest) internal returns (uint256 out) {
        uint256 nLegs = r.legs.length;
        uint256 left = net;
        for (uint256 l; l < nLegs; ++l) {
            uint256 legIn = l + 1 == nLegs ? left : r.legs[l].amountIn;
            if (legIn > left) revert BadRoute();
            unchecked {
                left -= legIn;
            }
            if (legIn == 0) continue;
            out += _runHops(r.legs[l].hops, r.tokenIn, legIn, dest, r.deadline);
        }
    }

    /// Run one leg. Returns what reached `dest` as the pools reported it (min-out may re-measure).
    function _runHops(Hop[] calldata hops, address tokenIn, uint256 amt, address dest, uint256 deadline)
        internal
        returns (uint256)
    {
        uint256 n = hops.length;
        if (n == 0) revert BadRoute();
        uint8 loc = tokenIn == address(0) ? AT_ROUTER : AT_PAYER;
        address tin = tokenIn;
        for (uint256 i; i < n; ++i) {
            Hop calldata h = hops[i];
            bool last = i + 1 == n;
            // where this hop's output goes: the final destination, straight into the next v2 pair, the
            // PoolManager's credit (v4 -> v4), or the router
            address recip = last ? dest : hops[i + 1].kind == V2 ? hops[i + 1].pool : address(this);
            if (h.kind == V4) {
                uint256 amtIn = amt;
                if (loc != IN_PM) {
                    uint256 feeIn = i == 0 ? _tload(T_FEE_IN) : 0;
                    if (feeIn != 0) {
                        // the input fee rides with this settle: one transfer for the gross
                        _tstore(T_FEE_IN, 0);
                        _settle(tin, loc, amt + feeIn);
                        poolManager.mint(address(this), uint256(uint160(tin)), feeIn);
                    } else {
                        _settle(tin, loc, amt);
                    }
                }
                uint256 used;
                (used, amt) = _v4Swap(h, tin, -int256(amt));
                // a pool that could not absorb all of it (range edge, dust): the unused input goes back to the payer,
                // never stranded as an unsettled delta
                if (used < amtIn) poolManager.take(Currency.wrap(tin), _payer(), amtIn - used);
                loc = IN_PM;
                if (last && _tload(T_HOLD) != 0) break; // the callback splits it (fee on output)
                if (last || hops[i + 1].kind != V4) {
                    poolManager.take(Currency.wrap(h.tokenOut), recip, amt);
                    loc = last ? AT_DEST : recip == address(this) ? AT_ROUTER : AT_PAIR;
                }
            } else {
                if (loc == IN_PM) revert BadRoute(); // unreachable: a v4 hop always takes before a non-v4 hop
                if (h.kind == V2) {
                    amt = _v2Hop(h, tin, amt, loc, recip);
                } else if (h.kind == V3) {
                    amt = _v3Hop(h, tin, amt, loc, recip);
                } else if (h.kind == VENUE) {
                    amt = _venueHop(h, tin, amt, loc, recip, deadline);
                } else if (h.kind == BOOK) {
                    amt = _bookHop(h, tin, amt, loc, recip);
                } else if (h.kind == EXTERNAL) {
                    amt = _externalHop(h, tin, amt, loc, recip);
                } else {
                    revert BadRoute();
                }
                loc = last ? AT_DEST : recip == address(this) ? AT_ROUTER : AT_PAIR;
            }
            // an amount parked on the router is MEASURED (fee-on-transfer safe; the router holds nothing at rest)
            if (loc == AT_ROUTER) amt = _balanceOf(h.tokenOut, address(this));
            tin = h.tokenOut;
        }
        return amt;
    }

    function _v2Hop(Hop calldata h, address tin, uint256 amt, uint8 loc, address recip) internal returns (uint256 out) {
        if (loc != AT_PAIR) _pay(tin, loc, _payer(), h.pool, amt);
        bool zf1 = tin < h.tokenOut;
        (uint256 r0, uint256 r1,) = IUniV2Pair(h.pool).getReserves();
        (uint256 rIn, uint256 rOut) = zf1 ? (r0, r1) : (r1, r0);
        uint256 got = _balanceOf(tin, h.pool) - rIn; // what the pair actually received (taxed input safe)
        uint256 inWithFee = got * (BPS - h.fee);
        out = (inWithFee * rOut) / (rIn * BPS + inWithFee);
        IUniV2Pair(h.pool).swap(zf1 ? 0 : out, zf1 ? out : 0, recip, "");
    }

    function _v3Hop(Hop calldata h, address tin, uint256 amt, uint8 loc, address recip) internal returns (uint256 out) {
        bool zf1 = tin < h.tokenOut;
        _tstore(T_POOL, uint256(uint160(h.pool)));
        (int256 a0, int256 a1) = IUniV3Pool(h.pool).swap(
            recip,
            zf1,
            int256(amt),
            zf1 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1,
            abi.encode(tin, loc)
        );
        out = uint256(-(zf1 ? a1 : a0));
    }

    function _venueHop(Hop calldata h, address tin, uint256 amt, uint8 loc, address recip, uint256 deadline)
        internal
        returns (uint256 out)
    {
        if (loc == AT_PAYER) {
            _pay(tin, AT_PAYER, _payer(), address(this), amt);
            amt = _balanceOf(tin, address(this)); // a taxed input lands short
        }
        _approve(tin, h.pool, amt);
        // min-out is enforced once, on the whole route
        out = h.fee == 1
            ? IUniPadVenue(h.pool).buy(h.tokenOut, amt, 0, recip, deadline)
            : IUniPadVenue(h.pool).sell(tin, amt, 0, recip, deadline);
        _approve(tin, h.pool, 0);
    }

    /// A UniBook fill. The book refunds whatever its ladder could not absorb straight to the payer, so a book leg
    /// sized off a slightly stale quote fills what it can and never strands input here.
    function _bookHop(Hop calldata h, address tin, uint256 amt, uint8 loc, address recip) internal returns (uint256 out) {
        if (loc == AT_PAYER) {
            _pay(tin, AT_PAYER, _payer(), address(this), amt);
            amt = _balanceOf(tin, address(this));
        }
        _approve(tin, h.pool, amt);
        (out,) = IUniBook(h.pool).swap(abi.decode(h.hookData, (uint256)), h.fee == 1, amt, 0, recip, _payer());
        _approve(tin, h.pool, 0);
    }

    /// An allowlisted aggregator (e.g. KyberSwap) run with prebuilt calldata. The router approves EXACTLY `amt` for the
    /// call and resets it to 0 after; the output is measured as this router's balance delta (the calldata must name
    /// this router as the recipient), any input the call left unused goes back to the payer.
    function _externalHop(Hop calldata h, address tin, uint256 amt, uint8 loc, address recip) internal returns (uint256 out) {
        if (!isTarget[h.pool]) revert NotTarget();
        if (loc == AT_PAYER) {
            _pay(tin, AT_PAYER, _payer(), address(this), amt);
            amt = _balanceOf(tin, address(this));
        }
        address spender = h.hooks == address(0) ? h.pool : h.hooks;
        uint256 inBefore = _balanceOf(tin, address(this));
        uint256 outBefore = _balanceOf(h.tokenOut, address(this));
        _approve(tin, spender, amt);
        (bool ok, bytes memory res) = h.pool.call(h.hookData);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(res, 32), mload(res))
            }
        }
        _approve(tin, spender, 0);
        out = _balanceOf(h.tokenOut, address(this)) - outBefore;
        // what the call did not spend of `amt`
        uint256 spent = inBefore - _balanceOf(tin, address(this));
        if (spent < amt) _send(tin, _payer(), amt - spent);
        if (recip != address(this) && out != 0) _send(h.tokenOut, recip, out);
    }

    // ═════════════════════════════════════ v3 callback ═════════════════════════════════════

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata data) external {
        if (msg.sender != address(uint160(_tload(T_POOL)))) revert NotPool();
        _tstore(T_POOL, 0); // one callback per swap
        (address tin, uint8 loc) = abi.decode(data, (address, uint8));
        uint256 owed = uint256(a0 > 0 ? a0 : a1);
        _pay(tin, loc, _payer(), msg.sender, owed);
    }

    // ═════════════════════════════════════ exact-out (v2 / v3) ═════════════════════════════════════

    function _v2ExactOut(ExactOut calldata e, uint256 want, address dest) internal returns (uint256 poolIn) {
        uint256 n = e.hops.length;
        uint256[] memory amts = new uint256[](n + 1);
        amts[n] = want;
        for (uint256 i = n; i > 0; --i) {
            Hop calldata h = e.hops[i - 1];
            if (h.kind != V2) revert BadRoute();
            address tin = i == 1 ? e.tokenIn : e.hops[i - 2].tokenOut;
            (uint256 r0, uint256 r1,) = IUniV2Pair(h.pool).getReserves();
            (uint256 rIn, uint256 rOut) = tin < h.tokenOut ? (r0, r1) : (r1, r0);
            if (amts[i] >= rOut) revert BadRoute();
            amts[i - 1] = (rIn * amts[i] * BPS) / ((rOut - amts[i]) * (BPS - h.fee)) + 1;
        }
        poolIn = amts[0];
        _pay(e.tokenIn, AT_PAYER, _payer(), e.hops[0].pool, poolIn);
        for (uint256 i; i < n; ++i) {
            Hop calldata h = e.hops[i];
            address tin = i == 0 ? e.tokenIn : e.hops[i - 1].tokenOut;
            bool zf1 = tin < h.tokenOut;
            address recip = i + 1 == n ? dest : e.hops[i + 1].pool;
            IUniV2Pair(h.pool).swap(zf1 ? 0 : amts[i + 1], zf1 ? amts[i + 1] : 0, recip, "");
        }
    }

    function _v3ExactOut(Hop calldata h, address tin, uint256 want, address dest) internal returns (uint256 poolIn) {
        bool zf1 = tin < h.tokenOut;
        _tstore(T_POOL, uint256(uint160(h.pool)));
        (int256 a0, int256 a1) = IUniV3Pool(h.pool).swap(
            dest,
            zf1,
            -int256(want),
            zf1 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1,
            abi.encode(tin, AT_PAYER)
        );
        uint256 got = uint256(-(zf1 ? a1 : a0));
        if (got < want) revert Slippage(got, want); // a price limit cut the fill short
        poolIn = uint256(zf1 ? a0 : a1);
    }

    // ═════════════════════════════════════ token plumbing ═════════════════════════════════════

    /// Move `amount` of `token` from where it sits to `to`: from the payer (ERC-20 allowance or Permit2), or from
    /// the router itself.
    function _pay(address token, uint8 loc, address payer, address to, uint256 amount) internal {
        if (loc == AT_PAYER) {
            if (_tload(T_PERMIT2) != 0) {
                permit2.transferFrom(payer, to, uint160(amount), token);
            } else {
                _call(token, abi.encodeWithSelector(0x23b872dd, payer, to, amount)); // transferFrom
            }
        } else if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        }
    }

    function _send(address token, address to, uint256 amount) internal {
        _pay(token, AT_ROUTER, address(0), to, amount);
    }

    /// Exact, one-shot approvals: set to what one call may pull, back to 0 after it. No standing allowance from this
    /// router to any venue survives a transaction, so nothing approved here can ever pull a later swap's funds.
    function _approve(address token, address spender, uint256 value) internal {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, value));
        if (ok && (r.length == 0 || abi.decode(r, (bool)))) return;
        // USDT-style tokens refuse a nonzero -> nonzero change: zero first
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
        if (value != 0) _call(token, abi.encodeWithSelector(0x095ea7b3, spender, value));
    }

    function _call(address token, bytes memory data) internal {
        (bool ok, bytes memory r) = token.call(data);
        if (!ok || (r.length != 0 && !abi.decode(r, (bool))) || token.code.length == 0) revert TransferFailed();
    }

    function _balanceOf(address token, address who) internal view returns (uint256 b) {
        if (token == address(0)) return who.balance;
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || r.length < 32) revert TransferFailed();
        b = abi.decode(r, (uint256));
    }

    function _payer() internal view returns (address) {
        return address(uint160(_tload(T_PAYER)));
    }

    function _divUp(uint256 a, uint256 b) internal pure returns (uint256) {
        return (a + b - 1) / b;
    }

    // ═════════════════════════════════════ transient lock ═════════════════════════════════════

    function _enter() internal {
        if (_tload(T_LOCK) != 0) revert Locked();
        _tstore(T_LOCK, 1);
    }

    function _exit() internal {
        _tstore(T_LOCK, 0);
        _tstore(T_PAYER, 0);
        _tstore(T_PERMIT2, 0);
        uint256 bal = address(this).balance;
        if (bal != 0) {
            (bool ok,) = _payerRefundTarget().call{value: bal}("");
            if (!ok) revert TransferFailed();
        }
    }

    function _payerRefundTarget() internal view returns (address) {
        return msg.sender;
    }

    function _tstore(uint256 slot, uint256 v) internal {
        assembly ("memory-safe") {
            tstore(slot, v)
        }
    }

    function _tload(uint256 slot) internal view returns (uint256 v) {
        assembly ("memory-safe") {
            v := tload(slot)
        }
    }
}
