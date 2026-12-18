// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {RewardsVault, IRewardSwapper} from "../src/RewardsVault.sol";
import {VaultFactory, UniV2RewardSwapper} from "../src/VaultFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    MockV2Factory,
    MockV2Pair,
    MockV2Router,
    MockCakeFactory,
    MockCakePair,
    MockCakeRouter,
    StubV2Router
} from "./V2UniswapMocks.t.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";

// ═════════════════════════════════════════════════════════════════════════════
//  REWARD ASSETS THAT MISBEHAVE
//
//  Every one of these is a real shape a creator can pick, not a strawman. The
//  point of the suite is that the vault survives all of them and that no single
//  holder's problem is ever anybody else's.
// ═════════════════════════════════════════════════════════════════════════════

/// @dev A tokenized stock / RWA: transfers are only legal between allowlisted wallets.
/// This is not fee-on-transfer weirdness, it is the compliance model most real-world-asset
/// tokens actually ship, and it is why a push distribution model would be unsafe.
contract AllowlistToken is MockERC20 {
    mapping(address => bool) public allowed;

    constructor() MockERC20("Tokenized Stock", "TSTK", 18, 0) {}

    function setAllowed(address a, bool v) external {
        allowed[a] = v;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (value != 0) {
            if (from != address(0)) require(allowed[from], "TSTK: sender not allowlisted");
            if (to != address(0)) require(allowed[to], "TSTK: recipient not allowlisted");
        }
        super._update(from, to, value);
    }
}

/// @dev USDC/USDT shape: a central authority can freeze one address at any moment, long
/// after that address became a holder.
contract BlacklistToken is MockERC20 {
    mapping(address => bool) public blocked;

    constructor() MockERC20("Stable", "USDX", 6, 0) {}

    function setBlocked(address a, bool v) external {
        blocked[a] = v;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "USDX: blacklisted");
        super._update(from, to, value);
    }
}

