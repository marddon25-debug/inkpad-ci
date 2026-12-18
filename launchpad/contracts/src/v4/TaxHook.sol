// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

/// @notice WETH9-compatible wrapped native, narrowed to the two calls this hook makes. The
/// `IWETH`/`weth` names are retained for ABI compatibility; on a non-ETH-gas chain the
/// configured contract must still implement deposit() and transfer() with these semantics.
/// finishing a NATIVE payout whose recipient will not take ETH. Wrapping is the only TERMINAL
/// form that debt has, because an ERC-20 `transfer` is the one delivery no contract can refuse,
/// where a raw send depends on a payable fallback the recipient may simply not have. See
/// `unlockCallback`.
interface IWETH {
    function deposit() external payable;
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title TaxHook
/// @notice The whole fee + anti-snipe policy for a 0xvault launch, enforced inside the
/// Uniswap v4 pool instead of inside the token.
///
/// WHY THIS EXISTS (it is not a gas optimisation):
/// On v3 the sell tax is skimmed by our OWN router, so anyone who swaps through the
/// Universal Router or an aggregator pays NOTHING. The buy tax lives in the ERC-20's
/// `_update`, which makes the token fee-on-transfer - a category Uniswap documents as
/// unsupported. Moving both into a hook fixes each problem at once: the pool itself
/// applies the tax on EVERY route, and the token goes back to being a plain ERC-20.
///
/// EVERY setting the v3 launch supports is carried here:
///   - base creator tax (per-category cap enforced by the Launchpad, not here)
///   - anti-snipe launch tax on a DUAL axis: a stepped decay over time AND a linear
///     floor over cumulative buy volume, so a bot cannot flood volume to outrun the
///     clock nor wait out the clock while volume is untouched. Whichever axis says
///     "higher tax" wins, exactly as LaunchToken.currentTaxBps did.
///   - platform fee per trade, to the platform fee recipient
///   - the creator-tax split: creator / holders (dividends) / marketing
///   - a max-buy cap (bps of supply) for a window after launch
///   - exemptions, applied to the SETTLER of the swap
///
/// TAX DIRECTION. v4 hands `afterSwap` a delta on the UNSPECIFIED currency:
///   exact-input  -> unspecified is the OUTPUT
///   exact-output -> unspecified is the INPUT
/// We take the cut from the unspecified currency and return it as the hook's delta, so
/// the swapper simply receives less (or pays more) and the pool's own accounting is
/// untouched. `afterSwap` is used rather than `beforeSwap` deliberately: beforeSwap taxes
/// the SPECIFIED amount, which overcharges when a swap only partially fills against a
/// price limit. v4-core allows no choice here anyway - an afterSwap return delta is applied
/// to the unspecified currency, full stop; the specified side is reachable only from
/// beforeSwap, which cannot know a realised amount. See `_payOut` for what that costs on an
/// exact-output trade and how it is paid for.
/// Implements IHooks DIRECTLY rather than extending v4-periphery's BaseHook: that helper
/// has moved between `utils/`, `hooks/` and an external package across releases, and a
/// hook's address encodes its permissions - so a silent base-class change is the kind of
/// thing that bricks a pool. Owning the four lines of dispatch is cheaper than the churn.
contract TaxHook is IHooks {
    /// Tax steps down in 5% (500 bps) decrements, matching the v3 schedule exactly.
    uint16 internal constant TAX_STEP = 500;
    uint256 internal constant ONE = 1e18;
    uint16 internal constant BPS = 10000;

    /// Per-pool policy, written once by the Launchpad at launch.
    struct Policy {
        address token; // the launched token (the OTHER side is the quote)
        address treasury; // creator, or the RewardsVault when a split is configured
        address platform; // platform fee recipient
        uint16 baseTaxBps; // steady creator tax
        uint16 launchTaxBps; // elevated launch tax (0 = none)
        uint32 launchTaxDuration; // TIME axis, seconds (0 = off)
        uint128 launchTaxVolume; // SALES axis, token units of cumulative buys (0 = off)
        uint16 platformFeeBps; // platform's cut per trade
        uint64 launchTime;
        uint128 boughtVolume; // cumulative BUY volume, drives the sales axis
        // anti-snipe max-buy: reject a buy larger than maxBuyBps of supply, for a window
        uint32 maxBuyWindow;
        uint16 maxBuyBps;
        uint256 totalSupply; // cached, so the cap is a plain multiply
        bool set;
    }

    IPoolManager private immutable _pm;
    address public immutable launchpad;
    /// Where a bounced native payout goes instead of staying stuck. See `unlockCallback`.
    address public immutable weth;

    /// Cap on the ETH send inside a redemption. It is NOT a griefing guard, the caller is a
    /// keeper spending its own gas: it is what keeps the WETH fallback REACHABLE. An uncapped
    /// call hands the recipient 63/64 of the gas, and a recipient that burns it leaves too
    /// little to deposit and transfer, so the terminal path would stop being terminal in
    /// precisely the case it exists for. A recipient whose `receive()` genuinely costs more
    /// than this is paid in WETH, which is the same money in the form that cannot be refused.
    uint256 internal constant NATIVE_SEND_GAS = 100_000;

    mapping(PoolId => Policy) internal policies;
    /// Addresses that pay no tax (the locker collecting fees, the treasury, the vault).
    /// Keyed per pool so one launch cannot exempt an address on another launch's pool.
    mapping(PoolId => mapping(address => bool)) public exempt;
    /// recipient => ERC-6909 claim id => amount this hook is holding ON ITS BEHALF. Keyed by
    /// currency and not by pool because claims are fungible per currency: two launches paying
    /// the same platform in the same asset are one debt, redeemable in one call.
    mapping(address => mapping(uint256 => uint256)) public escrowedOf;

    error NotLaunchpad();
    error AlreadySet();
    error MaxBuyExceeded();
    error BadPolicy();
    error NativeNeedsEoaRecipient();
    error NothingEscrowed();
    error NotUnlocking();
    error NoWrappedNative();
    error WrapFailed();

    event PolicySet(PoolId indexed id, address indexed token, uint16 baseTaxBps, uint16 launchTaxBps);
    event TaxTaken(PoolId indexed id, bool isBuy, Currency currency, uint256 toTreasury, uint256 toPlatform);
    /// Emitted instead of a plain `take` whenever the cut could not be handed over as the real
    /// asset in the same call, which is what a pool too cold to pay from means - see `_payOut`.
    /// The value is held by this hook under the recipient's name and `redeemEscrow` pays it out
    /// later. The app watches this to tell a recipient it has something waiting; nothing about
    /// the recipient is asserted by it, which is the whole point.
    event TaxEscrowed(PoolId indexed id, Currency currency, address indexed to, uint256 amount);
    event EscrowRedeemed(Currency currency, address indexed to, uint256 amount);
    /// A native escrow that the recipient's own address would not accept, delivered as WETH
    /// instead. Worth its own event because the recipient is now holding a different asset
    /// than the one the pool charged, and an accounting system downstream has to know.
    event EscrowPaidAsWrappedNative(address indexed to, uint256 amount);

    error NotPoolManager();

    modifier onlyPoolManager() {
        if (msg.sender != address(_pm)) revert NotPoolManager();
        _;
    }

    constructor(IPoolManager pm_, address launchpad_, address weth_) {
        // A hook that cannot finish a native payout has no business existing: the wrap is the
        // ONLY state in which ETH owed to an address that refuses ETH ever moves, so a zero
        // here turns `redeemEscrow` back into the permanent lock it is written to abolish.
        // Demanded even from a deployment that expects nothing but ERC-20 quotes, because pools
        // are permissionless and this contract is write-once: "we will never open a native pool"
        // is a plan, not a fact it can lean on.
        if (weth_ == address(0)) revert NoWrappedNative();
        _pm = pm_;
        launchpad = launchpad_;
        weth = weth_;
    }

    /// The PoolManager pays a native `take` by raw send, so a redemption that routes ETH
    /// through this contract on its way to a recipient needs somewhere for it to land. Nobody
    /// else can pay in: ETH from any other sender would sit here with no ledger entry naming
    /// an owner, which is a donation nothing could ever pay out.
    receive() external payable {
        if (msg.sender != address(_pm)) revert NotPoolManager();
    }

    /// The permissions this hook needs, as the low bits of its OWN ADDRESS. v4-core reads
    /// them straight off the address, so the deployer must CREATE2-mine a salt that lands
    /// on an address with exactly these bits set - see HookMiner. Getting this wrong does
    /// not fail loudly at deploy; it makes the pool reject the hook on first use.
    ///   BEFORE_SWAP (1<<7) | AFTER_SWAP (1<<6) | AFTER_SWAP_RETURNS_DELTA (1<<2)
    uint160 public constant REQUIRED_FLAGS = uint160((1 << 7) | (1 << 6) | (1 << 2)); // 0xC4

    /// Self-check: a deployment whose address does not carry REQUIRED_FLAGS is unusable.
    function flagsOk() external view returns (bool) {
        return (uint160(address(this)) & uint160((1 << 14) - 1)) == REQUIRED_FLAGS;
    }

    // ── IHooks surface we deliberately do NOT use ──
    // Our address carries only the beforeSwap/afterSwap bits, so v4-core never routes
    // these to us. They revert rather than returning a selector: if one is ever reached,
    // the address flags and this contract have diverged and silence would be worse.
    error HookNotEnabled();

    function beforeInitialize(address, PoolKey calldata, uint160) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }

