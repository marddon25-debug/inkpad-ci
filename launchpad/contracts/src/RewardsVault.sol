// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice The slice of the Uniswap v4 PoolManager this vault needs, declared locally and
/// deliberately NOT imported. PoolManager is pinned to solc 0.8.26 + cancun (its flash
/// accounting is TSTORE/TLOAD); this file rides the v3 toolchain at 0.8.35 + berlin, and an
/// import would drag both into one compilation unit that cannot exist. An interface imports
/// nothing and compiles to nothing - the same escape hatch V4Launcher uses for
/// PositionManager and Permit2.
/// `Currency` and `PoolId` are user-defined value types, which the ABI flattens to their
/// underlying address/bytes32, so these signatures hash to byte-identical selectors.
interface IPoolManagerMin {
    function unlock(bytes calldata data) external returns (bytes memory);
    function burn(address from, uint256 id, uint256 amount) external;
    function take(address currency, address to, uint256 amount) external;
    function balanceOf(address owner, uint256 id) external view returns (uint256);
}

/// @notice The venue adapter that turns accrued tax into the creator's chosen dividend
/// asset. INJECTED, NEVER HARDCODED: Uniswap v2, PancakeSwap v2, SushiSwap, Uniswap v3 and
/// every fork ship different routers at different addresses with different init-code hashes,
/// so the vault names a capability, not a DEX. One adapter per venue; this vault holds one
/// address and knows nothing else about it.
///
/// The contract on the other side is UNTRUSTED. Everything the vault needs from a swap it
/// measures on its OWN balance afterwards - BOTH sides of it - so the return value below is
/// decorative: a swapper that lies about `amountOut` changes nothing, and neither does one
/// that says nothing at all. Three hard bounds cap what a hostile or broken adapter can cost:
///   • it is approved for EXACTLY the slice being converted and nothing else, so it can
///     never reach the accrued reserve that holders have already earned;
///   • the whole call is wrapped in try/catch, and a failure falls back to paying that
///     round in the quote asset (see `_accrueHoldersQuote`);
///   • the INPUT is measured too, so a failure pays out only what the adapter left behind.
///     Without that third one the worst case is not "the slice is lost" but something
///     strictly worse: the slice is lost AND booked as owed, which is money the vault does
///     not have promised to holders who will not all be able to withdraw it.
///
/// An adapter MUST pull `amountIn` from `msg.sender` itself and MUST enforce its own
/// minimum output from `slippageBps` against the venue's own quote - the vault has no
/// oracle and will not invent one.
interface IPadLockerView {
    function locker() external view returns (address);
}

interface IRewardSwapper {
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps, address recipient)
        external
        returns (uint256 amountOut);
}

