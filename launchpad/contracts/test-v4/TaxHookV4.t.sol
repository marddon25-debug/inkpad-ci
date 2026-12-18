// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta, toBalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolClaimsTest} from "v4-core/src/test/PoolClaimsTest.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

import {TaxHook} from "../src/v4/TaxHook.sol";
import {RewardsVault} from "../src/RewardsVault.sol";

/// Minimal mintable ERC-20 stand-in. Uses the OZ base already vendored here rather than
/// solmate's test mock, so this file needs no extra remapping of its own.
contract MockERC20 is ERC20 {
    constructor(string memory n, string memory s_, uint8) ERC20(n, s_) {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// Reports a fat claim balance for anybody who asks and then does nothing at all. Exists to
/// prove RewardsVault measures its OWN ERC-20 balances rather than believing whatever
/// contract a caller pointed it at - `redeemClaims` takes the manager address as an argument,
/// so the manager is exactly as untrusted as the caller.
contract LyingPoolManager {
    function balanceOf(address, uint256) external pure returns (uint256) { return 1_000 ether; }
    function unlock(bytes calldata) external pure returns (bytes memory) { return ""; }
}

/// A contract named as a fee recipient that has never heard of Uniswap v4: no claims router,
/// no unlock callback, no ERC-6909 anything, and no way to acquire any of it after deployment.
/// This is the SHAPE of the overwhelming majority of real treasuries - a multisig, a revenue
/// splitter, a vesting contract - and it is the shape whose opening cuts used to be minted as
/// claims it could never touch. It can hold an ERC-20, which every contract can, and that is
/// deliberately the only capability this test grants it. In particular it has no `receive()`,
/// so it cannot be handed ETH either, and it cannot make a call, so it cannot nominate its way
/// out of anything: whatever rescues it has to work on a recipient that does nothing at all.
contract DeafRecipient {}

/// The same shape with the one thing DeafRecipient lacks, so "paid in WETH" can be shown to be
/// a FALLBACK rather than the only path: a contract that takes ETH is still paid in ETH.
contract PayableRecipient {
    receive() external payable {}
}

/// Canonical WETH9 semantics in the calls TaxHook makes. It is the terminal form of a native
/// escrow: an ERC-20 balance is something every contract can hold, including one that would
/// reject the same value sent as ETH.
contract MockWETH is ERC20 {
    constructor() ERC20("Wrapped Ether", "WETH") {}

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "weth: send failed");
    }
}

/// The mechanism behind the whole "counterfactual treasury" class: an address that is a known,
/// nameable fact long before any code lives at it. This is how a Safe, an ERC-4337 account or
/// any deterministic deployment is addressed, which is why naming one as a launch's treasury is
/// ordinary practice rather than an exotic case.
contract Create2Factory {
    function predict(bytes32 salt, bytes32 initCodeHash) external view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash))))
        );
    }

    function deploy(bytes32 salt, bytes memory initCode) external returns (address a) {
        assembly ("memory-safe") {
            a := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(a != address(0), "create2 failed");
    }
}

import {HookMiner} from "../src/v4/HookMiner.sol";