    // =====================================================================
    //                              CONFIG
    // =====================================================================

    /// @notice Install a pool's policy. Launchpad-only and write-once: a creator must not
    /// be able to raise the tax after people have bought in.
    function setPolicy(PoolKey calldata key, Policy calldata p) external {
        if (msg.sender != launchpad) revert NotLaunchpad();
        PoolId id = key.toId();
        if (policies[id].set) revert AlreadySet();

        // Local bps ceilings. V4Launcher already caps these far lower (32% worst case), but
        // this hook is write-once and holds value, so the invariant belongs HERE rather than
        // being inherited from whatever the launchpad happens to enforce today. The bound is
        // on the PEAK rate, not on launchTaxBps alone: when launchTaxBps is 0 ("no anti-snipe
        // tax") the peak is baseTaxBps, and a 99%+ base would otherwise slip through. At or
        // above BPS the cuts would claim the whole swap output or more, which `take` cannot
        // honour - so this is the line between "expensive" and "broken".
        uint256 peakTaxBps = p.launchTaxBps > p.baseTaxBps ? p.launchTaxBps : p.baseTaxBps;
        if (peakTaxBps + uint256(p.platformFeeBps) >= BPS) revert BadPolicy();
        // A launch tax BELOW the base is not a lower tax, it is a dead field: currentTaxBps
        // returns base and the "anti-snipe window" silently does nothing. Mirrors the
        // launcher's LaunchTaxBelowBase. Zero is the legitimate "no launch tax" encoding.
        if (p.launchTaxBps != 0 && p.launchTaxBps < p.baseTaxBps) revert BadPolicy();

        // ── fail fast on the one wrong recipient a launcher can already SEE ──
        // A native-quoted pool pays its cuts in ETH, the one asset whose delivery to a
        // contract can be neither guaranteed nor probed: an ERC-20 `transfer` always lands, a
        // raw send lands only against a payable receive/fallback, and no view call reveals
        // which. Naming a contract here is therefore a configuration mistake, and one caught
        // before a single wei has been taxed is cheaper than one discovered by a creator whose
        // every cut needs a keeper on a write-once policy attached to a live pool.
        //
        // Be exact about what this is NOT: it is a SNAPSHOT, and no snapshot can make native
        // safe. `code.length` answers for the address as it stands right now, and a treasury
        // named as a not-yet-deployed CREATE2 address sails through it and is a contract by the
        // time it is paid. Nothing downstream re-asks it either, because there is no later
        // moment at which the answer becomes reliable. What holds the line is that `_payOut`
        // stops needing the answer at all and `redeemEscrow` can pay a recipient that refuses
        // ETH; this check survives only to turn the obvious misconfiguration into a revert at
        // the moment a human is still looking at it.
        if (Currency.unwrap(key.currency0) == address(0)) {
            // native always sorts first, so currency0 is the only side that can be it
            if (p.treasury.code.length != 0 || p.platform.code.length != 0) revert NativeNeedsEoaRecipient();
        }

        Policy storage s = policies[id];
        s.token = p.token;
        s.treasury = p.treasury;
        s.platform = p.platform;
        s.baseTaxBps = p.baseTaxBps;
        s.launchTaxBps = p.launchTaxBps;
        s.launchTaxDuration = p.launchTaxDuration;
        s.launchTaxVolume = p.launchTaxVolume;
        s.platformFeeBps = p.platformFeeBps;
        s.launchTime = uint64(block.timestamp);
        s.maxBuyWindow = p.maxBuyWindow;
        s.maxBuyBps = p.maxBuyBps;
        s.totalSupply = p.totalSupply;
        s.set = true;
        emit PolicySet(id, p.token, p.baseTaxBps, p.launchTaxBps);
    }

