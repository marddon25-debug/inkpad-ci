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
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";

import {PositionManager} from "v4-periphery/src/PositionManager.sol";
import {IPositionDescriptor} from "v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "v4-periphery/src/interfaces/external/IWETH9.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";

import {TaxHook} from "../src/v4/TaxHook.sol";
import {HookMiner} from "../src/v4/HookMiner.sol";
import {V4Locker} from "../src/v4/V4Locker.sol";
import {V4Launcher, ILaunchTokenFactory} from "../src/v4/V4Launcher.sol";
import {LaunchTokenFactory} from "../src/LaunchTokenFactory.sol";
import {LaunchToken} from "../src/LaunchToken.sol";

/// Mintable 18-dp stand-in for WETH on the quote side.
contract QuoteToken is ERC20 {
    constructor() ERC20("Wrapped Ether", "WETH") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// The chain's wrapped native. TaxHook demands one at construction and never touches it on an
/// ERC-20-quoted launch, which is every launch in this file: it is the terminal form of a
/// NATIVE escrow the recipient will not accept, so it exists here only to be a real address.
contract WrappedNative is ERC20 {
    constructor() ERC20("Wrapped Ether", "WETH") {}
    function deposit() external payable { _mint(msg.sender, msg.value); }
}

/// A 6-dp quote. The decimal-adjusted start price is the part of the v3 formula that is
/// easiest to get wrong, so it gets its own asset rather than a mocked `decimals()`.
contract Usdc is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// The slice of Permit2 that PositionManager actually uses. The real Permit2 is
/// `pragma solidity 0.8.17` EXACTLY, and PositionManager is `0.8.26` EXACTLY - they can
/// never share a compilation unit, so the real one cannot be deployed from this test.
/// PositionManager takes its Permit2 as a constructor argument, so a stand-in at any
/// address works; production simply passes the canonical deployment.
contract MockPermit2 {
    mapping(address => mapping(address => mapping(address => uint160))) public allowed;

    function approve(address token, address spender, uint160 amount, uint48) external {
        allowed[msg.sender][token][spender] = amount;
    }

    function transferFrom(address from, address to, uint160 amount, address token) external {
        uint160 a = allowed[from][token][msg.sender];
        require(a >= amount, "permit2: insufficient allowance");
        if (a != type(uint160).max) allowed[from][token][msg.sender] = a - amount;
        require(IERC20(token).transferFrom(from, to, amount), "permit2: transfer failed");
    }
}

/// End-to-end proof of the v4 launch path against a REAL PoolManager and a REAL
/// PositionManager: one transaction produces a live pool, a tax the POOL enforces on every
/// route, a token that is still a plain ERC-20, and an LP nobody can pull.
contract V4LaunchTest is Test {
    using StateLibrary for IPoolManager;

    PoolManager pm;
    PositionManager posm;
    PoolSwapTest swapRouter;
    MockPermit2 permit2;
    QuoteToken quote;
    Usdc usdc;

    LaunchTokenFactory factory;
    V4Launcher launcher;
    TaxHook hook;
    V4Locker locker;

    /// Cached at launch. `vm.expectRevert` binds to the next EXTERNAL call, so a helper
    /// that fetched the key from the launcher first would swallow the expectation.
    mapping(address => PoolKey) internal keyOf;

    address platformOwner = address(0xA11CE);
    address platform = address(0xF33);
    address creator = address(0xC0FFEE);
    address treasury = address(0x7EA);
    address trader = address(0xBEEF);
    address bob = address(0xB0B);

    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint16 constant BASE_TAX = 200; // 2% - the MEME category cap
    uint16 constant LAUNCH_TAX = 2500; // 25%, decaying to base
    uint32 constant TAX_WINDOW = 1 hours;
    uint16 constant PLATFORM_FEE = 100; // 1% per trade
    /// TaxHook's SALES axis, derived by V4Launcher exactly as LaunchToken derives its own.
    uint256 constant SALES_AXIS = (SUPPLY * 200) / 10000; // 2% of supply

    function setUp() public {
        pm = new PoolManager(address(this));
        permit2 = new MockPermit2();
        posm = new PositionManager(
            IPoolManager(address(pm)),
            IAllowanceTransfer(address(permit2)),
            300_000,
            IPositionDescriptor(address(0)),
            IWETH9(address(0))
        );
        swapRouter = new PoolSwapTest(pm);
        quote = new QuoteToken();
        usdc = new Usdc();
        factory = new LaunchTokenFactory();

        // ── the deploy order the launcher documents ──
        // 1. the launcher first: its address is an input to the hook's CREATE2 preimage,
        //    so it has to exist (or at least be known) before the hook can be mined.
        launcher = new V4Launcher(
            IPoolManager(address(pm)), address(posm), ILaunchTokenFactory(address(factory)), platform, PLATFORM_FEE
        );
        // 2. mine a salt so the hook lands on an address whose low 14 bits ARE its
        //    permissions, then CREATE2 to it.
        WrappedNative wnative = new WrappedNative();
        bytes memory creation =
            abi.encodePacked(type(TaxHook).creationCode, abi.encode(pm, address(launcher), address(wnative)));
        (address predicted, bytes32 salt) = HookMiner.find(address(this), uint160(0xC4), creation);
        hook = new TaxHook{salt: salt}(IPoolManager(address(pm)), address(launcher), address(wnative));
        assertEq(address(hook), predicted, "mined address must match the deployment");
        // 3. the locker, which also hard-codes the launcher as its only caller.
        locker = new V4Locker(address(launcher), platformOwner);
        // 4. wire, which re-proves all of the above on-chain.
        launcher.wire(hook, locker);
        // 5. allow-list the pairing assets.
        launcher.setQuote(address(quote), true);
        launcher.setQuote(address(usdc), true);

        quote.mint(trader, 100_000_000 ether);
        usdc.mint(trader, 1_000_000e6);
        vm.startPrank(trader);
        quote.approve(address(swapRouter), type(uint256).max);
        usdc.approve(address(swapRouter), type(uint256).max);
        vm.stopPrank();
    }

    // =====================================================================
    //                      1. A LAUNCH CREATES A LIVE POOL
    // =====================================================================

    function test_launch_creates_a_live_tradeable_pool() public {
        address token = _launch(_defaults("Ignite", "IGN"));

        PoolKey memory key = launcher.poolKeyOf(token);
        (uint160 sqrtPriceX96,,,) = IPoolManager(address(pm)).getSlot0(key.toId());
        assertGt(sqrtPriceX96, 0, "pool must be initialized");
        assertEq(address(key.hooks), address(hook), "the TaxHook must be attached");

        // The pool holds the ENTIRE supply and NOT ONE WEI of quote: this is a
        // single-sided launch, so no creator capital is at risk in the LP.
        assertApproxEqRel(IERC20(token).balanceOf(address(pm)), SUPPLY, 0.000001e18, "pool holds the supply");
        assertEq(quote.balanceOf(address(pm)), 0, "no quote was deposited");
        assertEq(IERC20(token).balanceOf(address(launcher)), 0, "launcher keeps nothing");

        // …and it trades. A buy actually delivers tokens.
        uint256 before = IERC20(token).balanceOf(trader);
        _buyExactIn(token, 1 ether);
        assertGt(IERC20(token).balanceOf(trader) - before, 0, "a buy must deliver tokens");
    }

    /// The same path has to work with the currencies the other way round, because which of
    /// token/quote is currency0 decides whether the single-sided range sits above or below
    /// the start price. Getting it backwards mints a position of pure QUOTE - which the
    /// launcher has none of - so it would revert rather than silently misbehave.
    function test_launch_works_in_both_currency_orderings() public {
        address low = _launchOrdered("Below", "LOW", true);
        address high = _launchOrdered("Above", "HIGH", false);
        assertTrue(low < address(quote), "token is currency0 here");
        assertTrue(high > address(quote), "token is currency1 here");

        for (uint256 i; i < 2; ++i) {
            address token = i == 0 ? low : high;
            assertApproxEqRel(IERC20(token).balanceOf(address(pm)), SUPPLY, 0.000001e18, "supply is in the pool");
            uint256 before = IERC20(token).balanceOf(trader);
            _buyExactIn(token, 1 ether);
            assertGt(IERC20(token).balanceOf(trader) - before, 0, "tradeable in both orderings");
        }
        assertEq(quote.balanceOf(address(launcher)), 0, "launcher never touches quote");
    }

    // =====================================================================
    //          2. A BUY PAYS THE LAUNCH TAX - AND THE TOKEN IS PLAIN
    // =====================================================================

    function test_buy_pays_elevated_launch_tax_to_treasury_and_platform() public {
        address token = _launch(_defaults("Ignite", "IGN"));

        uint256 t0 = IERC20(token).balanceOf(treasury);
        uint256 p0 = IERC20(token).balanceOf(platform);
        uint256 b0 = IERC20(token).balanceOf(trader);
        _buyExactIn(token, 1 ether);

        uint256 creatorCut = IERC20(token).balanceOf(treasury) - t0;
        uint256 platformCut = IERC20(token).balanceOf(platform) - p0;
        uint256 received = IERC20(token).balanceOf(trader) - b0;
        assertGt(creatorCut, 0, "the creator's treasury must receive the launch tax");
        assertGt(platformCut, 0, "the platform must receive its fee");

        // Every token the pool released went to exactly one of three places, so this is the
        // real gross. Back-deriving it from `creatorCut * 10000 / LAUNCH_TAX` would be
        // circular - a launcher that wired 50% into the policy would pass identically.
        uint256 gross = received + creatorCut + platformCut;
        assertEq(hook.currentTaxBps(launcher.poolKeyOf(token).toId()), LAUNCH_TAX, "still at the launch rate");
        assertEq(creatorCut, (gross * LAUNCH_TAX) / 10000, "the launcher wired exactly the 25% launch tax");
        assertEq(platformCut, (gross * PLATFORM_FEE) / 10000, "and exactly the 1% platform fee");
        assertEq(received, gross - creatorCut - platformCut, "the trader eats the difference");
    }

    /// THE POINT OF THE WHOLE v4 PATH. The tax above was taken by the POOL. The TOKEN is a
    /// plain ERC-20 - not fee-on-transfer - so aggregators, bridges and every other v4
    /// route handle it normally. `pair` is never set, and the only address that could set
    /// it is the LaunchTokenFactory, which has no such function.
    function test_token_itself_takes_no_transfer_tax() public {
        address token = _launch(_defaults("Ignite", "IGN"));
        assertEq(LaunchToken(token).pair(), address(0), "setPair must never be called on a v4 launch");
        assertEq(LaunchToken(token).launchpad(), address(factory), "only the factory could ever call setPair");

        _buyExactIn(token, 1 ether);
        uint256 bal = IERC20(token).balanceOf(trader);
        assertGt(bal, 0);

        // A plain wallet-to-wallet transfer must deliver 100% of the amount.
        uint256 amount = bal / 2;
        vm.prank(trader);
        IERC20(token).transfer(bob, amount);
        assertEq(IERC20(token).balanceOf(bob), amount, "an untaxed, ordinary ERC-20 transfer");
        assertEq(IERC20(token).balanceOf(trader), bal - amount, "sender loses exactly what it sent");

        // …and the treasury gained nothing from that transfer, only from the swap.
        uint256 t0 = IERC20(token).balanceOf(treasury);
        vm.prank(bob);
        IERC20(token).transfer(trader, amount);
        assertEq(IERC20(token).balanceOf(treasury), t0, "transfers do not feed the treasury - swaps do");
    }

    // =====================================================================
    //                          3. A SELL IS TAXED TOO
    // =====================================================================

    /// The hole in the v3 design: there the sell tax lives in OUR router, so anyone selling
    /// through the Universal Router or an aggregator pays nothing. Here the pool takes it.
    function test_sell_is_taxed_by_the_pool() public {
        address token = _launch(_defaults("Ignite", "IGN"));
        _buyExactIn(token, 5 ether); // get tokens, and push price into the range

        vm.prank(trader);
        IERC20(token).approve(address(swapRouter), type(uint256).max);

        uint256 q0 = quote.balanceOf(treasury);
        uint256 qp0 = quote.balanceOf(platform);
        uint256 qb0 = quote.balanceOf(trader);
        uint256 sellAmount = IERC20(token).balanceOf(trader) / 2;
        _sellExactIn(token, sellAmount);

        uint256 creatorCut = quote.balanceOf(treasury) - q0;
        uint256 platformCut = quote.balanceOf(platform) - qp0;
        assertGt(creatorCut, 0, "sell tax lands in the QUOTE asset");
        assertGt(platformCut, 0, "the platform is paid on sells too");

        // `> 0` cannot tell 2% from 90%, and what is under test here is the LAUNCHER's
        // wiring: the sell must be charged the base rate the creator chose, even though we
        // are still inside the elevated launch window. Gross is measured from the three
        // destinations, never back-derived from the rate being asserted.
        uint256 gross = (quote.balanceOf(trader) - qb0) + creatorCut + platformCut;
        assertEq(hook.currentTaxBps(keyOf[token].toId()), LAUNCH_TAX, "still inside the launch window");
        assertEq(creatorCut, (gross * BASE_TAX) / 10000, "a sell pays exactly the base rate the launcher wired");
        assertLt(creatorCut, (gross * LAUNCH_TAX) / 10000, "...and nowhere near the launch rate");
        assertEq(platformCut, (gross * PLATFORM_FEE) / 10000, "platform fee is exact on sells too");
    }

    // =====================================================================
    //                        4. THE LP IS GENUINELY GONE
    // =====================================================================

    function test_locked_lp_is_held_by_the_locker_for_at_least_90_days() public {
        V4Launcher.LaunchParams memory p = _defaults("Locked", "LOCK");
        p.lpMode = V4Launcher.LpMode.LOCK;
        p.lockDuration = 30 days; // deliberately short - the locker must floor it
        address token = _launch(p);

        V4Launcher.LaunchView memory v = launcher.getLaunch(token);
        assertEq(IERC721(address(posm)).ownerOf(v.positionId), address(locker), "the locker holds the NFT");
        assertTrue(v.locked, "reported as locked");
        assertFalse(v.burned, "not burned");
        assertGe(v.unlockTime, block.timestamp + 90 days, "a 30-day request is floored to MIN_LOCK");

        (,,, address beneficiary,,) = locker.locks(token);
        assertEq(beneficiary, creator, "the creator is the beneficiary at unlock");

        // Custody is necessary but nowhere near sufficient. What a buyer is being sold is
        // that NOBODY gets this position out early and NOBODY can point it somewhere else,
        // so every party with a plausible claim on it gets tried.

        // The launcher handed the NFT over and kept no approval, so it cannot claw it back.
        vm.prank(address(launcher));
        vm.expectRevert();
        IERC721(address(posm)).transferFrom(address(locker), address(launcher), v.positionId);

        // The creator IS the beneficiary and still cannot pull it before the deadline.
        vm.prank(creator);
        vm.expectRevert(V4Locker.StillLocked.selector);
        locker.unlock(token);

        // Neither can the platform owner.
        vm.prank(platformOwner);
        vm.expectRevert(V4Locker.StillLocked.selector);
        locker.unlock(token);

        // …and a bystander has no standing at all.
        vm.prank(bob);
        vm.expectRevert(V4Locker.NotBeneficiary.selector);
        locker.unlock(token);

        // THE ONE THAT USED TO BE A HOLE. `setBeneficiary` was onlyOwner with no timelock and
        // no creator consent, so the platform could redirect this position to itself and
        // collect it the day the timer ran out. A lock that the lock's own operator can
        // reassign is a trust assumption dressed up as a guarantee.
        vm.prank(platformOwner);
        vm.expectRevert(V4Locker.NotBeneficiary.selector);
        locker.setBeneficiary(token, platformOwner);

        // So when the deadline finally passes, there is exactly one address it can go to.
        vm.warp(v.unlockTime);
        vm.prank(platformOwner);
        locker.unlock(token);
        assertEq(IERC721(address(posm)).ownerOf(v.positionId), creator, "it can only ever land with the creator");
    }

    /// The flip side of that fix: the beneficiary is not frozen, it is simply no longer the
    /// PLATFORM's to move. A creator can still hand their own future principal to a multisig
    /// or a fresh wallet, and after that only the new holder can move it or collect it.
    function test_only_the_beneficiary_can_reassign_the_beneficiary() public {
        V4Launcher.LaunchParams memory p = _defaults("Reassign", "RSN");
        p.lpMode = V4Launcher.LpMode.LOCK;
        address token = _launch(p);
        V4Launcher.LaunchView memory v = launcher.getLaunch(token);

        vm.prank(bob);
        vm.expectRevert(V4Locker.NotBeneficiary.selector);
        locker.setBeneficiary(token, bob);

        // Zero is unrecoverable now that no owner override exists behind it.
        vm.prank(creator);
        vm.expectRevert(V4Locker.ZeroBeneficiary.selector);
        locker.setBeneficiary(token, address(0));

        vm.prank(creator);
        locker.setBeneficiary(token, bob);
        (,,, address beneficiary,,) = locker.locks(token);
        assertEq(beneficiary, bob, "the creator moved its own claim");

        // The right travels with the claim: the old beneficiary cannot take it back.
        vm.prank(creator);
        vm.expectRevert(V4Locker.NotBeneficiary.selector);
        locker.setBeneficiary(token, creator);

        // And an expired lock does not need the platform's cooperation to be delivered.
        vm.warp(v.unlockTime);
        vm.prank(bob);
        locker.unlock(token);
        assertEq(IERC721(address(posm)).ownerOf(v.positionId), bob, "the beneficiary collects it itself");
    }

    /// `lock()` only WRITES. Unlike `burn()`, whose transferFrom would revert if the NFT were
    /// not here, nothing about recording a lock fails when the position never arrived - so
    /// the app would show buyers "LP locked" for a position sitting somewhere else entirely.
    /// Both guards are unreachable through V4Launcher, which is the point of testing them
    /// directly: they are the backstop for a future caller that sequences the transfer wrong.
    function test_lock_refuses_a_position_it_does_not_hold_or_a_zero_beneficiary() public {
        address token = _launch(_defaults("Guarded", "GRD"));
        V4Launcher.LaunchView memory v = launcher.getLaunch(token);

        // A locker whose launchpad is this test, so `onlyLaunchpad` is not what fails.
        V4Locker fresh = new V4Locker(address(this), platformOwner);
        uint64 until = uint64(block.timestamp) + 180 days;

        vm.expectRevert(V4Locker.ZeroBeneficiary.selector);
        fresh.lock(address(posm), v.positionId, token, address(0), until);

        // This position exists and is genuinely locked - just not here.
        assertEq(IERC721(address(posm)).ownerOf(v.positionId), address(locker), "held by the real locker");
        vm.expectRevert(V4Locker.NotHeld.selector);
        fresh.lock(address(posm), v.positionId, token, creator, until);

        (bool locked_,,) = fresh.isSecured(token);
        assertFalse(locked_, "and nothing was recorded, so isSecured cannot lie");
    }

    function test_burned_lp_sits_at_the_dead_address_forever() public {
        V4Launcher.LaunchParams memory p = _defaults("Burned", "BURN");
        p.lpMode = V4Launcher.LpMode.BURN;
        address token = _launch(p);

        V4Launcher.LaunchView memory v = launcher.getLaunch(token);
        assertEq(
            IERC721(address(posm)).ownerOf(v.positionId),
            0x000000000000000000000000000000000000dEaD,
            "the position NFT is at 0x...dEaD"
        );
        assertTrue(v.burned, "reported as burned");
        assertFalse(v.locked, "burned is not 'locked'");

        // Crucially, BURN did NOT withdraw the liquidity: v4's BURN_POSITION action is a
        // full exit, and using it here would have drained the pool it claims to protect.
        assertApproxEqRel(IERC20(token).balanceOf(address(pm)), SUPPLY, 0.000001e18, "liquidity is still in the pool");
        uint256 before = IERC20(token).balanceOf(trader);
        _buyExactIn(token, 1 ether);
        assertGt(IERC20(token).balanceOf(trader) - before, 0, "and it still trades");

        // Burn is final in both directions. Re-gating setBeneficiary to the beneficiary must
        // not have quietly handed 0x…dEaD's claim to whoever can spoof that call.
        vm.prank(platformOwner);
        vm.expectRevert(V4Locker.Burned.selector);
        locker.setBeneficiary(token, platformOwner);
        vm.prank(creator);
        vm.expectRevert(V4Locker.Burned.selector);
        locker.setBeneficiary(token, creator);
    }

    /// ITEM 24. The launcher used to exempt the TREASURY from tax as well as the locker,
    /// which reads as a harmless courtesy and is not one: v4 matches an exemption against the
    /// SETTLER that unlocked the PoolManager, never the trader. The treasury is a free
    /// LaunchParams field, so a creator could name a contract that is also a router and hand
    /// the whole world a tax-free, platform-fee-free route around their own launch tax. Here
    /// the treasury IS the router every trade in this file settles through, which is the
    /// worst case in one line.
    function test_a_router_shaped_treasury_is_not_a_tax_free_route() public {
        V4Launcher.LaunchParams memory p = _defaults("Sneaky", "SNK");
        p.treasury = address(swapRouter);
        address token = _launch(p);
        PoolId id = keyOf[token].toId();

        assertFalse(hook.exempt(id, address(swapRouter)), "a creator-named treasury must not be exempt");
        assertTrue(hook.exempt(id, address(locker)), "the locker still is - it can only collect LP fees");

        uint256 p0 = IERC20(token).balanceOf(platform);
        uint256 t0 = IERC20(token).balanceOf(address(swapRouter));
        _buyExactIn(token, 1 ether);
        assertGt(IERC20(token).balanceOf(platform) - p0, 0, "the platform fee is still charged");
        assertGt(IERC20(token).balanceOf(address(swapRouter)) - t0, 0, "and so is the creator tax");
    }

    // =====================================================================
    //                    5. THE ANTI-SNIPE MAX-BUY CAP BITES
    // =====================================================================

    function test_max_buy_cap_rejects_an_oversized_opening_buy() public {
        V4Launcher.LaunchParams memory p = _defaults("Capped", "CAP");
        p.maxBuyWindow = 1 hours;
        p.maxBuyBps = 100; // 1% of supply per buy
        address token = _launch(p);

        uint256 cap = (SUPPLY * 100) / 10000; // 1% of supply

        // One wei over the cap is rejected - by the POOL, so nothing is half-executed. An
        // exact-OUTPUT buy names the token amount up front, which is the one shape the cap
        // can size before any work happens, so this one dies in `beforeSwap`.
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                IHooks.beforeSwap.selector,
                abi.encodeWithSelector(TaxHook.MaxBuyExceeded.selector),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
        _buyExactOut(token, cap + 1);

        // The route a sniper actually uses is exact-INPUT, where the token amount does not
        // exist until the swap has run - so the binding check is in `afterSwap`, where the
        // revert unwinds the whole swap. 1 ether of quote at the ~1e-9 opening price is worth
        // far more than 1% of supply, so this is the same attack through the door that used
        // to be open.
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                IHooks.afterSwap.selector,
                abi.encodeWithSelector(TaxHook.MaxBuyExceeded.selector),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
        _buyExactIn(token, 1 ether);

        // At the cap, an exact-output buy goes through - on a pool that has still never
        // traded, so the hook's cut on the INPUT side comes out of a PoolManager holding zero
        // quote. Exact-output gives the trader exactly what it asked for; the tax rides on
        // what it PAYS, which is why this is an equality and not a lower bound.
        uint256 before = IERC20(token).balanceOf(trader);
        _buyExactOut(token, cap);
        assertEq(IERC20(token).balanceOf(trader) - before, cap, "a buy at the cap is allowed");

        // …and once the window closes, the cap stops applying, on both routes.
        vm.warp(block.timestamp + 2 hours);
        before = IERC20(token).balanceOf(trader);
        _buyExactOut(token, cap * 3);
        assertEq(IERC20(token).balanceOf(trader) - before, cap * 3, "the cap expires with its window");
        before = IERC20(token).balanceOf(trader);
        _buyExactIn(token, 1 ether);
        assertGt(IERC20(token).balanceOf(trader) - before, cap, "and exact-input is uncapped too");
    }

    // =====================================================================
    //                  6. THE TAX DECAYS TO BASE OVER THE WINDOW
    // =====================================================================

    /// The launch tax comes down on TWO axes and the HIGHER one wins, so time alone is not
    /// enough: real volume has to be absorbed as well. That is the anti-snipe design - a
    /// bot can neither wait out the clock on an untraded token nor flood volume to outrun
    /// it. This walks both axes to the base rate.
    function test_launch_tax_decays_to_base_over_the_window() public {
        address token = _launch(_defaults("Decay", "DEC"));
        PoolKey memory key = keyOf[token];
        PoolId id = key.toId();

        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "opens at the full launch tax");

        // Time alone does NOT release it: no volume has traded, so the SALES axis is
        // still pinned at the top and the HIGHER axis wins.
        vm.warp(block.timestamp + TAX_WINDOW + 1);
        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "the SALES axis holds it up");

        // Absorb the whole 2%-of-supply sales window. Now BOTH axes are satisfied.
        _buyExactIn(token, 0.1 ether);
        assertGe(hook.policyOf(key).boughtVolume, SALES_AXIS, "the sales window is filled");
        assertEq(hook.currentTaxBps(id), BASE_TAX, "settles at the base creator tax");

        // And the pool now actually charges the base rate rather than 25%.
        uint256 t0 = IERC20(token).balanceOf(treasury);
        uint256 p0 = IERC20(token).balanceOf(platform);
        uint256 got0 = IERC20(token).balanceOf(trader);
        _buyExactIn(token, 0.1 ether);
        uint256 cut = IERC20(token).balanceOf(treasury) - t0;
        uint256 platformCut = IERC20(token).balanceOf(platform) - p0;
        uint256 gross = cut + platformCut + (IERC20(token).balanceOf(trader) - got0);
        assertApproxEqRel(cut, (gross * BASE_TAX) / 10000, 0.01e18, "the creator now takes the 2% base rate");
        assertApproxEqRel(platformCut, (gross * PLATFORM_FEE) / 10000, 0.01e18, "the platform still takes 1%");
    }

    /// The TIME axis on its own, isolated: with the sales window already absorbed, the tax
    /// steps down 5% at a time exactly as the v3 schedule does.
    function test_time_axis_steps_down_once_volume_is_absorbed() public {
        address token = _launch(_defaults("Steps", "STEP"));
        PoolKey memory key = keyOf[token];
        PoolId id = key.toId();

        _buyExactIn(token, 0.1 ether); // clear the SALES axis at t = 0
        assertGe(hook.policyOf(key).boughtVolume, SALES_AXIS, "sales axis released");
        assertEq(hook.currentTaxBps(id), LAUNCH_TAX, "but the clock has not moved yet");

        vm.warp(block.timestamp + TAX_WINDOW / 2);
        uint16 mid = hook.currentTaxBps(id);
        assertLt(mid, LAUNCH_TAX, "must have stepped down");
        assertGt(mid, BASE_TAX, "but not all the way yet");

        vm.warp(block.timestamp + TAX_WINDOW);
        assertEq(hook.currentTaxBps(id), BASE_TAX, "and lands on base");
    }

    // =====================================================================
    //                        WIRING / GUARD RAILS
    // =====================================================================

    function test_launch_reverts_until_wired_and_wiring_is_one_shot() public {
        V4Launcher fresh = new V4Launcher(
            IPoolManager(address(pm)), address(posm), ILaunchTokenFactory(address(factory)), platform, PLATFORM_FEE
        );
        fresh.setQuote(address(quote), true);
        vm.prank(creator);
        vm.expectRevert(V4Launcher.NotWired.selector);
        fresh.launch(_defaults("Nope", "NOPE"));

        // A hook that trusts a DIFFERENT launchpad must be rejected, not silently accepted:
        // its `setPolicy` would revert on every launch.
        vm.expectRevert(V4Launcher.HookNotOurs.selector);
        fresh.wire(hook, locker);

        // And wiring is admin-only and happens exactly once.
        vm.prank(creator);
        vm.expectRevert(V4Launcher.NotAdmin.selector);
        launcher.wire(hook, locker);
        vm.expectRevert(V4Launcher.AlreadyWired.selector);
        launcher.wire(hook, locker);
    }

    function test_quote_must_be_allow_listed_and_config_is_validated() public {
        V4Launcher.LaunchParams memory p = _defaults("Bad", "BAD");
        p.quote = address(0xDEAD1);
        vm.prank(creator);
        vm.expectRevert(V4Launcher.BadQuote.selector);
        launcher.launch(p);

        p = _defaults("Bad", "BAD");
        p.taxBps = 300; // above the 2% MEME cap
        vm.prank(creator);
        vm.expectRevert(V4Launcher.TaxCap.selector);
        launcher.launch(p);

        p = _defaults("Bad", "BAD");
        p.launchTaxDuration = 0; // an elevated tax with no decay window is a no-op
        vm.prank(creator);
        vm.expectRevert(V4Launcher.LaunchTaxPairing.selector);
        launcher.launch(p);
    }

    /// STRANDED (a), at the door a creator actually walks through. `quote = address(0)` is a
    /// documented, allow-listable option, and it turns every cut into native ETH. A CONTRACT
    /// treasury cannot be paid that reliably: on a pool this fresh the cut is owed in the
    /// unsettled INPUT, so it is minted as ERC-6909 claim id 0, and a contract redeems a claim
    /// only if it was built to - our own RewardsVault reads the ids of its token and quote and
    /// never id 0, and cannot even be CONSTRUCTED for a native quote in the first place. The
    /// hook's escrow is no help either: its last step is a raw ETH send, which lands only
    /// against a payable receive/fallback that nothing view-callable can reveal.
    ///
    /// So the combination is refused, by name, before the token is even deployed - and the
    /// creator's remedy is one field: pair against WETH, which is what the v3 path does.
    function test_a_native_eth_quote_refuses_a_contract_treasury() public {
        launcher.setQuote(address(0), true);

        V4Launcher.LaunchParams memory p = _defaults("Native", "NAT");
        p.quote = address(0);
        p.treasury = address(swapRouter); // any contract at all; see the vault note above
        vm.prank(creator);
        vm.expectRevert(V4Launcher.NativeQuoteNeedsEoa.selector);
        launcher.launch(p);

        // The default treasury is msg.sender, so a creator who names NO treasury must be
        // judged on what they actually get - and a contract creator is refused just the same.
        p.treasury = address(0);
        vm.prank(address(swapRouter));
        vm.expectRevert(V4Launcher.NativeQuoteNeedsEoa.selector);
        launcher.launch(p);

        // And this is a ban on the COMBINATION, not on native ETH: with a plain wallet on the
        // receiving end the same launch goes through and seeds a live, correctly ordered pool.
        p.treasury = treasury;
        address token = _launch(p);
        PoolKey memory key = launcher.poolKeyOf(token);
        assertEq(Currency.unwrap(key.currency0), address(0), "native sorts first, token is currency1");
        assertEq(Currency.unwrap(key.currency1), token);
        (uint160 sqrtP,,,) = IPoolManager(address(pm)).getSlot0(key.toId());
        assertGt(sqrtP, 0, "the pool is initialized");
        assertApproxEqRel(IERC20(token).balanceOf(address(pm)), SUPPLY, 0.000001e18, "and holds the whole supply");
        assertEq(address(pm).balance, 0, "single-sided: not one wei of ETH was deposited");
    }

    /// The start price mirrors the v3 path's INTENT: ~1e-9 quote per token in HUMAN terms,
    /// which is what Launchpad._createInitPool encodes via `refToken = 10 ** (27 - qDec)`.
    /// Checked in price space, not tick space, and in both currency orderings - the
    /// ordering inverts the raw ratio, so a formula that only worked one way round would
    /// open a launch at 1e+9 instead of 1e-9 and nobody would notice until it traded.
    function test_start_price_matches_the_v3_reference() public {
        address[2] memory tokens = [_launchOrdered("Lo", "LO", true), _launchOrdered("Hi", "HI", false)];
        for (uint256 i; i < 2; ++i) {
            assertApproxEqRel(_humanPriceE18(tokens[i], 18), 1e9, 0.001e18, "opens at ~1e-9 quote per token");
        }
    }

    /// A 6-decimal quote is where a decimal-blind price encoding blows up: the reference
    /// reserves become 1 : 1e21, which pushes `reserve1 * 2^192` past uint256 and down the
    /// fallback branch of the sqrt encoding. A USDC pair must still open at the SAME human
    /// price a WETH pair does - 1e-9 - not 1e-9 scaled by 1e12.
    function test_six_decimal_quote_opens_at_the_same_human_price() public {
        address lo = _launchOrdered("UsdcLo", "ULO", address(usdc), true);
        address hi = _launchOrdered("UsdcHi", "UHI", address(usdc), false);

        assertApproxEqRel(_humanPriceE18(lo, 6), 1e9, 0.001e18, "6-dp quote, token is currency0");
        assertApproxEqRel(_humanPriceE18(hi, 6), 1e9, 0.001e18, "6-dp quote, token is currency1");

        // …and both actually trade.
        for (uint256 i; i < 2; ++i) {
            address token = i == 0 ? lo : hi;
            uint256 before = IERC20(token).balanceOf(trader);
            _buyExactIn(token, 1e6); // 1 USDC
            assertGt(IERC20(token).balanceOf(trader) - before, 0, "tradeable against a 6-dp quote");
        }
    }

    /// quote-per-token, scaled by 1e18, from the pool's raw sqrt price. Done with FullMath
    /// throughout because `sqrtP * sqrtP` overflows uint256 at the 6-dp end of the range.
    function _humanPriceE18(address token, uint8 quoteDecimals) internal view returns (uint256) {
        PoolKey memory key = keyOf[token];
        (uint160 sqrtP,,,) = IPoolManager(address(pm)).getSlot0(key.toId());
        uint256 scale = 1e18 * (10 ** (18 - uint256(quoteDecimals))); // token is always 18-dp
        uint256 q96 = 1 << 96;
        return Currency.unwrap(key.currency0) == token
            ? FullMath.mulDiv(FullMath.mulDiv(sqrtP, sqrtP, q96), scale, q96)
            : FullMath.mulDiv(FullMath.mulDiv(q96, q96, sqrtP), scale, sqrtP);
    }

    function test_view_exposes_what_the_app_needs() public {
        address token = _launch(_defaults("Viewed", "VIEW"));
        V4Launcher.LaunchView memory v = launcher.getLaunch(token);
        assertEq(v.token, token);
        assertEq(v.quote, address(quote));
        assertEq(v.creator, creator);
        assertEq(v.hook, address(hook));
        assertEq(v.positionManager, address(posm));
        assertEq(v.poolId, PoolId.unwrap(launcher.poolKeyOf(token).toId()));
        assertGt(v.positionId, 0);
        assertTrue(v.locked);
        assertEq(launcher.launchCount(), 1);
        assertEq(launcher.allTokens(0), token);

        vm.expectRevert(V4Launcher.UnknownLaunch.selector);
        launcher.getLaunch(address(0xBAD));
    }

    // =====================================================================
    //                              HELPERS
    // =====================================================================

    function _defaults(string memory name_, string memory symbol_)
        internal
        view
        returns (V4Launcher.LaunchParams memory p)
    {
        p = V4Launcher.LaunchParams({
            name: name_,
            symbol: symbol_,
            metadataURI: "ipfs://meta",
            quote: address(quote),
            category: V4Launcher.Category.MEME,
            lpMode: V4Launcher.LpMode.LOCK,
            taxBps: BASE_TAX,
            launchTaxBps: LAUNCH_TAX,
            launchTaxDuration: TAX_WINDOW,
            lockDuration: 180 days,
            maxBuyWindow: 0,
            maxBuyBps: 0,
            treasury: treasury,
            salt: bytes32(uint256(1))
        });
    }

    function _launch(V4Launcher.LaunchParams memory p) internal returns (address token) {
        vm.prank(creator);
        token = launcher.launch(p);
        keyOf[token] = launcher.poolKeyOf(token);
    }

    /// Grind the token's CREATE2 salt until it lands on the side of `quote` we want, so
    /// both currency orderings can be exercised deliberately rather than by luck.
    function _launchOrdered(string memory name_, string memory symbol_, bool tokenBelowQuote)
        internal
        returns (address token)
    {
        return _launchOrdered(name_, symbol_, address(quote), tokenBelowQuote);
    }

    function _launchOrdered(string memory name_, string memory symbol_, address quoteAsset, bool tokenBelowQuote)
        internal
        returns (address token)
    {
        V4Launcher.LaunchParams memory p = _defaults(name_, symbol_);
        p.quote = quoteAsset;
        for (uint256 i = 1; i < 2000; ++i) {
            address predictedToken = factory.predict(
                address(launcher),
                bytes32(i),
                p.name,
                p.symbol,
                p.metadataURI,
                SUPPLY,
                creator,
                p.taxBps,
                p.launchTaxBps,
                p.launchTaxDuration,
                p.treasury
            );
            if ((predictedToken < quoteAsset) == tokenBelowQuote) {
                p.salt = bytes32(i);
                token = _launch(p);
                assertEq(token, predictedToken, "predict() must match create()");
                return token;
            }
        }
        revert("no salt found for the requested ordering");
    }

    function _buyExactIn(address token, uint256 quoteIn) internal {
        _swap(token, true, -int256(quoteIn));
    }

    function _buyExactOut(address token, uint256 tokensOut) internal {
        _swap(token, true, int256(tokensOut));
    }

    function _sellExactIn(address token, uint256 tokensIn) internal {
        _swap(token, false, -int256(tokensIn));
    }

    function _swap(address token, bool buyToken, int256 amountSpecified) internal {
        PoolKey memory key = keyOf[token];
        bool tokenIsC0 = Currency.unwrap(key.currency0) == token;
        // buying the token means the token is the OUTPUT side
        bool zeroForOne = buyToken ? !tokenIsC0 : tokenIsC0;
        vm.prank(trader);
        swapRouter.swap(
            key,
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
