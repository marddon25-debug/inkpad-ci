// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {V2LpLocker} from "./v2/V2LpLocker.sol";
// Imported for ONE TYPE, `Launchpad.LaunchView`, and not for the contract: a struct is a
// compile-time shape and referencing it deploys nothing. It is imported rather than copied
// into `IPad` below on purpose, and it is the one place in this file where that is the right
// call. `LaunchView` has already gained a field IN THE MIDDLE once (`gradV2`, between
// `graduated` and `pool`), and a struct of static members encodes inline, so a stale copy does
// not decode short - it SHIFTS, silently, and every field after the insertion is read out of
// the wrong slot. Here that would mean paying the pad a number that is not its raise. The
// compiler is the only thing that can guarantee the two agree, so it is given the job.
import {Launchpad} from "./Launchpad.sol";

/// @dev The slice of a Uniswap-v2-style AMM this contract touches. Declared LOCALLY rather
/// than imported from `src/v2/interfaces`, for the same reason `V2Launcher` declares its
/// vault interfaces locally: an interface imports nothing and compiles to nothing, so a
/// local copy costs zero bytes and leaves this file with no build-order coupling to a tree
/// another contract owns. Every address is injected: PancakeSwap v2 (BSC), Uniswap v2,
/// SushiSwap and QuickSwap ship this ABI at different addresses with DIFFERENT pair
/// init-code hashes, which is why nothing here ever computes a pair address with the
/// periphery's `pairFor` CREATE2 formula. The factory is asked, and the answer is verified.
interface IPlatformSupplyRelease {
    function release(address token) external returns (uint256);
}

interface IV2Factory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
    function createPair(address tokenA, address tokenB) external returns (address pair);
}

interface IV2Pair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function totalSupply() external view returns (uint256);
    function balanceOf(address owner) external view returns (uint256);
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function mint(address to) external returns (uint256 liquidity);
    function skim(address to) external;
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

/// @dev What this reads off the Launchpad that deployed it. Kept to three getters so the
/// wiring cannot drift: the quote, the graduation target and the sqrt-price encoder all come
/// from the pad itself rather than from a deploy script that could pass a different set.
interface IPad {
    function base() external view returns (address);
    function snapper() external view returns (address);
    function GRAD_BASE_TARGET() external view returns (uint256);
    /// A curve launch's own (opening virtual base, graduation target). The target is the quote
    /// side of THAT launch's deterministic ratio: GRAD_BASE_TARGET for a default launch, 4x the
    /// creator's virtual base for a `launchCurve` one. See `_ratio`.
    function curveOf(address token) external view returns (uint256 virtualBase, uint256 gradTarget);
    /// The protocol's revenue address, immutable on the pad. Read here so the surplus a
    /// graduation cannot fit into the deterministic ratio has a named owner rather than a
    /// resting place - see `surplusTo`.
    function feeRecipient() external view returns (address);
    /// The launch record. Read for ONE field - `realBase` - and only on the refusal path, where
    /// it is exactly the quote the pad pushed a moment earlier: `_graduate` takes
    /// `baseForLp = L.realBase`, hands it straight to `_graduateV2`, and nothing between that
    /// transfer and the call into here touches it. See the catch in `graduate` for why the
    /// alternative (assume the whole balance is the pad's) strands money.
    function getLaunch(address token) external view returns (Launchpad.LaunchView memory);
}

interface ISqrtEncoder {
    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) external pure returns (uint160);
}