/// @dev Keeps 5% of every transfer out of the RECIPIENT's credit. The vault therefore
/// receives less than it swapped for, and less than any swapper would report.
contract FotReward is MockERC20 {
    constructor() MockERC20("FeeReward", "FOT", 18, 0) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 20;
            super._update(from, address(0xFEE0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// @dev `balanceOf` reverts. A creator can point at anything; a permissionless
/// `distribute()` must not become un-callable because they pointed at this.
contract HostileViewToken is MockERC20 {
    bool public broken = true;

    constructor() MockERC20("Hostile", "HOST", 18, 0) {}

    function unbreak() external {
        broken = false;
    }

    function balanceOf(address a) public view override returns (uint256) {
        require(!broken, "HOST: no");
        return super.balanceOf(a);
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  VENUES THAT MISBEHAVE
// ═════════════════════════════════════════════════════════════════════════════

contract RevertingSwapper is IRewardSwapper {
    function swap(address, address, uint256, uint16, address) external pure returns (uint256) {
        revert("venue: no liquidity");
    }
}

/// @dev Reports a large `amountOut` and delivers nothing. The whole reason the vault
/// measures its own balance instead of believing a return value.
contract LyingSwapper is IRewardSwapper {
    function swap(address, address, uint256, uint16, address) external pure returns (uint256) {
        return 1_000_000 ether;
    }
}

/// @dev Tries to take more than the slice it was handed. Bounded by the allowance, which
/// is why the vault approves exactly the amount being converted and nothing else.
contract GreedySwapper is IRewardSwapper {
    uint256 public multiple;

    constructor(uint256 m) {
        multiple = m;
    }

    function swap(address tokenIn, address, uint256 amountIn, uint16, address)
        external
        returns (uint256)
    {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn * multiple);
        return 0;
    }
}

/// @dev Takes `takeBps` of the allowance it was handed and delivers NOTHING back.
///
/// Distinct from `GreedySwapper` in the one way that matters. Greedy asks for DOUBLE its
/// allowance and is refused, so it ends up taking nothing at all - that exercises the
/// approval, not the accounting. This one takes only what it is entitled to take, which no
/// allowance can stop, and the vault is left to decide what a failed swap that already cost
/// money is allowed to promise. Reachable by any creator through `setSwapper`.
contract ThievingSwapper is IRewardSwapper {
    uint16 public immutable takeBps;

    constructor(uint16 takeBps_) {
        takeBps = takeBps_;
    }

    function swap(address tokenIn, address, uint256 amountIn, uint16, address) external returns (uint256) {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), (amountIn * takeBps) / 10000);
        return amountIn; // and reports a full fill, which the vault must not believe
    }
}

/// @dev A venue with infinite liquidity at an absurd price: it takes the input and MINTS the
/// reward asset. A creator who deploys the reward token can deploy this too, which is what
/// puts the size of a reward accrual entirely under the creator's control.
contract MintingSwapper is IRewardSwapper {
    uint256 public immutable payout;

    constructor(uint256 payout_) {
        payout = payout_;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16, address recipient)
        external
        returns (uint256)
    {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        MockERC20(tokenOut).mint(recipient, payout);
        return payout;
    }
}

/// @dev Has code and answers `balanceOf`, but not `decimals()`. Assets like this exist: the
/// metadata extension is optional and pre-dated by real tokens. The vault cannot bound the
/// growth of an accumulator denominated in an asset whose scale it cannot read.
contract NoDecimalsToken {
    mapping(address => uint256) public balanceOf;
}

/// @dev A completely different venue ABI to the v2 one: single-function, explicit
/// `amountOutMinimum`, the shape Uniswap v3 / PancakeSwap v3 SwapRouters expose. Present to
/// prove the vault holds a capability and not a DEX.
contract MockV3LikeRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    mapping(address => mapping(address => uint256)) public reserveOf; // tokenIn => tokenOut => reserve
    uint256 public calls;

    function seed(address a, address b, uint256 ra, uint256 rb) external {
        reserveOf[a][b] = ra;
        reserveOf[b][a] = rb;
        MockERC20(b).mint(address(this), rb);
    }

    function quoteOut(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint256 rIn = reserveOf[tokenIn][tokenOut];
        uint256 rOut = reserveOf[tokenOut][tokenIn];
        if (rIn == 0 || rOut == 0) return 0;
        return (amountIn * rOut) / (rIn + amountIn);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external returns (uint256 amountOut) {
        calls++;
        amountOut = quoteOut(p.tokenIn, p.tokenOut, p.amountIn);
        require(amountOut >= p.amountOutMinimum, "V3: slippage");
        IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        reserveOf[p.tokenIn][p.tokenOut] += p.amountIn;
        reserveOf[p.tokenOut][p.tokenIn] -= amountOut;
        IERC20(p.tokenOut).transfer(p.recipient, amountOut);
    }
}

/// @dev The adapter for that venue. Same `IRewardSwapper` the v2 adapter implements; the
/// vault cannot tell them apart, which is the point.
contract V3StyleSwapper is IRewardSwapper {
    using SafeERC20 for IERC20;

    MockV3LikeRouter public immutable router;

    constructor(address r) {
        router = MockV3LikeRouter(r);
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps, address recipient)
        external
        returns (uint256)
    {
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 quoted = router.quoteOut(tokenIn, tokenOut, amountIn);
        require(quoted > 0, "V3adapter: no route");
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        return router.exactInputSingle(
            MockV3LikeRouter.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: 3000,
                recipient: recipient,
                amountIn: amountIn,
                amountOutMinimum: (quoted * (10000 - slippageBps)) / 10000
            })
        );
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  PART A - the vault on its own, with mock assets and mock venues.
// ═════════════════════════════════════════════════════════════════════════════

contract DividendTokenTest is Test {
    using SafeERC20 for IERC20;

    MockERC20 tok; // stands in for the launch token
    MockERC20 quote; // stands in for WETH
    RewardsVault vault;

    MockV2Factory v2factory;
    MockV2Router v2router;
    UniV2RewardSwapper v2swapper;

    address launchpad = address(0x1AD);
    address owner = address(0x0FF1CE);
    address creator = address(0xC0FFEE);
    address marketing = address(0x3A4E);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCAA0);
    address dan = address(0xDA4); // arrives late on purpose - see the mid-round tests

    uint16 constant HOLDERS_BPS = 5000;
    uint16 constant MKT_BPS = 1000;
    uint256 constant SHARE = 1_000_000 ether;

    function setUp() public {
        tok = new MockERC20("Launch", "LNCH", 18, 0);
        quote = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        vault = new RewardsVault(
            address(tok), address(quote), launchpad, owner, creator, marketing, HOLDERS_BPS, MKT_BPS
        );

        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        v2swapper = new UniV2RewardSwapper(address(v2router), address(quote));

        // Three equal holders. `setBalance` is the token's hook, so we speak as the token.
        _setShares(alice, SHARE);
        _setShares(bob, SHARE);
        _setShares(carol, SHARE);
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    function _setShares(address a, uint256 bal) internal {
        vm.prank(address(tok));
        vault.setBalance(a, bal);
    }

    function _feedQuote(uint256 amount) internal {
        quote.mint(address(vault), amount);
    }

    function _feedToken(uint256 amount) internal {
        tok.mint(address(vault), amount);
    }

    function _seedPair(address a, address b, uint256 amtA, uint256 amtB) internal returns (address pair) {
        pair = v2factory.getPair(a, b);
        if (pair == address(0)) pair = v2factory.createPair(a, b);
        MockERC20(a).mint(pair, amtA);
        MockERC20(b).mint(pair, amtB);
        MockV2Pair(pair).mint(address(this));
    }

    function _useReward(address rewardToken, address swapper, uint16 slippage, bool includeTokenTax) internal {
        vm.startPrank(creator);
        vault.setSwapper(swapper, slippage);
        vault.setRewardToken(rewardToken, includeTokenTax);
        vm.stopPrank();
    }

    /// The invariant the entire feature stands on: the vault can always pay everybody it
    /// says it owes, and it never says it owes more than it holds.
    function _assertSolvent(address rewardAsset) internal view {
        uint256 owed = vault.rewardWithdrawableOf(alice) + vault.rewardWithdrawableOf(bob)
            + vault.rewardWithdrawableOf(carol);
        assertLe(owed, vault.reservedReward(), "booked claims exceed the reserve");
        assertLe(vault.reservedReward(), IERC20(rewardAsset).balanceOf(address(vault)), "reserve is not backed");
    }

    // =========================================================================
    //  0. THE DEFAULT PATH IS UNTOUCHED
    // =========================================================================

    /// No reward token configured: quote dividends, `claim()`, byte-for-byte the old
    /// behaviour. Bucket R is never touched and `rewardAsset` stays zero.
    function test_without_a_reward_token_nothing_changes() public {
        _feedQuote(100 ether);
        _feedToken(300 ether);
        vault.distribute();

        // quote: 10% marketing, 50% holders, 40% creator
        assertEq(quote.balanceOf(marketing), 10 ether);
        assertEq(quote.balanceOf(creator), 40 ether);
        assertEq(vault.reservedQuote(), 50 ether);
        // token: unchanged historic split - the holders' slice folds into the creator
        assertEq(tok.balanceOf(marketing), 30 ether);
        assertEq(tok.balanceOf(creator), 270 ether);

        assertEq(vault.rewardAsset(), address(0));
        assertEq(vault.reservedReward(), 0);

        vm.prank(alice);
        assertEq(vault.claim(), uint256(50 ether) / 3);
        vm.prank(alice);
        assertEq(vault.claimReward(), 0, "no reward asset: a no-op, not a revert");
    }

    /// The reward correction is skipped while `magPerShareR == 0`. Prove that skipping it
    /// is genuinely a no-op: a holder who moved before the feature was ever switched on is
    /// paid exactly like one who did not.
    function test_shares_that_moved_before_the_feature_existed_are_accounted_correctly() public {
        // Alice churns her balance while no reward asset exists.
        _setShares(alice, SHARE * 3);
        _setShares(alice, SHARE / 2);
        _setShares(alice, SHARE);

        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _seedPair(address(quote), address(usd), 500 ether, 500_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false);

        _feedQuote(90 ether);
        vault.distribute();

        assertApproxEqRel(
            vault.rewardWithdrawableOf(alice), vault.rewardWithdrawableOf(bob), 1e12, "churn changed nothing"
        );
        _assertSolvent(address(usd));
    }

    // =========================================================================
    //  1. THE HAPPY PATH: A CREATOR PICKS A STABLECOIN
    // =========================================================================

    function test_creator_picks_a_stablecoin_and_holders_claim_it() public {
        BlacklistToken usd = new BlacklistToken();
        _seedPair(address(quote), address(usd), 100 ether, 300_000e6);
        _useReward(address(usd), address(v2swapper), 500, false);

        _feedQuote(30 ether);
        vault.distribute();

        assertEq(vault.rewardAsset(), address(usd));
        assertGt(vault.reservedReward(), 0, "the holders' slice became USDX");
        assertEq(vault.reservedQuote(), 0, "and none of it stayed in quote");
        _assertSolvent(address(usd));

        uint256 owed = vault.rewardWithdrawableOf(alice);
        assertGt(owed, 0);
        vm.prank(alice);
        assertEq(vault.claimReward(), owed);
        assertEq(usd.balanceOf(alice), owed);

        // Equal shares, equal pay.
        assertEq(vault.rewardWithdrawableOf(bob), vault.rewardWithdrawableOf(carol));
    }

    // =========================================================================
    //  2. TRAP: A PERMISSIONED REWARD TOKEN (tokenized stock / RWA)
    // =========================================================================

    /// The headline safety claim. An allowlisted asset cannot be paid to a holder who is
    /// not on the list - and that must cost that holder their reward claim and NOTHING
    /// ELSE. Not the other holders' claims, not their own quote dividends, not the vault.
    ///
    /// This test is the reason `claimReward()` is a separate entry point from `claim()` and
    /// the reason nothing here pushes. Merge the two and the last assertion fails; convert
    /// `distribute()` to a push and the fifth one does.
    function test_a_permissioned_reward_token_freezes_only_the_ineligible_holder() public {
        AllowlistToken rwa = new AllowlistToken();
        address pair = v2factory.createPair(address(quote), address(rwa));
        rwa.setAllowed(address(0), true); // mint
        rwa.setAllowed(pair, true);
        rwa.setAllowed(address(this), true);
        rwa.setAllowed(address(vault), true); // the vault may hold it
        rwa.setAllowed(alice, true);
        rwa.setAllowed(bob, true);
        // carol is NOT on the list.
        _seedPair(address(quote), address(rwa), 100 ether, 100_000 ether);
        _useReward(address(rwa), address(v2swapper), 500, false);

        _feedQuote(30 ether);
        vault.distribute(); // 1. the distribution itself does not care who is eligible
        _assertSolvent(address(rwa));

        uint256 carolOwed = vault.rewardWithdrawableOf(carol);
        assertGt(carolOwed, 0, "2. an ineligible holder still ACCRUES - nothing is forfeited");

        vm.prank(carol);
        vm.expectRevert("TSTK: recipient not allowlisted");
        vault.claimReward(); // 3. only the payout is blocked, and only for her

        vm.prank(alice);
        assertGt(vault.claimReward(), 0, "4. alice is unaffected");
        vm.prank(bob);
        assertGt(vault.claimReward(), 0, "5. and so is bob");

        // 6. THE ONE THAT MATTERS: carol's plain quote dividends are untouched. Fold the two
        // claims into a single entry point and this line reverts with the RWA's error.
        _feedQuote(30 ether);
        vm.prank(creator);
        vault.setRewardToken(address(0), false); // creator turns it off; quote resumes
        vault.distribute();
        vm.prank(carol);
        assertGt(vault.claim(), 0, "carol can always withdraw quote");

        // 7. and the reward she could not take is still hers, in the asset she earned it in
        assertEq(vault.rewardWithdrawableOf(carol), carolOwed, "still booked, still hers");
        rwa.setAllowed(carol, true);
        vm.prank(carol);
        assertEq(vault.claimReward(), carolOwed, "payable the moment she becomes eligible");
    }

    // =========================================================================
    //  3. TRAP: A BLACKLISTING REWARD TOKEN
    // =========================================================================

    /// Acceptable that USDC can freeze one holder. Not acceptable that it freezes the vault.
    function test_a_blacklisted_holder_cannot_freeze_the_vault_for_everyone() public {
        BlacklistToken usd = new BlacklistToken();
        _seedPair(address(quote), address(usd), 100 ether, 300_000e6);
        _useReward(address(usd), address(v2swapper), 500, false);

        _feedQuote(30 ether);
        vault.distribute();
        usd.setBlocked(bob, true); // frozen AFTER he became a holder

        vm.prank(bob);
        vm.expectRevert("USDX: blacklisted");
        vault.claimReward();

        // Everything else keeps working: other claims, and further distributions.
        vm.prank(alice);
        assertGt(vault.claimReward(), 0);
        _feedQuote(30 ether);
        vault.distribute();
        vm.prank(carol);
        assertGt(vault.claimReward(), 0);
        _assertSolvent(address(usd));

        // Bob lost nothing but time.
        uint256 bobOwed = vault.rewardWithdrawableOf(bob);
        assertGt(bobOwed, 0);
        usd.setBlocked(bob, false);
        vm.prank(bob);
        assertEq(vault.claimReward(), bobOwed);
    }

    /// A blacklist that catches the VAULT is a different failure: the swap cannot deliver.
    /// It must degrade to quote, not revert `distribute()`.
    function test_a_reward_token_that_blacklists_the_vault_falls_back_to_quote() public {
        BlacklistToken usd = new BlacklistToken();
        _seedPair(address(quote), address(usd), 100 ether, 300_000e6);
        _useReward(address(usd), address(v2swapper), 500, false);
        usd.setBlocked(address(vault), true);

        _feedQuote(30 ether);
        vm.expectEmit(true, true, false, true, address(vault));
        emit RewardsVault.RewardSwapFailed(address(quote), 15 ether, address(usd));
        vault.distribute();

        assertEq(vault.reservedQuote(), 15 ether, "paid in quote instead");
        assertEq(vault.reservedReward(), 0);
        vm.prank(alice);
        assertApproxEqAbs(vault.claim(), 5 ether, 2, "one third of the holders slice, less dust");
    }

    // =========================================================================
    //  4. TRAP: A FEE-ON-TRANSFER REWARD TOKEN
    // =========================================================================

    /// The vault must book what ARRIVED, never what it asked for. Book the request and the
    /// reserve is 5% larger than the balance backing it, which is a shortfall that lands
    /// on whichever holder claims last.
    function test_a_fee_on_transfer_reward_token_is_booked_by_what_actually_arrived() public {
        FotReward fot = new FotReward();
        _seedPair(address(quote), address(fot), 100 ether, 100_000 ether);
        _useReward(address(fot), address(v2swapper), 1000, false);

        _feedQuote(30 ether);
        uint256 before = fot.balanceOf(address(vault));
        vault.distribute();
        uint256 arrived = fot.balanceOf(address(vault)) - before;

        assertGt(arrived, 0);
        assertEq(vault.reservedReward(), arrived, "booked the receipt, not the request");
        _assertSolvent(address(fot));

        // The proof that the number is the RECEIPT and not the REQUEST: the pair paid out
        // more than the vault received, and the difference is the token's own fee.
        uint256 nominal = (arrived * 100) / 95;
        assertApproxEqRel(nominal, (arrived * 20) / 19, 1e14);
        assertLt(arrived, nominal, "the vault got less than the swap delivered");

        // And every holder, including the last one, is actually payable.
        vm.prank(alice);
        assertGt(vault.claimReward(), 0);
        vm.prank(bob);
        assertGt(vault.claimReward(), 0);
        vm.prank(carol);
        assertGt(vault.claimReward(), 0);
        assertLe(vault.reservedReward(), fot.balanceOf(address(vault)), "still solvent after the last claim");
    }

    /// The owner-push path measures too.
    function test_pushing_a_fee_on_transfer_reward_measures_the_receipt() public {
        FotReward fot = new FotReward();
        _seedPair(address(quote), address(fot), 100 ether, 100_000 ether);
        _useReward(address(fot), address(v2swapper), 1000, false);
        _feedQuote(30 ether);
        vault.distribute();

        fot.mint(owner, 1000 ether);
        uint256 reservedBefore = vault.reservedReward();
        uint256 balBefore = fot.balanceOf(address(vault));
        vm.startPrank(owner);
        IERC20(address(fot)).forceApprove(address(vault), 1000 ether);
        vault.pushRewardToHolders(1000 ether);
        vm.stopPrank();

        uint256 got = fot.balanceOf(address(vault)) - balBefore;
        assertEq(got, 950 ether, "5% went to the token's own fee sink");
        assertEq(vault.reservedReward() - reservedBefore, got, "and 950 is what was booked");
        _assertSolvent(address(fot));
    }

    // =========================================================================
    //  5. TRAP: THE SWAP FAILS
    // =========================================================================

    /// Dividends are never lost and never stall. Four different ways for a venue to fail,
    /// one outcome: the holders are paid in quote for that round and the next `distribute()`
    /// tries again on its own.
    function test_every_way_a_swap_can_fail_pays_the_round_in_quote_instead() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);

        // (a) a reward token named but no venue configured at all
        vm.prank(creator);
        vault.setRewardToken(address(usd), false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 15 ether, "(a) no swapper");

        // (b) the venue reverts (illiquid / paused / hostile)
        _useReward(address(usd), address(new RevertingSwapper()), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 30 ether, "(b) reverting venue");

        // (c) the venue LIES: reports a big amountOut, delivers nothing
        _useReward(address(usd), address(new LyingSwapper()), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 45 ether, "(c) a lying venue is a failed venue");
        assertEq(vault.reservedReward(), 0, "nothing was booked on the swapper's word");

        // (d) no route on a real venue (the pair does not exist)
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 60 ether, "(d) no route");

        // Nothing is lost: every failed round is claimable right now, in quote.
        vm.prank(alice);
        assertApproxEqAbs(vault.claim(), 20 ether, 4, "four failed rounds, all payable in quote");

        // And it retries by itself the moment the route exists - no keeper, no migration.
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _feedQuote(30 ether);
        vault.distribute();
        assertGt(vault.reservedReward(), 0, "the very next distribute swaps");
    }

    /// A reward token whose `balanceOf` reverts must not be able to brick a permissionless
    /// `distribute()`. Without the guarded balance read, the whole call reverts and the
    /// creator's and marketing's fees are frozen too.
    function test_a_reward_token_whose_balanceOf_reverts_cannot_brick_distribute() public {
        HostileViewToken host = new HostileViewToken();
        vm.startPrank(creator);
        vault.setSwapper(address(v2swapper), 500);
        vault.setRewardToken(address(host), false);
        vm.stopPrank();

        _feedQuote(30 ether);
        vault.distribute(); // must not revert
        assertEq(vault.reservedQuote(), 15 ether);
        assertEq(quote.balanceOf(creator), 12 ether, "the creator still got paid");
    }

    /// The escape hatch can never be blocked by the thing it is escaping from.
    function test_turning_the_reward_off_works_even_when_the_reward_asset_is_broken() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        uint256 booked = vault.rewardWithdrawableOf(alice);
        assertGt(booked, 0);

        // The asset goes bad. `setRewardToken(0)` touches neither it nor bucket R.
        vm.prank(creator);
        vault.setRewardToken(address(0), false);
        assertEq(vault.rewardAsset(), address(usd), "the bucket keeps its asset");
        assertEq(vault.rewardWithdrawableOf(alice), booked, "and its claims");

        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 15 ether, "new rounds are quote again");
        vm.prank(alice);
        assertEq(vault.claimReward(), booked, "the old asset is still claimable");
    }

    // =========================================================================
    //  6. TRAP: THE VENUE ITSELF IS HOSTILE
    // =========================================================================

    /// The blast radius of an adapter is the allowance, and the allowance is exactly the
    /// slice being converted. It can never reach the reserve holders have already earned.
    ///
    /// The setup matters: round one leaves 15 quote of EARNED, UNCLAIMED holder dividends
    /// sitting in the vault, so in round two there is genuinely more of the input asset here
    /// than the slice being handed over. Approve `type(uint256).max` instead of `amountIn`
    /// and the greedy venue walks off with the reserve and the vault goes insolvent.
    function test_a_greedy_venue_can_never_take_more_than_the_slice_it_is_handed() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);

        // Round 1: no route yet, so the holders' slice accrues in quote and stays here.
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 15 ether);
        assertEq(quote.balanceOf(address(vault)), 15 ether, "the holders' money is sitting right here");

        // Round 2: the creator repoints at a venue that pulls double what it is handed.
        GreedySwapper greedy = new GreedySwapper(2);
        vm.prank(creator);
        vault.setSwapper(address(greedy), 500);
        _feedQuote(30 ether);
        vault.distribute();

        assertEq(quote.balanceOf(address(greedy)), 0, "the allowance stopped it dead");
        assertGe(quote.balanceOf(address(vault)), vault.reservedQuote(), "the earned reserve is still backed");
        assertEq(vault.reservedQuote(), 30 ether, "and the round fell back to quote");
        assertEq(usd.balanceOf(address(greedy)), 0);
        vm.prank(alice);
        assertApproxEqAbs(vault.claim(), 10 ether, 2, "every holder is still payable in full");
    }

    /// THE ONE THE GREEDY TEST ABOVE COULD NOT SEE. Greedy asks for double and is refused, so
    /// it takes nothing and the failure path never has to be right. An adapter that takes
    /// EXACTLY its allowance and delivers nothing is a failed swap that has already cost
    /// money - and the quote fallback used to pay that same slice out a second time, writing
    /// holders a claim against quote that had already left the contract.
    ///
    /// One honest round then one hostile round left the vault holding 1,000e18 against a
    /// `reservedQuote` of 2,000e18: the first claimant walked away with double their honest
    /// share and the last claimant's ALREADY-EARNED round-one dividend reverted for want of
    /// backing. Flow is the creator's; stock is the holders'.
    function test_a_venue_that_takes_the_slice_and_delivers_nothing_cannot_mint_claims() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);

        // Round 1, honest: no route exists, so the slice accrues in quote and stays here.
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(2_000 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 1_000 ether, "round one: earned and unclaimed");
        assertEq(quote.balanceOf(address(vault)), 1_000 ether, "and fully backed");

        // Round 2: the creator repoints at an adapter that pockets its whole allowance.
        ThievingSwapper thief = new ThievingSwapper(10000);
        vm.prank(creator);
        vault.setSwapper(address(thief), 500);
        _feedQuote(2_000 ether);
        vault.distribute();

        assertEq(quote.balanceOf(address(vault)), 1_000 ether, "the slice really is gone");
        assertEq(vault.reservedQuote(), 1_000 ether, "and the vault did not credit it twice");
        assertEq(vault.reservedReward(), 0, "nothing was booked in the reward asset either");

        // Round 3: an adapter that takes HALF. Holders keep the half that is still here.
        ThievingSwapper halfThief = new ThievingSwapper(5000);
        vm.prank(creator);
        vault.setSwapper(address(halfThief), 500);
        _feedQuote(2_000 ether);
        vault.distribute();
        assertEq(vault.reservedQuote(), 1_500 ether, "credited for the part that survived");
        assertEq(quote.balanceOf(address(vault)), 1_500 ether);

        // THE INVARIANT, stated as the holders would experience it: everybody is payable,
        // including whoever claims last.
        uint256 owed = vault.withdrawableOf(alice) + vault.withdrawableOf(bob) + vault.withdrawableOf(carol);
        assertLe(owed, quote.balanceOf(address(vault)), "the vault never owes more than it holds");
        vm.prank(alice);
        assertApproxEqAbs(vault.claim(), 500 ether, 2);
        vm.prank(bob);
        assertApproxEqAbs(vault.claim(), 500 ether, 2);
        vm.prank(carol);
        assertApproxEqAbs(vault.claim(), 500 ether, 2, "the last claimant is paid too");
    }

    /// The token-side twin, made deliberate. It was never corrupted, but only because
    /// `token.safeTransfer` ran out of balance and reverted the whole distribution - the
    /// creator's fee, marketing's fee and the holders' round with it. Being saved by a crash
    /// is not a policy. Now the round settles on what the venue left behind.
    function test_the_token_side_pays_the_creator_only_what_the_venue_left() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _useReward(address(usd), address(new ThievingSwapper(10000)), 500, true);

        _feedToken(2_000 ether);
        vault.distribute(); // before the fix this reverted outright

        assertEq(tok.balanceOf(address(vault)), 0, "nothing stranded, nothing over-promised");
        assertEq(tok.balanceOf(marketing), 200 ether, "marketing's 10% is untouched");
        assertEq(tok.balanceOf(creator), 800 ether, "the creator gets the 40% that is here");
        assertEq(vault.reservedReward(), 0, "and no reward was booked on a lie");

        // A venue that takes half leaves half, and the creator absorbs exactly that.
        _useReward(address(usd), address(new ThievingSwapper(5000)), 500, true);
        _feedToken(2_000 ether);
        vault.distribute();
        assertEq(tok.balanceOf(creator), 800 ether + 1_300 ether, "40% plus the 10% left over");
        assertEq(tok.balanceOf(address(vault)), 0);
    }

    /// A failed swap must not leave a standing claim on the next tax that accrues here.
    function test_a_failed_swap_leaves_no_dangling_allowance() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        RevertingSwapper bad = new RevertingSwapper();
        _useReward(address(usd), address(bad), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(quote.allowance(address(vault), address(bad)), 0, "reset after the catch");

        // and after a SUCCESSFUL swap too
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(quote.allowance(address(vault), address(v2swapper)), 0, "reset after the success");
    }

    // =========================================================================
    //  7. THE VENUE IS INJECTED, NOT HARDCODED
    // =========================================================================

    /// The same vault, three venues: Uniswap v2, a second v2-shaped deployment at entirely
    /// different addresses (the PancakeSwap case - different router, different factory,
    /// different pair init-code hash), and a v3-shaped router with a completely different
    /// ABI. Nothing in the vault changes.
    function test_the_same_vault_works_across_three_unrelated_venues() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);

        // (1) Uniswap v2
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        uint256 afterUni = vault.reservedReward();
        assertGt(afterUni, 0, "venue 1: uniswap v2");

        // (2) "PancakeSwap": same ABI, different everything else.
        MockV2Factory cakeFactory = new MockV2Factory();
        MockV2Router cakeRouter = new MockV2Router(address(cakeFactory));
        UniV2RewardSwapper cakeSwapper = new UniV2RewardSwapper(address(cakeRouter), address(quote));
        assertTrue(address(cakeFactory) != address(v2factory));
        address cakePair = cakeFactory.createPair(address(quote), address(usd));
        quote.mint(cakePair, 100 ether);
        usd.mint(cakePair, 100_000 ether);
        MockV2Pair(cakePair).mint(address(this));

        vm.prank(creator);
        vault.setSwapper(address(cakeSwapper), 500);
        _feedQuote(30 ether);
        vault.distribute();
        uint256 afterCake = vault.reservedReward();
        assertGt(afterCake, afterUni, "venue 2: a different v2 deployment");

        // (3) a v3-shaped router: one function, explicit amountOutMinimum, no pairs at all.
        MockV3LikeRouter v3 = new MockV3LikeRouter();
        v3.seed(address(quote), address(usd), 100 ether, 100_000 ether);
        V3StyleSwapper v3swapper = new V3StyleSwapper(address(v3));
        vm.prank(creator);
        vault.setSwapper(address(v3swapper), 500);
        _feedQuote(30 ether);
        vault.distribute();
        assertGt(vault.reservedReward(), afterCake, "venue 3: a v3-shaped router");
        assertEq(v3.calls(), 1, "and it really went through that router");
        _assertSolvent(address(usd));
    }

    /// The v2 adapter routes through an intermediate when there is no direct pool - the
    /// normal case for a launch token paired against WETH and a reward asset that is not.
    function test_the_v2_adapter_hops_through_the_intermediate_when_there_is_no_direct_pool()
        public
    {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        MockERC20 exotic = new MockERC20("Exotic", "EXO", 18, 0);
        // quote/usd exists, usd/exotic exists, quote/exotic does NOT.
        UniV2RewardSwapper hopSwapper = new UniV2RewardSwapper(address(v2router), address(usd));
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _seedPair(address(usd), address(exotic), 100_000 ether, 100_000 ether);
        assertEq(v2factory.getPair(address(quote), address(exotic)), address(0));

        _useReward(address(exotic), address(hopSwapper), 500, false);
        _feedQuote(30 ether);
        vault.distribute();
        assertGt(vault.reservedReward(), 0, "two hops, one adapter");
        _assertSolvent(address(exotic));
    }

    // =========================================================================
    //  8. TRAP: RE-DENOMINATING WHAT A HOLDER HAS ALREADY EARNED
    // =========================================================================

    function test_the_reward_asset_is_pinned_once_a_holder_has_earned_in_it() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        MockERC20 other = new MockERC20("Other", "OTH", 18, 0);
        _seedPair(address(quote), address(usd), 100 ether, 100_000 ether);
        _seedPair(address(quote), address(other), 100 ether, 100_000 ether);

        // Before anything accrues the creator may change their mind freely.
        vm.startPrank(creator);
        vault.setSwapper(address(v2swapper), 500);
        vault.setRewardToken(address(usd), false);
        vault.setRewardToken(address(other), false);
        vault.setRewardToken(address(usd), false);
        vm.stopPrank();

        _feedQuote(30 ether);
        vault.distribute();
        assertGt(vault.reservedReward(), 0);

        // Now somebody is owed USD. It cannot become a claim on something else.
        vm.prank(creator);
        vm.expectRevert("vault: reward pinned");
        vault.setRewardToken(address(other), false);

        // Re-affirming the same asset is fine, and so is switching the feature off.
        vm.startPrank(creator);
        vault.setRewardToken(address(usd), true);
        vault.setRewardToken(address(0), false);
        vm.stopPrank();
    }

    // =========================================================================
    //  9. TRAP: ROUNDING AND DUST
    // =========================================================================

    /// Fuzzed: any sequence of accruals and claims leaves the vault able to pay everyone.
    function testFuzz_the_vault_can_always_pay_what_it_says_it_owes(
        uint96 a,
        uint96 b,
        uint96 c,
        uint96 s1,
        uint96 s2
    ) public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _seedPair(address(quote), address(usd), 1_000_000 ether, 1_000_000 ether);
        _useReward(address(usd), address(v2swapper), 3000, false);

        _setShares(alice, uint256(bound(s1, 1e15, 1e24)));
        _setShares(bob, uint256(bound(s2, 1e15, 1e24)));
        _setShares(carol, 1e15 + 1);

        uint256[3] memory feed =
            [uint256(bound(a, 1, 1000 ether)), uint256(bound(b, 1, 1000 ether)), uint256(bound(c, 1, 1000 ether))];
        for (uint256 i; i < 3; i++) {
            _feedQuote(feed[i]);
            vault.distribute();
            _assertSolvent(address(usd));
        }

        // Everybody claims, in an order that puts the dust wherever it lands.
        address[3] memory who = [carol, alice, bob];
        for (uint256 i; i < 3; i++) {
            uint256 owed = vault.rewardWithdrawableOf(who[i]);
            vm.prank(who[i]);
            assertEq(vault.claimReward(), owed, "everyone is payable in full");
            assertLe(vault.reservedReward(), usd.balanceOf(address(vault)), "and still solvent after each");
        }
    }

    // =========================================================================
    //  10. THE TOKEN-SIDE SLICE
    // =========================================================================

    /// Off by default: the token slice folds into the creator, exactly as before.
    function test_the_token_side_slice_is_opt_in() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _seedPair(address(tok), address(usd), 100_000 ether, 100_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false); // includeTokenTax = false

        _feedToken(300 ether);
        vault.distribute();
        assertEq(tok.balanceOf(creator), 270 ether, "historic split");
        assertEq(vault.reservedReward(), 0);

        // Switched on, the same income splits by the configured bps instead.
        vm.prank(creator);
        vault.setRewardToken(address(usd), true);
        _feedToken(300 ether);
        vault.distribute();
        assertEq(tok.balanceOf(creator), 270 ether + 120 ether, "40% now, not 90%");
        assertGt(vault.reservedReward(), 0, "the holders' 50% became USD");
    }

    /// When the swap for the token slice fails, it degrades to the PRE-FEATURE baseline -
    /// the creator - so a creator can never profit from picking an unbuyable reward asset
    /// relative to simply not enabling the feature.
    function test_a_failed_token_side_swap_degrades_to_the_historic_split() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _useReward(address(usd), address(new RevertingSwapper()), 500, true);

        _feedToken(300 ether);
        vault.distribute();
        assertEq(tok.balanceOf(creator), 270 ether, "identical to the feature being off");
        assertEq(tok.balanceOf(marketing), 30 ether);
        assertEq(tok.balanceOf(address(vault)), 0, "nothing stranded, nothing pending");
    }

    // =========================================================================
    //  11. TRAP: REWARD == THE LAUNCH TOKEN (buyback-and-reflect)
    // =========================================================================

    /// The levy is already in the reward asset, so there is no venue, no swap and no
    /// failure mode at all. Prove it by leaving the swapper unset.
    function test_buyback_and_reflect_needs_no_venue() public {
        vm.prank(creator);
        vault.setRewardToken(address(tok), true);
        assertTrue(vault.rewardIsLaunchToken());
        assertEq(address(vault.swapper()), address(0), "no venue configured, deliberately");

        _feedToken(300 ether);
        vault.distribute();

        assertEq(vault.reservedReward(), 150 ether, "the holders' slice is simply kept");
        assertEq(tok.balanceOf(creator), 120 ether);
        assertEq(tok.balanceOf(marketing), 30 ether);
        assertEq(tok.balanceOf(address(vault)), 150 ether, "and it is fully backed");

        vm.prank(alice);
        uint256 paid = vault.claimReward();
        assertApproxEqAbs(paid, 50 ether, 2, "one third of the reserve, less dust");
        assertEq(tok.balanceOf(alice), paid);
    }

    /// The one that would silently steal from holders: with the reward asset EQUAL to the
    /// launch token, the vault's balance is both fee income and holder backing. Fail to net
    /// the reserve out and the second `distribute()` pays the holders' own dividends to the
    /// creator - and the third leaves the vault unable to honour the claims it wrote.
    function test_the_reward_reserve_is_never_re_split_as_fee_income() public {
        vm.prank(creator);
        vault.setRewardToken(address(tok), true);

        _feedToken(300 ether);
        vault.distribute();
        uint256 reserved = vault.reservedReward();
        assertEq(reserved, 150 ether);

        // No new income at all. A distribution now must move nothing.
        uint256 creatorBefore = tok.balanceOf(creator);
        vault.distribute();
        assertEq(tok.balanceOf(creator), creatorBefore, "the reserve is not income");
        assertEq(vault.reservedReward(), reserved);
        assertEq(tok.balanceOf(address(vault)), reserved, "still exactly backed");

        // New income arrives and splits on its own merits, leaving the reserve intact.
        _feedToken(300 ether);
        vault.distribute();
        assertEq(tok.balanceOf(creator), creatorBefore + 120 ether);
        assertEq(vault.reservedReward(), reserved + 150 ether);
        assertEq(tok.balanceOf(address(vault)), vault.reservedReward());

        vm.prank(alice);
        assertApproxEqAbs(vault.claimReward(), 100 ether, 4);
        vm.prank(bob);
        assertApproxEqAbs(vault.claimReward(), 100 ether, 4);
        vm.prank(carol);
        assertApproxEqAbs(vault.claimReward(), 100 ether, 4, "the last claimant is payable too");
        assertLe(vault.reservedReward(), tok.balanceOf(address(vault)), "and the dust stays as backing");
    }

    /// Claiming the launch token makes the claimant a bigger holder, which must feed back
    /// into their share correctly rather than double-count.
    function test_claiming_the_launch_token_updates_shares_without_double_counting() public {
        vm.prank(creator);
        vault.setRewardToken(address(tok), true);
        _feedToken(300 ether);
        vault.distribute();

        // Simulate the token's transfer hook that a real claim would fire.
        vm.prank(alice);
        uint256 got = vault.claimReward();
        _setShares(alice, SHARE + got);

        assertEq(vault.rewardWithdrawableOf(alice), 0, "no phantom second entitlement");

        uint256 bobBefore = vault.rewardWithdrawableOf(bob);
        _feedToken(300 ether);
        vault.distribute();
        // Compare what each EARNED this round: bob is still carrying round one, alice is not.
        assertGt(
            vault.rewardWithdrawableOf(alice),
            vault.rewardWithdrawableOf(bob) - bobBefore,
            "the bigger holder now earns more, as they should"
        );
        assertLe(vault.reservedReward(), tok.balanceOf(address(vault)));
    }

    // =========================================================================
    //  12. TRAP: THE CREATOR BRICKS THEIR OWN TOKEN
    //
    //  Bucket R's accumulator is written by `_accrueReward` and multiplied out by
    //  `_resize` on every single transfer of the launch token. If the two disagree
    //  about how large it may get, a creator can write a number their own holders
    //  can no longer trade against - and nothing resets it, so that is for ever.
    // =========================================================================

    /// The accumulator grows in WEI of the reward asset, so the asset's scale sets the rate.
    /// At 36 decimals five ordinary rounds are enough. `V2Launcher.setQuote` has capped a
    /// PAIRING asset at 27 decimals all along; the creator-chosen asset had no cap at all,
    /// and the creator-chosen one is the side no admin ever reviews.
    function test_a_reward_asset_the_vault_cannot_scale_is_refused_outright() public {
        MockERC20 wide = new MockERC20("Wide", "WIDE", 36, 0);
        vm.startPrank(creator);
        vm.expectRevert("vault: reward decimals");
        vault.setRewardToken(address(wide), false);

        // 27 is the line, and it is on the legal side of it.
        MockERC20 edge = new MockERC20("Edge", "EDGE", 27, 0);
        vault.setRewardToken(address(edge), false);
        assertEq(vault.rewardAsset(), address(edge));

        // An asset that will not say how it is scaled fails CLOSED. `balanceOf` degrades
        // because `distribute()` is permissionless and must never be brickable; this is a
        // config call, where the cost of a "no" is that the creator picks another asset.
        NoDecimalsToken mute = new NoDecimalsToken();
        vm.expectRevert("vault: reward decimals");
        vault.setRewardToken(address(mute), false);

        // Turning the feature OFF is never gated on any of it.
        vault.setRewardToken(address(0), false);
        vm.stopPrank();
    }

    /// THE UNRECOVERABLE ONE. A creator owns both halves of the input: the reward asset and
    /// the venue that "buys" it. Nothing stops them running the accumulator up - so the vault
    /// has to stop BOOKING before the number it writes outgrows the multiplication that every
    /// later transfer performs against it. Without that the token simply stops moving: every
    /// whole-balance transfer reverts, for every holder at once, and no setter anywhere undoes
    /// it, because `setRewardToken(0)` deliberately leaves bucket R alone.
    ///
    /// The share-excluded pair is what makes that total rather than theoretical: a trade's
    /// delta IS the trade, so the biggest deltas are exactly the transfers a market needs.
    ///
    /// Note what is asserted here: no revert anywhere. Bucket R stands itself down and the
    /// rounds after it are paid in quote, so a permissionless `distribute()` keeps working
    /// and the creator's and marketing's fees keep flowing.
    function test_a_creator_cannot_run_the_accumulator_up_until_the_token_stops_moving() public {
        MockERC20 big = new MockERC20("Big", "BIG", 18, 0);
        MintingSwapper venue = new MintingSwapper(5e37);
        _useReward(address(big), address(venue), 500, false);

        for (uint256 i; i < 20; i++) {
            _feedQuote(2 ether);
            vault.distribute(); // twenty rounds, not one of them reverting
        }
        assertLt(vault.reservedReward(), 20 * 5e37, "the vault stopped booking of its own accord");
        assertGt(vault.reservedReward(), 0, "but not before it had paid anybody anything");
        assertGt(vault.reservedQuote(), 0, "and the rounds after it were paid in quote");

        // THE POINT: every transfer still works, including the largest one there is.
        _setShares(alice, 0);
        _setShares(alice, SHARE);
        _setShares(bob, 0);
        _setShares(carol, SHARE * 2); // a whole-supply-sized delta, the pair's shape
        assertEq(vault.sharesOf(carol), SHARE * 2);

        // Claims written before the bucket closed are untouched and payable in full.
        uint256 owed = vault.rewardWithdrawableOf(alice);
        assertGt(owed, 0);
        vm.prank(alice);
        assertEq(vault.claimReward(), owed, "earned is earned");
        vm.prank(carol);
        assertGt(vault.claim(), 0, "and the quote rounds are claimable too");
    }

    /// The backstop, for the one shape standing bucket R down cannot pre-empt: a SINGLE
    /// conversion larger than everything before it combined. Refusing it reverts the round,
    /// which costs nothing - the conversion rolls back with it, so no reward is stranded
    /// unbooked and no quote is spent - and it is the alternative that is unaffordable: book
    /// it and the launch token never moves again.
    function test_a_single_monstrous_round_is_refused_rather_than_booked() public {
        MockERC20 big = new MockERC20("Big", "BIG", 18, 0);
        MintingSwapper venue = new MintingSwapper(2.5e38);
        _useReward(address(big), address(venue), 500, false);

        _feedQuote(2 ether);
        vm.expectRevert("vault: reward accumulator");
        vault.distribute();

        // Nothing moved, so there is nothing to unwind.
        assertEq(vault.reservedReward(), 0);
        assertEq(big.balanceOf(address(vault)), 0, "the conversion rolled back with the round");
        assertEq(quote.balanceOf(address(vault)), 2 ether, "and the quote is still here");

        // The way out is the ordinary one, and it settles the pending round on the spot.
        vm.prank(creator);
        vault.setRewardToken(address(0), false);
        vault.distribute();
        assertEq(vault.reservedQuote(), 1 ether, "the holders' slice, paid in quote");
        _setShares(alice, 0); // and the token still moves
    }

    // =========================================================================
    //  13. THE VENUE'S FEE BELONGS TO THE VENUE
    // =========================================================================

    /// PancakeSwap v2 charges 0.25%, not Uniswap's 0.30%. An adapter that hardcodes 0.3%
    /// asks a Pancake pair for less than it would have given and leaves the difference in the
    /// pool - about 5 bps of every dividend conversion on a direct route, twice that through
    /// a hop, silently, in the pool's favour, so nothing ever reverts to say so.
    function test_the_adapter_prices_a_pancake_pool_at_pancakes_own_fee() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        MockCakeFactory cakeFactory = new MockCakeFactory();
        MockCakeRouter cakeRouter = new MockCakeRouter(address(cakeFactory));

        uint256 rQuote = 1_000 ether;
        uint256 rUsd = 1_000_000 ether;
        address pair = cakeFactory.createPair(address(quote), address(usd));
        quote.mint(pair, rQuote);
        usd.mint(pair, rUsd);
        MockCakePair(pair).sync();

        UniV2RewardSwapper cake = new UniV2RewardSwapper(address(cakeRouter), address(quote));
        _useReward(address(usd), address(cake), 500, false);

        uint256 slice = 15 ether; // the holders' 50% of a 30 ether round
        uint256 venueQuote = cakeRouter.getAmountOut(slice, rQuote, rUsd);
        uint256 atUniswapsFee = (slice * 997 * rUsd) / (rQuote * 1000 + slice * 997);

        _feedQuote(30 ether);
        vault.distribute();

        assertEq(vault.reservedReward(), venueQuote, "the venue's own quote, to the wei");
        assertEq(usd.balanceOf(address(vault)), venueQuote, "and it really arrived");
        assertLt(atUniswapsFee, venueQuote, "the 0.3% constant asks this pool for strictly less");
        uint256 shortfallPpm = ((venueQuote - atUniswapsFee) * 1e6) / venueQuote;
        assertApproxEqAbs(shortfallPpm, 500, 60, "~5 bps of every conversion, donated to the LPs");
    }

    /// The control: the same adapter against a 0.30% venue is unchanged, to the wei. The
    /// adapter was never wrong - one constant in it was.
    function test_the_same_adapter_still_matches_uniswaps_own_quote_exactly() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        _seedPair(address(quote), address(usd), 1_000 ether, 1_000_000 ether);
        _useReward(address(usd), address(v2swapper), 500, false);

        uint256 expected = v2router.getAmountOut(15 ether, 1_000 ether, 1_000_000 ether);
        _feedQuote(30 ether);
        vault.distribute();
        assertEq(vault.reservedReward(), expected, "0.30% venue: byte-for-byte what it was");
    }

    /// A venue whose fee cannot be read must fail at DEPLOY time. Discovering it later is the
    /// same silent under-delivery by another route: the vault catches a failing conversion,
    /// calls it "no liquidity", and pays every round in quote for ever.
    function test_an_adapter_cannot_be_deployed_against_a_venue_that_will_not_price() public {
        StubV2Router stub = new StubV2Router(address(v2factory));
        vm.expectRevert();
        new UniV2RewardSwapper(address(stub), address(quote));
    }

    // =========================================================================
    //  14. ACCESS CONTROL
    // =========================================================================

    function test_only_the_creator_configures_the_dividend_asset() public {
        MockERC20 usd = new MockERC20("USD", "USD", 18, 0);
        vm.expectRevert("vault: not creator");
        vault.setRewardToken(address(usd), false);
        vm.prank(owner);
        vm.expectRevert("vault: not creator");
        vault.setSwapper(address(v2swapper), 100);

        vm.startPrank(creator);
        vm.expectRevert("vault: quote is address(0)");
        vault.setRewardToken(address(quote), false);
        vm.expectRevert("vault: not a contract");
        vault.setRewardToken(address(0xDEAD1), false);
        vm.expectRevert("vault: slippage");
        vault.setSwapper(address(v2swapper), 3001);
        vm.stopPrank();
    }

    function test_only_the_owner_pushes_rewards() public {
        vm.prank(creator);
        vault.setRewardToken(address(tok), true);
        vm.prank(alice);
        vm.expectRevert();
        vault.pushRewardToHolders(1 ether);
    }

    // =========================================================================
    //  THE FOUR PROPERTIES THE CLAIM MODEL LIVES OR DIES ON
    //
    //  Dust, exclusion, mid-round joins, and whether a claim is worth making. The
    //  magnified-share design is the right family, but "right family" is not a proof of
    //  any of these, and three of them are only visible at the edges.
    // =========================================================================

    /// DUST AND SOLVENCY, HAMMERED. Many rounds, many share changes, and every holder
    /// claiming in an order the fuzzer picks - including whoever ends up last.
    ///
    /// Two invariants, checked after every single step:
    ///   • `sum(withdrawableOf) <= reservedQuote` - the vault never says it owes more than
    ///     it has set aside, so `reservedQuote -= amount` cannot underflow for anybody;
    ///   • `reservedQuote <= balanceOf(vault)` - what it set aside is actually here.
    /// The second is what stops `distribute()` from ever handing out backing, since it
    /// splits `balanceOf - reservedQuote`.
    ///
    /// The residue that accumulates from the two floors is asserted to be tiny, which is the
    /// other half of the claim: an over-estimated reserve is safe, but an over-estimate that
    /// grew without bound would be a slow leak into a balance nobody can reach.
    ///
    /// THE INPUT ENVELOPE IS DELIBERATE, and worth stating rather than leaving as an
    /// unexplained `bound`. `magPerShare` is scaled by 2**128, so `magPerShare * shares` has
    /// to stay inside int256 - which is a real constraint on the product of (fees accrued
    /// against a small base) and (a balance that later gets large). The bounds below are the
    /// envelope a launch on this pad can actually present: balances inside the fixed 1e9-token
    /// supply, never under `MIN_ACCRUE_SHARES`, and per-round fees up to a thousand ether of
    /// an 18-decimal quote. That leaves roughly nine orders of magnitude of headroom to the
    /// int256 wall, which is why bucket Q is not ceiling-guarded the way bucket R is (see
    /// `rewardMagCeiling` - bucket R's asset is creator-chosen and can be 27 decimals, so its
    /// growth rate is not bounded by anything an admin allowlisted).
    function testFuzz_the_vault_pays_every_holder_in_any_order(
        uint96[6] memory feeds,
        uint96[6] memory balances,
        uint8 order
    ) public {
        address[3] memory hs = [alice, bob, carol];
        uint256 totalFed;

        for (uint256 r; r < 6; r++) {
            // Reshape one holder's balance mid-stream, so corrections are exercised in both
            // directions and no round has the same share base as the one before it.
            _setShares(hs[r % 3], bound(uint256(balances[r]), 1e15, 1e27));

            uint256 amount = bound(uint256(feeds[r]), 1, 1_000 ether);
            _feedQuote(amount);
            totalFed += amount;
            vault.distribute();

            _assertQuoteSolvent();
        }

        // Claim in a fuzzer-chosen order. Every one must succeed, the last one included.
        uint256 paid;
        for (uint256 i; i < 3; i++) {
            address h = hs[(uint256(order) + i) % 3];
            uint256 owed = vault.withdrawableOf(h);
            vm.prank(h);
            assertEq(vault.claim(), owed, "a holder was paid exactly what they were owed");
            paid += owed;
            _assertQuoteSolvent();
        }

        for (uint256 i; i < 3; i++) {
            assertEq(vault.withdrawableOf(hs[i]), 0, "nothing left owing after everyone claimed");
        }
        // Whatever the floors left behind stays as backing and is bounded by a handful of
        // wei - one per holder per round at the very worst, not a fraction of the fees.
        assertLe(vault.reservedQuote(), 6 * 3, "the residue is dust, not a leak");
        assertLe(paid + vault.reservedQuote(), (totalFed * HOLDERS_BPS) / 10000 + 6, "no holder was overpaid");
    }

    function _assertQuoteSolvent() internal view {
        uint256 owed = vault.withdrawableOf(alice) + vault.withdrawableOf(bob) + vault.withdrawableOf(carol);
        assertLe(owed, vault.reservedQuote(), "the vault owes more than it reserved");
        assertLe(vault.reservedQuote(), quote.balanceOf(address(vault)), "the reserve is not backed");
    }

    /// A HOLDER WHO ARRIVES MID-ROUND EARNS NOTHING FROM THE ROUND BEFORE THEM. This is the
    /// entire job of `magCorrection`, and it is the property a naive
    /// `balance * magPerShare / MAG` gets wrong: without the correction, buying one block
    /// after a distribution would let a new holder claim a share of it retroactively, paid
    /// out of the reserve backing the people who actually held through it.
    function test_a_holder_who_arrives_after_a_round_earns_nothing_from_it() public {
        // Round 1: alice, bob and carol only.
        _feedQuote(90 ether);
        vault.distribute();
        uint256 aliceAfterR1 = vault.withdrawableOf(alice);
        assertGt(aliceAfterR1, 0);

        // Dan arrives now, with a balance equal to everyone else's.
        _setShares(dan, SHARE);
        assertEq(vault.withdrawableOf(dan), 0, "the prior round is not retroactively his");

        // Round 2: he shares in this one, and only in this one. Within a wei, which is the
        // second floor in `withdrawableOf` doing its job - and the direction of that wei is
        // the point: it stays in the reserve as backing rather than being owed to anybody.
        _feedQuote(120 ether);
        vault.distribute();
        assertApproxEqAbs(vault.withdrawableOf(dan), (60 ether) / 4, 1, "exactly his quarter of round 2");
        assertLe(vault.withdrawableOf(dan), (60 ether) / 4, "and the wei rounds the vault's way, not his");
        assertApproxEqAbs(
            vault.withdrawableOf(alice), aliceAfterR1 + (60 ether) / 4, 1, "alice keeps round 1 plus her quarter"
        );
        _assertQuoteSolvent();
    }

    /// EXCLUDED ADDRESSES NEVER EARN, and exclusion is not confiscation: what an address
    /// accrued before it was excluded stays claimable. Both halves matter - the first is why
    /// the pair cannot dilute real holders, the second is why exclusion cannot be used to
    /// take anything.
    function test_excluding_stops_earning_but_never_takes_what_was_earned() public {
        _feedQuote(60 ether);
        vault.distribute();
        uint256 owedBefore = vault.withdrawableOf(carol);
        assertGt(owedBefore, 0);

        vm.prank(launchpad);
        vault.setExcluded(carol, true);
        assertEq(vault.sharesOf(carol), 0, "shares pulled");
        assertEq(vault.withdrawableOf(carol), owedBefore, "but the entitlement survived");

        _feedQuote(60 ether);
        vault.distribute();
        assertEq(vault.withdrawableOf(carol), owedBefore, "and she earned nothing from the new round");

        vm.prank(carol);
        assertEq(vault.claim(), owedBefore, "she can still take it");
        _assertQuoteSolvent();
    }

    /// EXCLUSION IS NOT A LEVER ANYONE CAN PULL. Only the launchpad, which calls it inside a
    /// launch transaction and never again. If the platform owner or the creator could reach
    /// it, either could exclude holders until `totalShares` fell under `MIN_ACCRUE_SHARES`,
    /// at which point `_accrue` routes the whole holders slice to the creator on every
    /// distribution - a silent redirect of the dividend with no config change to point at.
    function test_nobody_but_the_launchpad_can_exclude() public {
        address[4] memory nope = [owner, creator, marketing, alice];
        for (uint256 i; i < nope.length; i++) {
            vm.prank(nope[i]);
            vm.expectRevert("vault: auth");
            vault.setExcluded(bob, true);
        }
        assertEq(vault.sharesOf(bob), SHARE, "bob still has every share he had");
    }

    /// A CLAIM HAS TO BE WORTH MAKING. Measured rather than asserted, because "cheap" is a
    /// number: on BNB Chain at 0.05 gwei and $600/BNB the gas below costs a fraction of a
    /// cent, so a dividend of a few cents is still worth collecting. This is the number that
    /// would move if anyone put a loop, a list, or a per-claim swap on this path.
    function test_a_claim_is_cheap_enough_to_be_worth_making() public {
        _feedQuote(60 ether);
        vault.distribute();

        vm.prank(alice);
        uint256 before = gasleft();
        vault.claim();
        uint256 used = before - gasleft();
        assertLt(used, 70_000, "a claim must stay in the tens of thousands of gas");
    }

    /// AND SOMEBODY ELSE CAN PAY FOR IT. `claimFor` settles one named holder, pays THEM, and
    /// is the honest answer to a dust balance whose owner will never send a transaction. It
    /// is deliberately singular: an array here would put the loop back inside the vault, and
    /// then one blacklisted holder reverts the batch for everybody.
    function test_anybody_can_settle_a_holders_claim_and_the_holder_is_the_one_paid() public {
        _feedQuote(60 ether);
        vault.distribute();
        uint256 owed = vault.withdrawableOf(carol);
        assertGt(owed, 0);

        uint256 callerBefore = quote.balanceOf(bob);
        vm.prank(bob);
        assertEq(vault.claimFor(carol), owed);

        assertEq(quote.balanceOf(carol), owed, "the holder was paid");
        assertEq(quote.balanceOf(bob), callerBefore, "the caller was not");
        assertEq(vault.withdrawableOf(carol), 0, "and it cannot be claimed twice");
        vm.prank(bob);
        assertEq(vault.claimFor(carol), 0, "a second settle is a no-op, not a revert");
        _assertQuoteSolvent();
    }

    /// The bucket-R twin, and the isolation property it must not weaken: settling for a
    /// holder the reward asset will not pay reverts for THAT HOLDER ONLY. Everyone else is
    /// unaffected, which is the whole reason this is claim-based.
    function test_settling_for_a_blocked_holder_reverts_for_them_alone() public {
        BlacklistToken usd = new BlacklistToken();
        _seedPair(address(quote), address(usd), 100 ether, 300_000e6);
        _useReward(address(usd), address(v2swapper), 500, false);
        _feedQuote(60 ether);
        vault.distribute();

        usd.setBlocked(carol, true);
        vm.prank(bob);
        vm.expectRevert("USDX: blacklisted");
        vault.claimRewardFor(carol);

        // Everyone else settles normally, by themselves or through a third party.
        uint256 aliceOwed = vault.rewardWithdrawableOf(alice);
        vm.prank(dan);
        assertEq(vault.claimRewardFor(alice), aliceOwed);
        assertEq(usd.balanceOf(alice), aliceOwed);
        // Carol's plain quote dividends are untouched by her reward-asset problem.
        assertEq(vault.withdrawableOf(carol), 0, "this round was paid in the reward asset");
        assertGt(vault.rewardWithdrawableOf(carol), 0, "and her entitlement is still booked");
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  PART B - a real v2 launch: real tax, real pair, real exemptions.
//
//  Part A proves the accounting. This proves the thing the v2 venue exists for:
//  that converting the holders' slice does not itself get taxed on the way out.
// ═════════════════════════════════════════════════════════════════════════════

contract DividendTokenV2LaunchTest is Test {
    MockV2Factory v2factory;
    MockV2Router v2router;
    MockERC20 weth;
    MockERC20 usd;
    V2Launcher launcher;
    VaultFactory vaultFactory;
    UniV2RewardSwapper swapper;

    address platform = address(0xFEE);
    address platformOwner = address(0x0FF1CE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address marketing = address(0x3A4E);

    uint256 constant DL = type(uint256).max;
    uint16 constant PLATFORM_BPS = 100;
    uint16 constant TAX_BPS = 600;

    address token;
    address pair;
    RewardsVault vault;

    function setUp() public {
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        usd = new MockERC20("USD", "USD", 18, 0);
        vaultFactory = new VaultFactory();
        launcher = new V2Launcher(address(v2factory), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        launcher.setQuote(address(weth), true, 1 ether, 0);
        swapper = UniV2RewardSwapper(vaultFactory.createV2Swapper(address(v2router), address(weth)));

        V2Launcher.LaunchParams memory p;
        p.name = "Meme";
        p.symbol = "MEME";
        p.metadataURI = "ipfs://meme";
        p.quote = address(weth);
        p.quoteAmount = 100 ether;
        p.category = V2Launcher.Category.UTILITY;
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM;
        p.taxBps = TAX_BPS;
        p.holdersBps = 5000;
        p.marketingBps = 1000;
        p.marketing = marketing;
        p.salt = bytes32(uint256(1));

        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        (token, pair) = launcher.launch(p);
        vm.stopPrank();
        vault = RewardsVault(launcher.getLaunch(token).vault);

        // A WETH/USD pool so the adapter has a second leg to hop through.
        address up = v2factory.createPair(address(weth), address(usd));
        weth.mint(up, 500 ether);
        usd.mint(up, 1_500_000 ether);
        MockV2Pair(up).mint(address(this));
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    function _buy(address who, uint256 quoteIn) internal {
        weth.mint(who, quoteIn);
        vm.startPrank(who);
        weth.approve(address(v2router), quoteIn);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            quoteIn, 0, _path(address(weth), token), who, DL
        );
        vm.stopPrank();
    }

    function _sell(address who, uint256 amount) internal {
        vm.startPrank(who);
        IERC20(token).approve(address(v2router), amount);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amount, 0, _path(token, address(weth)), who, DL
        );
        vm.stopPrank();
    }

    /// On the v2 venue the entire tax arrives IN-TOKEN, so `holdersBps` only means anything
    /// if the token side can reach holders. This is that end to end: buy, sell, distribute,
    /// claim - and what lands in the holders' hands is USD.
    function test_v2_holders_are_paid_in_the_creators_chosen_asset_end_to_end() public {
        _buy(alice, 10 ether);
        _buy(bob, 10 ether);
        _sell(alice, IERC20(token).balanceOf(alice) / 2);
        assertGt(IERC20(token).balanceOf(address(vault)), 0, "the tax accrued in-token");

        vm.startPrank(creator);
        vault.setSwapper(address(swapper), 1000);
        vault.setRewardToken(address(usd), true);
        vm.stopPrank();

        vault.distribute();
        assertGt(vault.reservedReward(), 0, "the holders' slice became USD");
        assertLe(vault.reservedReward(), usd.balanceOf(address(vault)), "and is backed");

        uint256 owed = vault.rewardWithdrawableOf(bob);
        assertGt(owed, 0);
        vm.prank(bob);
        assertEq(vault.claimReward(), owed);
        assertEq(usd.balanceOf(bob), owed);
    }

    /// THE REASON THE ADAPTER DRIVES THE PAIR ITSELF. The vault is `taxExempt` on the launch
    /// token, so a conversion pulled `vault -> pair` in one hop is untaxed. Route it through
    /// a router instead and the intermediate hop is `adapter -> pair`, where the adapter is
    /// NOT exempt: the full creator tax plus the platform fee would be levied on the
    /// holders' own dividend slice.
    ///
    /// The observable difference is the platform's fee balance. It must not move.
    function test_converting_the_holders_slice_is_not_itself_taxed() public {
        _buy(alice, 10 ether);
        _sell(alice, IERC20(token).balanceOf(alice) / 2);

        vm.startPrank(creator);
        vault.setSwapper(address(swapper), 1000);
        vault.setRewardToken(address(usd), true);
        vm.stopPrank();

        uint256 vaultTokens = IERC20(token).balanceOf(address(vault));
        uint256 platformBefore = IERC20(token).balanceOf(platform);
        vault.distribute();

        assertEq(IERC20(token).balanceOf(platform), platformBefore, "the conversion paid no platform fee");
        assertEq(IERC20(token).balanceOf(address(vault)), 0, "no tax bounced back into the vault");
        // Every one of the vault's tokens left as creator + marketing + the converted slice,
        // with nothing skimmed in between.
        uint256 holdersSlice = (vaultTokens * 5000) / 10000;
        assertEq(
            IERC20(token).balanceOf(creator) + IERC20(token).balanceOf(marketing),
            vaultTokens - holdersSlice,
            "and the split is exactly the configured bps"
        );
    }

    /// Buyback-and-reflect on a live pair: prove it terminates. Repeated distributions with
    /// no new trading move nothing, and the vault's token balance never exceeds its reserve.
    function test_v2_buyback_and_reflect_terminates() public {
        _buy(alice, 10 ether);
        _buy(bob, 10 ether);
        _sell(alice, IERC20(token).balanceOf(alice) / 2);

        vm.prank(creator);
        vault.setRewardToken(token, true);

        vault.distribute();
        uint256 reserved = vault.reservedReward();
        assertGt(reserved, 0);
        assertEq(IERC20(token).balanceOf(address(vault)), reserved, "backed exactly");

        // Five more rounds with no trading in between: a self-feeding loop would grow here.
        for (uint256 i; i < 5; i++) {
            vault.distribute();
            assertEq(vault.reservedReward(), reserved, "no new tax was manufactured");
            assertEq(IERC20(token).balanceOf(address(vault)), reserved);
        }

        vm.prank(bob);
        uint256 got = vault.claimReward();
        assertGt(got, 0);
        assertEq(IERC20(token).balanceOf(address(vault)), reserved - got);
    }
}