/// @title RewardsVault
/// @notice One per launched token. It is the token's tax `treasury` AND a
/// claim-based dividend distributor:
///
///  • Creator tax flows in as the TOKEN (buy tax on every venue, and on the v2
///    venue the sell tax too) and the QUOTE (the v3 router's sell tax).
///  • `distribute()` (permissionless) splits whatever has accumulated by the
///    configured bps into Creator / Marketing / Holders.
///  • The Holders slice is paid as QUOTE dividends by default, accrued with the
///    standard "magnified dividend-per-share" accounting so holders `claim()`
///    their exact pro-rata amount.
///  • OR, if the creator names one, in ANY ERC-20 they choose - a stablecoin, a
///    bluechip, a tokenized stock, or the launch token itself (buyback-and-reflect).
///    The holders' slice is swapped into that asset through an injected venue
///    adapter and claimed with `claimReward()`. See "TWO BUCKETS" below.
///  • The platform owner can `pushToHolders()` extra quote (e.g. from the
///    marketing wallet) on demand - your "split the wallet to holders".
///
/// Shares track eligible (non-excluded) holder balances via a `setBalance` hook
/// the token calls on every transfer; the LP pool, locker, vault, launchpad and
/// dead address are excluded so they never dilute real holders. v3-safe: no
/// rebasing, transfers stay 1:1.
///
/// ── CLAIM-BASED, AND THAT IS A SAFETY PROPERTY, NOT A STYLE CHOICE ───────────────────
/// DO NOT REFACTOR ANY PART OF THIS INTO A PUSH MODEL. Not `distribute()`, not a
/// "distributeToAll", not a keeper loop, not a convenience "airdrop the dust" helper.
/// Three independent reasons, and the one everybody quotes is only the second:
///
///  1. THERE IS NO HOLDER LIST, AND BUILDING ONE IS THE ATTACK. An ERC-20 cannot enumerate
///     its holders; a push distributor has to maintain an array and insert/remove on every
///     transfer that crosses zero. That makes every trade of the launch token pay for the
///     distributor's bookkeeping, and it hands an attacker a cheap way to make it pay more:
///     split one balance across ten thousand fresh addresses and every subsequent trade,
///     for everyone, carries the cost of a list nobody can prune. Shares here are a mapping
///     and a running total - O(1) per transfer, and an attacker splitting a balance changes
///     `totalShares` by zero.
///  2. ONE INELIGIBLE RECIPIENT BRICKS EVERYBODY. The dividend asset is chosen by the
///     creator and MAY BE PERMISSIONED: tokenized equities and most RWAs enforce a transfer
///     allowlist, and USDC/USDT can blacklist an address at any time. Under a push model one
///     ineligible recipient reverts the payout for EVERYBODY and the distribution wedges -
///     permanently, because the offending holder cannot be removed. Here an ineligible
///     holder simply cannot call `claimReward()`; their entitlement stays booked, every
///     other holder is untouched, and `distribute()` never depends on any holder's
///     eligibility. Every permissioned-asset test in `test/DividendToken.t.sol` is a test of
///     exactly this line.
///  3. GAS. Paying a cold address costs ~30k gas (the zero -> non-zero balance slot alone is
///     20k), so one push round over 10,000 holders needs ~300M gas against a BNB Chain block
///     limit of 140M. It does not fit, and splitting the loop across blocks needs a cursor,
///     which makes "who was a holder during this round" ambiguous exactly while the sweep is
///     running. A claim is O(1), the holder chooses when to pay for it, and `claimFor` lets
///     somebody else pay it for them without any of the above becoming load-bearing.
///
/// ── TWO BUCKETS, EACH WITH ONE FIXED ASSET ──────────────────────────────────────────
/// Bucket Q (`magPerShare` / `reservedQuote` / `claim`) is denominated in `quote` and is
/// immutable - it is the original, audited path and also the never-fails fallback.
/// Bucket R (`magPerShareR` / `reservedReward` / `claimReward`) is denominated in
/// `rewardAsset`. `rewardAsset` is PINNED the moment bucket R holds value and can only be
/// re-pointed while `reservedReward == 0`, because re-denominating an entitlement a holder
/// has already earned is not the vault's to do: a holder owed 100 units of a stablecoin
/// must not wake up owed 100 units of something else. Turning the feature OFF
/// (`setRewardToken(0, …)`) is always allowed and never touches bucket R, so the escape
/// hatch from a reward asset that has gone bad can never itself be blocked by that asset.
contract RewardsVault is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant MAG = 2 ** 128;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    // Don't accrue against a dust share base - that would balloon magPerShare and
    // risk overflowing the int256 correction math on a later large balance change.
    uint256 internal constant MIN_ACCRUE_SHARES = 1e15;

    IERC20 public immutable token; // the launch token
    IERC20 public immutable quote; // pairing asset; dividends paid in this
    address public immutable launchpad;

    address public creator;
    address public marketing;
    uint16 public holdersBps; // of the creator tax → holder dividends
    uint16 public marketingBps; // of the creator tax → marketing wallet
    // creatorBps = 10000 - holdersBps - marketingBps

    // ── dividend (quote) accounting ──
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    mapping(address => bool) public excluded;
    /// @notice Excluded BY THE SYSTEM rather than by holding a role: this vault, the launchpad,
    /// the dead address, and everything the launch wired at launch time - the pool/pair, the LP
    /// locker, the fee recipient. Distinct from `excluded` because the two are un-set by
    /// different things, and conflating them cost the entire holder slice.
    ///
    /// `_rotateExcluded` re-includes the address LEAVING a role, and its "still system
    /// excluded" guard used to be a hardcoded list of five addresses that did not contain any
    /// of the three the launchpad excludes. `setMarketing` and `setCreator` are `onlyCreator`,
    /// so `setMarketing(pair)` followed by `setMarketing(anyone)` un-excluded the PAIR - and
    /// nothing ever re-excludes it. On the `V2Launcher` venue that `DeployBSC` ships for BNB
    /// Chain the pair then takes 1,000,000,000e18 shares, the whole supply, and a launch page
    /// advertising "holders 30%" pays holders essentially nothing for ever.
    ///
    /// Written only by `setExcluded`, which is launchpad-only, so a creator can never set it.
    mapping(address => bool) public systemExcluded;
    uint256 internal magPerShare; // scaled by MAG
    mapping(address => int256) internal magCorrection;
    mapping(address => uint256) internal withdrawnOf;
    uint256 public reservedQuote; // quote owed to holders but unclaimed

    // ── creator-chosen dividend asset (bucket R) ──
    /// @notice Where the holders' slice is sent NEXT time. Zero = the quote asset (bucket Q),
    /// which is the default and byte-for-byte the pre-existing behaviour.
    address public rewardToken;
    /// @notice Slippage tolerance handed to the venue adapter, in bps.
    uint16 public rewardSlippageBps;
    /// @notice Also route the holders' bps of the TOKEN-denominated tax to holders. Off by
    /// default, which is exactly the historic split (the token slice folds into the creator).
    bool public taxTokenToHolders;
    /// @notice The asset bucket R actually holds. Pinned while `reservedReward != 0`.
    address public rewardAsset;
    /// @notice The injected venue. Zero = no venue, so any swap "fails" and the quote
    /// fallback runs - which is why a vault with a reward token but no swapper is safe.
    IRewardSwapper public swapper;

    uint256 internal magPerShareR; // bucket R accumulator, scaled by MAG, in rewardAsset wei
    mapping(address => int256) internal magCorrectionR;
    mapping(address => uint256) internal withdrawnOfR;
    uint256 public reservedReward; // rewardAsset owed to holders but unclaimed

    uint16 internal constant MAX_SLIPPAGE_BPS = 3000; // 30%: an illiquid reward asset needs room
    /// @notice The same 27 `V2Launcher.setQuote` enforces on a pairing asset, for the same
    /// reason and now on the asset the CREATOR picks rather than only the one an admin does.
    uint256 internal constant MAX_REWARD_DECIMALS = 27;

    event Distributed(uint256 tokenToCreator, uint256 tokenToMkt, uint256 quoteToCreator, uint256 quoteToMkt, uint256 quoteToHolders);
    event Claimed(address indexed holder, uint256 quoteAmount);
    event PushedToHolders(uint256 quoteAmount);
    /// @param funder who paid. @param quoteAmount the MEASURED receipt, not the requested amount.
    event HoldersFunded(address indexed funder, uint256 quoteAmount);
    event SplitUpdated(uint16 holdersBps, uint16 marketingBps, address marketing);
    event ExclusionSet(address indexed account, bool excluded);

    event RewardTokenSet(address indexed rewardToken, address indexed rewardAsset, bool taxTokenToHolders);
    event SwapperSet(address indexed swapper, uint16 slippageBps);
    /// @param spentIn what actually left this vault, measured on its own balance - which for
    /// a venue that consumed only part of its allowance is less than the slice it was handed.
    /// @param received measured on this vault's own balance, never the swapper's word.
    event RewardAccrued(address indexed asset, uint256 spentIn, uint256 received, bool swapped);
    /// @dev Emitted instead of reverting, and `amount` is the slice ATTEMPTED, not the slice
    /// saved: a venue can fail the delivery test having already taken some or all of what it
    /// was approved for. What survives is paid - in quote on the quote side, to the creator on
    /// the token side (the pre-feature baseline) - and an indexer wanting the loss should read
    /// this against the `Distributed` in the same transaction rather than assume it was zero.
    event RewardSwapFailed(address indexed assetIn, uint256 amount, address indexed rewardToken);
    event RewardClaimed(address indexed holder, address indexed asset, uint256 amount);
    event RewardPushed(address indexed asset, uint256 amount);

    modifier onlyToken() {
        require(msg.sender == address(token), "vault: not token");
        _;
    }

    // The CREATOR owns their revenue config (split / marketing / creator address) - NOT the
    // platform owner. This stops a compromised platform admin from redirecting a creator's
    // whole tax stream (setSplit(0,0) + setCreator(admin)). Platform-only toggles like
    // setExcluded / pushToHolders stay under the Ownable owner.
    modifier onlyCreator() {
        require(msg.sender == creator, "vault: not creator");
        _;
    }

    constructor(
        address token_,
        address quote_,
        address launchpad_,
        address owner_,
        address creator_,
        address marketing_,
        uint16 holdersBps_,
        uint16 marketingBps_
    ) Ownable(owner_) {
        require(uint256(holdersBps_) + marketingBps_ <= 10000, "vault: split");
        require(token_ != address(0) && quote_ != address(0) && creator_ != address(0), "vault: zero");
        token = IERC20(token_);
        quote = IERC20(quote_);
        launchpad = launchpad_;
        creator = creator_;
        marketing = marketing_ == address(0) ? creator_ : marketing_;
        holdersBps = holdersBps_;
        marketingBps = marketingBps_;
        excluded[address(this)] = true;
        excluded[launchpad_] = true;
        excluded[creator_] = true; // the creator's own tax bucket shouldn't self-dividend
        excluded[marketing] = true; // nor should the marketing bucket earn holder dividends
        excluded[DEAD] = true;
        // The three that are NOT roles. `creator`/`marketing` are deliberately absent: they
        // are excluded BECAUSE they hold a role, and `_rotateExcluded` re-including the wallet
        // that just handed one over is the intended behaviour.
        systemExcluded[address(this)] = true;
        systemExcluded[launchpad_] = true;
        systemExcluded[DEAD] = true;
    }

    // ── share tracking (called by the token on every transfer) ──
    function setBalance(address a, uint256 newBal) external onlyToken {
        if (excluded[a]) return;
        _resize(a, newBal);
    }

    /// @notice Exclude/include an address from dividends. Excluding pulls its current shares.
    /// LAUNCHPAD-ONLY on purpose: it wires the pool + locker at launch and _rotateExcluded
    /// keeps the creator/marketing buckets in sync, so there is no legitimate post-launch
    /// caller. The platform owner used to be accepted here, which was a way to REDIRECT the
    /// holder dividends: exclude holders until totalShares drops under MIN_ACCRUE_SHARES and
    /// _accrue sends the entire holders slice to the creator on every distribute().
    ///
    /// EXCLUDING CANNOT STARVE THE HOLDER SLICE, and it is worth writing down why rather than
    /// re-deriving it every audit. Three separate walls:
    ///   • Reachability. On the v2 venue `V2Launcher` calls this from exactly one place -
    ///     `_wireVault`, inside the launch transaction, for the pair, the locker and the fee
    ///     recipient - and exposes no other path to it, so after `launch()` returns there is
    ///     no caller at all. On the v3 pad the same is true post-graduation.
    ///   • Rate. The only other writer is `_rotateExcluded`, and it excludes the address
    ///     TAKING a role while re-including the one leaving it, so a creator chaining
    ///     `setCreator` / `setMarketing` holds at most two extra addresses out at any instant.
    ///     Dropping a 1e27-supply share base under MIN_ACCRUE_SHARES (1e15, a millionth of a
    ///     percent) two addresses at a time is not a mechanism.
    ///   • Direction. Exclusion never confiscates: `_resize(a, 0)` writes a POSITIVE
    ///     correction of exactly the entitlement accrued so far, so an excluded holder stops
    ///     earning but keeps - and can still `claim()` - every wei already booked to them.
    function setExcluded(address a, bool v) external {
        require(msg.sender == launchpad, "vault: auth");
        // BEFORE the early return, not after it. The launchpad excludes the pair, the locker
        // and the fee recipient at launch; if any of those happens to be an address the
        // constructor already excluded (the creator wallet as fee recipient is the obvious
        // one), an early return would leave it flagged as a ROLE exclusion and a later
        // `setCreator` would hand it back its shares.
        systemExcluded[a] = v;
        if (excluded[a] == v) return;
        excluded[a] = v;
        emit ExclusionSet(a, v);
        if (v) _resize(a, 0);
        else _resize(a, token.balanceOf(a));
    }

    /// @dev Both buckets are corrected here. The reward bucket's write is skipped while
    /// `magPerShareR == 0`, which is not an optimisation with an edge case - it is exactly
    /// a no-op: the term being added or subtracted is `magPerShareR * d == 0`. Every vault
    /// that never configures a reward asset therefore pays ZERO extra gas on every transfer
    /// of its token, forever, and a vault that configures one later loses nothing: holders
    /// who moved before the first reward accrual have a correction of 0, which is precisely
    /// the sum of the zero terms that were skipped.
    function _resize(address a, uint256 newBal) internal {
        uint256 old = sharesOf[a];
        uint256 mR = magPerShareR;
        if (newBal > old) {
            uint256 d = newBal - old;
            sharesOf[a] = newBal;
            totalShares += d;
            magCorrection[a] -= SafeCast.toInt256(magPerShare * d);
            if (mR != 0) magCorrectionR[a] -= SafeCast.toInt256(mR * d);
        } else if (newBal < old) {
            uint256 d = old - newBal;
            sharesOf[a] = newBal;
            totalShares -= d;
            magCorrection[a] += SafeCast.toInt256(magPerShare * d);
            if (mR != 0) magCorrectionR[a] += SafeCast.toInt256(mR * d);
        }
    }

    // ── fee split ──

    /// @notice Split accumulated fees. Anyone can call (keeper-friendly).
    ///
    /// @dev A note on what "accumulated" means once a reward asset exists. The vault's own
    /// balance of an asset can be TWO different things at once: fee income waiting to be
    /// split, and the reserve backing dividends holders have already earned. Every read
    /// below nets the reserve out first. Get that wrong for `rewardAsset == token`
    /// (buyback-and-reflect) and the very first `distribute()` after an accrual hands the
    /// holders' own backing to the creator.
    ///
    /// MEV: this is permissionless and it may now perform a swap, so a caller chooses the
    /// block. The only defence is `rewardSlippageBps` enforced by the adapter against the
    /// venue's own quote; a same-block quote is manipulable, so treat that as protection
    /// against slippage, not against a determined sandwicher. The exposure is bounded by one
    /// round of the holders' slice - never by the accrued reserve, which is never routed
    /// through a venue.
    function distribute() public nonReentrant {
        address rt = _liveRewardToken();
        address ra = rewardAsset;
        bool haveHolders = totalShares >= MIN_ACCRUE_SHARES;

        // ── TOKEN side. Buy tax on every venue; on the v2 venue the SELL tax lands here
        // too, because a v2 pair tolerates fee-on-transfer and the levy is taken in-token.
        // That is why `taxTokenToHolders` exists at all: without it `holdersBps` is dead
        // weight on v2, where no quote ever reaches this vault. That was not hypothetical -
        // it was two shipped bugs, on `V2Launcher` without a skim and on every pad launch
        // that graduated onto a pair. `reflectTokenTax` is what turns this on for those, and
        // it names the LAUNCH TOKEN as the payout asset so the branch taken below is the
        // no-swap one: nothing is sold, and the pair does not move.
        uint256 tok = token.balanceOf(address(this));
        if (ra == address(token)) tok -= reservedReward; // backing, not income
        uint256 tCreator;
        uint256 tMkt;
        uint256 tHolders;
        if (tok > 0) {
            tMkt = (tok * marketingBps) / 10000;
            if (rt != address(0) && taxTokenToHolders && haveHolders) tHolders = (tok * holdersBps) / 10000;
            tCreator = tok - tMkt - tHolders;
            if (tHolders > 0) {
                if (rt == address(token)) {
                    // Buyback-and-reflect with the levy already IN the reward asset: no
                    // venue, no quote, no slippage, no failure mode. This is the whole
                    // reason reward == launch token is supported rather than rejected.
                    _accrueReward(tHolders);
                    emit RewardAccrued(address(token), tHolders, tHolders, false);
                } else {
                    (bool ok, uint256 got, uint256 spent) = _swapToReward(token, rt, tHolders);
                    if (ok) {
                        _accrueReward(got);
                        emit RewardAccrued(address(token), spent, got, true);
                    } else {
                        // Degrade to the PRE-FEATURE baseline: the token slice folds into
                        // the creator, exactly as it did before this feature existed. That
                        // matters for incentives - enabling the feature can only ever move
                        // value from the creator toward holders, so a creator gains nothing
                        // from a reward asset that cannot be bought.
                        //
                        // MINUS WHAT THE VENUE ALREADY TOOK. An adapter that pulls its
                        // allowance and then declines to deliver is reported as a failure,
                        // and folding the WHOLE slice back would promise the creator money
                        // that is no longer here. This side was never corrupted by that -
                        // the transfer below simply ran out of balance and reverted the
                        // distribution for everybody - but being saved by a revert is not
                        // the same as being correct. Subtracting the measured spend settles
                        // the round instead of wedging it.
                        emit RewardSwapFailed(address(token), tHolders, rt);
                        tCreator += tHolders - spent;
                        tHolders = 0;
                    }
                }
            }
            if (tMkt > 0) token.safeTransfer(marketing, tMkt);
            if (tCreator > 0) token.safeTransfer(_creatorTo(), tCreator);
        }

        // ── QUOTE side. The v3 router's sell tax, and anything else sent here.
        uint256 quo = quote.balanceOf(address(this)) - reservedQuote;
        if (ra == address(quote)) quo -= reservedReward; // unreachable today: rt == quote is rejected
        uint256 qCreator;
        uint256 qMkt;
        uint256 qHolders;
        if (quo > 0) {
            qMkt = (quo * marketingBps) / 10000;
            qHolders = (quo * holdersBps) / 10000;
            qCreator = quo - qMkt - qHolders;
            if (qMkt > 0) quote.safeTransfer(marketing, qMkt);
            if (qCreator > 0) quote.safeTransfer(_creatorTo(), qCreator);
            if (qHolders > 0) _accrueHoldersQuote(qHolders, rt);
        }
        emit Distributed(tCreator, tMkt, qCreator, qMkt, qHolders);
    }

    /// @dev `rewardToken`, unless bucket R has stood itself down - in which case zero, which
    /// every caller reads as "pay this round in quote".
    ///
    /// Bucket R CLOSES once it has used half its range, and closing it looks exactly like
    /// never having configured a reward token: the quote fallback pays this round and every
    /// round after it, for ever, with no keeper and no creator action needed.
    ///
    /// HALF, not all, and the half is the whole point. `_accrueReward` refuses an accrual that
    /// would carry `magPerShareR` past `rewardMagCeiling()`, which is what keeps the launch
    /// token transferable - but a refusal reverts a permissionless `distribute()`, freezing the
    /// creator's and marketing's fees along with the round. Standing down while the room LEFT
    /// is still at least as large as everything booked so far means the round that would have
    /// tripped the refusal has to be bigger than every previous round combined; anything less
    /// lands inside the reserved half and settles normally. `_accrueReward`'s refusal is then a
    /// backstop for the one shape this cannot pre-empt - a single monstrous conversion - where
    /// reverting costs nothing because it rolls the conversion back with it.
    function _liveRewardToken() internal view returns (address rt) {
        rt = rewardToken; // the config setters are nonReentrant, so one read holds for the call
        if (rt != address(0) && magPerShareR > rewardMagCeiling() / 2) rt = address(0);
    }

    /// @notice Fund the holder dividend directly, in QUOTE, from outside the tax. Every wei
    /// goes to holders: this entry point does NOT run the creator/marketing split.
    ///
    /// @dev THIS IS THE QUOTE-SKIMMED DIVIDEND PATH, and it is the answer to the one thing
    /// the tax-funded path cannot do. When the levy arrives as the launch TOKEN, converting
    /// the holders' slice into anything else means SELLING the launch token - real sell
    /// pressure on the creator's own chart, on every single distribution, forever. Here the
    /// value arrives already denominated in quote (`V2DividendRouter` takes its cut off the
    /// buyer's incoming quote before the swap), so funding a dividend never touches the launch
    /// token at all. If the creator has named a reward asset, the conversion is quote -> that
    /// asset, which is still not a sale of the launch token.
    ///
    /// PERMISSIONLESS, because there is no way to abuse paying holders. The router is the
    /// expected caller, but a creator topping up a dividend, a marketing wallet emptying
    /// itself, or a third party doing either is the same operation and the same accounting.
    /// `pushToHolders` remains owner-only and is NOT redundant: it reverts when there is no
    /// eligible share base rather than silently rerouting, which is what an operator pushing a
    /// deliberate lump sum wants and what a router on a hot path must not do.
    ///
    /// Credited by MEASURED receipt so a fee-on-transfer quote books what arrived rather than
    /// what was asked for - the vault must never write a claim against money that is not here.
    ///
    /// TWO CAVEATS ON "EVERY WEI", BOTH SMALL AND BOTH REAL.
    ///  • If a reward asset is configured and the creator's own adapter spends LESS than the
    ///    slice it is approved for, `_accrueHoldersQuote` books what the swap delivered and
    ///    the unspent remainder stays in the vault as ordinary income, which the next
    ///    `distribute()` runs through the creator/marketing split. `UniV2RewardSwapper` always
    ///    spends its full allowance, so this needs a creator-supplied adapter that under-spends
    ///    - i.e. the creator handing a fraction of their holders' skim back to themselves
    ///    through a contract they wrote. Not worth changing the audited distribution path for,
    ///    but not worth pretending away either.
    ///  • Bucket R can refuse an accrual at its ceiling, which would revert a caller on a hot
    ///    path. `_liveRewardToken` stands the bucket down at HALF the ceiling precisely so that
    ///    a refusal needs one round larger than every previous round combined - unreachable for
    ///    a skim bounded at a few percent of one trade.
    function fundHolders(uint256 quoteAmount) external nonReentrant returns (uint256 credited) {
        require(quoteAmount > 0, "vault: zero");
        uint256 before = quote.balanceOf(address(this));
        quote.safeTransferFrom(msg.sender, address(this), quoteAmount);
        credited = quote.balanceOf(address(this)) - before;
        require(credited > 0, "vault: zero");
        _accrueHoldersQuote(credited, _liveRewardToken());
        emit HoldersFunded(msg.sender, credited);
    }

    /// @dev The holders' QUOTE slice. Tries the creator's reward asset; on any failure it
    /// pays this round in quote instead.
    ///
    /// THE FALLBACK IS THE WHOLE POINT. An illiquid, malicious, paused or simply unrouteable
    /// reward token must not be able to strand a dividend or wedge the vault, and "leave it
    /// pending and retry later" is not good enough - a token that is broken forever leaves it
    /// pending forever, and a pending pile that keeps getting re-split leaks to the creator.
    /// Quote is always payable, needs no venue and cannot fail, so the value lands in the
    /// same transaction it was earned and the next `distribute()` retries the swap on its own.
    ///
    /// WHAT THE FALLBACK MAY PAY IS WHAT IS STILL HERE. A venue that pulls the slice and
    /// delivers nothing fails the delivery test, and paying the FULL slice again out of this
    /// branch wrote holders a claim against quote that had already left the building - one
    /// hostile round and the vault owed twice what it held, so the first claimants were paid
    /// double and the last were paid nothing. `spent` is measured on this vault's own balance
    /// of the input, which is the only number a hostile adapter cannot forge.
    function _accrueHoldersQuote(uint256 qHolders, address rt) private {
        if (rt != address(0) && totalShares >= MIN_ACCRUE_SHARES) {
            (bool ok, uint256 got, uint256 spent) = _swapToReward(quote, rt, qHolders);
            if (ok) {
                _accrueReward(got);
                emit RewardAccrued(address(quote), spent, got, true);
                return;
            }
            emit RewardSwapFailed(address(quote), qHolders, rt);
            qHolders -= spent;
        }
        if (qHolders > 0) _accrue(qHolders);
    }

    /// @dev Accrue a quote amount to holders; if there are no eligible holders yet
    /// the slice returns to the creator so nothing is stranded.
    ///
    /// ── DUST, AND WHY THE LAST CLAIMANT IS NEVER THE ONE WHO PAYS FOR IT ─────────────
    /// Two floors happen and both round the vault's way:
    ///   • `delta = floor(q * MAG / totalShares)`, so `delta * totalShares / MAG <= q`;
    ///   • `withdrawableOf` floors again when it divides the accumulator by MAG.
    /// `reservedQuote` is credited the FULL `q` - the amount before either floor - so after
    /// any number of rounds r with share bases TS_r:
    ///     sum_holders withdrawableOf <= floor( sum_r delta_r*TS_r / MAG ) <= sum_r q_r == reservedQuote
    /// The `reservedQuote -= amount` in `_claim` therefore cannot underflow for ANY claim
    /// order, the last one included, and `distribute()`'s `balanceOf - reservedQuote` can
    /// never hand out backing. The residue left behind is bounded by one wei per holder plus
    /// a sub-wei term per round (MAG is 2**128 and `totalShares` cannot exceed 1e27, so
    /// `TS/MAG` is ~1e-11 wei) and simply stays in the vault as backing.
    ///
    /// The tempting "improvement" is to credit `reservedQuote` the FLOORED amount so the
    /// residue rolls into the next distribution instead of resting here. It is wrong, and
    /// wrong in the direction that breaks claims: sum-of-floors is smaller than floor-of-sum,
    /// so a holder whose entitlement crosses a wei boundary across two rounds is owed one wei
    /// more than the two rounds reserved between them. The over-estimate IS the mechanism
    /// that keeps the reserve solvent; tightening it is what makes the last claimant eat the
    /// shortfall. `testFuzz_the_vault_pays_every_holder_in_any_order` is that proof.
    function _accrue(uint256 qHolders) internal {
        // Below a meaningful share base, route to the creator instead of accruing
        // (prevents magPerShare from ballooning on a dust holder base).
        if (totalShares < MIN_ACCRUE_SHARES) {
            quote.safeTransfer(_creatorTo(), qHolders);
            return;
        }
        magPerShare += (qHolders * MAG) / totalShares;
        reservedQuote += qHolders;
    }

    /// @dev Accrue an already-received amount of `rewardAsset` into bucket R. `amount` is
    /// ALWAYS a measured receipt, never a requested amount - see `_swapToReward`.
    ///
    /// Dust: `magPerShareR` floors, so the sum of every holder's `rewardWithdrawableOf`
    /// is <= `amount`. `reservedReward` counts the full `amount`, which makes the reserve
    /// an over-estimate of what is owed and never an under-estimate. That direction is the
    /// one that matters: the vault can always pay everyone it owes, and the residue simply
    /// stays as backing.
    function _accrueReward(uint256 amount) internal {
        // Every caller gates on this already. It is re-asserted rather than assumed because
        // a swap sits between the gate and here, and a creator's own adapter is free to move
        // its own tokens while it runs - which could in principle drop the share base under
        // the threshold that keeps `magPerShareR * shares` inside int256. Reverting is the
        // conservative outcome and costs nothing: no funds have moved when it does, and the
        // creator undoes it by re-pointing the adapter.
        require(totalShares >= MIN_ACCRUE_SHARES, "vault: no holders");
        uint256 next = magPerShareR + (amount * MAG) / totalShares;
        // The bound `_resize` will need LATER, asserted HERE, while there is still a way out.
        // See `rewardMagCeiling`. Reverting rolls the conversion that produced `amount` back
        // with it, so nothing is spent, stranded or half-booked - which is why this is a
        // revert and not a silent clamp: a clamp would leave the unbookable remainder sitting
        // in the vault backing nobody. `distribute()` stands bucket R down long before here,
        // so reaching this at all takes one round larger than every round before it combined.
        require(next <= rewardMagCeiling(), "vault: reward accumulator");
        magPerShareR = next;
        reservedReward += amount;
    }

    /// @notice The largest `magPerShareR` that every later transfer of the launch token can
    /// still survive. Public so an indexer, a creator, or a holder can see the headroom
    /// rather than discover the ceiling by hitting it.
    ///
    /// @dev THIS IS `_resize`'s OWN REQUIREMENT, WRITTEN DOWN ONCE. `_resize` evaluates
    /// `SafeCast.toInt256(magPerShareR * d)` on every transfer, so the product must stay
    /// under 2**255; the largest `d` a transfer can present is an entire supply moving at
    /// once. Accrual used to be bounded by something else entirely - `amount * MAG` merely
    /// had to not overflow - and two different bounds on the same number is how a creator
    /// could book rewards that their holders' own transfers could no longer be multiplied
    /// against. Nothing resets the accumulator and `setRewardToken(0)` deliberately does not
    /// touch it, so that state was permanent: a token nobody could trade, ever again,
    /// reachable in five rounds with a 36-decimal reward asset. Two guards now stand between
    /// a creator and that: `MAX_REWARD_DECIMALS` keeps the accumulator's growth rate sane,
    /// and this keeps its total inside the only bound that actually matters.
    ///
    /// `totalShares` joins the max because a share base can be larger than the supply the
    /// token reports (a harness writes shares directly through `setBalance`), and the bound
    /// has to hold for whatever `d` can genuinely appear, not for whatever ought to.
    ///
    /// Bucket Q is NOT guarded this way and does not need to be: its asset is the pairing
    /// asset, admin-allowlisted and already capped at 27 decimals by `V2Launcher.setQuote`,
    /// and every wei that reaches `magPerShare` is real money that really arrived. There is
    /// also no safe way to refuse a quote accrual - quote is the fallback of last resort,
    /// with nothing behind it to degrade to - so a ceiling there would trade an unreachable
    /// failure for a reachable one.
    function rewardMagCeiling() public view returns (uint256) {
        uint256 d = token.totalSupply();
        uint256 ts = totalShares;
        if (ts > d) d = ts;
        return d == 0 ? type(uint256).max : uint256(type(int256).max) / d;
    }

    /// @dev Convert `amountIn` of `assetIn` into `rt` through the injected venue.
    /// @return ok  true only if REAL tokens landed here.
    /// @return received measured on this vault's own balance of `rt`, before and after.
    /// @return spent measured on this vault's own balance of `assetIn`, before and after,
    /// and reported on the failure paths too - which is the only reason it exists.
    ///
    /// BOTH SIDES ARE MEASURED, and the input side is the half that was missing. Measuring
    /// only the output makes "took the money and delivered nothing" indistinguishable from
    /// "did nothing at all", and the two need opposite bookkeeping: the second may pay the
    /// slice out again, the first may not, because it is already gone. Every caller's failure
    /// path pays out `amountIn - spent`, so the vault can only ever promise what it still has.
    ///
    /// `received` is never `amountIn` and never the swapper's return value: a fee-on-transfer
    /// reward token delivers less than it is sent, and booking the requested amount would
    /// leave bucket R permanently short of the claims written against it.
    function _swapToReward(IERC20 assetIn, address rt, uint256 amountIn)
        private
        returns (bool ok, uint256 received, uint256 spent)
    {
        IRewardSwapper s = swapper;
        if (address(s) == address(0)) return (false, 0, 0);

        (bool readable, uint256 before) = _balanceOfSafe(rt, address(this));
        if (!readable) return (false, 0, 0);
        // `assetIn` is this vault's own token or quote, never the creator's pick, so it is
        // read directly - a launch whose own pairing asset cannot be read never got here.
        uint256 inBefore = assetIn.balanceOf(address(this));

        // The allowance IS the blast radius: exactly this slice, nothing more. The accrued
        // reserve sitting in this contract is never approved to anybody, ever.
        assetIn.forceApprove(address(s), amountIn);
        bool called;
        try s.swap(address(assetIn), rt, amountIn, rewardSlippageBps, address(this)) returns (uint256) {
            called = true; // return value deliberately discarded - we measure instead
        } catch {
            called = false;
        }
        // The approve lives in OUR frame, so a reverted inner call does NOT undo it. Reset
        // unconditionally: a dangling allowance to a venue adapter is a standing claim on
        // the next tax that accrues here.
        assetIn.forceApprove(address(s), 0);

        uint256 inAfter = assetIn.balanceOf(address(this));
        // Clamped at the allowance, which already caps it - the clamp is here so that value
        // arriving from anywhere else mid-call can only ever shrink what a caller is told was
        // spent, i.e. can only ever make the vault promise LESS than it holds.
        spent = inBefore > inAfter ? inBefore - inAfter : 0;
        if (spent > amountIn) spent = amountIn;
        if (!called) return (false, 0, spent);

        (bool readable2, uint256 after_) = _balanceOfSafe(rt, address(this));
        if (!readable2 || after_ <= before) return (false, 0, spent);
        received = after_ - before;
        ok = true;
    }

    /// @dev `balanceOf` on an arbitrary creator-chosen address. A reward token that is not a
    /// contract, returns nothing, or reverts must degrade to the quote fallback - it must not
    /// be able to make a permissionless `distribute()` revert for everyone.
    function _balanceOfSafe(address t, address who) private view returns (bool ok, uint256 bal) {
        (bool s, bytes memory d) = t.staticcall(abi.encodeCall(IERC20.balanceOf, (who)));
        if (!s || d.length < 32) return (false, 0);
        return (true, abi.decode(d, (uint256)));
    }

    /// @dev `decimals()` on a candidate reward asset, and the OPPOSITE policy to
    /// `_balanceOfSafe`: this one fails CLOSED. An asset that will not say how it is scaled
    /// cannot be bounded, and being unable to bound it is the whole reason the cap exists.
    /// Reverting is free here because this is a creator config call, not a permissionless
    /// distribution - the cost of a "no" is that the creator picks a different asset.
    /// Decoded as a full word rather than cast to uint8, so a token answering 2**160 is
    /// rejected instead of quietly reading as 0.
    function _decimalsOf(address t) private view returns (uint256) {
        (bool s, bytes memory d) = t.staticcall(abi.encodeCall(IERC20Metadata.decimals, ()));
        require(s && d.length >= 32, "vault: reward decimals");
        return abi.decode(d, (uint256));
    }

    /// @notice Owner pushes extra QUOTE straight to holders (e.g. from the
    /// marketing wallet). Pull-based so the caller approves the vault first.
    function pushToHolders(uint256 quoteAmount) external onlyOwner nonReentrant {
        require(totalShares >= MIN_ACCRUE_SHARES, "vault: no holders");
        require(quoteAmount > 0, "vault: zero");
        quote.safeTransferFrom(msg.sender, address(this), quoteAmount);
        magPerShare += (quoteAmount * MAG) / totalShares;
        reservedQuote += quoteAmount;
        emit PushedToHolders(quoteAmount);
    }

    // ── uniswap v4: turning ERC-6909 claims back into money ──

    /// The PoolManager whose `unlock` is on the stack right now, and therefore the only
    /// address permitted to call back in. Zero at every other instant, which is what keeps
    /// `unlockCallback` from being an open door. Plain storage, not transient: this file is
    /// compiled for berlin, where TSTORE does not exist.
    address private unlockingPm;

    event ClaimsRedeemed(address indexed poolManager, uint256 tokenAmount, uint256 quoteAmount);

    /// @notice Does this vault have a way to turn an ERC-6909 claim on `currency` back into
    /// the asset? A statement about this contract for whoever is holding a claim and deciding
    /// what to do with it. TaxHook no longer asks: it found no moment at which the answer for
    /// an arbitrary recipient can be trusted, since an address named as a treasury is routinely
    /// nameable before its code exists, so it escrows every cut it cannot pay in kind and pushes
    /// the real asset here later regardless of what this vault can do.
    ///
    /// The answer is per-CURRENCY, and the honest answer is "only my own two". `redeemClaims`
    /// reads exactly the ids `uint160(token)` and `uint160(quote)`, and `distribute()` can
    /// only split those two, so a claim in anything else would be as unspendable sitting here
    /// as it is sitting in the PoolManager. That is also why a capability BIT could never have
    /// been the hook's answer: "can redeem claims" is not a property of a contract, it is a
    /// property of a contract and an asset. NATIVE ETH is the sharpest case: claim id 0, no
    /// branch here, no `receive()`, and the constructor forbids `quote == address(0)` outright.
    function canRedeemClaim(address currency) external view returns (bool) {
        return currency == address(token) || currency == address(quote);
    }

    /// @notice Convert Uniswap v4 ERC-6909 claims held by this vault into the real ERC-20s,
    /// after which they flow through `distribute()` like any other fee.
    ///
    /// WHY THIS EXISTS. A cut that the PoolManager's real ERC-20 balance is too thin to cover
    /// can only be paid as an ERC-6909 claim, and that is not an exotic corner: on an
    /// exact-OUTPUT buy the cut is owed in the INPUT currency the swapper has not settled yet,
    /// and a freshly seeded single-sided pool holds zero quote. A claim is worth face value to
    /// an EOA, which can point a claims router at itself, and nothing to a CONTRACT without the
    /// code for it - and V4Launcher names a RewardsVault as a supported treasury.
    ///
    /// TaxHook now keeps such a claim itself rather than minting one to anybody, so nothing in
    /// this system routes one here any more. ERC-6909 is transferable, though, so a claim can
    /// still ARRIVE: this is the way back out for one that does, and without it such a claim
    /// would be real value that nothing can ever spend.
    ///
    /// Permissionless, and the manager is an ARGUMENT rather than config. The vault is
    /// deployed by the v3 Launchpad and has no idea a v4 pool exists, so there is nothing to
    /// pin it to: a constructor parameter would break VaultFactory, Launchpad and every v3
    /// test, and pinning on first use would hand any passer-by a way to brick redemption by
    /// pinning a fake. So nothing here is trusted. The postcondition is that real ERC-20
    /// actually landed, which is what makes an attacker-supplied `poolManager` revert instead
    /// of emitting a lie for indexers to eat.
    ///
    /// The tempting one-liner is `poolManager.transfer(creator, id, amount)` - no unlock, no
    /// callback, a third of the code. It is rejected because it ships the holders' and
    /// marketing's slices to a single wallet and demotes the configured split from a mechanism
    /// back to a promise.
    function redeemClaims(address poolManager)
        external
        nonReentrant
        returns (uint256 tokenAmount, uint256 quoteAmount)
    {
        uint256 tokenBefore = token.balanceOf(address(this));
        uint256 quoteBefore = quote.balanceOf(address(this));

        IPoolManagerMin pm = IPoolManagerMin(poolManager);
        // v4 keys a claim by its currency address widened to uint256 (CurrencyLibrary.toId).
        // Only this vault's own two currencies are redeemed: a claim in anything else could
        // not be distributed anyway, so taking it would just park an unaccounted asset here.
        uint256 wantToken = pm.balanceOf(address(this), uint256(uint160(address(token))));
        uint256 wantQuote = pm.balanceOf(address(this), uint256(uint160(address(quote))));
        require(wantToken != 0 || wantQuote != 0, "vault: no claims");

        unlockingPm = poolManager;
        pm.unlock(abi.encode(wantToken, wantQuote));
        unlockingPm = address(0);

        // Measured against our own ledger, never taken on the manager's word - `wantToken`
        // and `wantQuote` came from the same untrusted contract we just called.
        tokenAmount = token.balanceOf(address(this)) - tokenBefore;
        quoteAmount = quote.balanceOf(address(this)) - quoteBefore;
        require(tokenAmount != 0 || quoteAmount != 0, "vault: nothing redeemed");
        emit ClaimsRedeemed(poolManager, tokenAmount, quoteAmount);
    }

    /// @notice v4's unlock callback. Reachable only from inside `redeemClaims`, and only by
    /// the exact manager that call is unlocking.
    /// @dev `burn` credits msg.sender - us - with the currency the claim stood for, and `take`
    /// spends that credit for the real ERC-20. The two cancel, so the manager's non-zero delta
    /// count is back to zero by the time `unlock` checks it, which is the condition for the
    /// whole thing to be allowed to return. Doing it any other way (take without burn) leaves
    /// a debt the vault has no means to settle.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        address pm = unlockingPm;
        require(pm != address(0) && msg.sender == pm, "vault: not unlocking");
        (uint256 wantToken, uint256 wantQuote) = abi.decode(data, (uint256, uint256));
        if (wantToken != 0) _pullClaim(pm, address(token), wantToken);
        if (wantQuote != 0) _pullClaim(pm, address(quote), wantQuote);
        return "";
    }

    function _pullClaim(address pm, address currency, uint256 amount) private {
        IPoolManagerMin(pm).burn(address(this), uint256(uint160(currency)), amount);
        IPoolManagerMin(pm).take(currency, address(this), amount);
    }

    // ── claims ──
    function withdrawableOf(address a) public view returns (uint256) {
        uint256 acc = uint256(SafeCast.toInt256(magPerShare * sharesOf[a]) + magCorrection[a]) / MAG;
        return acc - withdrawnOf[a];
    }

    function claim() external nonReentrant returns (uint256 amount) {
        return _claim(msg.sender);
    }

    /// @notice Claim on `holder`'s behalf. The quote lands on `holder`, never on the caller.
    ///
    /// @dev THIS IS NOT A PUSH MODEL AND MUST NOT BECOME ONE. It is one claim, for one named
    /// address, that somebody else pays the gas for - which is the honest answer to "a
    /// dividend on a small balance has to be worth collecting". A holder owed a few cents does
    /// not have to weigh that against a transaction fee; a keeper, the creator, or the
    /// platform can settle a list of them off-chain-batched through a multicall and each entry
    /// stands or falls alone. Deliberately NOT `claimMany(address[])` in this contract: an
    /// array here would put the loop back inside the vault, and then one blacklisted holder
    /// reverts the batch and we are back to the failure mode the whole design exists to avoid.
    /// A caller batching externally chooses what to do about a failing entry; the vault
    /// should not have an opinion, and cannot have a safe one.
    ///
    /// Nobody can be paid more than they are owed by being claimed for, and nobody else's
    /// balance is reachable: `_claim` reads the ledger for exactly `holder`.
    function claimFor(address holder) external nonReentrant returns (uint256 amount) {
        return _claim(holder);
    }

    function _claim(address holder) private returns (uint256 amount) {
        amount = withdrawableOf(holder);
        if (amount == 0) return 0;
        withdrawnOf[holder] += amount;
        reservedQuote -= amount;
        quote.safeTransfer(holder, amount);
        emit Claimed(holder, amount);
    }

    /// @notice What `a` can claim from bucket R, in `rewardAsset` wei.
    function rewardWithdrawableOf(address a) public view returns (uint256) {
        uint256 acc = uint256(SafeCast.toInt256(magPerShareR * sharesOf[a]) + magCorrectionR[a]) / MAG;
        return acc - withdrawnOfR[a];
    }

    /// @notice Claim the creator's chosen dividend asset.
    ///
    /// @dev SEPARATE FROM `claim()` ON PURPOSE, and this is the permissioned-asset guard.
    /// If the reward asset is a tokenized stock that only pays allowlisted wallets, or a
    /// stablecoin that has blacklisted this caller, the transfer below reverts - and it must
    /// revert ONLY here. Folding both buckets into one entry point would mean a holder who
    /// cannot receive the reward also cannot withdraw the plain quote dividends they are
    /// unconditionally entitled to. One caller, one asset, one failure.
    function claimReward() external nonReentrant returns (uint256 amount) {
        return _claimReward(msg.sender);
    }

    /// @notice The bucket-R twin of `claimFor`: settle `holder`'s reward claim, paid to
    /// `holder`, gas paid by whoever calls.
    /// @dev Note what this does NOT weaken. If the reward asset will not pay `holder` - an
    /// allowlist they are not on, a blacklist they are on - this reverts, and it reverts for
    /// `holder` alone. That is the same isolation `claimReward` has; it is not push, because
    /// nothing here iterates and no other holder's payout is in this call's frame.
    function claimRewardFor(address holder) external nonReentrant returns (uint256 amount) {
        return _claimReward(holder);
    }

    function _claimReward(address holder) private returns (uint256 amount) {
        address ra = rewardAsset;
        if (ra == address(0)) return 0;
        amount = rewardWithdrawableOf(holder);
        if (amount == 0) return 0;
        withdrawnOfR[holder] += amount;
        reservedReward -= amount;
        IERC20(ra).safeTransfer(holder, amount);
        // Solvency, checked after the fact because it is the only honest moment to check it.
        // A reward token that surcharges the SENDER takes the extra out of the reserve that
        // backs OTHER holders' claims; this is where one holder is stopped from being paid
        // with another holder's money. For a normal token, and for the usual
        // fee-on-transfer shape that bills the recipient, it always holds.
        require(IERC20(ra).balanceOf(address(this)) >= reservedReward, "vault: reward insolvent");
        emit RewardClaimed(holder, ra, amount);
    }

    /// @notice Owner pushes extra REWARD ASSET straight to holders, the bucket-R twin of
    /// `pushToHolders`. Pull-based, and credited by MEASURED receipt so a fee-on-transfer
    /// asset books what arrived rather than what was asked for.
    function pushRewardToHolders(uint256 amount) external onlyOwner nonReentrant {
        address ra = rewardAsset;
        require(ra != address(0), "vault: no reward asset");
        require(totalShares >= MIN_ACCRUE_SHARES, "vault: no holders");
        require(amount > 0, "vault: zero");
        uint256 before = IERC20(ra).balanceOf(address(this));
        IERC20(ra).safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = IERC20(ra).balanceOf(address(this)) - before;
        require(got > 0, "vault: zero");
        _accrueReward(got);
        emit RewardPushed(ra, got);
    }

    // ── creator config: the dividend asset and the venue that reaches it ──

    /// @notice Name the ERC-20 holders are paid in. Zero returns to the default (quote).
    /// @param rt the dividend asset. May be the LAUNCH TOKEN - that is buyback-and-reflect
    /// and it is supported deliberately; the loop analysis is on `rewardIsLaunchToken` below.
    /// @param includeTokenTax also route the holders' bps of the TOKEN-denominated tax to
    /// holders. Off is the historic behaviour; on is what makes `holdersBps` mean anything
    /// on the v2 venue, where the entire tax arrives in-token.
    ///
    /// @dev CREATOR-OWNED, like `setSplit` and for the same reason, and the pairing with
    /// `setSwapper` is what makes it safe. A hostile swapper could keep the slice it is
    /// handed - but the creator can already take that exact slice, in full and without any
    /// swapper at all, by calling `setSplit(0, …)`. So handing the creator the venue adds
    /// NO power they did not have. What neither lever can reach is the accrued reserve:
    /// `_swapToReward` approves exactly the slice being converted, and no code path routes
    /// `reservedReward` or `reservedQuote` through a venue. Flow is the creator's; stock is
    /// the holders'.
    function setRewardToken(address rt, bool includeTokenTax) external onlyCreator nonReentrant {
        if (rt != address(0)) {
            // Quote dividends are `rt == 0`. Allowing quote here too would put the same asset
            // in both buckets for no benefit and two subtraction bugs of downside.
            require(rt != address(quote), "vault: quote is address(0)");
            require(rt.code.length != 0, "vault: not a contract");
            // SCALE, not merely existence. `_accrueReward` books WEI of this asset into an
            // accumulator that every transfer of the launch token later multiplies out, so
            // the asset's decimals set how fast that accumulator approaches the ceiling: a
            // 36-decimal reward reaches it in a handful of rounds where an 18-decimal one
            // realistically never does. `V2Launcher.setQuote` has capped a PAIRING asset at
            // this same 27 all along; that the creator-chosen asset had no cap at all was an
            // omission, not a policy - if anything this side is the one an admin never sees.
            require(_decimalsOf(rt) <= MAX_REWARD_DECIMALS, "vault: reward decimals");
            // Pinned once bucket R holds value: an entitlement already earned in one asset
            // is not re-denominated into another. Re-pointing is allowed only from a clean
            // slate, which `reservedReward == 0` proves - every holder's booked claim is
            // bounded above by the reserve, so an empty reserve means nobody is owed.
            require(rewardAsset == address(0) || rt == rewardAsset || reservedReward == 0, "vault: reward pinned");
            rewardAsset = rt;
        }
        // Note what turning it OFF does NOT do: it leaves `rewardAsset`, `magPerShareR` and
        // `reservedReward` exactly as they are, so everything already earned stays claimable
        // in the asset it was earned in. That is why the escape hatch from a reward asset
        // that has gone bad can never be blocked by that asset.
        rewardToken = rt;
        taxTokenToHolders = includeTokenTax;
        emit RewardTokenSet(rt, rewardAsset, includeTokenTax);
    }

    /// @notice THE VENUE LEVIES IN THE LAUNCH TOKEN AND NOTHING ELSE WILL EVER SEND THIS
    /// VAULT QUOTE. Pay the holders' slice in the launch token itself - a reflection.
    ///
    /// @dev THIS IS THE ANSWER TO "holdersBps IS DEAD WEIGHT ON A V2 VENUE", and it is worth
    /// writing down why paying is right and refusing is wrong, because the obvious fix was to
    /// refuse the launch.
    ///
    /// The defect. `distribute()` pays the holders' bps of the QUOTE side unconditionally, and
    /// the holders' bps of the TOKEN side only when a reward asset is named. On a Uniswap-v2 /
    /// PancakeSwap venue the whole levy - buy leg AND sell leg - arrives as the launch TOKEN,
    /// because a v2 pair prices a swap off its own balance afterwards and therefore tolerates
    /// a fee taken out of the leg in flight. So on that venue the quote side is empty, the
    /// token side is off, and a launch advertising "holders 30%" pays holders exactly zero
    /// while the accounting books their slice as the creator's. Two independent instances: a
    /// `V2Launcher` launch with no `quoteSkimBps`, and a pad CURVE launch after it graduates
    /// onto a pair. Same defect, one fix, which is the only way it stops recurring.
    ///
    /// Why not refuse. The candidate was `holdersBps != 0 && quoteSkimBps == 0 -> revert`, and
    /// it loses a legitimate configuration - the most common one this venue has. It would mean
    /// holder dividends are available ONLY to launches that also run `V2DividendRouter`'s
    /// buy-side quote skim, which is a SECOND, different levy on buyers, and a route-dependent
    /// one: a buyer who goes straight to PancakeSwap's own router pays no skim at all. "You may
    /// promise holders a share of your tax only if you also tax buyers again, through a route
    /// they can decline" is not a rule that protects anybody.
    ///
    /// Why paying in the launch token is safe, which is the half the last round declined.
    /// `taxTokenToHolders` was left off by default because turning it on with a FOREIGN reward
    /// asset makes every distribution SELL the launch token into the creator's own pair. That
    /// objection is about the SWAP, not about the split - and it disappears entirely when the
    /// asset holders are paid in IS the launch token. `distribute()`'s `rt == address(token)`
    /// branch performs no swap: the slice is already denominated in the payout asset, so it is
    /// booked into bucket R and simply STAYS in this vault until a holder claims it. No venue,
    /// no adapter, no slippage, no allowance, no failure mode, and - the property that matters
    /// to a chart - not one wei moves to or from the pair. The pair's reserves are identical
    /// before and after. What used to be transferred to the creator is now booked to holders;
    /// that is the whole of the change.
    ///
    /// Deferring to a creator who has already chosen. If `rewardAsset` is set, bucket R is
    /// pinned to an asset the creator named themselves, and re-pointing it here would
    /// re-denominate entitlements holders have already earned - exactly what `setRewardToken`'s
    /// pin exists to prevent - while forcing `taxTokenToHolders` on would start selling their
    /// token into their own pair, which is a decision they own and did not make. So this defers,
    /// and it defers LOUDLY: the event is emitted either way and states the resulting
    /// disposition, so the graduation transaction itself says what holders will be paid in.
    ///
    /// LAUNCHER-ONLY, and idempotent. The caller is the contract that knows the venue: on the
    /// pad it is `_graduateV2`, in the same transaction that arms the token's own sell levy; on
    /// `V2Launcher` it is `_wireVault`, where the venue is a pair from birth. Nothing here is
    /// gated on `holdersBps`, deliberately: a creator who raises their holders' share later
    /// with `setSplit` must not land back in the silence this exists to end.
    function reflectTokenTax() external nonReentrant {
        require(msg.sender == launchpad, "vault: auth");
        if (rewardAsset == address(0)) {
            rewardToken = address(token);
            rewardAsset = address(token);
            taxTokenToHolders = true;
        }
        emit RewardTokenSet(rewardToken, rewardAsset, taxTokenToHolders);
    }

    /// @notice Point the vault at a venue adapter. Zero disables swapping, which is not a
    /// failure state: the quote fallback simply runs on every distribution.
    function setSwapper(address s, uint16 slippageBps) external onlyCreator nonReentrant {
        require(slippageBps <= MAX_SLIPPAGE_BPS, "vault: slippage");
        swapper = IRewardSwapper(s);
        rewardSlippageBps = slippageBps;
        emit SwapperSet(s, slippageBps);
    }

    /// @notice Does `reward == the launch token` terminate? Yes, and here is the argument,
    /// kept next to the switch that enables it rather than in a document nobody reads.
    ///
    /// The worry is a loop: the vault buys its own token, the buy is taxed, the tax lands in
    /// the vault, which buys again. It does not close, for two independent reasons.
    ///
    /// 1. NO RECURSION. A tax is levied inside the token's `_update`, which calls back only
    ///    `setBalance` - a share write with no outbound call. Nothing re-enters `distribute`,
    ///    and `nonReentrant` would stop it if anything tried. One `distribute()` performs at
    ///    most one conversion and then returns.
    /// 2. NO SELF-FEEDING EITHER. Both launch tokens mark this vault `taxExempt` in
    ///    `setDistributor`, and both levy only when NEITHER end of a pool leg is exempt. The
    ///    buy leg is pair -> vault and the sell leg is vault -> pair, so the vault's own
    ///    conversions are untaxed in both directions and generate no new tax at all. Even in
    ///    the counterfactual where the exemption were removed, the levy on a conversion is
    ///    a fixed fraction of it and lands as plain token income that the NEXT distribution
    ///    splits by the normal bps - a geometric series in the tax rate, not a divergence.
    ///
    /// The economic loop that remains is the intended one and is externally rate-limited:
    /// every round is funded by tax that real trading volume produced.
    function rewardIsLaunchToken() external view returns (bool) {
        return rewardAsset == address(token);
    }

    // ── creator config (the creator owns their own revenue split) ──
    function setSplit(uint16 holdersBps_, uint16 marketingBps_) external onlyCreator {
        require(uint256(holdersBps_) + marketingBps_ <= 10000, "vault: split");
        holdersBps = holdersBps_;
        marketingBps = marketingBps_;
        emit SplitUpdated(holdersBps_, marketingBps_, marketing);
    }

    function setMarketing(address m) external onlyCreator {
        require(m != address(0), "vault: zero");
        address old = marketing;
        marketing = m;
        _rotateExcluded(old, m);
        emit SplitUpdated(holdersBps, marketingBps, m);
    }

    // ── PLATFORM RECEIVER POWER (pad v3.1, 2026-10-15) ──────────────────────────────────────
    /// @notice Where the creator's slice of the tax is PAID, when the platform reassigned it (to
    /// another address or to the token's CommunityPool); 0 = the creator. The creator keeps the
    /// creator ROLE (split / marketing / reward-asset config): only the payout moves, and the
    /// holders' and marketing slices are untouched. Set only by the pad's TimelockLocker, which
    /// exposes it to the platform owner (`setTaxReceiver` / `setCommunity`); disclosed at launch.
    address public payee;

    event PayeeSet(address oldPayee, address newPayee);

    function setPayee(address p) external {
        require(msg.sender == IPadLockerView(launchpad).locker(), "vault: not locker");
        require(p != address(this), "vault: self");
        address old = payee;
        payee = p;
        // the payee's tax bucket must never earn holder dividends (a CommunityPool holds tokens)
        if (p != address(0)) _rotateExcluded(old, p);
        else if (old != address(0)) _rotateExcluded(old, creator);
        emit PayeeSet(old, p);
    }

    function _creatorTo() internal view returns (address) {
        address p = payee;
        return p == address(0) ? creator : p;
    }

    function setCreator(address c) external onlyCreator {
        require(c != address(0), "vault: zero");
        address old = creator;
        creator = c;
        _rotateExcluded(old, c);
    }

    /// @dev When the creator/marketing wallet is rotated, keep the dividend exclusion
    /// set in sync: the wallet taking the role is excluded (its tax bucket must never
    /// earn holder dividends), and the wallet leaving the role becomes an ordinary
    /// holder again - unless it's still system-excluded or still holds the other role.
    ///
    /// THE GUARD USED TO BE A HARDCODED LIST and the list was wrong: it named
    /// `address(this)`, `launchpad`, `DEAD`, `creator` and `marketing`, and NOT the three
    /// addresses the launch actually wires - the pool/pair, the LP locker and the fee
    /// recipient. Two `onlyCreator` calls therefore un-excluded any of them permanently:
    /// `setMarketing(pair)` makes the pair "the marketing wallet", `setMarketing(anyone)`
    /// rotates it out and re-includes it, and nothing in this contract ever excludes a pair
    /// again. On the v2 venue that hands the pair the entire supply as shares.
    /// `systemExcluded` is the fix and it is a FLAG WRITTEN WHERE THE EXCLUSION IS MADE, so a
    /// future call site cannot forget to add itself to a list it does not know exists.
    function _rotateExcluded(address old, address nu) private {
        if (!excluded[nu]) {
            excluded[nu] = true;
            emit ExclusionSet(nu, true);
            _resize(nu, 0);
        }
        if (old != nu && excluded[old] && !systemExcluded[old] && old != creator && old != marketing && old != payee) {
            excluded[old] = false;
            emit ExclusionSet(old, false);
            _resize(old, token.balanceOf(old));
        }
    }
}
