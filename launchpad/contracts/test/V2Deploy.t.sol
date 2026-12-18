// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {DeployV2} from "../script/DeployV2.s.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockV2Factory, MockV2Router} from "./V2UniswapMocks.t.sol";

/// @dev The deploy script's `deploy()` is a plain function precisely so it can be proven
/// here, against a local factory, instead of only ever being exercised by pointing it at a
/// live chain. Nothing in this file broadcasts anything.
contract V2DeployTest is Test {
    DeployV2 script;
    MockV2Factory v2factory;
    MockV2Router v2router;
    MockERC20 weth;
    MockERC20 usdc;

    address platform = address(0xFEE);
    address owner = address(0x0FF1CE);

    function setUp() public {
        script = new DeployV2();
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        usdc = new MockERC20("USD Coin", "USDC", 6, 0);
    }

    function _cfg() internal view returns (DeployV2.Cfg memory c) {
        c.v2Factory = address(v2factory);
        c.v2Router = address(v2router);
        c.feeRecipient = platform;
        c.platformFeeBps = 100;
        c.platformOwner = owner;
        c.quotes = new DeployV2.QuoteSetup[](2);
        c.quotes[0] = DeployV2.QuoteSetup(address(weth), 1 ether, 0);
        // Per-quote units, not one global constant: 250 USDC is 250e6, not 250e18.
        c.quotes[1] = DeployV2.QuoteSetup(address(usdc), 250e6, 5e6);
    }

    function test_deploy_wires_the_whole_venue() public {
        DeployV2.Deployment memory d = script.deploy(_cfg());

        V2Launcher l = V2Launcher(d.launcher);
        assertEq(address(l.factory()), address(v2factory), "injected factory");
        assertEq(l.feeRecipient(), platform, "fee recipient");
        assertEq(l.platformFeeBps(), 100, "platform fee");
        assertEq(address(l.locker()), d.locker, "locker reported");
        assertEq(l.admin(), address(script), "the deployer is admin until it is rotated");

        V2LpLocker lk = V2LpLocker(d.locker);
        assertEq(lk.launchpad(), d.launcher, "locker is bound to this launcher, immutably");
        assertEq(lk.owner(), owner, "locker owner is the platform owner, not the launcher");

        assertTrue(l.quoteAllowed(address(weth)), "weth allow-listed");
        assertEq(l.minLiquidityOf(address(weth)), 1 ether, "weth floor in weth units");
        assertTrue(l.quoteAllowed(address(usdc)), "usdc allow-listed");
        assertEq(l.minLiquidityOf(address(usdc)), 250e6, "usdc floor in usdc units");
        assertTrue(d.vaultFactory != address(0), "vault factory deployed");
        assertTrue(d.dividendRouter != address(0), "dividend route deployed");
        assertEq(address(V2DividendRouter(d.dividendRouter).launcher()), d.launcher, "dividend router launcher");
        assertEq(address(V2DividendRouter(d.dividendRouter).pricer()), address(v2router), "dividend router pricer");
    }

    function test_deploy_can_reuse_the_v3_vault_factory() public {
        DeployV2.Cfg memory c = _cfg();
        address existing = address(0xFA17FAC7);
        vm.etch(existing, hex"600160005260206000f3");
        c.vaultFactory = existing;
        DeployV2.Deployment memory d = script.deploy(c);
        assertEq(d.vaultFactory, existing, "reused rather than redeployed");
    }

    /// A pasted EOA or a wrong-contract typo is the realistic failure, and it must fail at
    /// deploy time rather than at the first launch.
    function test_deploy_rejects_a_factory_that_is_not_one() public {
        DeployV2.Cfg memory c = _cfg();
        c.v2Factory = address(0xBADF);
        vm.expectRevert(DeployV2.NoFactory.selector);
        script.deploy(c);

        // has code, but no v2 factory ABI
        c.v2Factory = address(weth);
        vm.expectRevert(DeployV2.NotAV2Factory.selector);
        script.deploy(c);
    }

    function test_deploy_rejects_a_quote_with_no_code() public {
        DeployV2.Cfg memory c = _cfg();
        c.quotes[0].quote = address(0xBEEF);
        vm.expectRevert(DeployV2.QuoteHasNoCode.selector);
        script.deploy(c);
    }

    function test_deploy_rejects_a_router_for_another_factory() public {
        DeployV2.Cfg memory c = _cfg();
        MockV2Factory foreignFactory = new MockV2Factory();
        c.v2Router = address(new MockV2Router(address(foreignFactory)));
        vm.expectRevert(DeployV2.RouterFactoryMismatch.selector);
        script.deploy(c);

        c = _cfg();
        c.v2Router = address(weth); // code, but no router factory() ABI
        vm.expectRevert(DeployV2.NotAV2Router.selector);
        script.deploy(c);
    }

    function test_deploy_can_skip_the_optional_dividend_route() public {
        DeployV2.Cfg memory c = _cfg();
        c.v2Router = address(0);
        DeployV2.Deployment memory d = script.deploy(c);
        assertEq(d.dividendRouter, address(0));
    }
}