/// Proves the central claim of the v4 migration: the tax is enforced BY THE POOL, so it
/// applies to any route - not only to swaps that go through our own router, which is the
/// hole the v3 design has today.
contract TaxHookV4Test is Test {
    PoolManager pm;
    PoolSwapTest swapRouter;
    PoolModifyLiquidityTest lpRouter;
    PoolClaimsTest claimsRouter;
    TaxHook hook;
    MockWETH weth;

    MockERC20 token; // the launched token
    MockERC20 quote; // WETH stand-in

    PoolKey key;
    PoolId id;

    address launchpad = address(0xAAA1);
    address treasury = address(0x7EA);
    address platform = address(0xF33);
    address trader = address(0xBEEF);
    // Cast for the contract-treasury tests: a RewardsVault splits the creator tax between
    // these three, and `keeper` is a stranger who proves redemption needs no privilege.
    address creator = address(0xC12A);
    address marketing = address(0x11A4);
    address holder = address(0x40DE);
    address keeper = address(0xCAFE);
    uint16 constant HOLDERS_BPS = 4000;
    uint16 constant MARKETING_BPS = 1000;

    uint16 constant BASE_TAX = 200; // 2%
    uint16 constant LAUNCH_TAX = 2500; // 25% decaying to base
    uint32 constant TAX_WINDOW = 1 hours;
    uint16 constant PLATFORM_FEE = 100; // 1%
    uint256 constant SUPPLY = 1_000_000_000 ether;

    /// The max-buy tests run on their own pool with a deliberately SMALL declared supply, so
    /// the 1% cap lands at 10,000 tokens and an ordinary-sized swap can straddle it without
    /// moving the price enough to muddy the result.
    uint256 constant CAP_SUPPLY = 1_000_000 ether;
    uint16 constant MAX_BUY_BPS = 100; // 1% of supply per buy
    uint32 constant MAX_BUY_WINDOW = 1 hours;
    uint256 constant MAX_BUY_CAP = (CAP_SUPPLY * MAX_BUY_BPS) / 10000; // 10,000 tokens

    function setUp() public {
        pm = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(pm);
        lpRouter = new PoolModifyLiquidityTest(pm);
        claimsRouter = new PoolClaimsTest(pm);

        weth = new MockWETH();

        // The hook's permissions live in its ADDRESS, so mine a salt and CREATE2 to it.
        bytes memory creation =
            abi.encodePacked(type(TaxHook).creationCode, abi.encode(pm, launchpad, address(weth)));
        (address predicted, bytes32 salt) = HookMiner.find(address(this), uint160(0xC4), creation);
        hook = new TaxHook{salt: salt}(pm, launchpad, address(weth));
        assertEq(address(hook), predicted, "mined address must match the deployment");
        assertTrue(hook.flagsOk(), "hook address must carry the permission bits");

        token = new MockERC20("Launch", "LNCH", 18);
        quote = new MockERC20("Wrapped", "WETH", 18);

        // currency0 < currency1 is required by v4
        (Currency c0, Currency c1) = address(token) < address(quote)
            ? (Currency.wrap(address(token)), Currency.wrap(address(quote)))
            : (Currency.wrap(address(quote)), Currency.wrap(address(token)));
        key = PoolKey({currency0: c0, currency1: c1, fee: 10000, tickSpacing: 200, hooks: IHooks(address(hook))});
        id = key.toId();

        pm.initialize(key, TickMath.getSqrtPriceAtTick(0));

        TaxHook.Policy memory p = _basePolicy();
        p.launchTaxVolume = 0; // time axis only for the core tests
        vm.prank(launchpad);
        hook.setPolicy(key, p);

        // seed a deep two-sided pool so swaps don't move price much
        token.mint(address(this), 100_000_000 ether);
        quote.mint(address(this), 100_000_000 ether);
        token.approve(address(lpRouter), type(uint256).max);
        quote.approve(address(lpRouter), type(uint256).max);
        lpRouter.modifyLiquidity(
            key,
            ModifyLiquidityParams({tickLower: -60000, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}),
            ""
        );

        token.mint(trader, 10_000_000 ether);
        quote.mint(trader, 10_000_000 ether);
        vm.startPrank(trader);
        token.approve(address(swapRouter), type(uint256).max);
        quote.approve(address(swapRouter), type(uint256).max);
        vm.stopPrank();
    }

    // =====================================================================
    //                        1. THE TAX ITSELF
    // =====================================================================

    /// A swap whose OUTPUT is the launched token is a BUY, and it pays the elevated
    /// launch tax straight out of the pool to the treasury.
    ///
    /// The rate is anchored on the TRADER's balance delta, never on the cut itself. Deriving
    /// the gross from `creatorCut * 10000 / LAUNCH_TAX` - what this test used to do - is
    /// circular: it asserts the hook is self-consistent, so a 50% tax passes identically.
    function test_buy_pays_launch_tax_to_treasury() public {
        uint256 t0 = token.balanceOf(treasury);
        uint256 f0 = token.balanceOf(platform);
        uint256 b0 = token.balanceOf(trader);

        _swap({buyToken: true, amountIn: 10 ether});

        uint256 creatorCut = token.balanceOf(treasury) - t0;
        uint256 platformCut = token.balanceOf(platform) - f0;
        uint256 received = token.balanceOf(trader) - b0;

        // Every token the pool released went to exactly one of three places, so this is the
        // gross - measured, not back-derived from the rate under test.
        uint256 gross = received + creatorCut + platformCut;
        // Independent sanity anchor: 10 quote into a 1%-fee pool at price 1 is ~9.9 tokens.
        assertGt(gross, 9 ether, "gross is the real swap output");
        assertLt(gross, 10 ether, "gross is the real swap output");

        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "the rate in force is the launch tax");
        assertEq(creatorCut, (gross * LAUNCH_TAX) / 10000, "creator is paid exactly 25%");
        assertEq(platformCut, (gross * PLATFORM_FEE) / 10000, "platform is paid exactly 1%");
        assertEq(received, gross - creatorCut - platformCut, "and the trader eats the difference");
    }

    /// The tax decays on the TIME axis, stepping down 5% per slice to the base rate.
    function test_launch_tax_decays_to_base_over_time() public {
        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "starts elevated");
        vm.warp(block.timestamp + TAX_WINDOW / 2);
        uint16 mid = hook.currentTaxBps(id);
        assertLt(mid, LAUNCH_TAX, "must have decayed");
        assertGt(mid, BASE_TAX, "but not all the way yet");
        vm.warp(block.timestamp + TAX_WINDOW);
        assertEq(hook.currentTaxBps(id), BASE_TAX, "settles at the base tax");
    }

    /// The SALES axis holds the tax up even after the clock runs out, so a bot cannot
    /// simply wait for the timer while no real volume has traded.
    function test_sales_axis_holds_tax_after_timer_expires() public {
        TaxHook.Policy memory p = _basePolicy();
        p.launchTaxVolume = uint128(20_000_000 ether); // needs real volume to release

        PoolKey memory k2 = PoolKey({
            currency0: key.currency0,
            currency1: key.currency1,
            fee: 3000, // different fee => a different pool, same hook
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k2, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k2, p);

        // clock fully elapsed, but zero volume bought
        vm.warp(block.timestamp + TAX_WINDOW * 10);
        assertEq(hook.currentTaxBps(k2.toId()), LAUNCH_TAX, "sales axis keeps it at the top");
    }

    /// A SELL is taxed too - and this is the part the v3 design cannot do, because there
    /// the sell tax only exists inside our own router. Asserts the RATE, not merely `> 0`:
    /// `> 0` cannot tell 2% from 90%.
    function test_sell_is_taxed_by_the_pool_itself() public {
        vm.warp(block.timestamp + TAX_WINDOW * 2); // past the launch window: base tax only
        assertEq(hook.currentTaxBps(id), BASE_TAX, "window is over");

        (uint256 creatorCut, uint256 platformCut, uint256 gross) = _sellAndMeasure(1000 ether);

        assertGt(gross, 900 ether, "gross is the real quote output");
        assertLt(gross, 1000 ether, "gross is the real quote output");
        assertEq(creatorCut, (gross * BASE_TAX) / 10000, "sell tax lands in quote at exactly 2%");
        assertEq(platformCut, (gross * PLATFORM_FEE) / 10000, "platform fee applies to sells too");
    }

    /// afterSwap charges a sell at `p.baseTaxBps` and NEVER the elevated launch tax. That is
    /// deliberate and was uncovered: the anti-snipe curve is a buy-side device, and charging
    /// it on the way out would trap the holders it exists to protect inside the window.
    function test_sell_pays_the_base_rate_even_inside_the_launch_window() public {
        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "we are inside the elevated window");

        (uint256 creatorCut,, uint256 gross) = _sellAndMeasure(1000 ether);

        assertEq(creatorCut, (gross * BASE_TAX) / 10000, "the sell pays base, not launch");
        assertLt(creatorCut, (gross * LAUNCH_TAX) / 10000, "...and is nowhere near the launch rate");
    }

    /// An exempt settler (the locker collecting fees, the vault) pays nothing.
    function test_exempt_address_pays_no_tax() public {
        vm.prank(launchpad);
        hook.setExempt(key, address(swapRouter), true);
        uint256 t0 = token.balanceOf(treasury);
        _swap({buyToken: true, amountIn: 10 ether});
        assertEq(token.balanceOf(treasury), t0, "exempt route is untaxed");
    }

    // =====================================================================
    //             2. THE MAX-BUY CAP IS A HARD BOUND ON EVERY ROUTE
    // =====================================================================

    /// THE ONE THAT MATTERS. Every router, aggregator and sniper sends exact-INPUT ("spend N
    /// quote"), whose token output does not exist until the swap has run - so a cap that can
    /// only be applied in beforeSwap is inert on the only route anyone uses. Enforcing it in
    /// afterSwap on the REALISED output closes that, because reverting there unwinds the
    /// whole swap.
    function test_max_buy_cap_rejects_an_oversized_exact_input_buy() public {
        PoolKey memory k = _cappedPool();
        _expectHookRevert(IHooks.afterSwap.selector);
        _swapOn(k, true, -int256(20_000 ether)); // ~19,900 tokens out against a 10,000 cap
    }

    /// The cap must bite ONLY the oversized buy. A blunt "reject all exact-input during the
    /// window" would have been trivially safe and would have broken ordinary buying.
    function test_max_buy_cap_lets_an_under_cap_exact_input_buy_through() public {
        PoolKey memory k = _cappedPool();
        uint256 b0 = token.balanceOf(trader);
        _swapOn(k, true, -int256(5_000 ether));
        uint256 got = token.balanceOf(trader) - b0;
        assertGt(got, 0, "an ordinary exact-input buy still works inside the window");
        assertLt(got, MAX_BUY_CAP, "and it really was under the cap");
    }

    /// The cap is a launch-window device, not a permanent throttle: the exact same buy that
    /// was rejected above clears once the window closes.
    function test_max_buy_cap_expires_with_its_window() public {
        PoolKey memory k = _cappedPool();
        vm.warp(block.timestamp + MAX_BUY_WINDOW + 1);
        uint256 b0 = token.balanceOf(trader);
        _swapOn(k, true, -int256(20_000 ether));
        assertGt(token.balanceOf(trader) - b0, MAX_BUY_CAP, "the same buy now sails past the cap");
    }

    /// beforeSwap is kept as a cheap early-out for the one shape it CAN size: an exact-output
    /// buy names the token amount up front. Same error, less gas, nothing half-done.
    function test_max_buy_cap_rejects_an_oversized_exact_output_buy_in_before_swap() public {
        PoolKey memory k = _cappedPool();
        _expectHookRevert(IHooks.beforeSwap.selector);
        _swapOn(k, true, int256(MAX_BUY_CAP + 1));
    }

    /// A buy sitting exactly ON the cap is allowed - the bound is `>`, not `>=`.
    function test_max_buy_cap_allows_a_buy_exactly_at_the_cap() public {
        PoolKey memory k = _cappedPool();
        uint256 b0 = token.balanceOf(trader);
        _swapOn(k, true, int256(MAX_BUY_CAP));
        assertEq(token.balanceOf(trader) - b0, MAX_BUY_CAP, "a buy at the cap goes through");
    }

    // =====================================================================
    //        3. EXACT-OUTPUT BUYS WORK ON A POOL THAT HAS NEVER TRADED
    // =====================================================================

    /// A launch seeds the pool with token and NOT ONE WEI of quote. On an exact-OUTPUT buy
    /// the hook's cut is owed in the UNSPECIFIED currency, which for that swap kind is the
    /// INPUT - quote the swapper has not settled yet. `take` moves real ERC-20, so it used to
    /// revert ERC20InsufficientBalance and every exact-output route ("buy exactly N tokens",
    /// the Universal Router's default) was dead until some other trade happened to fund the
    /// pool. Now the cut is paid as an ERC-6909 claim in that case: same currency, same
    /// amount, same payer, redeemable 1:1 - only the wrapper differs.
    function test_exact_output_buy_works_on_a_freshly_launched_pool() public {
        _proveFreshPoolExactOutput({quoteBelowToken: false}); // token is currency0
    }

    /// Same again with the currencies the other way round. The delta sign convention is the
    /// easy thing to get wrong here, and it differs per ordering AND per swap kind.
    function test_exact_output_buy_works_on_a_freshly_launched_pool_reversed() public {
        _proveFreshPoolExactOutput({quoteBelowToken: true}); // token is currency1
    }

    /// The two fixes meeting: an exact-output buy sized exactly AT the max-buy cap, against a
    /// pool that has never traded, inside the anti-snipe window. This is the genuine opening
    /// buy of a launch, and until now it could not be made at all - the only way through was
    /// to send an ordinary exact-input buy first to fund the pool with quote, which is itself
    /// a swap the cap now (correctly) rejects for being far over the limit.
    function test_a_capped_exact_output_opening_buy_needs_no_warm_up_trade() public {
        TaxHook.Policy memory p = _basePolicy();
        p.maxBuyWindow = MAX_BUY_WINDOW;
        p.maxBuyBps = MAX_BUY_BPS;
        p.totalSupply = CAP_SUPPLY;

        MockERC20 q = _deployQuoteOrdered(false);
        (PoolKey memory k,) = _seedSingleSided(q, p);
        assertEq(q.balanceOf(address(pm)), 0, "nothing has traded yet");

        uint256 got0 = token.balanceOf(trader);
        _swapOn(k, true, int256(MAX_BUY_CAP));
        assertEq(token.balanceOf(trader) - got0, MAX_BUY_CAP, "the opening buy lands at the cap");
        assertGt(hook.escrowedOf(treasury, Currency.wrap(address(q)).toId()), 0, "and it was taxed");
    }

    // =====================================================================
    //          3b. A CONTRACT TREASURY CAN ACTUALLY SPEND WHAT IT IS PAID
    // =====================================================================

    /// THE RESIDUAL OF THE FIX ABOVE. Paying the cut as an ERC-6909 claim is what made an
    /// exact-output buy work against a pool that has never traded - but a claim is only as
    /// spendable as its holder. An EOA can point any claims router at itself; a CONTRACT can
    /// redeem only what it has code for, and V4Launcher explicitly names a RewardsVault as a
    /// supported `treasury`. So a launch against a fresh quote routed a contract treasury's
    /// FIRST cuts into claims that contract could never touch.
    ///
    /// End to end here: cut booked -> a stranger settles it -> real ERC-20 in the vault -> the
    /// configured three-way split pays out -> a holder withdraws their dividend. Note what the
    /// vault does NOT have to be for this to work: it is paid by plain `transfer` like any
    /// other fee, so its v4 literacy never enters into it.
    function test_a_contract_treasury_is_settled_and_pays_the_split() public {
        MockERC20 q = _deployQuoteOrdered(false);
        RewardsVault vault = _newVault(q);

        TaxHook.Policy memory p = _basePolicy();
        p.treasury = address(vault);
        (PoolKey memory k,) = _seedSingleSided(q, p);
        assertEq(q.balanceOf(address(pm)), 0, "a fresh launch holds not one wei of quote");

        // Give the vault a real holder base, the way the token's transfer hook does on v3.
        vm.prank(address(token));
        vault.setBalance(holder, 1_000_000 ether);

        // The opening trade is exact-OUTPUT, so the cut is owed in the INPUT currency the
        // pool does not hold yet - the one case that cannot be paid in kind.
        _swapOn(k, true, int256(1_000 ether));

        uint256 claimId = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(address(vault), claimId);
        assertGt(owed, 0, "the creator cut was booked under the vault's name");
        // The defect in one line: this is the value, and as a claim the vault could not touch
        // a wei of it. Nothing was pushed onto it, so there is nothing it has to know how to
        // spend.
        assertEq(pm.balanceOf(address(vault), claimId), 0, "no claim was forced on it");
        assertEq(q.balanceOf(address(vault)), 0, "and it is not paid yet either");

        // Permissionless, and no privileged step anywhere: a keeper with no relationship to
        // this launch settles it on the vault's behalf.
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), address(vault)), owed, "settled at face value");
        assertEq(q.balanceOf(address(vault)), owed, "which the vault now holds as plain ERC-20");
        assertEq(hook.escrowedOf(address(vault), claimId), 0, "and the ledger is consumed doing it");

        // Consumed means consumed - a second call finds nothing rather than double-spending.
        vm.expectRevert(TaxHook.NothingEscrowed.selector);
        hook.redeemEscrow(Currency.wrap(address(q)), address(vault));

        // From here it is ordinary money: the split the creator configured actually pays.
        uint256 toMarketing = (owed * MARKETING_BPS) / 10000;
        uint256 toHolders = (owed * HOLDERS_BPS) / 10000;
        vault.distribute();
        assertEq(q.balanceOf(marketing), toMarketing, "marketing's slice");
        assertEq(q.balanceOf(creator), owed - toMarketing - toHolders, "creator's slice");

        vm.prank(holder);
        uint256 paid = vault.claim();
        // Off by at most a wei: magnified-dividend accounting floors twice on the way through.
        assertApproxEqAbs(paid, toHolders, 1, "the holder's dividend is claimable");
        assertEq(q.balanceOf(holder), paid, "and really lands in their wallet");
    }

    /// TaxHook no longer mints a claim to anyone, so the vault's own redeemer is now a net
    /// rather than a route: nothing in this system puts a claim there, and a claim that arrives
    /// by any other means must still not be trapped. ERC-6909 is transferable, so "any other
    /// means" is as easy as one `transfer` from a stranger, which is what this does.
    function test_the_vault_still_redeems_a_claim_that_reaches_it_by_other_means() public {
        RewardsVault vault = _newVault(quote);
        uint256 amount = 5 ether;
        uint256 cid = Currency.wrap(address(quote)).toId();

        // Mint a claim the ordinary way (real ERC-20 in, ERC-6909 out) and hand it over.
        quote.approve(address(claimsRouter), amount);
        claimsRouter.deposit(Currency.wrap(address(quote)), address(this), amount);
        pm.transfer(address(vault), cid, amount);
        assertEq(pm.balanceOf(address(vault), cid), amount, "the vault is holding a claim");

        vm.prank(keeper);
        (uint256 gotToken, uint256 gotQuote) = vault.redeemClaims(address(pm));
        assertEq(gotToken, 0, "no token claim was sent");
        assertEq(gotQuote, amount, "the claim redeemed 1:1 for real quote");
        assertEq(quote.balanceOf(address(vault)), amount, "which the vault now holds as ERC-20");
        assertEq(pm.balanceOf(address(vault), cid), 0, "and it is consumed doing so");

        vm.expectRevert(bytes("vault: no claims"));
        vault.redeemClaims(address(pm));
    }

    /// The redemption path adds an externally callable v4 callback to a contract that holds
    /// other people's money, so it gets its own test: it is shut unless `redeemClaims` is on
    /// the stack, which is the only thing standing between it and an open `burn`/`take` door.
    function test_the_vault_unlock_callback_is_shut_outside_a_redemption() public {
        RewardsVault vault = _newVault(quote);
        vm.expectRevert(bytes("vault: not unlocking"));
        vault.unlockCallback(abi.encode(uint256(1 ether), uint256(1 ether)));
    }

    /// `redeemClaims` takes the PoolManager as an ARGUMENT - it has to, because the vault is
    /// deployed by the v3 launchpad and has no idea a v4 pool exists. So the manager is
    /// untrusted: a contract that merely claims to owe this vault money gets a revert, not a
    /// ClaimsRedeemed event for an indexer to believe.
    function test_a_fake_pool_manager_cannot_fabricate_a_redemption() public {
        RewardsVault vault = _newVault(quote);
        // Deployed before expectRevert, never inline: the cheatcode arms the NEXT call, and
        // a CREATE inside the argument list would eat it.
        LyingPoolManager liar = new LyingPoolManager();
        vm.expectRevert(bytes("vault: nothing redeemed"));
        vault.redeemClaims(address(liar));
    }

    // =====================================================================
    //   3c. A RECIPIENT THAT CANNOT REDEEM IS STILL PAID (ESCROW)
    // =====================================================================

    /// THE OTHER HALF OF THE CLAIM STORY. Paying a cut as an ERC-6909 claim rescued the
    /// exact-output opening buy, but it quietly assumed the recipient could redeem one. Our
    /// RewardsVault can. A project multisig, a splitter, a vesting contract - the shape most
    /// creators actually name as `treasury` - cannot, and `platform` has exactly the same
    /// exposure. Their opening cuts were real value minted to an address with no code to
    /// spend it, permanently, on a write-once policy attached to a live pool. The only
    /// warning was a comment.
    ///
    /// Now the hook keeps the claim itself and books the debt, and anyone can push it out as
    /// the real asset. The recipient needs no v4 literacy at all: it ends up holding ERC-20,
    /// exactly as if the pool had been warm enough to `take` from in the first place.
    function test_a_v4_illiterate_contract_recipient_is_escrowed_not_stranded() public {
        DeafRecipient deafTreasury = new DeafRecipient();
        DeafRecipient deafPlatform = new DeafRecipient();

        MockERC20 q = _deployQuoteOrdered(false);
        TaxHook.Policy memory p = _basePolicy();
        p.treasury = address(deafTreasury);
        p.platform = address(deafPlatform);
        (PoolKey memory k,) = _seedSingleSided(q, p);
        assertEq(q.balanceOf(address(pm)), 0, "a fresh launch holds not one wei of quote");

        // Exact-OUTPUT, so the cut is owed in the INPUT currency the swapper has not settled
        // yet - the one shape that cannot be paid in kind, and the default of every "buy
        // exactly N tokens" route.
        _swapOn(k, true, int256(1_000 ether));

        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owedT = hook.escrowedOf(address(deafTreasury), cid);
        uint256 owedP = hook.escrowedOf(address(deafPlatform), cid);
        assertGt(owedT, 0, "the creator cut was booked");
        assertGt(owedP, 0, "and so was the platform fee");

        // The defect, negated: not one wei was pushed onto an address that could never spend
        // it. Before the fix these two were the whole payment and stayed that way forever.
        assertEq(pm.balanceOf(address(deafTreasury), cid), 0, "no claim is forced on a non-redeemer");
        assertEq(pm.balanceOf(address(deafPlatform), cid), 0, "nor on the platform pocket");
        assertEq(pm.balanceOf(address(hook), cid), owedT + owedP, "the hook holds it, under their names");

        // Permissionless, and it has to be: the recipient is BY DEFINITION a contract that
        // cannot drive a v4 redemption, so requiring it to call this would recreate the bug.
        vm.prank(keeper);
        uint256 paid = hook.redeemEscrow(Currency.wrap(address(q)), address(deafTreasury));
        assertEq(paid, owedT, "redeemed at face value");
        assertEq(q.balanceOf(address(deafTreasury)), owedT, "real ERC-20, at an address that can spend it");
        assertEq(hook.escrowedOf(address(deafTreasury), cid), 0, "and the ledger is consumed doing it");

        // Consumed means consumed - no second helping for a keeper that calls twice.
        vm.expectRevert(TaxHook.NothingEscrowed.selector);
        hook.redeemEscrow(Currency.wrap(address(q)), address(deafTreasury));

        // Paying one recipient must not touch another's book.
        assertEq(hook.escrowedOf(address(deafPlatform), cid), owedP, "the platform's book is untouched");
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(q)), address(deafPlatform));
        assertEq(q.balanceOf(address(deafPlatform)), owedP, "and it collects in full too");
        assertEq(pm.balanceOf(address(hook), cid), 0, "the hook keeps nothing of its own");
    }

    /// The escrow gives the hook - a write-once contract holding other people's fees - an
    /// externally callable v4 callback, so it gets the same treatment the vault's does: shut
    /// unless a redemption is on the stack. Without the `_unlocking` latch it would be an open
    /// `burn`/`take` door for anything that could get the PoolManager to call it.
    function test_the_hook_unlock_callback_is_shut_outside_a_redemption() public {
        bytes memory data = abi.encode(address(quote), address(this), uint256(1 ether));
        vm.expectRevert(TaxHook.NotPoolManager.selector);
        hook.unlockCallback(data);

        vm.prank(address(pm));
        vm.expectRevert(TaxHook.NotUnlocking.selector);
        hook.unlockCallback(data);
    }

    /// The vault's own declaration of what it can redeem is per-CURRENCY, and it answers
    /// honestly. The hook no longer asks anybody anything, which is exactly why this stays
    /// worth pinning down: it is the reason a capability probe could never have been the fix.
    /// "Can redeem claims" is not a property of a contract, it is a property of a contract AND
    /// an asset - this vault's redemption reads the ids of its OWN token and quote and nothing
    /// else, so a claim in any other asset is as dead in its hands as in a contract with no
    /// code for claims at all, and a flat capability bit would have answered yes and stranded
    /// it. Native ETH is the sharpest instance: claim id 0, no branch, no `receive()`.
    function test_the_vault_declares_only_the_currencies_it_can_actually_redeem() public {
        RewardsVault vault = _newVault(quote);
        assertTrue(vault.canRedeemClaim(address(token)), "its own token");
        assertTrue(vault.canRedeemClaim(address(quote)), "and its own quote");
        assertFalse(vault.canRedeemClaim(address(0)), "native ETH: no id-0 branch and no receive()");
        assertFalse(vault.canRedeemClaim(address(0xBEEF)), "nor an asset it does no accounting for");
    }

    /// STRANDED (a). Native ETH is the one currency whose delivery to a contract can be
    /// neither guaranteed nor probed: an ERC-20 transfer always lands, a raw ETH send lands
    /// only against a payable receive/fallback, and no view call reveals which. So the escrow
    /// above has no last resort on a native pool, and the write-once contract that mints the
    /// claim refuses the combination instead of discovering it later as an id-0 claim nothing
    /// can redeem. The vault is the sharpest case: it cannot even be CONSTRUCTED for a native
    /// quote, so a native-quoted pool naming one is guaranteed-stranded value.
    function test_a_native_pool_refuses_a_contract_recipient() public {
        PoolKey memory k = PoolKey({
            currency0: Currency.wrap(address(0)), // native always sorts first
            currency1: Currency.wrap(address(token)),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));

        RewardsVault vault = _newVault(quote);
        TaxHook.Policy memory p = _basePolicy();

        p.treasury = address(vault);
        vm.prank(launchpad);
        vm.expectRevert(TaxHook.NativeNeedsEoaRecipient.selector);
        hook.setPolicy(k, p);

        // The platform pocket is held to the identical rule - it is paid out of the same
        // `afterSwap` in the same currency.
        p.treasury = treasury;
        p.platform = address(vault);
        vm.prank(launchpad);
        vm.expectRevert(TaxHook.NativeNeedsEoaRecipient.selector);
        hook.setPolicy(k, p);

        // And the rule is about who can be PAID in ETH, not about ETH: plain wallets on both
        // sides write the policy normally, so native pools are not banned, only unpayable ones.
        p.platform = platform;
        vm.prank(launchpad);
        hook.setPolicy(k, p);
        assertEq(hook.policyOf(k).treasury, treasury, "a native pool with EOA recipients is fine");
    }

    // =====================================================================
    //   3d. THE ANSWER IS ASKED WHEN THE MONEY MOVES, NOT WHEN THE POLICY IS WRITTEN
    // =====================================================================

    /// STRANDED (b), and it re-opens (a). Both guards above read `who.code.length`, and they
    /// read it ONCE, at setPolicy. That treats "is this a contract" as a fact about an address
    /// when it is a fact about an address AT A TIME: a treasury named as a counterfactual
    /// CREATE2 address - a Safe, a 4337 account, a vesting contract deployed after the launch
    /// party - is code-less when the policy is written and a contract by the first trade.
    ///
    /// Snapshotted, it is filed as "no code, therefore an EOA, therefore can redeem anything",
    /// and its opening cut is minted as an ERC-6909 claim straight onto a contract with no code
    /// to touch it. `escrowedOf` stays at zero and `redeemEscrow` reverts NothingEscrowed, so
    /// the escrow branch that exists for exactly this recipient never sees the payment. Asking
    /// at PAYOUT time instead is what makes the answer authoritative, and it costs the common
    /// case nothing: see the warm-pool test below.
    function test_a_treasury_only_deployed_after_launch_is_escrowed_not_stranded() public {
        Create2Factory f = new Create2Factory();
        bytes memory initCode = type(DeafRecipient).creationCode;
        bytes32 salt = keccak256("treasury.eth");
        address treasuryToBe = f.predict(salt, keccak256(initCode));
        assertEq(treasuryToBe.code.length, 0, "the address is nameable long before it exists");

        MockERC20 q = _deployQuoteOrdered(false);
        TaxHook.Policy memory p = _basePolicy();
        p.treasury = treasuryToBe;
        (PoolKey memory k,) = _seedSingleSided(q, p);

        // The launch is now live and write-once, and NOW the treasury shows up.
        assertEq(f.deploy(salt, initCode), treasuryToBe, "deployed exactly where it was promised");
        assertGt(treasuryToBe.code.length, 0, "and it is a contract from here on");

        // Exact-OUTPUT off a pool that holds no quote yet: the one shape that cannot be paid
        // in kind, so the recipient's ability to hold a CLAIM is suddenly load-bearing.
        _swapOn(k, true, int256(1_000 ether));

        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(treasuryToBe, cid);
        assertGt(owed, 0, "the cut is booked under its name");
        // The defect in one line: this is what the snapshot minted, and nothing on earth could
        // spend it. It is also the exact failure the native guard was written to make
        // impossible, reached on an ERC-20 pool where that guard does not even apply.
        assertEq(pm.balanceOf(treasuryToBe, cid), 0, "not one wei forced onto a contract that cannot redeem");
        // The hook holds exactly what it still owes, no more: this cut plus the platform's,
        // which a cold pool could not pay in kind either.
        assertEq(
            pm.balanceOf(address(hook), cid),
            owed + hook.escrowedOf(platform, cid),
            "the hook holds the claims instead, against its own ledger"
        );

        // Recoverable, which is the whole point: a stranger converts it into real ERC-20 at an
        // address that can spend it.
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), treasuryToBe), owed, "redeemed at face value");
        assertEq(q.balanceOf(treasuryToBe), owed, "as an asset a plain contract can actually hold");
    }

    /// The same snapshot, on the pool where it costs the most. `setPolicy` refuses a CONTRACT
    /// recipient on a native-quoted pool because an id-0 claim cannot be redeemed by anything
    /// that has no v4 code, and a raw ETH send cannot be probed. A counterfactual address walks
    /// straight through that refusal - it has no code to object to - and then becomes a
    /// contract with no `receive()` before the first buy settles.
    ///
    /// Snapshotted, that mints ETH as an id-0 claim onto a contract that can neither redeem it
    /// nor be sent it: precisely the outcome the guard exists to make impossible, at full size.
    /// Re-asked at payout, native to a contract is escrowed without even being probed, because
    /// spending an id-0 claim needs BOTH a v4 unlock and a payable fallback and no view call
    /// can establish the second.
    function test_a_native_cut_owed_to_a_late_deployed_contract_is_escrowed() public {
        bytes memory initCode = type(DeafRecipient).creationCode;
        bytes32 salt = keccak256("native.treasury.eth");
        (PoolKey memory k, Create2Factory f, address treasuryToBe) =
            _nativePoolAwaitingItsTreasury(salt, initCode, 3000, 60);

        assertEq(f.deploy(salt, initCode), treasuryToBe, "the treasury contract lands after launch");

        _swapNativeOn(k, int256(100 ether), 500 ether); // exact OUTPUT: 100 tokens

        uint256 owed = hook.escrowedOf(treasuryToBe, 0);
        assertGt(owed, 0, "the ETH cut is booked under its name");
        assertEq(pm.balanceOf(treasuryToBe, 0), 0, "no id-0 claim on a contract that could never redeem one");
        // The platform pocket is a plain wallet and it is booked too, because the hook stopped
        // sorting recipients into kinds: a cold pool cannot pay ANYONE in kind, and the escrow
        // is the one shape that is good for every recipient there is.
        assertGt(hook.escrowedOf(platform, 0), 0, "the EOA's cut is booked the same way");
        assertEq(pm.balanceOf(platform, 0), 0, "and it is not handed a claim either");
        assertEq(pm.balanceOf(address(hook), 0), owed + hook.escrowedOf(platform, 0), "the hook holds both");

        // Booked is paid, for both, and each in the form its recipient can actually take: the
        // wallet gets ETH, and the contract that has no `receive()` gets the same value as WETH
        // rather than an entry that could only ever be retried. See the residual test below for
        // why "retry forever" was not a remedy.
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(0)), treasuryToBe);
        assertEq(weth.balanceOf(treasuryToBe), owed, "the contract is paid in full, in the asset it can hold");
        assertEq(hook.escrowedOf(treasuryToBe, 0), 0, "and the debt is settled, not deferred");

        uint256 owedPlatform = hook.escrowedOf(platform, 0);
        uint256 before = platform.balance;
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(0)), platform);
        assertEq(platform.balance - before, owedPlatform, "the wallet is paid in real ETH, not WETH");
        assertEq(weth.balanceOf(platform), 0, "wrapping is a fallback, never the default");
    }

    /// The other half of moving the question: it must not cost the common case anything. A pool
    /// that holds the asset pays with a plain `take`, and an ERC-20 `transfer` cannot be
    /// refused - so there is nothing to ask, and this path asks nothing: no EXTCODESIZE, no
    /// staticcall, no escrow SSTORE, for a recipient that would fail every probe there is.
    function test_a_warm_pool_pays_even_a_non_redeeming_contract_in_kind() public {
        DeafRecipient deaf = new DeafRecipient();
        TaxHook.Policy memory p = _basePolicy();
        p.treasury = address(deaf);
        PoolKey memory k = _deepPoolWith(p, 200, 4);

        // Exact-INPUT, so the cut is owed in the OUTPUT currency the pool is full of.
        _swapOn(k, true, -int256(10 ether));

        uint256 cid = Currency.wrap(address(token)).toId();
        assertGt(token.balanceOf(address(deaf)), 0, "paid as the real ERC-20, straight out of the pool");
        assertEq(hook.escrowedOf(address(deaf), cid), 0, "nothing was booked");
        assertEq(pm.balanceOf(address(deaf), cid), 0, "and no claim was minted");
    }

    // =====================================================================
    //   3e. THE ORDERING THAT NO PAYOUT-TIME QUESTION CAN SURVIVE
    // =====================================================================

    /// STRANDED (c), and it is the one that kills the whole idea of asking. Moving the question
    /// to payout time made the answer authoritative about the PRESENT, and the present is still
    /// too early. The two populations line up the wrong way round:
    ///
    ///   a pool's OPENING trades are precisely the ones with no quote to pay in kind, and
    ///   a counterfactual treasury is BY DEFINITION not deployed yet.
    ///
    /// So launch -> trade -> deploy, which is the DEFAULT ordering and not a corner, hit the
    /// "no code, therefore an EOA, therefore can redeem anything" branch at the exact moment it
    /// was wrong. The cut was minted as an ERC-6909 claim onto an address that became a
    /// v4-illiterate contract minutes later, with `escrowedOf` at zero and `redeemEscrow`
    /// reverting NothingEscrowed. Unbounded, because it is every trade until the code lands.
    ///
    /// The fix is not a better question. It is not asking: a claim that is never handed out
    /// cannot be handed to the wrong holder.
    function test_a_treasury_that_lands_after_the_first_trade_is_escrowed_not_stranded() public {
        Create2Factory f = new Create2Factory();
        bytes memory initCode = type(DeafRecipient).creationCode;
        bytes32 salt = keccak256("late.treasury.eth");
        address treasuryToBe = f.predict(salt, keccak256(initCode));

        MockERC20 q = _deployQuoteOrdered(false);
        TaxHook.Policy memory p = _basePolicy();
        p.treasury = treasuryToBe;
        (PoolKey memory k,) = _seedSingleSided(q, p);

        // THE ORDERING, and the whole of the finding: the pool is open for business and there
        // is still nothing at the address when the first buy taxes it. Exact-OUTPUT off a pool
        // holding no quote, which is the shape that cannot be paid in kind.
        assertEq(treasuryToBe.code.length, 0, "still empty when the money moves");
        _swapOn(k, true, int256(1_000 ether));

        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(treasuryToBe, cid);
        assertGt(owed, 0, "the cut is booked under its name");
        assertEq(pm.balanceOf(treasuryToBe, cid), 0, "not one wei minted onto an address nothing lives at");

        // ...and only NOW does the code arrive, in the shape that can do least with a claim.
        assertEq(f.deploy(salt, initCode), treasuryToBe, "deployed exactly where it was promised");
        assertGt(treasuryToBe.code.length, 0, "and it is a v4-illiterate contract from here on");

        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), treasuryToBe), owed, "paid at face value");
        assertEq(q.balanceOf(treasuryToBe), owed, "as an asset a plain contract can actually hold");
        assertEq(hook.escrowedOf(treasuryToBe, cid), 0, "and the debt is settled");
    }

    /// The same ordering on the pool where the old branch had no remedy at all. On an ERC-20
    /// pool a claim minted to the wrong holder is at least the right ASSET sitting in the wrong
    /// wrapper; here it was an id-0 claim, redeemable only by a contract that can drive a v4
    /// unlock AND take a raw ETH send, on a recipient that can do neither.
    function test_a_native_cut_taken_before_the_treasury_exists_is_still_paid() public {
        bytes memory initCode = type(DeafRecipient).creationCode;
        bytes32 salt = keccak256("native.after.the.trade");
        (PoolKey memory k, Create2Factory f, address treasuryToBe) =
            _nativePoolAwaitingItsTreasury(salt, initCode, 500, 10);

        _swapNativeOn(k, int256(100 ether), 500 ether);
        assertEq(treasuryToBe.code.length, 0, "the address was still empty when it was taxed");

        uint256 owed = hook.escrowedOf(treasuryToBe, 0);
        assertGt(owed, 0, "the ETH cut is booked, not handed over");
        assertEq(pm.balanceOf(treasuryToBe, 0), 0, "no id-0 claim onto an address with nothing at it");

        assertEq(f.deploy(salt, initCode), treasuryToBe, "the contract lands after the trade");

        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), treasuryToBe), owed, "paid at face value");
        assertEq(weth.balanceOf(treasuryToBe), owed, "in the only form this recipient can hold");
        assertEq(hook.escrowedOf(treasuryToBe, 0), 0, "and the debt is settled");
    }

    // =====================================================================
    //   3f. A NATIVE ESCROW HAS A TERMINAL STATE, NOT AN INFINITE RETRY
    // =====================================================================

    /// RESIDUAL. Booking native ETH for a contract with no `receive()` used to be defended as a
    /// retry: the send bounces, the call reverts, the ledger entry survives, try again later.
    /// True, and useless. Against WHAT was it to be retried? Nothing about the recipient, the
    /// pool or the chain could ever change in a way that made the send land, so the success
    /// condition of that retry was empty and the money was locked permanently under a word that
    /// implied otherwise. Three years pass here to make the point unarguable.
    ///
    /// A payout that cannot be refused is the only honest ending, so the ETH is wrapped: an
    /// ERC-20 balance is something every contract can hold, including one that would bounce the
    /// same value sent as ETH.
    function test_a_native_escrow_to_a_contract_that_refuses_eth_is_settled_not_retried_forever() public {
        bytes memory initCode = type(DeafRecipient).creationCode;
        bytes32 salt = keccak256("native.deaf.treasury");
        (PoolKey memory k, Create2Factory f, address treasuryToBe) =
            _nativePoolAwaitingItsTreasury(salt, initCode, 100, 1);
        assertEq(f.deploy(salt, initCode), treasuryToBe, "the treasury lands");

        _swapNativeOn(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(treasuryToBe, 0);
        assertGt(owed, 0, "the ETH cut is booked under its name");

        // The premise, proved rather than assumed: nobody at all can send this address ETH.
        vm.deal(address(this), 1 ether);
        (bool reachable,) = treasuryToBe.call{value: 1 wei}("");
        assertFalse(reachable, "the recipient genuinely refuses ETH");

        vm.warp(block.timestamp + 3 * 365 days);
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), treasuryToBe), owed, "it clears");
        assertEq(weth.balanceOf(treasuryToBe), owed, "as WETH, at face value, in one call");
        assertEq(treasuryToBe.balance, 0, "it was never going to hold ETH");
        assertEq(hook.escrowedOf(treasuryToBe, 0), 0, "and the debt is gone rather than deferred again");
        assertEq(address(hook).balance, 0, "the hook keeps no ETH of its own on the way through");
        // What it still holds is the platform's cut off the same trade and exactly that, so the
        // settlement consumed this recipient's claim rather than some pooled balance.
        assertEq(pm.balanceOf(address(hook), 0), hook.escrowedOf(platform, 0), "and no claim of its own");

        vm.expectRevert(TaxHook.NothingEscrowed.selector);
        hook.redeemEscrow(Currency.wrap(address(0)), treasuryToBe);
    }

    /// Wrapping is a LAST resort, and the difference is decided by attempting the payment rather
    /// than by inspecting the recipient - which is the same rule the escrow itself now follows.
    /// A contract with a payable fallback is owed ETH and gets ETH.
    function test_a_contract_that_takes_eth_is_paid_in_eth_and_never_wrapped() public {
        bytes memory initCode = type(PayableRecipient).creationCode;
        bytes32 salt = keccak256("native.payable.treasury");
        (PoolKey memory k, Create2Factory f, address treasuryToBe) =
            _nativePoolAwaitingItsTreasury(salt, initCode, 3000, 60);
        assertEq(f.deploy(salt, initCode), treasuryToBe, "the treasury lands");

        _swapNativeOn(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(treasuryToBe, 0);
        assertGt(owed, 0, "booked like every other cold-pool cut");

        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(0)), treasuryToBe);
        assertEq(treasuryToBe.balance, owed, "paid in the asset the pool actually charged");
        assertEq(weth.balanceOf(treasuryToBe), 0, "no wrapping where none was needed");
    }

    /// The wrap is the ONLY state in which a refused native payout ever moves, so a hook without
    /// one can still lock value exactly as before. It must not be constructible.
    function test_a_hook_without_a_wrapped_native_cannot_be_deployed() public {
        vm.expectRevert(TaxHook.NoWrappedNative.selector);
        new TaxHook(pm, launchpad, address(0));
    }

    /// Taking native ETH through this contract on the way to a recipient makes it payable, which
    /// on a contract that holds other people's fees is a door worth checking. Only the manager
    /// may push ETH in: anything else would sit here with no ledger entry naming an owner, which
    /// is a donation nothing could ever pay out.
    function test_the_hook_refuses_eth_from_anyone_but_the_manager() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(hook).call{value: 1 ether}("");
        assertFalse(ok, "a stray send is refused");
        assertEq(address(hook).balance, 0, "and nothing accumulates");
    }

    /// ── afterSwap's `onlyPoolManager`, which had NOTHING testing it ──
    /// Deleting the modifier's body left all 53 tests green. It LOOKS harmless, because both
    /// of afterSwap's money moves (`take` and `mint`) revert ManagerLocked outside an unlock,
    /// so a forged call cannot shift a wei. It is not harmless, because one path writes
    /// storage BEFORE it reaches either of them: when the cuts round to zero the function
    /// books `_advanceVolume` and returns having never touched the manager.
    ///
    /// On a forged call `delta` is the CALLER'S CALLDATA, so the two numbers it feeds are
    /// independent of each other and of any real trade. On an exact-OUTPUT buy the taxed
    /// `gross` is read off the INPUT (quote) side while `bought` is read off the token side,
    /// so a 1-wei quote leg rounds both cuts to zero while the token leg carries whatever the
    /// caller likes. The result is free, unlimited fabricated volume on the SALES axis - the
    /// axis that exists precisely so that waiting out the clock is not enough to reach the
    /// base rate. This asserts the gate, and then asserts the curve did not move, because the
    /// gate is the only thing between the two.
    function test_after_swap_is_pool_manager_only_and_a_forged_delta_cannot_fill_the_sales_axis() public {
        TaxHook.Policy memory p = _basePolicy();
        p.launchTaxVolume = uint128(20_000_000 ether); // volume, not time, is what releases this one

        PoolKey memory k2 = PoolKey({
            currency0: key.currency0,
            currency1: key.currency1,
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k2, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k2, p);

        // Clock fully elapsed and nothing traded, so the elevated rate is being held up by the
        // sales axis and by nothing else. That makes the axis the only variable in the test.
        vm.warp(block.timestamp + TAX_WINDOW * 10);
        assertEq(hook.currentTaxBps(k2.toId()), LAUNCH_TAX, "the sales axis alone is holding the tax at the top");

        address forger = address(0xBADBAD);
        bool tokenIsC0 = Currency.unwrap(k2.currency0) == address(token);
        // Exact OUTPUT (amountSpecified > 0) is what splits `gross` from `bought`: the taxed
        // side becomes the input, which the caller sets to 1 wei, while the token side claims
        // the entire sales window in one call.
        SwapParams memory sp =
            SwapParams({zeroForOne: !tokenIsC0, amountSpecified: int256(1), sqrtPriceLimitX96: 0});
        int128 tokenLeg = int128(int256(uint256(p.launchTaxVolume)));
        BalanceDelta forged = tokenIsC0 ? toBalanceDelta(tokenLeg, int128(1)) : toBalanceDelta(int128(1), tokenLeg);

        vm.prank(forger);
        vm.expectRevert(TaxHook.NotPoolManager.selector);
        hook.afterSwap(forger, k2, sp, forged, "");

        // beforeSwap sits behind the same modifier and is the cheap half of the same cap, so
        // it is the same door and gets the same question.
        vm.prank(forger);
        vm.expectRevert(TaxHook.NotPoolManager.selector);
        hook.beforeSwap(forger, k2, sp, "");

        assertEq(uint256(hook.policyOf(k2).boughtVolume), uint256(0), "not one token of fabricated volume was booked");
        assertEq(hook.currentTaxBps(k2.toId()), LAUNCH_TAX, "and the anti-snipe curve is exactly where it was");
    }

    // =====================================================================
    //                           4. CONFIG GUARDS
    // =====================================================================

    /// Only the Launchpad may write a policy, and only once - a creator must not be able
    /// to raise the tax after people have bought in.
    function test_policy_is_launchpad_only_and_write_once() public {
        TaxHook.Policy memory p;
        p.token = address(token);
        p.treasury = address(0xBAD);
        p.baseTaxBps = 9000;

        vm.expectRevert(TaxHook.NotLaunchpad.selector);
        hook.setPolicy(key, p);

        vm.prank(launchpad);
        vm.expectRevert(TaxHook.AlreadySet.selector);
        hook.setPolicy(key, p);
    }

    /// Defense in depth on a write-once, value-holding hook: the bps ceilings live HERE
    /// rather than being inherited from whatever V4Launcher happens to cap today.
    function test_policy_bps_ceilings_are_enforced_locally() public {
        // an unwritten pool id, so each attempt hits the ceilings rather than AlreadySet
        PoolKey memory k = PoolKey({
            currency0: key.currency0,
            currency1: key.currency1,
            fee: 100,
            tickSpacing: 1,
            hooks: IHooks(address(hook))
        });

        TaxHook.Policy memory p;
        p.token = address(token);
        p.treasury = treasury;
        p.platform = platform;
        p.totalSupply = SUPPLY;

        // Peak tax + platform fee must leave something for the swapper. Note the peak here is
        // the BASE rate, which a check written against launchTaxBps alone would sail past.
        p.baseTaxBps = 9900;
        p.launchTaxBps = 0;
        p.platformFeeBps = 100;
        vm.prank(launchpad);
        vm.expectRevert(TaxHook.BadPolicy.selector);
        hook.setPolicy(k, p);

        // …and with the launch tax as the peak.
        p.baseTaxBps = 200;
        p.launchTaxBps = 9950;
        p.platformFeeBps = 50;
        vm.prank(launchpad);
        vm.expectRevert(TaxHook.BadPolicy.selector);
        hook.setPolicy(k, p);

        // A launch tax UNDER the base is a dead field, not a discount: currentTaxBps returns
        // base and the "anti-snipe window" would silently do nothing.
        p.launchTaxBps = 100;
        p.platformFeeBps = 100;
        vm.prank(launchpad);
        vm.expectRevert(TaxHook.BadPolicy.selector);
        hook.setPolicy(k, p);

        // Zero is the legitimate "no launch tax at all" encoding and still writes.
        p.launchTaxBps = 0;
        vm.prank(launchpad);
        hook.setPolicy(k, p);
        assertEq(hook.policyOf(k).baseTaxBps, 200, "a plain base-tax policy is still accepted");
    }

    /// The unused hook entrypoints fail loudly rather than silently accepting a call that
    /// the address flags say should never arrive.
    function test_disabled_hooks_revert() public {
        vm.expectRevert(TaxHook.HookNotEnabled.selector);
        hook.beforeDonate(address(this), key, 0, 0, "");
    }

    // =====================================================================
    //                              HELPERS
    // =====================================================================

    function _basePolicy() internal view returns (TaxHook.Policy memory p) {
        p.token = address(token);
        p.treasury = treasury;
        p.platform = platform;
        p.baseTaxBps = BASE_TAX;
        p.launchTaxBps = LAUNCH_TAX;
        p.launchTaxDuration = TAX_WINDOW;
        p.platformFeeBps = PLATFORM_FEE;
        p.totalSupply = SUPPLY;
    }

    /// The contract treasury under test: a per-token RewardsVault splitting the creator tax
    /// creator / marketing / holders. `this` is the platform owner, `launchpad` the wirer -
    /// neither matters here, because redemption is deliberately permissionless.
    function _newVault(MockERC20 q) internal returns (RewardsVault) {
        return new RewardsVault(
            address(token), address(q), launchpad, address(this), creator, marketing, HOLDERS_BPS, MARKETING_BPS
        );
    }

    /// A second deep pool on the same pair, carrying a max-buy cap. The declared supply is
    /// small on purpose - see MAX_BUY_CAP.
    function _cappedPool() internal returns (PoolKey memory k) {
        TaxHook.Policy memory p = _basePolicy();
        p.maxBuyWindow = MAX_BUY_WINDOW;
        p.maxBuyBps = MAX_BUY_BPS;
        p.totalSupply = CAP_SUPPLY;

        k = PoolKey({
            currency0: key.currency0,
            currency1: key.currency1,
            fee: 500,
            tickSpacing: 10,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, p);
        lpRouter.modifyLiquidity(
            k,
            ModifyLiquidityParams({tickLower: -60000, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}),
            ""
        );
    }

    /// A deep two-sided pool on the standard pair carrying an arbitrary policy. Deep on
    /// purpose: it is the WARM case, where the PoolManager holds the asset a cut is owed in.
    function _deepPoolWith(TaxHook.Policy memory p, uint24 fee, int24 spacing)
        internal
        returns (PoolKey memory k)
    {
        k = PoolKey({
            currency0: key.currency0,
            currency1: key.currency1,
            fee: fee,
            tickSpacing: spacing,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, p);
        lpRouter.modifyLiquidity(
            k,
            ModifyLiquidityParams({tickLower: -60000, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}),
            ""
        );
    }

    /// Buy the token on a NATIVE-quoted pool. The router settles ETH out of its own balance
    /// (`manager.settle{value:}`), so the stake rides along as msg.value and whatever the swap
    /// does not consume is refunded to the trader.
    function _swapNativeOn(PoolKey memory k, int256 amountSpecified, uint256 stake) internal {
        vm.prank(trader);
        swapRouter.swap{value: stake}(
            k,
            SwapParams({
                zeroForOne: true, // native in, token out
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// A native-quoted pool whose treasury is a CREATE2 address with nothing at it yet. That is
    /// the ONLY way a contract can legally end up owed ETH by this hook, because setPolicy
    /// refuses a recipient it can already see code at - so it is the setup every native
    /// stranding case needs, and the fact that it writes the policy without complaint IS the
    /// original finding: the guard is a snapshot and this address has nothing for it to see.
    /// WHEN the contract lands is left to the caller, because that is the variable under test.
    function _nativePoolAwaitingItsTreasury(bytes32 salt, bytes memory initCode, uint24 fee, int24 spacing)
        internal
        returns (PoolKey memory k, Create2Factory f, address treasuryToBe)
    {
        f = new Create2Factory();
        treasuryToBe = f.predict(salt, keccak256(initCode));
        assertEq(treasuryToBe.code.length, 0, "nameable long before it exists");

        k = PoolKey({
            currency0: Currency.wrap(address(0)), // native always sorts first
            currency1: Currency.wrap(address(token)),
            fee: fee,
            tickSpacing: spacing,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));

        TaxHook.Policy memory p = _basePolicy();
        p.treasury = treasuryToBe;
        vm.prank(launchpad);
        hook.setPolicy(k, p);

        // Token is currency1, so a single-sided token position sits STRICTLY BELOW the start
        // price and the pool needs not one wei of ETH to be seeded.
        lpRouter.modifyLiquidity(
            k,
            ModifyLiquidityParams({tickLower: -60000, tickUpper: -60, liquidityDelta: 5_000_000 ether, salt: 0}),
            ""
        );
        assertEq(address(pm).balance, 0, "a fresh native launch holds no ETH either");
        vm.deal(trader, 1_000 ether);
    }

    /// Build a pool that looks exactly like a just-launched one - a brand-new quote the
    /// PoolManager holds none of, and a token-only position - then buy exact-OUTPUT off it.
    function _proveFreshPoolExactOutput(bool quoteBelowToken) internal {
        MockERC20 q = _deployQuoteOrdered(quoteBelowToken);
        (PoolKey memory k, PoolId id2) = _seedSingleSided(q, _basePolicy());

        assertEq(q.balanceOf(address(pm)), 0, "a fresh launch holds not one wei of quote");

        uint256 want = 1_000 ether;
        uint256 quote0 = q.balanceOf(trader);
        uint256 got0 = token.balanceOf(trader);

        _swapOn(k, true, int256(want)); // positive = exact OUTPUT

        assertEq(token.balanceOf(trader) - got0, want, "exact-output is honoured to the wei");

        uint256 claimId = Currency.wrap(address(q)).toId();
        uint256 creatorCut = hook.escrowedOf(treasury, claimId);
        uint256 platformCut = hook.escrowedOf(platform, claimId);
        assertGt(creatorCut, 0, "the swap really was taxed");

        // Same anchoring as the buy test: the gross is what the trader paid minus the cuts,
        // never back-derived from the rate being asserted.
        uint256 gross = (quote0 - q.balanceOf(trader)) - creatorCut - platformCut;
        uint16 rate = hook.currentTaxBps(id2);
        assertEq(rate, LAUNCH_TAX, "still inside the launch window");
        assertEq(creatorCut, (gross * rate) / 10000, "taxed at exactly the rate in force");
        assertEq(platformCut, (gross * PLATFORM_FEE) / 10000, "platform fee too");

        // The escrow is not a consolation prize: it pays 1:1 in the real ERC-20, and by now the
        // pool holds the quote this very swap settled. The recipient here is a plain wallet and
        // it is still not handed the claim, because the hook no longer sorts recipients into
        // kinds - see the ordering tests below for why every such sort is wrong.
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), treasury), creatorCut, "paid at face value");
        assertEq(q.balanceOf(treasury), creatorCut, "1:1 in real quote");
        assertEq(hook.escrowedOf(treasury, claimId), 0, "and the ledger is consumed doing so");
        assertEq(pm.balanceOf(treasury, claimId), 0, "no claim was ever pushed onto the recipient");
    }

    /// Grind fresh ERC-20s until one lands on the requested side of the token, so both
    /// currency orderings can be exercised deliberately rather than by luck.
    function _deployQuoteOrdered(bool below) internal returns (MockERC20 q) {
        for (uint256 i = 0; i < 300; ++i) {
            q = new MockERC20("Fresh", "FRSH", 18);
            if ((address(q) < address(token)) == below) return q;
        }
        revert("no quote address found for the requested ordering");
    }

    /// Mint one position holding token and no quote, the shape V4Launcher seeds: the range
    /// sits STRICTLY on the token's side of the start price, so the pool cannot ask for quote.
    function _seedSingleSided(MockERC20 q, TaxHook.Policy memory p)
        internal
        returns (PoolKey memory k, PoolId id2)
    {
        (Currency c0, Currency c1) = address(token) < address(q)
            ? (Currency.wrap(address(token)), Currency.wrap(address(q)))
            : (Currency.wrap(address(q)), Currency.wrap(address(token)));
        k = PoolKey({currency0: c0, currency1: c1, fee: 3000, tickSpacing: 60, hooks: IHooks(address(hook))});
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        id2 = k.toId();

        vm.prank(launchpad);
        hook.setPolicy(k, p);

        // 100% currency0 only while the price is BELOW the range; 100% currency1 only while
        // it is at or ABOVE. Start tick is 0, so step one spacing clear of it either way.
        bool tokenIsC0 = Currency.unwrap(c0) == address(token);
        (int24 lo, int24 hi) = tokenIsC0 ? (int24(60), int24(60000)) : (int24(-60000), int24(-60));
        lpRouter.modifyLiquidity(
            k, ModifyLiquidityParams({tickLower: lo, tickUpper: hi, liquidityDelta: 5_000_000 ether, salt: 0}), ""
        );

        q.mint(trader, 10_000_000 ether);
        vm.prank(trader);
        q.approve(address(swapRouter), type(uint256).max);
    }

    /// Sell `amountIn` tokens and return what each party ended up with. `gross` is measured
    /// from the three destinations, so it is independent of the rate under test.
    function _sellAndMeasure(uint256 amountIn)
        internal
        returns (uint256 creatorCut, uint256 platformCut, uint256 gross)
    {
        uint256 t0 = quote.balanceOf(treasury);
        uint256 f0 = quote.balanceOf(platform);
        uint256 b0 = quote.balanceOf(trader);
        _swap({buyToken: false, amountIn: amountIn});
        creatorCut = quote.balanceOf(treasury) - t0;
        platformCut = quote.balanceOf(platform) - f0;
        gross = (quote.balanceOf(trader) - b0) + creatorCut + platformCut;
    }

    /// v4 wraps a reverting hook twice: once naming the entrypoint, once as HookCallFailed.
    function _expectHookRevert(bytes4 entrypoint) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                entrypoint,
                abi.encodeWithSelector(TaxHook.MaxBuyExceeded.selector),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
    }

    function _swap(bool buyToken, uint256 amountIn) internal {
        _swapOn(key, buyToken, -int256(amountIn)); // negative = exact input
    }

    function _swapOn(PoolKey memory k, bool buyToken, int256 amountSpecified) internal {
        bool tokenIsC0 = Currency.unwrap(k.currency0) == address(token);
        // buying the token means the token is the OUTPUT
        bool zeroForOne = buyToken ? !tokenIsC0 : tokenIsC0;
        vm.prank(trader);
        swapRouter.swap(
            k,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }
}