/// @title CurveGraduator
/// @notice The Uniswap-v2 graduation venue for the Launchpad's bonding curve. `Launchpad`
/// delegates to this contract exactly the way it already delegates to `PoolSnapper`: the
/// pad is the contract pressed against EIP-170, so a second migration path could not live
/// inside it, and none of what is here needs the pad's storage.
///
/// ── WHY A V2 VENUE AT ALL ───────────────────────────────────────────────────────────
/// `Launchpad._graduate` mints into a Uniswap v3 pool. On BNB Chain that lands a graduated
/// token somewhere with no routing and no liquidity while PancakeSwap holds essentially all
/// of both. A token that graduates where nobody trades has not graduated. This is the whole
/// mechanic four.meme is, so it is the difference between a good launchpad and a competitor.
///
/// ── THE DETERMINISTIC PRICE, WHICH IS THE POINT ─────────────────────────────────────
/// The v3 path mints at `gradSqrt`, a price captured at LAUNCH from
/// (GRAD_BASE_TARGET : GRAD_LP_SUPPLY), and refuses to mint at any other. That invariant
/// survives the venue change unchanged, and it is enforced here on the RESULT rather than on
/// the inputs: after the mint, the pair's own reserves are re-encoded through the pad's own
/// `PoolSnapper.encodeSqrtPrice` and compared against the SAME `gradSqrt` number the v3 path
/// would have minted at. Anything that mints at a price somebody else set - a donated
/// balance, a hostile first mint, a pre-created pair - fails that comparison and takes the
/// whole graduation down with it.
///
/// It is an EXACT equality and not a tolerance, and that is arithmetic rather than nerve.
/// The mint is sized onto the integer lattice `k * (q, t)`, where (q, t) is
/// (GRAD_BASE_TARGET, GRAD_LP_SUPPLY) reduced by their gcd, so the final reserves are always
/// an exact multiple of the launch-time ratio. `encodeSqrtPrice` runs `Math.mulDiv`, which is
/// a full 512-bit product before the division, so the common factor k cancels EXACTLY and
/// `encodeSqrtPrice(k*r1, k*r0) == encodeSqrtPrice(r1, r0)` for every k. (The one thing that
/// would break the cancellation is the ratio being extreme enough that the two calls take
/// different branches inside the encoder; the branch turns on r1/r0 <= 2^64 and this ratio is
/// 25,000,000, so both calls take the precise branch for every k a launch can reach.)
///
/// PER LAUNCH, since custom curves. A `Launchpad.launchCurve` launch graduates at its OWN
/// target (4x the virtual base the creator chose) rather than GRAD_BASE_TARGET, so "the
/// launch-time ratio" above is (that launch's gradTarget : GRAD_LP_SUPPLY), read off the pad
/// per graduation by `_ratio`. Nothing else in this file changes meaning: a default launch
/// reduces to exactly (ratioQuote, ratioToken), and the branch argument holds across the
/// pad's whole [MIN_CURVE_VIRTUAL_BASE, MAX_CURVE_VIRTUAL_BASE] range (2e26 / gradTarget stays
/// under 2^64 above a 1.1e7-wei target, and the pad's floor-of-the-floor is 1 gwei).
///
/// ── V2'S OWN ATTACK SURFACE, WHICH IS NOT V3'S ──────────────────────────────────────
/// `PoolSnapper` exists because a v3 pool that is initialized but unfunded has a freely
/// pushable price. That specific hole does not exist here - a v2 pair has no price until
/// somebody mints - and assuming that made v2 safe would have missed all three of its own:
///
///   1. **A PRE-CREATED PAIR.** `createPair` is permissionless and the token address is
///      public for the whole bonding phase. Adopted, not fought: an unfunded pair belongs to
///      nobody. The pad claims it at LAUNCH (`claimPair`) for the same reason it opens its v3
///      pool at launch, and `graduate` re-derives it from the factory and re-checks its two
///      tokens rather than trusting the address it was handed.
///
///   2. **A DONATED BALANCE.** A v2 pair prices its FIRST mint off its own realised balances,
///      so anyone who transfers either asset to the pair address before graduation moves the
///      price the launch opens at: quote raises it, and token - which a griefer can buy off
///      the curve - lowers it. This is the v2 analogue of shoving an empty v3 pool's slot0,
///      and it is answered by the pair's own escape hatch. `skim` pays out `balance - reserve`
///      to whoever asks, so a donation to a pair with no reserves is recoverable IN FULL by
///      the first caller. This contract calls it, which does two things at once: the pair is
///      left with balances equal to reserves so the mint prices off OUR ratio alone, and the
///      donation is folded into the launch's own LP legs instead of being left on the table
///      for a passing bot. Donating to a launch you cannot price is a gift, and it is
///      accepted as one.
///
///   3. **A HOSTILE FIRST MINT.** The expensive one, and the one with no v3 counterpart. LP
///      is fungible: once anyone holds LP, `mint` pays us `min(dQ*S/rQ, dT*S/rT)` and DONATES
///      the whole of the non-binding leg's excess to every existing holder pro rata. A griefer
///      who mints (1 quote, 1 wei of token) sets a wild price and then collects roughly 12% of
///      an 8-base raise when a naive graduation tops it up to the deterministic ratio.
///
///      Answered by `_rebalance`, which is this venue's analogue of `PoolSnapper` and is
///      documented in full at the function. In one line: an incumbent at the wrong price is an
///      ARBITRAGE, the graduation takes it rather than paying it, and once the pair sits on
///      the deterministic ratio the donation the mint makes is exactly zero and the launch is
///      strictly richer than it was. `_incumbent` stays as the backstop on what the mint
///      actually hands over, and only fires now for a shape the snap could not reach.
///
///      TWO CLAIMS AN EARLIER VERSION OF THIS COMMENT MADE ARE WRONG, and they are corrected
///      here rather than deleted, because both were load-bearing in the argument that a block
///      was benign:
///        • "the block clears the moment the incumbent withdraws" is FALSE for the
///          quote-heavy shape (9 base against 1 wei of token, which refuses with
///          `Unreachable`). That incumbent CANNOT withdraw: `burn` pays out
///          `liquidity * balance / totalSupply` per leg and reverts
///          INSUFFICIENT_LIQUIDITY_BURNED when either side rounds to zero, which the 1-wei
///          leg always does. Their capital is stuck and so was the launch.
///        • "any third party buys the pair back to the ratio" understates it. A SLOPPY arb
///          does not clear the block; it only moves the refusal from `Unreachable` to
///          `Incumbent`, because being near the ratio is not being on it. Only a PRECISE
///          corrective trade cleared it, which is a thing no passing bot does on purpose.
///      Neither correction matters to a caller any more, because neither state is reachable:
///      `_rebalance` performs exactly that precise trade, inside the graduation, for free.
///
///   4. **MINIMUM_LIQUIDITY.** A v2 pair burns 1000 wei of LP to address(0) on the first mint
///      and never gives it back. It is accounted rather than assumed away: what this contract
///      hands to the locker or to 0x…dEaD is the MEASURED balance delta of the mint, so the
///      1000 wei is never promised to anyone. It is also why `_seed` requires the first mint's
///      geometric mean to clear MINIMUM_LIQUIDITY - below it the pair reverts, and a named
///      error beats a bare string from a contract the creator never chose.
///
/// ── WHAT THE SNAP WINS, AND WHERE IT GOES ───────────────────────────────────────────
/// The snap turned a refusal into an arbitrage, which means a graduation can now END a
/// transaction holding quote it did not start with. That money needs an owner, and an earlier
/// version of this file gave it one by accident: it went back to the pad as a loose ERC-20
/// balance, credited to no launch, reachable by nothing. A graduated launch's `sell` reverts
/// `NotCurve` and a second live curve's `_curveSell` is capped at its own `realBase`, so it
/// was frozen. It was also not small - measured against an 8 base raise, a 24 base park
/// stranded 23 base, three times the raise - and the comment that called it "the same rounding
/// residue the v3 path leaves behind" was wrong twice over, because the v3 path does not leave
/// its surplus behind at all (`Launchpad._sink` mints it single-sided and burns it).
///
/// THE FIRST QUESTION IS WHETHER IT CAN GO TO THE POOL, the way v3's does, because that is the
/// disposition that needs no argument about deserving. It cannot, and the reason is structural
/// rather than a matter of effort:
///
///   • A v2 pair has no ranges, so there is no single-sided mint. The only ways to move quote
///     into a pair are a proportional `mint`, which needs token this graduation does not have,
///     and a transfer plus `sync`, which RE-PRICES the pool - the launch would open above the
///     price it published, which is the one thing this whole contract exists to prevent.
///   • And no sequence of swaps can make the mint bigger. `_seed` sizes the mint at
///     `k = min(totalQuote/ratioQuote, totalToken/ratioToken)` over the COMBINED holdings of
///     this contract and the pair, and a swap conserves both of those totals exactly (it moves
///     each leg between the two accounts and creates neither). So `k` is invariant under every
///     trade, the surplus exists precisely because the TOKEN side is what binds `k`, and there
///     is no token anywhere to pair it with. The residue is structurally un-poolable.
///
/// THE SECOND QUESTION IS WHOSE IT IS, and the answer follows from what it is made of. It is,
/// provably, never the launch's raise. `k >= GRAD_BASE_TARGET / ratioQuote` always, because
/// this contract is pushed the full raise and the full reserved supply before anything else
/// happens, so the pool's quote reserve ends at or above the whole raise no matter what a
/// griefer parked - and the surplus is what is left ON TOP of that. Every wei of it is quote a
/// THIRD PARTY put into this launch's venue: parked as LP at a price they invented, or donated
/// to the pair outright. (The one exception is the curve's own rounding slack: at most
/// raise / 4e9, from rounding k down to the price lattice, which is a handful of wei on default
/// launches and up to ~0.2 base on a custom curve at MAX_CURVE_VIRTUAL_BASE; review F3.)
///
/// It goes to `surplusTo` - the pad's own `feeRecipient`, which is that contract's immutable,
/// publicly committed protocol-revenue address. Each alternative re-opens something:
///
///   • THE CREATOR is a candidate griefer. The creator can park the position themselves, and
///     paying the surplus to them refunds the attack capital the snap just took, which is the
///     entire deterrent. The same objection retires "whoever called `graduate`" - the griefer
///     can call it.
///   • BURNING IT to 0x…dEaD costs the griefer nothing extra (they lost it either way) and
///     destroys quote the protocol is already holding, including an honest supporter's
///     donation to the pair. Symmetry with the burned token leg is not a reason: the token
///     leg is burned because burning it REDUCES SUPPLY, which is a benefit to every holder.
///     Burning quote benefits nobody.
///   • LEAVING IT is the bug this replaces.
///
/// So it is revenue, it is the platform's, and the reason that is not self-dealing is that the
/// platform has no lever to manufacture it: a park it places is arbitraged against it exactly
/// as anyone else's is, and what comes back is capped by what it itself parked. It is stated
/// rather than hidden - `Surplus` is emitted with the amount and the recipient on every
/// migration - and it is bounded below by nothing the launch is owed, which is the property
/// `test_the_pad_holds_no_unattributed_quote_after_a_graduation` proves at five park sizes.
///
/// ── WHAT "THE LP IS LOCKED" ACTUALLY COVERS ─────────────────────────────────────────
/// This venue can NOT promise that the graduated pool is unpullable, and the product must not
/// say that it can. A v2 pair is a shared position: anyone may `mint` into it before the
/// graduation does, and LP minted by somebody else belongs to somebody else. A park placed
/// EXACTLY on the deterministic ratio is the worst case, because it is the one shape the snap
/// cannot touch - there is nothing mispriced to arbitrage - so it survives the graduation
/// intact. Measured: 8 base of quote beside 2e8 token bought off the front of the curve, total
/// outlay 8.505 base, leaves the parker holding 4,999 bps of the finished LP, freely
/// withdrawable the moment the migration lands.
///
/// WHAT IS STILL TRUE, and it is the load-bearing half: the launch's OWN liquidity is locked
/// in full. Our mint always contributes a whole lattice unit `c = GRAD_BASE_TARGET/ratioQuote`
/// into a pool of `c + L` units, so the position that reaches the locker or 0x…dEaD is worth
/// `2 * GRAD_BASE_TARGET` at the graduation price - the entire raise plus the entire reserved
/// supply - for every incumbent size L. In the measurement above the parker's exit takes the
/// pool from 16 base back to exactly the 8 base the launch put in. They cannot reach it.
///
/// WHY NOT REFUSE INSTEAD. A share cap on the incumbent would be a permanent denial of service
/// and a strictly worse trade: an on-ratio park is unarbitrageable by construction, so unlike
/// every other shape there is no snap that clears it and no price at which a third party wants
/// to. 8.5 base would buy a launch that can never migrate, for ever, with its buyers already
/// in. Refusing to graduate is not a way of keeping the promise, it is a way of losing the
/// launch AND the promise. So the promise is made conditional and the number is published:
/// `lockedLpBps` reports what fraction of the pair's LP is beyond everyone's reach, and the
/// `Migrated` event carries the same two numbers at the moment of the migration, so a UI that
/// says "LP locked" without qualifying it is choosing not to read them.
///
/// ── THE LIQUIDITY LEGS ARE TAXED, AND THAT IS NOT FIXABLE HERE ──────────────────────
/// `LaunchToken` levies the creator tax on a transfer INTO the pair and OUT of it, which is
/// what makes the sell tax hold on every route. A v2 `addLiquidity` is a transfer into the
/// pair and a `removeLiquidity` is a transfer out of it, so BOTH liquidity legs are levied at
/// the trading rate: a third party adding LP mints against a token leg that arrived short, and
/// donates the difference to the existing LPs (measured ~2.0% of the LP a fair mint would have
/// paid); removing LP pays out the token side net of the same rate. Neither reverts and
/// neither warns.
///
/// It is WONTFIX, and not for want of trying: a v2 sell and a v2 `addLiquidity` are the SAME
/// on-chain event from the token's point of view - a transfer to the pair address - and they
/// are told apart only by which function the pair is called with afterwards, which the token's
/// `_update` hook cannot see. Any token that taxes transfers has this property; it is why
/// Uniswap's own router ships `swapExactTokensForTokensSupportingFeeOnTransferTokens` and why
/// its `addLiquidity` has no equivalent. The disposition is therefore disclosure, and the
/// disclosure has to be in the product rather than only here: a third party adding liquidity
/// to a graduated token pays the tax and there is no on-chain warning they could have read.
///
/// ── A REFUSAL IS NOT A REVERT ───────────────────────────────────────────────────────
/// `graduate` REPORTS failure instead of reverting, and hands both legs straight back to the
/// pad when it does. That is not politeness, it is the difference between a poisoned pair
/// costing the launch its migration and costing a stranger their whole transaction: the pad
/// migrates from inside `buy`, so a revert here lands on whichever buyer happened to be the
/// one that filled the curve, and on every buyer after them. Reported, the buy settles, the
/// curve keeps trading, and the migration is retried by the next buy or by anyone calling the
/// pad's permissionless `graduate(token)`. Every refusal below still refuses; none of them
/// takes a bystander down any more.
///
/// ── TRUST SURFACE ───────────────────────────────────────────────────────────────────
/// Pad-only on `claimPair` and `graduate`; `migrate` and `rebalance` are self-only, which is
/// what the try/catch frames need and grants nothing (only `graduate` can reach them, and only
/// the pad can reach `graduate`). It holds no funds between calls: the pad PUSHES the two
/// legs immediately before calling (there is no standing allowance to abuse, deliberately -
/// the pad's base account pools every live curve's collected base, and this contract is
/// admin-wired rather than pad-deployed, so a standing allowance here would be a lever a
/// `PoolSnapper`-style approval is not). Whatever the mint does not take is returned: quote to
/// the pad, token to 0x…dEaD. The pad checks `pad()` when wiring, and the deterministic-price
/// assertion catches every other kind of mis-wiring at the only moment it could do damage.
contract CurveGraduator {
    using SafeERC20 for IERC20;

    /// Burn target. NEVER address(0): that is where a v2 pair's own MINIMUM_LIQUIDITY sits
    /// and where some ERC-20s refuse a transfer outright.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// A v2 pair burns this much LP on its first mint, permanently, to nobody.
    uint256 public constant MINIMUM_LIQUIDITY = 1000;

    /// @notice Ceiling on what a graduation may hand to LP that was minted into the pair
    /// before us, measured in quote at the deterministic price and against the launch's own
    /// raise. 3%, the same number and the same reasoning as `Launchpad.SNAP_CAP_BPS`: it is
    /// not a deterrent, it is the size of a forced gift, and it is small because the only
    /// thing it has to cover is the rounding-scale incumbent a real launch actually meets.
    /// Everything above it is refused rather than paid, because paying an attacker to let a
    /// launch graduate is how a bounded leak becomes a business model.
    uint256 public constant MAX_DONATION_BPS = 300;

    /// @notice The two swap fees `rebalance` will assume a pair might charge, in bps. It tries
    /// the first and falls back to the second.
    ///
    /// They are assumptions rather than readings because a v2 pair DOES NOT PUBLISH ITS FEE:
    /// it is welded into the `swap` K check as a pair of literals and the ABI has no getter
    /// for it. The snap sizes its INPUT so that check passes at the fee it assumed, so
    /// assuming too LITTLE means the pair rejects the swap, and assuming too MUCH means we
    /// send more than the pair needed and it keeps the difference.
    ///
    /// 30 bps is Uniswap v2's own fee and an upper bound on every mainstream fork -
    /// PancakeSwap 25, ApeSwap 20, BiSwap 10, SushiSwap and QuickSwap 30 - so the first
    /// attempt is exact on Uniswap and overpays a fifth of a basis point on Pancake. 100 is
    /// the fallback for a fork nobody in this list matches; it overpays about 0.9% of the swap
    /// input, which is why it is not the first choice.
    ///
    /// Why it is worth two attempts rather than one loose number: the overpay is the whole of
    /// the leak this function has. It is money left in a pool an incumbent owns, it is FIRST
    /// order in the mispricing where our arbitrage gain is second order, and it is therefore
    /// exactly what decides whether a park can end ahead. Measured across the window by
    /// bisecting it (`test_a_whale_parked_a_whisker_off_the_ratio…`): assuming 100 leaves a
    /// peak of 4.49e14 wei, 50 parts per million of the attacker's own capital, at a 200-bps
    /// mispricing; trying 30 first moves the peak to 3.99e13 wei, 4 ppm, at 60 bps. The second
    /// attempt is not defensive clutter - it is a 11x reduction in the only leak here.
    ///
    /// Neither is a brick when wrong. Each attempt has its own try/catch, and a fee above both
    /// degrades to the un-snapped path this contract shipped with rather than failing the
    /// migration.
    uint256 public constant SWAP_FEE_BPS = 30;
    uint256 public constant MAX_SWAP_FEE_BPS = 100;

    /// The Launchpad, captured at construction. Only it can drive a claim or a graduation.
    address public immutable pad;
    /// The v2 factory: PancakeSwap on BSC, Uniswap v2 elsewhere. Injected, never derived.
    IV2Factory public immutable factory;
    /// The pad's base asset, read OFF THE PAD rather than passed, so the two cannot disagree.
    address public immutable quote;
    /// The pad's own sqrt-price encoder. Same contract, same rounding, same number.
    ISqrtEncoder public immutable snapper;
    /// The DEFAULT launch's deterministic graduation ratio (GRAD_BASE_TARGET : GRAD_LP_SUPPLY)
    /// REDUCED by its gcd, so the lattice it generates is every exact solution of
    /// `q * tokenSide == t * quoteSide` and nothing else. What `agreesWithRatio` answers from.
    /// A graduation does NOT read these: since custom curves (`Launchpad.launchCurve`) each
    /// launch carries its own target, and `_ratio` reduces THAT - which, for a default launch,
    /// is exactly this pair, so the default path mints on the same lattice it always did.
    uint256 public immutable ratioQuote;
    uint256 public immutable ratioToken;
    /// The pad's GRAD_LP_SUPPLY, as handed to the constructor: the token side of every launch's
    /// ratio, kept so `_ratio` can reduce each launch's own target against it.
    uint256 public immutable gradTokenSupply;
    /// Custody for LOCK-mode LP. Its own instance, deployed here, because `V2LpLocker.launchpad`
    /// is immutable and must be THIS contract: reusing the launcher's would mean two contracts
    /// registering locks against one pooled balance, which is the exact accounting hazard that
    /// locker's header explains at length.
    V2LpLocker public immutable locker;
    /// @notice Where quote the deterministic ratio cannot absorb goes. The pad's own
    /// `feeRecipient`, captured at construction because the pad's is immutable too, so these
    /// two can never drift apart and no admin call can re-point it later.
    ///
    /// Zero is not a valid ERC-20 destination and some tokens revert on it outright, so a pad
    /// deployed with no fee recipient degrades to 0x…dEaD rather than reverting somebody's
    /// migration over a config field they did not set. That is the ONE case where the surplus
    /// is destroyed, it is visible in this immutable before a single launch opens, and it is
    /// the safe direction: unreachable beats stuck, and stuck is what this replaced.
    ///
    /// TWO CONFIGURATIONS TO NOT SHIP, stated because both are silent. A `feeRecipient` set to
    /// the PAD would re-create the leak this replaced, one indirection further along. And a
    /// `feeRecipient` that cannot receive the quote asset - a contract that reverts, an address
    /// the quote's issuer has blacklisted - makes a migration with a surplus revert, which
    /// `graduate` catches and reports as a deferral. That is a smaller exposure than the pad
    /// already carries on the same address (there, the same broken recipient reverts every
    /// single `buy`), and it does not touch an ordinary launch at all: with no park and no
    /// donation the surplus is zero and no transfer is attempted.
    address public immutable surplusTo;

    error NotPad();
    /// A try/catch frame was entered from outside this contract. Unreachable: `migrate` and
    /// `rebalance` exist only so `graduate` can give itself a revert frame.
    error NotSelf();
    /// The factory does not agree with the pad about which pair this launch graduates into,
    /// or the pair is not over (token, quote). Reachable only by re-wiring the graduator
    /// mid-flight, and the safe answer is to refuse rather than to mint somewhere else.
    error BadPair();
    /// Somebody minted LP into the pair before us and getting to the deterministic ratio from
    /// where they left it would hand them more than MAX_DONATION_BPS of the raise.
    error Incumbent();
    /// The pair holds reserves the launch cannot reach the deterministic ratio from, either
    /// because it would have to REMOVE reserves (it cannot; only the LP holder can) or because
    /// the legs it holds are not enough to get there.
    error Unreachable();
    /// The first mint's geometric mean does not clear the 1000 wei the pair burns.
    error DustMint();
    /// The pair minted nothing, or reported reserves it cannot have.
    error NoLiquidity();
    /// THE INVARIANT. The pair did not end on the launch-time graduation price.
    error NotDeterministic();
    /// This chain HAS a canonical v2 venue recorded below and `factory_` is not it. See
    /// `canonicalV2Factory`.
    error WrongVenue();

    /// @notice A migration landed. The two LP numbers are the whole of what this venue can and
    /// cannot promise, reported at the only moment both are settled.
    /// @param lpKept LP put beyond everyone's reach - the locker's, or 0x…dEaD's.
    /// @param lpTotal the pair's whole LP supply. `lpTotal - lpKept` (less the 1000 wei
    /// MINIMUM_LIQUIDITY the pair burned to address(0)) is liquidity somebody else minted
    /// before us and can withdraw whenever they like. See `lockedLpBps`.
    event Migrated(address indexed token, address indexed pair, uint256 lpKept, uint256 lpTotal);
    /// @notice What the deterministic ratio could not take, and where it went. Quote to
    /// `surplusTo` (the platform), token to 0x…dEaD. Emitted on every migration, including the
    /// ordinary one where both numbers are rounding dust, so a zero here is a statement rather
    /// than an absence of one.
    event Surplus(address indexed token, address indexed quoteTo, uint256 quoteAmount, uint256 tokenBurned);

    /// @notice The ONE v2 factory a graduator may be bound to on this chain, or zero where no
    /// canonical venue has been recorded. Enforced in the constructor, so on a chain that has
    /// an entry here a graduator bound to anything else does not exist to be wired.
    ///
    /// @dev THE WRONG-VENUE CHECK, and the reason it is here rather than at
    /// `Launchpad.setGraduator`. Every other wiring check tests the SHAPE of a graduator:
    /// `pad()` proves it was built against this pad and `agreesWithRatio` proves its mint
    /// lattice reduces to the pad's ratio. A graduator built against BiSwap's factory
    /// (0x858E3312ed3A876947EA49d572A7C42DE08af7EE, live on BNB Chain today) passes BOTH: it
    /// names the right pad, its lattice is the pad's, `claimPair` resolves a real BiSwap pair
    /// because BiSwap's `createPair` works, launches open, and the first graduation mints a
    /// launch's entire liquidity onto a DEX nobody chose - with PancakeSwap holding no pair
    /// for the token and not one revert anywhere along the way. BNB Chain carries at least
    /// three live Uniswap-v2 forks, so "the wrong factory is dead and `claimPair` reverts" is
    /// not the safety net the older comment on `setGraduator` claimed it was.
    ///
    /// The pad cannot ask this question. It has 298 bytes of EIP-170 headroom and, more to
    /// the point, no way to answer it: one live v2 factory is indistinguishable from another
    /// by anything either contract can read - same interface, same `getPair`, same working
    /// `createPair`. The only thing that separates them is which venue the chain's liquidity
    /// and its traders are actually on, which is a fact about the world. So it is recorded
    /// here as a fact about the world, keyed by chain, and checked at the earliest moment it
    /// can be: construction. A wrong venue is then not a wiring mistake that can be made, on
    /// these chains, by anyone, including an admin calling `setGraduator` by hand.
    ///
    /// It costs the pad nothing and this contract almost nothing: constructor code is initcode
    /// and initcode is not measured by EIP-170.
    ///
    /// Zero for every other chain, and that is the honest answer rather than a defaulted one:
    /// we have not verified a canonical v2 venue there, and inventing one would refuse correct
    /// deployments while proving nothing. Those chains keep exactly the defence they had - the
    /// deploy script's own constant, which is why `DeployMainnet` now pins the venue per chain
    /// too. Adding a chain here is a deliberate code change with an on-chain address in it,
    /// which is precisely the bar an env var did not clear.
    function canonicalV2Factory() public view returns (address) {
        // PancakeSwap v2, BNB Chain. On-chain: `router(0x10ED…24E).factory()` returns this and
        // the factory reports 2.65M pairs. The same constant `DeployBSC` pins.
        if (block.chainid == 56) return 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
        // PancakeSwap v2, BNB testnet - the rehearsal chain. Verified the same way
        // (router 0xD99D…50D1 names it; 363,010 pairs).
        if (block.chainid == 97) return 0x6725F303b657a9451d8BA641348b6761A6CC7a17;
        return address(0);
    }

    /// @param pad_ the Launchpad. Everything else is read off it, so a mis-wired graduator
    /// fails at `Launchpad.setGraduator` rather than at somebody's graduation.
    /// @param factory_ the chain's v2 factory (PancakeSwap v2 on BSC).
    /// @param gradTokenSupply_ the pad's GRAD_LP_SUPPLY. The one number that cannot be read
    /// off the pad (it is internal), so the one number a deploy script can get wrong. A wrong
    /// value produces a wrong lattice and every graduation under it would fail
    /// NotDeterministic, for ever, with buyers already in - so it is refused at WIRING time
    /// instead: `Launchpad.setGraduator` asks `agreesWithRatio` before it will point a pad
    /// here at all. The graduation-time assertion stays as the backstop it always was.
    /// @param platformOwner_ becomes the `V2LpLocker` owner: it can extend a lock and nothing
    /// else. Zero defaults to the deployer.
    constructor(address pad_, address factory_, uint256 gradTokenSupply_, address platformOwner_) {
        if (pad_ == address(0) || factory_ == address(0) || gradTokenSupply_ == 0) revert BadPair();
        // THE VENUE, not just the shape of it. Everything else this constructor checks would
        // pass just as happily against BiSwap's factory as against PancakeSwap's - see
        // `canonicalV2Factory` for why that is the failure that actually happens and why the
        // check has to live here rather than at `Launchpad.setGraduator`.
        address want = canonicalV2Factory();
        if (want != address(0) && factory_ != want) revert WrongVenue();
        pad = pad_;
        factory = IV2Factory(factory_);
        quote = IPad(pad_).base();
        snapper = ISqrtEncoder(IPad(pad_).snapper());
        uint256 q = IPad(pad_).GRAD_BASE_TARGET();
        uint256 g = _gcd(q, gradTokenSupply_);
        ratioQuote = q / g;
        ratioToken = gradTokenSupply_ / g;
        gradTokenSupply = gradTokenSupply_;
        address fr = IPad(pad_).feeRecipient();
        surplusTo = fr == address(0) ? DEAD : fr;
        locker = new V2LpLocker(address(this), platformOwner_ == address(0) ? msg.sender : platformOwner_);
    }

    modifier onlyPad() {
        if (msg.sender != pad) revert NotPad();
        _;
    }

    // =========================================================================
    //                                 LAUNCH
    // =========================================================================

    /// @notice Claim the pair a curve launch will graduate into, at LAUNCH.
    ///
    /// @dev Claimed early for the reason the v3 path opens its pool early: the token address
    /// is public for the whole bonding phase, so anything left to be created lazily at
    /// graduation is something a griefer can create first on their own terms. Here the
    /// asymmetry is even sharper than on v3 - `createPair` is free and there is only ever one
    /// pair - so the pad records the address once, at a moment when the token has just been
    /// minted entirely to the pad and NOBODY else can be holding it.
    ///
    /// That last sentence is what `totalSupply() == 0` asserts. It cannot fail on a real
    /// launch: minting LP needs both legs, one of which is a token that did not exist until
    /// this transaction. It is checked anyway, because "unreachable" and "unchecked" are not
    /// the same thing and the failure it would catch (a factory handing back somebody else's
    /// pool) is the one that silently mints a launch's whole liquidity into a stranger's
    /// position.
    function claimPair(address token) external onlyPad returns (address pair) {
        pair = _resolve(token);
        if (IV2Pair(pair).totalSupply() != 0) revert BadPair();
    }

    // =========================================================================
    //                              GRADUATION
    // =========================================================================

    /// @notice Migrate a graduated curve into the v2 pair, at the deterministic price, and
    /// put the LP where the launch configured it.
    ///
    /// The pad pushes both legs immediately before calling. This contract then owns exactly
    /// what it was pushed plus whatever it can `skim` out of the pair, spends what the
    /// deterministic ratio takes, and returns the rest in the same call.
    ///
    /// @param pair the venue recorded at launch. Re-derived from the factory and re-checked;
    /// passed only so a re-wired graduator cannot quietly migrate a launch somewhere else.
    /// @param gradSqrt the launch-time graduation price. The post-mint reserves must encode
    /// to exactly this or the migration is refused.
    /// @param unlockTime 0 to burn the LP to 0x…dEaD, otherwise the timestamp the
    /// `V2LpLocker` releases it to `creator` at (>= 90 days out, enforced by the locker).
    /// @return ok whether the migration happened. FALSE means it did not and both legs are
    /// back at the pad, unspent - see the "a refusal is not a revert" note in the header.
    /// @return quoteUsed / tokenUsed what actually reached the pair, for the pad's event.
    ///
    /// @dev The try/catch is the whole of this function. Everything it guards is in `migrate`,
    /// which is the body this contract shipped with plus the snap; the catch's only job is to
    /// put the pad's money back. It can do that unconditionally and without bookkeeping
    /// because a reverted `migrate` leaves this contract holding EXACTLY what the pad pushed
    /// a moment ago - the sub-call's revert unwinds every transfer it made - and because this
    /// contract holds nothing at rest, so its whole balance is that push.
    ///
    /// The catch pays the PAD ITS PUSH BACK, to the wei, and hands anything on top of it to
    /// `surplusTo` exactly as the success path does. Both halves are load-bearing:
    ///
    ///   • THE PUSH HAS TO COME BACK WHOLE, or the deferral is a loss rather than a retry:
    ///     `_graduateV2` restores `graduated` and `unlockTime` on precisely that promise, and
    ///     the curve carries on trading against a raise the pad must still be holding. Nothing
    ///     has been arbitraged off anyone at this point, because the sub-call unwound.
    ///
    ///   • ANYTHING ABOVE IT MUST NOT. An earlier version paid the pad this contract's whole
    ///     quote balance and called the difference "a gift to the pad", which it is not: the
    ///     pad's base account is the POOLED `realBase` of every live curve, nothing on the pad
    ///     reads its raw balance, a graduated launch's `sell` reverts `NotCurve` and a live
    ///     one's is capped at its own credit. A wei that arrives there unattributed is a wei
    ///     nobody can ever move again. Measured: 7 quote donated to this address plus one
    ///     forced refusal left the pad holding 15 against 8 of live-curve credit, for ever.
    ///     That is the same stranding the success path already closed, on the other branch.
    ///
    /// The push is `getLaunch(token).realBase` and not a guess: `_graduate` computes
    /// `baseForLp = L.realBase`, `_graduateV2` transfers exactly that, and nothing between it
    /// and this frame writes the field. It is NOT `GRAD_BASE_TARGET` - the graduating buy is
    /// clamped at the SUPPLY cap rather than the base target, so a raise can land above it -
    /// and it is not this contract's balance, which is the bug.
    ///
    /// `getLaunch` is called unwrapped because it cannot revert: it is a view that copies a
    /// storage struct into memory and makes no external call, no division and no cast. The
    /// clamp below covers the only other way the number could be wrong in a direction that
    /// costs somebody - a quote asset that delivered less than it was sent - by degrading to
    /// the old behaviour rather than to a failed transfer.
    function graduate(address token, address pair, uint160 gradSqrt, address creator, uint64 unlockTime)
        external
        onlyPad
        returns (bool ok, uint256 quoteUsed, uint256 tokenUsed)
    {
        try this.migrate(token, pair, gradSqrt, creator, unlockTime) returns (uint256 q, uint256 t) {
            _releasePlatformSupply(token);
            return (true, q, t);
        } catch {
            // The token leg goes back whole and is NOT split the same way, because donated
            // launch token does not strand at the pad: the pad's balance of a given launch's
            // token is that launch's alone, and `_graduateV2` re-reads it as `tokenForLp` on
            // the retry, so a donation there is liquidity for this launch rather than a wei
            // nothing can reach.
            uint256 bt = IERC20(token).balanceOf(address(this));
            if (bt > 0) IERC20(token).safeTransfer(pad, bt);
            uint256 bq = IERC20(quote).balanceOf(address(this));
            if (bq > 0) {
                uint256 owed = IPad(pad).getLaunch(token).realBase;
                if (owed > bq) owed = bq; // never promise more than is actually here
                IERC20(quote).safeTransfer(pad, owed);
                if (bq > owed) IERC20(quote).safeTransfer(surplusTo, bq - owed);
            }
        }
    }

    /// @dev pad v3.2 (owner decision 2026-10-17, (a) "hold until graduation"): the curve launch's 1% platform
    /// cut sits in the pad's `PlatformSupply` until the launch graduates; this is that graduation, so free it
    /// now (`release` pays only the platform's supply recipient). Best effort and never load-bearing: a pad
    /// without `platformSupply()` (v3/v3.1) or any refusal leaves the migration exactly as it was, and the cut
    /// stays releasable by anyone through `PlatformSupply.release`.
    function _releasePlatformSupply(address token) private {
        (bool ok, bytes memory r) = pad.staticcall(abi.encodeWithSignature("platformSupply()"));
        if (!ok || r.length < 32) return;
        address ps = abi.decode(r, (address));
        if (ps.code.length == 0) return;
        try IPlatformSupplyRelease(ps).release(token) {} catch {}
    }

    /// @dev The migration itself. External only so `graduate` can wrap it in a revert frame;
    /// self-only so that is the only way in.
    /// @notice pad v3.2 graduation lock: 90 days, beneficiary = the platform (owner decision 2026-10-17).
    uint64 public constant PLATFORM_LOCK = 90 days;

    /// @notice True on a pad v3.2 (`v3lpOff()`): the graduation LP is locked 90 days to the platform.
    /// A STATICCALL so a v3/v3.1 pad, which has no such function, reads as false.
    function _platformLock() internal view returns (bool) {
        (bool ok, bytes memory r) = pad.staticcall(abi.encodeWithSignature("v3lpOff()"));
        return ok && r.length >= 32 && abi.decode(r, (bool));
    }

    function migrate(address token, address pair, uint160 gradSqrt, address creator, uint64 unlockTime)
        external
        returns (uint256 quoteUsed, uint256 tokenUsed)
    {
        if (msg.sender != address(this)) revert NotSelf();
        if (_resolve(token) != pair) revert BadPair();
        bool tokenIsToken0 = IV2Pair(pair).token0() == token;

        // ── self-heal: take back anything donated to the pair ───────────────────────────
        // A v2 pair prices its first mint off realised balances, so an unmatched balance IS a
        // price the launch never chose. `skim` pays out balance-minus-reserve to any caller,
        // which makes a donation to an unminted pair recoverable in full - so it is recovered,
        // here, into this launch's own legs. On a pair that already has reserves it takes only
        // the excess, which is the same statement one level down.
        //
        // FIRST, and the order is load-bearing: the snap below sends a leg to the pair and
        // asks it to `swap`, and a v2 pair reads what it was paid off its own balance. An
        // unskimmed donation sitting there would be counted as part of our input and the swap
        // would be sized against a number we did not send.
        {
            (uint256 b0, uint256 b1) = (
                IERC20(IV2Pair(pair).token0()).balanceOf(pair), IERC20(IV2Pair(pair).token1()).balanceOf(pair)
            );
            (uint112 s0, uint112 s1,) = IV2Pair(pair).getReserves();
            if (b0 > s0 || b1 > s1) IV2Pair(pair).skim(address(this));
        }

        // ── the snap. Tight fee first, loose fee only if the pair rejects that - the tight
        // one covers every mainstream v2 fork and leaks a third as much (see SWAP_FEE_BPS).
        // Each attempt gets its own frame, so a pair that refuses the trade costs the
        // migration nothing it was not already going to cost: with no snap at all we are
        // exactly where this contract shipped, with `_incumbent` to judge the mint.
        try this.rebalance(token, pair, tokenIsToken0, SWAP_FEE_BPS) {}
        catch {
            try this.rebalance(token, pair, tokenIsToken0, MAX_SWAP_FEE_BPS) {} catch {}
        }

        (quoteUsed, tokenUsed) = _seed(token, pair, tokenIsToken0, gradSqrt);

        // ── LP disposition ─────────────────────────────────────────────────────────────
        // MEASURED, never the number `mint` returned: the pair is an address the factory
        // chose, not one we deployed, and on a first mint the amount we can actually move is
        // the geometric mean MINUS the 1000 wei the pair burned to address(0). Promising the
        // locker a number that includes that dust would make its custody check fail.
        uint256 lp = IV2Pair(pair).balanceOf(address(this));
        if (lp == 0) revert NoLiquidity();
        // PAD v3.2 (owner decision 2026-10-17): the graduation LP is LOCKED FOR 90 DAYS WITH THE PLATFORM
        // as beneficiary (`registerPlatform`: the locker owner), whatever lock mode the creator picked -
        // no burn, no forever lock, no creator-chosen duration. After expiry only the locker owner or the
        // beneficiary can `unlock`, and it pays the platform (event `PlatformWithdrawn`). A v3/v3.1 pad
        // (no `v3lpOff()`, or false) keeps its old behaviour: burn on 0 unlock time, else the creator's lock.
        if (_platformLock()) {
            IERC20(pair).safeTransfer(address(locker), lp);
            locker.registerPlatform(token, pair, lp, uint64(block.timestamp + PLATFORM_LOCK));
        } else if (unlockTime == 0) {
            // 0x…dEaD. No key, so the LP - and on v2 the accrued swap fees with it, since a
            // v2 pair retains fees INSIDE the reserves - is beyond everyone including us.
            IERC20(pair).safeTransfer(DEAD, lp);
        } else {
            // Transfer first, register second: `V2LpLocker.register` proves custody against
            // its own pooled balance and rejects a promise it cannot back.
            IERC20(pair).safeTransfer(address(locker), lp);
            locker.register(token, pair, lp, creator, unlockTime);
        }
        // What we just put beyond reach, against what the pair's LP now is. The difference is
        // liquidity somebody else minted before us, and this is where it stops being invisible
        // - see "what 'the LP is locked' actually covers" in the header.
        emit Migrated(token, pair, lp, IV2Pair(pair).totalSupply());

        // ── residue ────────────────────────────────────────────────────────────────────
        // One leg is always left a little short of the lattice point, and after a skimmed
        // donation or an arbitraged park it can be left a LOT short - a 24 base park against
        // an 8 base raise leaves 23 base of quote here. Neither leg can go into the pair: a v2
        // pair has no ranges, so there is no equivalent of the v3 path's one-sided sink, and a
        // transfer plus `sync` would move the very price this function just proved. Nor can a
        // swap help: `_seed` sizes the mint off the COMBINED holdings of this contract and the
        // pair, and a swap conserves both of those totals, so `k` is invariant under trading
        // and a quote surplus exists exactly because the token side is what bound it.
        //
        // So they are disposed of, differently, and each for its own reason. The token side
        // BURNS, because destroying it reduces supply and every holder is better for it. The
        // quote side is protocol revenue and goes to `surplusTo`: it is provably never the
        // launch's raise (the pool takes the whole raise first, at every park size), the
        // launch's LP is not made smaller by a wei of it, and the two other candidates are
        // both worse - the creator can BE the parker, so paying them refunds the attack, and
        // burning quote punishes nobody while destroying value the protocol is holding. The
        // full argument, including why it cannot go to the pool, is in the header.
        uint256 leftToken = IERC20(token).balanceOf(address(this));
        if (leftToken > 0) IERC20(token).safeTransfer(DEAD, leftToken);
        uint256 leftQuote = IERC20(quote).balanceOf(address(this));
        if (leftQuote > 0) IERC20(quote).safeTransfer(surplusTo, leftQuote);
        // Unconditional, so a migration that stranded nothing SAYS it stranded nothing.
        emit Surplus(token, surplusTo, leftQuote, leftToken);
    }

    // =========================================================================
    //                        THE SNAP (v2's answer to PoolSnapper)
    // =========================================================================

    /// @notice Trade the pair onto the deterministic ratio before the launch mints into it.
    /// Self-only; `migrate` is the only caller.
    ///
    /// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────
    /// Without it, an incumbent LP position at a price nobody chose refuses the graduation
    /// outright: `Unreachable` when the pair holds more of a leg than the lattice point we
    /// can afford, `Incumbent` when topping it up to the ratio would hand the incumbent more
    /// than MAX_DONATION_BPS of the raise. Measured, the cheapest such block cost 1e9 wei of
    /// quote plus 8.05e24 token wei bought for 0.05 base off the launch's own curve, and a
    /// six-point sweep refused five of six sizes. A gwei is not a price; that is a denial of
    /// service on a mechanic the whole product rests on.
    ///
    /// ── WHY V2 CAN DO WHAT V3 COULD NOT ─────────────────────────────────────────────────
    /// `PoolSnapper` has to be stingy - a budget, a cap that scales as b^2/(1+b), a walk to
    /// other fee tiers - because a v3 position parked one tick under `gradSqrt` is filled AT
    /// `gradSqrt` with NO SLIPPAGE, so the snap is a forced buyer at a price the attacker set.
    /// That shape does not exist here. A v2 pair is one constant-product curve with no ranges,
    /// so walking it from a wrong price to the right one prices every wei strictly in OUR
    /// favour and the marginal wei exactly at `gradSqrt`. An incumbent at the wrong price is
    /// not a toll, it is an arbitrage, and this function is the launch taking it.
    ///
    /// Two consequences, and they are why there is deliberately NO budget cap here:
    ///
    ///   • THE POOL SIZE IS UNTOUCHED. A swap moves value between this contract and the pair
    ///     without creating or destroying either leg, so `ourQuote + rQ` and `ourToken + rT`
    ///     are both invariant across it - and `k`, which `_seed` computes as the min of those
    ///     two divided by the lattice units, is therefore invariant too. The snap cannot make
    ///     the graduated LP smaller. It can only change who owns a share of it.
    ///
    ///   • IT IS AFFORDABLE FOR EVERYTHING BUT A WHALE, and the boundary is worth stating
    ///     exactly rather than hand-waving, because it is where this stops working. Landing
    ///     on the ratio leaves reserves `(L*ratioQuote, L*ratioToken)`, and L is the
    ///     GEOMETRIC MEAN of the pair's two reserves measured in lattice units - call them u
    ///     (the leg we pay) and v (the leg we take), so L = sqrt(u*v). We must supply
    ///     `(L - u) * unit`, and the launch's own two legs are exactly ONE lattice point of
    ///     size `c = GRAD_BASE_TARGET / ratioQuote` (they have to be: `gradSqrt` is that
    ///     ratio). So the snap runs iff
    ///         sqrt(u*v) <= min(u, v) + c.
    ///     A position NEAR the ratio has u ~ v and passes at ANY size. A badly mispriced one
    ///     passes while the product of its legs stays under roughly c^2, which for the
    ///     shipped constants is about 1,600 base parked against 0.1% of supply - two orders
    ///     of magnitude past every block in `test_a_sweep_of_incumbent_parks…`, and a
    ///     position whose owner is exposed to every arbitrageur on the chain for as long as
    ///     they hold it. Past that the snap steps aside, `_incumbent` judges the mint exactly
    ///     as it did before this function existed, and a refusal is a DEFERRAL the pad clears
    ///     later rather than a reverted transaction.
    ///
    /// ── WHAT IT COSTS, STATED ───────────────────────────────────────────────────────────
    /// Two leaks, both paid to the incumbent: the pair's own swap fee on our input, and the
    /// extra input `MAX_SWAP_FEE_BPS` makes us send. Both are a fraction of the swap input,
    /// and the swap input is set by how badly the pair was mispriced.
    ///
    /// Netted against the arbitrage the same trade takes off the incumbent, an incumbent ends
    /// AHEAD only in a narrow window: the fee is first-order in the mispricing while our
    /// arbitrage gain is second-order, so a park a whisker off the ratio collects a little and
    /// one visibly off it loses. Both directions are MEASURED rather than argued -
    /// `test_a_whale_parked_a_whisker_off_the_ratio…` bisects the window with a park the size
    /// of the whole raise, and `test_a_sweep_of_incumbent_parks…` prices six real blocks, none
    /// of which profits. The window peaks at a 60-bps mispricing and pays 3.99e13 wei there: 4
    /// parts per million of the attacker's own capital, 0.0005% of the raise, on a position
    /// they have to hold in the pair across a graduation they cannot time. It is bounded on
    /// both axes - the profit is already negative by a 3% mispricing, and past the
    /// affordability line above there is no swap and therefore no fee at all.
    ///
    /// Outside the window they lose, and they lose a lot: the 1-base-against-1-token mint that
    /// used to collect 12% of the raise now ends holding 0.0025% of the finished pool.
    ///
    /// `_incumbent` is not retired by any of this. It still judges what the mint actually
    /// hands over, on the reserves as they are AFTER this runs, so a shape the snap could not
    /// reach is refused exactly as it was before.
    ///
    /// ── THE ARITHMETIC ──────────────────────────────────────────────────────────────────
    /// Two unknowns - what we send (a) and what we take (b) - and two conditions:
    ///
    ///   1. THE PAIR MUST ACCEPT IT. `swap` re-derives what it was paid from its own balance
    ///      and requires `(rIn + a*g)*(rOut - b) >= rIn*rOut` for its own fee factor g, which
    ///      it does not publish. Sizing `a` at the WORST fee we will assume makes the check
    ///      pass at every fee at or under it, with the surplus left in the pair.
    ///   2. THE RESULT MUST BE AN EXACT LATTICE POINT. Not "close to the ratio": `_seed`
    ///      needs `k*ratioQuote >= rQ` and `k*ratioToken >= rT`, and that follows from L <= k
    ///      only when both reserves are exact multiples of their units. So `a` is rounded UP
    ///      to the next whole multiple L of the input unit and `b` is set from L directly.
    ///      Rounding up only ever sends more than condition 1 needs, so it cannot break it.
    /// @param feeBps the swap fee to SIZE THE INPUT AGAINST, not one the pair is asked for.
    /// `migrate` passes `SWAP_FEE_BPS` and then `MAX_SWAP_FEE_BPS`; self-only, so those two
    /// constants are the only values that ever reach it.
    function rebalance(address token, address pair, bool tokenIsToken0, uint256 feeBps) external {
        if (msg.sender != address(this)) revert NotSelf();
        (uint112 r0, uint112 r1,) = IV2Pair(pair).getReserves();
        (uint256 rQ, uint256 rT) = tokenIsToken0 ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
        // Nothing to price against. A pair with no LP has no price to be wrong (the mint sets
        // it), and one reporting a zero leg cannot be swapped against at all - `_seed` and
        // `_incumbent` name that case for what it is.
        if (rQ == 0 || rT == 0) return;

        (uint256 q, uint256 t) = _ratio(token);
        // The comparison is the price test, cross-multiplied so it is exact. Both products
        // are bounded: reserves are uint112 and the reduced units are bounded by the launch's
        // own target and GRAD_LP_SUPPLY (<= 8e26 and 2e26, both under 2^90).
        uint256 lhs = rQ * t;
        uint256 rhs = rT * q;
        if (lhs == rhs) return; // already on the ray; the mint donates nothing
        // Quote-heavy means the pair prices the token ABOVE `gradSqrt`, so we sell token into
        // it and take quote out. Token-heavy is the mirror.
        bool payToken = lhs > rhs;
        (uint256 rIn, uint256 rOut, uint256 inUnit, uint256 outUnit) =
            payToken ? (rT, rQ, t, q) : (rQ, rT, q, t);

        // The no-fee landing point: `rIn_f = sqrt(rIn * rOut * inUnit / outUnit)` is where the
        // constant product meets the lattice ray. mulDiv carries the full 512-bit product, so
        // the only way this reverts is a quotient that genuinely does not fit - which the
        // caller's try/catch reads as "no snap".
        uint256 s = Math.sqrt(Math.mulDiv(rIn * rOut, inUnit, outUnit));
        if (s <= rIn) return; // the direction test already said otherwise; nothing to do

        // Inflate by the assumed fee, then round the RESULT up to a whole lattice multiple.
        uint256 L = Math.ceilDiv(rIn + Math.ceilDiv((s - rIn) * 10000, 10000 - feeBps), inUnit);
        uint256 a = L * inUnit - rIn;
        // We hold what the pad pushed us and nothing else. `a <= ourBalance` is a theorem for
        // the exact landing point (see above); this covers the wei the two roundings add, and
        // refusing here is the same non-event as any other reason not to snap.
        if (a == 0 || a > IERC20(payToken ? token : quote).balanceOf(address(this))) return;
        uint256 outFinal = L * outUnit;
        if (outFinal >= rOut) return; // nothing to take out: the pair is already at or past it
        uint256 b = rOut - outFinal;

        IERC20(payToken ? token : quote).safeTransfer(pair, a);
        // Empty `data`, so the pair makes no callback. `to` is this contract, which a v2 pair
        // checks is neither of its two tokens - it is not.
        bool outIsToken0 = payToken ? !tokenIsToken0 : tokenIsToken0;
        IV2Pair(pair).swap(outIsToken0 ? b : 0, outIsToken0 ? 0 : b, address(this), "");
    }

    // =========================================================================
    //                            SIZING + INVARIANT
    // =========================================================================

    /// @dev Size the mint onto the deterministic lattice, execute it, and prove the price.
    ///
    /// The whole of the pricing decision is the choice of `k`. Final reserves are
    /// `(k*ratioQuote, k*ratioToken)` by construction, so the price is fixed before a single
    /// wei moves and the only freedom left is how big the position is. `k` is the largest
    /// value both legs can pay for, which spends the raise rather than leaving it idle.
    function _seed(address token, address pair, bool tokenIsToken0, uint160 gradSqrt)
        private
        returns (uint256 dQ, uint256 dT)
    {
        (uint112 r0, uint112 r1,) = IV2Pair(pair).getReserves();
        (uint256 rQ, uint256 rT) = tokenIsToken0 ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
        (uint256 q, uint256 t) = _ratio(token);

        uint256 k = Math.min((IERC20(quote).balanceOf(address(this)) + rQ) / q, (IERC20(token).balanceOf(address(this)) + rT) / t);
        uint256 nQ = k * q;
        uint256 nT = k * t;
        // Only ADD. Reserves belong to whoever holds the LP against them; a lattice point
        // under what the pair already holds is not a mint we could make even if we wanted to.
        if (nQ < rQ || nT < rT) revert Unreachable();
        dQ = nQ - rQ;
        dT = nT - rT;

        uint256 supply = IV2Pair(pair).totalSupply();
        if (supply == 0) {
            // First mint. The pair burns MINIMUM_LIQUIDITY and reverts outright below it, so
            // check it here where the error can say which of the two legs was dust.
            if (Math.sqrt(dQ * dT) <= MINIMUM_LIQUIDITY) revert DustMint();
        } else {
            _incumbent(supply, rQ, rT, dQ, dT, nQ, q, t);
        }

        IERC20(quote).safeTransfer(pair, dQ);
        IERC20(token).safeTransfer(pair, dT);
        IV2Pair(pair).mint(address(this));

        // ── THE INVARIANT ──────────────────────────────────────────────────────────────
        // Read back what the pair actually holds and re-encode it through the pad's own
        // encoder. Not "did we compute the right amounts" - what the pair ENDED at, which is
        // the only statement that survives a donation, an incumbent, a factory that lies about
        // token ordering, or a lattice built from a wrong constructor argument.
        (r0, r1,) = IV2Pair(pair).getReserves();
        if (r0 == 0 || r1 == 0) revert NoLiquidity();
        if (snapper.encodeSqrtPrice(r1, r0) != gradSqrt) revert NotDeterministic();
    }

    /// @dev Price what topping the pair up to the lattice hands to LP that was already there.
    ///
    /// v2's `mint` pays `min(dQ*S/rQ, dT*S/rT)` and quietly donates the non-binding leg's
    /// excess to every existing holder pro rata, so an incumbent who set a wild price collects
    /// the difference between the two legs. Mirroring the pair's own formula is the point:
    /// this judges the exact number the pair is about to hand us, not a model of it.
    ///
    /// Everything is denominated in quote at the deterministic price, which makes the pool
    /// value trivial - the final reserves are exactly (nQ, nT) on the lattice, so the token
    /// side is worth nQ too and the whole pool is worth 2*nQ. What we put in is worth
    /// `dQ + dT*q/t`; what we get back is our share of that pool. The gap is the donation.
    /// It is zero, exactly, whenever the incumbent's reserves already sit on the lattice,
    /// which is what makes this a test of THEIR price and not a tax on ours.
    function _incumbent(
        uint256 supply,
        uint256 rQ,
        uint256 rT,
        uint256 dQ,
        uint256 dT,
        uint256 nQ,
        uint256 q,
        uint256 t
    ) private pure {
        // A pair reporting LP against a zero reserve cannot be minted into at all (its own
        // mint divides by the reserve), so say so here rather than surfacing a panic.
        if (rQ == 0 || rT == 0) revert NoLiquidity();
        uint256 lp = Math.min(Math.mulDiv(dQ, supply, rQ), Math.mulDiv(dT, supply, rT));
        uint256 given = dQ + Math.mulDiv(dT, q, t); // what we contribute, in quote
        uint256 back = Math.mulDiv(2 * nQ, lp, supply + lp); // our share of the finished pool
        if (given > back + (nQ * MAX_DONATION_BPS) / 10000) revert Incumbent();
    }

    // =========================================================================
    //                                HELPERS
    // =========================================================================

    /// @dev Ask the factory for the pair and verify the answer covers OUR two assets. The
    /// factory is injected config: on a fork whose init-code hash differs from Uniswap's, a
    /// contract that computed the address instead of asking would be pointing at nothing, and
    /// one that asked without checking would mint into whatever it was handed.
    function _resolve(address token) private returns (address pair) {
        pair = factory.getPair(token, quote);
        if (pair == address(0)) pair = factory.createPair(token, quote);
        if (pair == address(0)) revert BadPair();
        address t0 = IV2Pair(pair).token0();
        address t1 = IV2Pair(pair).token1();
        if (!((t0 == token && t1 == quote) || (t0 == quote && t1 == token))) revert BadPair();
    }

    /// @dev Euclid. Two iterations for the shipped constants (8e18, 2e26 reduce to 1 : 25e6).
    /// It runs at construction and once per `_ratio` - i.e. a handful of times per graduation,
    /// never on a trade - and Euclid on two numbers under 2^90 is bounded by ~130 steps.
    function _gcd(uint256 a, uint256 b) private pure returns (uint256) {
        while (b != 0) {
            (a, b) = (b, a % b);
        }
        return a;
    }

    /// @dev THIS launch's deterministic ratio, reduced: (gradTarget : gradTokenSupply) over
    /// their gcd. Per launch because a `launchCurve` launch graduates at 4x its own virtual
    /// base rather than at GRAD_BASE_TARGET, and the lattice has to be the ratio its gradSqrt
    /// was encoded from or `_seed`'s re-encode can never match it. For a default launch this is
    /// (ratioQuote, ratioToken) exactly. The pad only accepts whole-gwei custom bases, so the
    /// gcd is >= 4e9 and the lattice stays fine-grained (see `Launchpad._customVBase`).
    ///
    /// A token the pad has no curve for reports a zero target, which reduces to (0, 1) and makes
    /// `_seed` divide by zero - a revert inside `migrate`, i.e. a refusal, never a mint. The pad
    /// never sends one: only a CURVE launch with a pinned venue reaches `graduate`.
    function _ratio(address token) private view returns (uint256 q, uint256 t) {
        (, uint256 target) = IPad(pad).curveOf(token);
        uint256 g = _gcd(target, gradTokenSupply);
        (q, t) = (target / g, gradTokenSupply / g);
    }

    // =========================================================================
    //                                 VIEWS
    // =========================================================================

    /// @notice Does this graduator's mint lattice reduce to `quoteSide : tokenSide`?
    ///
    /// @dev THE WIRING-TIME CHECK, answered here rather than computed by the caller because
    /// the caller is `Launchpad.setGraduator` and the pad is the contract pressed against
    /// EIP-170 - the same argument that put the price math on `PoolSnapper`.
    ///
    /// What it is for: `gradTokenSupply_` is the one number this contract cannot read off the
    /// pad (`GRAD_LP_SUPPLY` is internal there), so it is a constructor argument, so it is a
    /// thing a deploy script can get wrong. Wrong by any factor at all and everything here is
    /// still self-consistent - pairs get claimed, launches open, buyers fill the curve - right
    /// up until the first graduation mints at a price the launch never published and reverts
    /// `NotDeterministic`, permanently, for every launch already under it. Cross-multiplied
    /// rather than compared after a second reduction: `ratioQuote/ratioToken` is already in
    /// lowest terms, so equality of the cross products is equality of the ratios exactly, for
    /// every faithful reduction and for no other. An argument large enough to overflow the
    /// multiplication reverts, which is the same refusal spelled differently.
    function agreesWithRatio(uint256 quoteSide, uint256 tokenSide) external view returns (bool) {
        return ratioQuote * tokenSide == ratioToken * quoteSide;
    }

    /// @notice The pair a curve launch will graduate into, before it has. Zero when the
    /// factory has no pair yet, which is the honest answer rather than a computed guess.
    function pairFor(address token) external view returns (address) {
        return factory.getPair(token, quote);
    }

    /// @notice How much of this launch's graduated LP is beyond EVERYONE's reach, in bps of
    /// the pair's whole LP supply. 10000 means the pool cannot be pulled by anyone. Anything
    /// less is third-party liquidity that was minted into the pair before the graduation and
    /// can be withdrawn at will, and the launch page must not call that "locked".
    ///
    /// @dev THE NUMBER A UI HAS TO READ BEFORE IT CLAIMS ANYTHING. A v2 pair is a shared
    /// position and `mint` is permissionless, so "the LP is locked" is a statement about a
    /// SHARE, not about a pool - see the header for why refusing to graduate instead would be
    /// a strictly worse trade, and for the measurement (an on-ratio park costing 8.505 base
    /// keeps 4,999 bps of an 8 base launch's pool).
    ///
    /// Three destinations count, and each is unreachable by a different mechanism: the
    /// `locker`, which releases only to the creator and only after its own 90-day floor;
    /// 0x…dEaD, which has no key; and address(0), where the pair burned its own
    /// MINIMUM_LIQUIDITY. The locker's balance is per-PAIR and every launch has its own pair,
    /// so a shared locker cannot inflate one launch's answer with another's.
    ///
    /// Deliberately measured off live balances rather than off what the migration recorded, so
    /// it stays true afterwards: it FALLS when a timelock expires and the creator withdraws,
    /// and it RISES when anybody burns LP of their own accord. Zero before graduation and for
    /// any token this graduator has no pair for, which is the honest answer to "how much of a
    /// pool that does not exist is locked".
    function lockedLpBps(address token) external view returns (uint256) {
        address pair = factory.getPair(token, quote);
        if (pair == address(0)) return 0;
        uint256 supply = IV2Pair(pair).totalSupply();
        if (supply == 0) return 0;
        uint256 kept = IV2Pair(pair).balanceOf(address(locker)) + IV2Pair(pair).balanceOf(DEAD)
            + IV2Pair(pair).balanceOf(address(0));
        return (kept * 10000) / supply;
    }
}