    /// @notice Exempt an address from tax on one pool (the LP locker collecting fees, the
    /// rewards vault). Launchpad-only, and never able to exempt across pools.
    ///
    /// @dev ⚠️ `who` is matched against v4's `sender`, which is the SETTLER that unlocked the
    /// PoolManager - the ROUTER, not the trader's EOA. So an exemption is a property of the
    /// contract doing the swap, and it applies to EVERY trader routing through it. Only ever
    /// exempt a single-purpose contract that cannot be used to swap on behalf of a third
    /// party (our locker collecting LP fees, the rewards vault). Exempting the Universal
    /// Router, a 1inch/0x-style aggregator, or any contract with an open swap entrypoint
    /// zeroes the tax for the whole world and hands snipers a free route around the anti-snipe
    /// curve. There is no way to recover from it either: policies are write-once and the pool
    /// is already live.
    function setExempt(PoolKey calldata key, address who, bool on) external {
        if (msg.sender != launchpad) revert NotLaunchpad();
        exempt[key.toId()][who] = on;
    }

    function policyOf(PoolKey calldata key) external view returns (Policy memory) {
        return policies[key.toId()];
    }

    // =====================================================================
    //                            THE TAX CURVE
    // =====================================================================

    /// @notice The buy tax in force right now, in bps. Identical semantics to the v3
    /// LaunchToken curve: the TIME axis steps down 5% per equal slice, the SALES axis
    /// decays linearly as buy volume fills, and the HIGHER of the two applies - so
    /// neither waiting nor volume-flooding alone gets a sniper to the base rate.
    function currentTaxBps(PoolId id) public view returns (uint16) {
        Policy storage p = policies[id];
        uint16 base = p.baseTaxBps;
        if (p.launchTaxBps <= base) return base;
        uint256 extra = uint256(p.launchTaxBps) - base;

        uint256 timeTax = base;
        if (p.launchTaxDuration != 0) {
            uint256 elapsed = block.timestamp - p.launchTime;
            if (elapsed < p.launchTaxDuration) {
                uint256 steps = (extra + TAX_STEP - 1) / TAX_STEP; // ceil, so the last step lands on base
                uint256 idx = (elapsed * steps) / p.launchTaxDuration;
                uint256 t = uint256(p.launchTaxBps) - idx * TAX_STEP;
                timeTax = t > base ? t : base;
            }
        }

        uint256 salesTax = base;
        if (p.launchTaxVolume != 0 && p.boughtVolume < p.launchTaxVolume) {
            uint256 frac = ((uint256(p.launchTaxVolume) - p.boughtVolume) * ONE) / p.launchTaxVolume;
            salesTax = base + (extra * frac) / ONE;
        }

        uint256 tax = timeTax > salesTax ? timeTax : salesTax;
        return uint16(tax);
    }

    // =====================================================================
    //                              HOOKS
    // =====================================================================

    /// Anti-snipe max-buy, CHEAP EARLY-OUT ONLY. An exact-OUTPUT buy names the token amount
    /// up front, so an oversized one can be rejected here before any work happens - a nicer
    /// failure and a cheaper one. It is NOT the binding check: an exact-INPUT buy names a
    /// quote amount whose token output does not exist until the swap has run, and that is
    /// the route every router, aggregator and sniper actually uses. `afterSwap` re-applies
    /// the same cap to the REALISED output, which is what makes it a hard bound.
    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        Policy storage p = policies[id];
        // exact-output (amountSpecified > 0) is the only kind sizeable this early
        if (p.set && !exempt[id][sender] && params.amountSpecified > 0 && _isBuy(key, params, p.token)) {
            _enforceMaxBuy(p, uint256(params.amountSpecified));
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    /// Take the tax out of the UNSPECIFIED currency and hand it to the treasury and the
    /// platform. Returning the total as the hook's delta is what makes the swapper bear
    /// it while the pool's own balances stay exact.
    function afterSwap(address sender, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        PoolId id = key.toId();
        Policy storage p = policies[id];
        if (!p.set || exempt[id][sender]) return (IHooks.afterSwap.selector, 0);

        bool isBuy = _isBuy(key, params, p.token);

        // The REALISED token flow: positive means tokens left the pool to the swapper. Both
        // the max-buy cap and the SALES axis key off this rather than off amountSpecified,
        // because on the exact-INPUT route (what every router sends) the token amount does
        // not exist until the swap has run.
        int128 tokenDelta = Currency.unwrap(key.currency0) == p.token ? delta.amount0() : delta.amount1();
        uint256 bought = (isBuy && tokenDelta > 0) ? uint256(int256(tokenDelta)) : 0;
        // Before anything else, and before any early return: reverting here unwinds the
        // entire swap, which is exactly what makes this a hard cap rather than a suggestion.
        if (bought != 0) _enforceMaxBuy(p, bought);

        // exact-input -> unspecified is the OUTPUT side; exact-output -> the INPUT side.
        bool exactInput = params.amountSpecified < 0;
        (Currency unspecified, int128 unspecifiedAmount) = exactInput
            ? (params.zeroForOne ? key.currency1 : key.currency0, params.zeroForOne ? delta.amount1() : delta.amount0())
            : (params.zeroForOne ? key.currency0 : key.currency1, params.zeroForOne ? delta.amount0() : delta.amount1());

        uint256 gross = uint256(int256(unspecifiedAmount > 0 ? unspecifiedAmount : -unspecifiedAmount));
        if (gross == 0) return (IHooks.afterSwap.selector, 0);

        // Sells are ALWAYS charged at the steady base rate. The elevated launch tax is an
        // anti-snipe device aimed at the buy side; applying it to sells would trap the very
        // people it is meant to protect inside the window.
        uint16 taxBps = isBuy ? currentTaxBps(id) : p.baseTaxBps;
        uint256 creatorCut = (gross * taxBps) / BPS;
        uint256 platformCut = (gross * p.platformFeeBps) / BPS;
        uint256 total = creatorCut + platformCut;
        if (total == 0) {
            if (bought != 0) _advanceVolume(p, bought);
            return (IHooks.afterSwap.selector, 0);
        }

        // The cut leaves the pool to the recipients; the returned delta assigns that debt to
        // the swapper, so the pool is never short.
        bool inKind = unspecified.balanceOf(address(_pm)) >= total;
        if (creatorCut > 0) _payOut(id, unspecified, p.treasury, creatorCut, inKind);
        if (platformCut > 0) _payOut(id, unspecified, p.platform, platformCut, inKind);

        if (bought != 0) _advanceVolume(p, bought);
        emit TaxTaken(id, isBuy, unspecified, creatorCut, platformCut);
        return (IHooks.afterSwap.selector, int128(int256(total)));
    }

    /// Hand one recipient their cut.
    ///
    /// WHY THIS IS NOT JUST `take`. The cut is owed in the UNSPECIFIED currency, and on an
    /// exact-OUTPUT trade that is the INPUT side - which the swapper has not settled yet
    /// when afterSwap runs. `take` moves REAL tokens, so it is bounded by what the
    /// PoolManager physically holds, and a just-launched single-sided pool holds ZERO quote.
    /// That made every exact-output route ("buy exactly N tokens", the Universal Router's
    /// default) revert with ERC20InsufficientBalance until some other trade happened to fund
    /// the pool. `mint` posts the identical delta (both do _accountDelta(currency, -amount,
    /// hook)) and simply skips the transfer, so the swap settles and the recipient holds an
    /// ERC-6909 claim redeemable 1:1 for the same currency at any time. Same payer, same
    /// currency, same amount - only the wrapper differs, so the economics are untouched.
    ///
    /// AND WHY THE CLAIM IS NEVER HANDED TO THE RECIPIENT. A claim is only as spendable as its
    /// holder: redeeming one means burn + take from inside a PoolManager unlock callback, so it
    /// is worth face value to an EOA and worth nothing to a contract that was not built for v4 -
    /// a multisig, a splitter, a vesting contract, which is what creators actually name as
    /// `treasury`. The obvious move is to look at the recipient and decide. THERE IS NO INSTANT
    /// AT WHICH THAT LOOK IS TRUSTWORTHY, including this one. `code.length == 0` does not mean
    /// "EOA", it means "no code YET", and the recipients it is wrong about are precisely the
    /// ordinary ones: a counterfactual CREATE2 safe, an ERC-4337 account, a vesting contract
    /// deployed after the launch party. Moving the question from setPolicy to payout time does
    /// not rescue it, because the two populations line up the wrong way round. A pool's OPENING
    /// trades are exactly the ones with no quote to pay in kind, and a treasury that does not
    /// exist yet is exactly the one whose code lands after them: launch, trade, deploy is the
    /// DEFAULT ordering, and under it every cut taken before the deployment was minted as a
    /// claim the finished contract had no code to touch, with `escrowedOf` at zero and
    /// `redeemEscrow` reverting NothingEscrowed. Unbounded, because it is every trade until the
    /// treasury lands.
    ///
    /// So nothing is handed out and nobody is inspected. The claim stays HERE under a ledger
    /// entry in the recipient's name, and anyone may push it out later as the real asset
    /// (`redeemEscrow`, permissionless, and it can only ever pay the address the entry names).
    /// What remains of the decision is whether the pool could pay IN KIND, which is a fact about
    /// this transaction that no later transaction can revise. The recipient needs no v4
    /// literacy, no deployment schedule and no cooperation: it ends up holding the same ERC-20
    /// a warm pool would have sent it.
    ///
    /// The price is one mint plus one SSTORE, charged only where delivery was impossible
    /// anyway. See the first branch: the warm ERC-20 pool that is every pool after its opening
    /// trades still pays at one `take` and asks nothing about anybody.
    function _payOut(PoolId id, Currency c, address to, uint256 amount, bool inKind) private {
        address cur = Currency.unwrap(c);
        // THE HOT PATH: an ERC-20 `transfer` cannot be refused, so a pool that holds the asset
        // needs to know nothing whatsoever about who it is paying. No EXTCODESIZE, no
        // staticcall, no SSTORE. Native is deliberately not on this line - `take` on it is a
        // raw ETH send, which a contract CAN reject and thereby revert the whole swap.
        if (inKind && cur != address(0)) {
            _pm.take(c, to, amount);
            return;
        }

        // Native, and the manager holds it. This reads `code.length` and the paragraph above
        // says not to, so be precise about the difference: the question here is whether a
        // transfer can bounce in THIS call, not whether a claim will still be spendable in some
        // later one. An address with no code has nothing that can reject a send, the payment
        // COMPLETES before this transaction ends, and ETH already sitting in a balance is not
        // un-sent by whatever gets deployed at that address next week. The read is also only
        // ever used to go FASTER: anything carrying code is escrowed rather than probed, and
        // being wrong in that direction costs one permissionless call, never a wei.
        if (inKind && to.code.length == 0) {
            _pm.take(c, to, amount);
            return;
        }

        // Everything else, with no branch on who `to` is. The pool cannot pay in kind, so a
        // claim is the only shape the value can take, and a claim is the one shape that can be
        // dead on arrival - therefore it is kept, not given. `redeemEscrow` turns it into the
        // real asset for any recipient at all, so the case this used to get wrong (code that
        // shows up after the trade) no longer has a decision to be wrong about.
        _pm.mint(address(this), c.toId(), amount);
        escrowedOf[to][c.toId()] += amount;
        emit TaxEscrowed(id, c, to, amount);
    }

    // =====================================================================
    //                        ESCROW: THE WAY OUT
    // =====================================================================

    /// Set while this contract is the one holding the PoolManager's unlock, and zero at every
    /// other instant - the same shape RewardsVault uses. `unlockCallback` is otherwise an open
    /// `burn`/`take` door on a contract that holds other people's fees.
    uint256 private _unlocking;

    /// @notice Pay out everything this hook is holding for `to` in `currency`, as the real
    /// asset. Permissionless on purpose: the recipient is by definition a contract that cannot
    /// drive a v4 redemption, so requiring it to call this would recreate the bug. Anyone -
    /// the project's own keeper, the platform, a bot paid in gas refunds - can settle it, and
    /// the money can only ever move to the address it was booked under.
    ///
    /// THE ONE FAILURE THAT IS A REAL RETRY. If the PoolManager does not yet physically hold
    /// the currency this reverts, because `take` moves real assets. Time genuinely fixes that:
    /// the swap that created the escrow also settles the input that funds it, so the next block
    /// clears. Nothing else here is described as a retry, because a retry that no state change
    /// could ever satisfy is a permanent lock wearing a friendly word.
    ///
    /// AN ERC-20 PAYOUT CANNOT BOUNCE: `transfer` has no way to refuse delivery, so every
    /// ERC-20 escrow settles on the first call. NATIVE ETH owed to a contract is the shape that
    /// can, and it used to have no terminal state at all - the ledger entry survived every
    /// attempt, which meant it survived all of them, forever, on a recipient with no payable
    /// fallback. `unlockCallback` now stops asking the recipient to accept ETH and pays it in
    /// WETH instead, which it cannot refuse. Reachable only by a treasury that was still
    /// counterfactual when setPolicy looked at it, but that is the whole population of
    /// contracts that can end up owed ETH here.
    function redeemEscrow(Currency currency, address to) external returns (uint256 amount) {
        uint256 cid = currency.toId();
        amount = escrowedOf[to][cid];
        if (amount == 0) revert NothingEscrowed();
        // Zeroed BEFORE the unlock, so a recipient that reenters through its own token finds
        // an empty ledger rather than a second helping.
        escrowedOf[to][cid] = 0;
        _unlocking = 1;
        _pm.unlock(abi.encode(Currency.unwrap(currency), to, amount));
        _unlocking = 0;
        emit EscrowRedeemed(currency, to, amount);
    }

    /// @notice v4's unlock callback. `burn` credits us with the currency the claim stood for
    /// and `take` spends that credit for the real asset, so the manager's delta count is back
    /// to zero by the time `unlock` checks it.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(_pm)) revert NotPoolManager();
        if (_unlocking == 0) revert NotUnlocking();
        (address currency, address to, uint256 amount) = abi.decode(data, (address, address, uint256));
        Currency c = Currency.wrap(currency);
        _pm.burn(address(this), c.toId(), amount);

        // ERC-20 goes straight to the recipient: there is no way for it not to arrive.
        if (currency != address(0)) {
            _pm.take(c, to, amount);
            return "";
        }

        // Native. Take it HERE rather than aiming the manager's send at `to`, because a send
        // that fails from inside `take` is a revert, and a revert is not an answer - it unwinds
        // the ledger and invites the caller to run the identical call again forever. Landed
        // here first, a refusal is a fact this contract can act on.
        _pm.take(c, address(this), amount);
        (bool sent,) = to.call{value: amount, gas: NATIVE_SEND_GAS}("");
        if (!sent) {
            // The recipient does not take ETH, so stop offering it ETH. Wrapping converts the
            // debt into the one delivery no contract can decline, which is what makes this path
            // terminal rather than another attempt: after it the escrow is settled, and there
            // is no configuration in which the recipient must first change for it to work.
            // The asset changes and the amount does not - see EscrowPaidAsWrappedNative.
            IWETH(weth).deposit{value: amount}();
            if (!IWETH(weth).transfer(to, amount)) revert WrapFailed();
            emit EscrowPaidAsWrappedNative(to, amount);
        }
        return "";
    }

    /// The hard anti-snipe bound, applied to a token amount that is already known to be a
    /// buy. Called from beforeSwap on the requested amount (exact-output only, an early-out)
    /// and from afterSwap on the realised amount (every route, the binding check).
    function _enforceMaxBuy(Policy storage p, uint256 tokensOut) private view {
        if (p.maxBuyWindow == 0) return;
        if (block.timestamp >= uint256(p.launchTime) + p.maxBuyWindow) return;
        if (tokensOut > (p.totalSupply * p.maxBuyBps) / BPS) revert MaxBuyExceeded();
    }

    /// The SALES axis advances on the TOKEN amount actually bought, so the decay tracks
    /// real distribution rather than quote-side value. Must run AFTER currentTaxBps has been
    /// read, or a buy would cheapen its own tax.
    function _advanceVolume(Policy storage p, uint256 tokensOut) private {
        if (p.launchTaxVolume == 0 || p.boughtVolume >= p.launchTaxVolume) return;
        uint256 next = uint256(p.boughtVolume) + tokensOut;
        p.boughtVolume = next > type(uint128).max ? type(uint128).max : uint128(next);
    }

    /// A BUY is a swap whose OUTPUT is the launched token.
    function _isBuy(PoolKey calldata key, SwapParams calldata params, address token) private pure returns (bool) {
        bool tokenIsCurrency0 = Currency.unwrap(key.currency0) == token;
        // zeroForOne: currency0 in, currency1 out
        return params.zeroForOne ? !tokenIsCurrency0 : tokenIsCurrency0;
    }
}
