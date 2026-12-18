// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Client} from "../src/mirror/ccip/Client.sol";
import {IAny2EVMMessageReceiver} from "../src/mirror/ccip/IAny2EVMMessageReceiver.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {RateLimit} from "../src/mirror/RateLimit.sol";

function one(address a) pure returns (address[] memory r) {
    r = new address[](1);
    r[0] = a;
}

/// One per chain: a flat native fee, a queue of sent messages, and delivery as the real router would.
contract ChainRouter {
    uint256 public fee = 0.001 ether;
    struct Sent { uint64 dest; address sender; bytes receiver; bytes data; }
    Sent[] public sent;

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64 dest, Client.EVM2AnyMessage calldata m) external payable returns (bytes32) {
        require(msg.value == fee, "fee");
        sent.push(Sent(dest, msg.sender, m.receiver, m.data));
        return keccak256(abi.encode(sent.length, dest));
    }

    function count() external view returns (uint256) {
        return sent.length;
    }

    function last() external view returns (Sent memory) {
        return sent[sent.length - 1];
    }

    function deliver(address receiver, uint64 source, address sender, bytes memory data) external {
        IAny2EVMMessageReceiver(receiver).ccipReceive(
            Client.Any2EVMMessage(keccak256(data), source, abi.encode(sender), data, new Client.EVMTokenAmount[](0))
        );
    }
}

/// A Robinhood Stock Token stand-in: 18 dp and the issuer's uiMultiplier().
contract StockToken is ERC20 {
    uint256 public uiMultiplier = 1e18;

    constructor() ERC20("Apple", "AAPL") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setMultiplier(uint256 m) external {
        uiMultiplier = m;
    }
}

contract MirrorEvmTest is Test {
    uint64 constant RH = 6180753054346818345;
    uint64 constant BASE = 15971525489660198786;
    uint64 constant ARC = 6370580034781731079;

    ChainRouter rhRouter;
    ChainRouter baseRouter;
    ChainRouter arcRouter;
    MirrorVaultEvm vault;
    MirrorRelay relay;
    MirrorHubEvm hub;
    StockToken aapl;
    MirrorToken uniAapl;
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        rhRouter = new ChainRouter();
        baseRouter = new ChainRouter();
        arcRouter = new ChainRouter();
        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub = new MirrorHubEvm(address(arcRouter), BASE, owner, owner);
        aapl = new StockToken();
        vm.startPrank(owner);
        vault.wireRelay(address(relay));
        relay.wire(address(vault), address(hub));
        hub.wireRelay(address(relay));
        vault.listToken(address(aapl), 0.01e18);
        uniAapl = MirrorToken(hub.listStock("Uni Apple", "UniAAPL", 18, address(aapl)));
        hub.setMintLimit(address(uniAapl), 1_000e18, 1e18);
        vault.setReleaseLimit(address(aapl), 1_000e18, 1e18);
        vm.stopPrank();
        vm.deal(address(relay), 1 ether); // the operator's forward float on Base
        aapl.mint(alice, 100e18);
        vm.deal(alice, 1 ether);
        vm.deal(bob, 1 ether);
    }

    /// Vault -> relay -> hub, exactly as CCIP would carry it.
    function _carryToArc() internal {
        ChainRouter.Sent memory a = rhRouter.last();
        assertEq(a.dest, BASE);
        assertEq(abi.decode(a.receiver, (address)), address(relay));
        baseRouter.deliver(address(relay), RH, address(vault), a.data);
        ChainRouter.Sent memory b = baseRouter.last();
        assertEq(b.dest, ARC);
        assertEq(abi.decode(b.receiver, (address)), address(hub));
        assertEq(b.data, a.data, "relay forwards byte for byte");
        arcRouter.deliver(address(hub), BASE, address(relay), b.data);
    }

    /// Hub -> relay -> vault.
    function _carryToRobinhood() internal {
        ChainRouter.Sent memory a = arcRouter.last();
        assertEq(a.dest, BASE);
        baseRouter.deliver(address(relay), ARC, address(hub), a.data);
        ChainRouter.Sent memory b = baseRouter.last();
        assertEq(b.dest, RH);
        assertEq(abi.decode(b.receiver, (address)), address(vault));
        rhRouter.deliver(address(vault), BASE, address(relay), b.data);
    }

    function _deposit(uint256 amount) internal {
        vm.startPrank(alice);
        aapl.approve(address(vault), amount);
        vault.deposit{value: 0.002 ether}(address(aapl), amount, alice);
        vm.stopPrank();
    }

    function test_round_trip_robinhood_base_arc() public {
        _deposit(5e18);
        assertEq(aapl.balanceOf(address(vault)), 5e18);
        assertEq(alice.balance, 1 ether - 0.001 ether, "excess hop-1 fee refunded");
        _carryToArc();
        assertEq(uniAapl.balanceOf(alice), 5e18, "1:1 in raw units, 18 dp like the real token");
        assertEq(uniAapl.decimals(), 18);
        assertEq(address(relay).balance, 1 ether - 0.001 ether, "the relay paid hop 2");

        // Far more than Solana's u64 limit allows: EVM amounts are uint256 end to end.
        vm.prank(alice);
        uniAapl.transfer(bob, 2e18);
        vm.prank(bob);
        hub.redeem{value: 0.001 ether}(address(uniAapl), 2e18, bob);
        assertEq(uniAapl.totalSupply(), 3e18);
        _carryToRobinhood();
        assertEq(aapl.balanceOf(bob), 2e18);
        assertEq(aapl.balanceOf(address(vault)), 3e18, "reserve == supply");
    }

    function test_dividend_multiplier_follows_the_real_token() public {
        _deposit(10e18);
        _carryToArc();
        aapl.setMultiplier(1.00245e18); // a dividend reinvested by the issuer
        vm.prank(bob);
        vault.syncMultiplier{value: 0.001 ether}(address(aapl)); // anyone may push it
        _carryToArc();
        assertEq(uniAapl.uiMultiplier(), 1.00245e18, "identical to the real token");
        assertEq(uniAapl.uiBalanceOf(alice), 10.0245e18);
        // a stale reading delivered late is ignored
        vm.warp(block.timestamp + 5);
        vm.roll(block.number + 1);
        aapl.setMultiplier(1.003e18);
        vm.prank(bob);
        vault.syncMultiplier{value: 0.001 ether}(address(aapl));
        bytes memory newer = rhRouter.last().data;
        bytes memory older = abi.encode(uint8(3), bytes32(uint256(uint160(address(aapl)))), uint256(1e18), uint256(0), uint64(0), uint64(1));
        arcRouter.deliver(address(hub), BASE, address(relay), newer);
        arcRouter.deliver(address(hub), BASE, address(relay), older);
        assertEq(uniAapl.uiMultiplier(), 1.003e18);
    }

    function test_only_the_wired_path_can_mint_or_release() public {
        bytes memory mintMsg = abi.encode(uint8(1), bytes32(uint256(uint160(address(aapl)))), bob, uint256(1e18), uint64(9));
        // hub: only the relay, only from Base
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        arcRouter.deliver(address(hub), BASE, bob, mintMsg);
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        arcRouter.deliver(address(hub), RH, address(relay), mintMsg);
        vm.expectRevert(MirrorHubBase.OnlyRouter.selector);
        hub.ccipReceive(Client.Any2EVMMessage(bytes32(0), BASE, abi.encode(address(relay)), mintMsg, new Client.EVMTokenAmount[](0)));
        // relay: only the vault (from Robinhood) or the hub (from Arc)
        vm.expectRevert(MirrorRelay.BadSource.selector);
        baseRouter.deliver(address(relay), RH, bob, mintMsg);
        vm.expectRevert(MirrorRelay.BadSource.selector);
        baseRouter.deliver(address(relay), ARC, address(vault), mintMsg);
        // vault: only the relay, only from Base
        _deposit(5e18);
        bytes memory rel = abi.encode(uint8(2), bytes32(uint256(uint160(address(aapl)))), bob, uint256(5e18), uint64(0));
        vm.expectRevert(MirrorVaultEvm.BadSource.selector);
        rhRouter.deliver(address(vault), BASE, bob, rel);
        vm.expectRevert(MirrorVaultEvm.BadSource.selector);
        rhRouter.deliver(address(vault), ARC, address(relay), rel);
        assertEq(aapl.balanceOf(address(vault)), 5e18);
    }

    function test_wiring_is_one_shot_everywhere() public {
        vm.startPrank(owner);
        vm.expectRevert(MirrorVaultEvm.AlreadyWired.selector);
        vault.wireRelay(bob);
        vm.expectRevert(MirrorRelay.AlreadyWired.selector);
        relay.wire(bob, bob);
        vm.expectRevert(MirrorHubBase.AlreadyWired.selector);
        hub.wireRelay(bob);
        vm.stopPrank();
    }

    function test_vault_has_no_way_out_but_a_release() public {
        _deposit(5e18);
        // the owner's powers: list, enable, pause deposits, gas. None moves a token.
        vm.startPrank(owner);
        vault.setDepositsPaused(true);
        vault.setTokenEnabled(address(aapl), false);
        vault.setRelayGasLimit(1);
        vm.stopPrank();
        assertEq(aapl.balanceOf(address(vault)), 5e18);
        // a paused/disabled token still releases
        bytes memory rel = abi.encode(uint8(2), bytes32(uint256(uint160(address(aapl)))), bob, uint256(1e18), uint64(0));
        rhRouter.deliver(address(vault), BASE, address(relay), rel);
        assertEq(aapl.balanceOf(bob), 1e18);
    }

    function test_deposit_guards() public {
        vm.startPrank(alice);
        aapl.approve(address(vault), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(MirrorVaultEvm.BelowMinimum.selector, 0.01e18));
        vault.deposit{value: 0.001 ether}(address(aapl), 0.001e18, alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorVaultEvm.InsufficientFee.selector, 0.001 ether));
        vault.deposit{value: 0.0001 ether}(address(aapl), 1e18, alice);
        vm.expectRevert(MirrorVaultEvm.NotListed.selector);
        vault.deposit{value: 0.001 ether}(address(0xdead), 1e18, alice);
        vm.stopPrank();
        vm.prank(owner);
        vault.setDepositsPaused(true);
        vm.prank(alice);
        vm.expectRevert(MirrorVaultEvm.Paused.selector);
        vault.deposit{value: 0.001 ether}(address(aapl), 1e18, alice);
    }

    function test_relay_out_of_float_fails_and_retries_later() public {
        vm.prank(owner);
        relay.withdrawFloat(payable(owner), 1 ether);
        _deposit(5e18);
        bytes memory data = rhRouter.last().data;
        vm.expectRevert(abi.encodeWithSelector(MirrorRelay.FloatTooLow.selector, 0.001 ether, 0));
        baseRouter.deliver(address(relay), RH, address(vault), data);
        vm.deal(address(relay), 0.01 ether); // topped up: CCIP manual re-execution now succeeds
        baseRouter.deliver(address(relay), RH, address(vault), data);
        arcRouter.deliver(address(hub), BASE, address(relay), baseRouter.last().data);
        assertEq(uniAapl.balanceOf(alice), 5e18);
    }

    function test_desk_trades_mirrors_of_both_hubs() public {
        address usdcAddr = address(new StockToken()); // any 18-dp ERC-20 works as the USDC leg here
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        uint256 signerKey = 0xA11CE;
        MirrorOracle oracle = new MirrorOracle(owner, owner, owner);
        vm.startPrank(owner);
        oracle.configure(one(address(uniAapl)), 1 hours);
        oracle.deployFeed(address(uniAapl), "UniAAPL / USD");
        MirrorDesk desk = new MirrorDesk(usdcAddr, hubs, owner, vm.addr(signerKey), owner, 30, address(oracle));
        desk.setTokenLimit(one(address(uniAapl)), 10_000e6, 1e6);
        desk.setDeskLimit(10_000e6, 1e6);
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(uniAapl), 200e8, uint64(block.timestamp));
        oracle.confirmPrice(t[0], ps[0], ts[0]); // a feed's first price comes from the guardian
        vm.stopPrank();
        _deposit(5e18);
        _carryToArc();
        vm.prank(alice);
        uniAapl.transfer(address(desk), 5e18);
        vm.prank(bob);
        desk.attest();
        StockToken(usdcAddr).mint(bob, 1000e6);
        MirrorDesk.Quote memory q = MirrorDesk.Quote(bob, address(uniAapl), true, 1e18, 200e6, 30, block.timestamp + 60, 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, desk.quoteHash(q));
        vm.startPrank(bob);
        StockToken(usdcAddr).approve(address(desk), type(uint256).max);
        desk.fill(q, abi.encodePacked(r, s, v));
        vm.stopPrank();
        assertEq(uniAapl.balanceOf(bob), 1e18);
        // a hub the desk doesn't trade is refused
        vm.prank(owner);
        desk.setHub(address(hub), false);
        MirrorDesk.Quote memory q2 = MirrorDesk.Quote(bob, address(uniAapl), true, 1e18, 200e6, 30, block.timestamp + 60, 2);
        (v, r, s) = vm.sign(signerKey, desk.quoteHash(q2));
        vm.prank(bob);
        vm.expectRevert(MirrorDesk.NotListed.selector);
        desk.fill(q2, abi.encodePacked(r, s, v));
    }

    /// Regression (review 2026-10-27): dust redeems can't make the relay pay forwards.
    function test_min_redeem_protects_the_relay_float() public {
        _deposit(5e18);
        _carryToArc();
        vm.prank(owner);
        hub.setMinRedeem(address(uniAapl), 0.01e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.BelowMinimum.selector, 0.01e18));
        hub.redeem{value: 0.001 ether}(address(uniAapl), 1, alice);
        vm.prank(alice);
        hub.redeem{value: 0.001 ether}(address(uniAapl), 0.01e18, alice);
    }

    /// Regression (review 2026-10-27): re-sending an unchanged multiplier is refused; a change
    /// right after an earlier sync (same second) still lands, ordered by block number.
    function test_multiplier_sync_only_on_change_and_same_second_change_lands() public {
        _deposit(5e18);
        _carryToArc();
        aapl.setMultiplier(1.5e18);
        vm.prank(bob);
        vault.syncMultiplier{value: 0.001 ether}(address(aapl));
        bytes memory first = rhRouter.last().data;
        vm.prank(bob);
        vm.expectRevert(MirrorVaultEvm.Unchanged.selector);
        vault.syncMultiplier{value: 0.001 ether}(address(aapl));
        // a split in the same second, next block
        aapl.setMultiplier(3e18);
        vm.roll(block.number + 1);
        vm.prank(bob);
        vault.syncMultiplier{value: 0.001 ether}(address(aapl));
        bytes memory second = rhRouter.last().data;
        arcRouter.deliver(address(hub), BASE, address(relay), first);
        arcRouter.deliver(address(hub), BASE, address(relay), second);
        assertEq(uniAapl.uiMultiplier(), 3e18, "the later reading wins");
    }

    /// A forged RELEASE (a compromised lane) drains at most the release bucket; the rest waits.
    function test_vault_release_is_rate_limited() public {
        _deposit(50e18);
        vm.prank(owner);
        vault.tightenReleaseLimit(address(aapl), 10e18, 0);
        bytes memory forged = abi.encode(uint8(2), bytes32(uint256(uint160(address(aapl)))), bob, uint256(30e18), uint64(9));
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 10e18));
        rhRouter.deliver(address(vault), BASE, address(relay), forged);
        assertEq(aapl.balanceOf(bob), 0);
        assertEq(vault.releaseLimitAvailable(address(aapl)), 10e18);
    }

    /// The vault's guardian (review 2026-10-27): pauses releases and tightens at once, never loosens.
    function test_vault_guardian_pauses_releases_and_only_tightens() public {
        _deposit(50e18);
        address g = makeAddr("vaultGuardian");
        vm.prank(owner);
        vault.setGuardian(g);
        bytes memory rel = abi.encode(uint8(2), bytes32(uint256(uint160(address(aapl)))), bob, uint256(1e18), uint64(9));
        vm.prank(g);
        vault.setReleasesPaused(true);
        vm.expectRevert(MirrorVaultEvm.Paused.selector);
        rhRouter.deliver(address(vault), BASE, address(relay), rel); // fails, stays re-executable
        vm.prank(g);
        vault.setReleasesPaused(false);
        rhRouter.deliver(address(vault), BASE, address(relay), rel);
        assertEq(aapl.balanceOf(bob), 1e18);
        vm.prank(g);
        vm.expectRevert(RateLimit.NotTighter.selector);
        vault.tightenReleaseLimit(address(aapl), 2_000e18, 1e18);
        vm.prank(g);
        vault.tightenReleaseLimit(address(aapl), 0, 0);
        vm.prank(g);
        vm.expectRevert(MirrorVaultEvm.OnlyOwner.selector);
        vault.setReleaseLimit(address(aapl), 1e18, 1);
    }

    /// Batch listing (an owner wallet with no call batching lists a catalog in a few prompts):
    /// limits and minimums set, mirror addresses = the hub's CREATE nonces in order, owner only.
    function test_batch_listing_on_hub_and_vault_is_predictable_and_owner_only() public {
        StockToken b1 = new StockToken();
        StockToken b2 = new StockToken();
        MirrorHubEvm.Listing[] memory ls = new MirrorHubEvm.Listing[](2);
        ls[0] = MirrorHubEvm.Listing("Uni One", "UniONE", 18, address(b1), 100e18, 1e18, 0.01e18);
        ls[1] = MirrorHubEvm.Listing("Uni Two", "UniTWO", 18, address(b2), 200e18, 2e18, 0.02e18);
        uint64 n = vm.getNonce(address(hub));
        address p0 = vm.computeCreateAddress(address(hub), n);
        address p1 = vm.computeCreateAddress(address(hub), n + 1);
        vm.prank(alice);
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.listStocks(ls);
        vm.prank(owner);
        address[] memory t = hub.listStocks(ls);
        assertEq(t[0], p0, "predictable");
        assertEq(t[1], p1, "predictable");
        assertEq(hub.mintLimitAvailable(t[1]), 200e18);
        assertEq(hub.minRedeem(t[0]), 0.01e18);
        assertEq(MirrorToken(t[1]).symbol(), "UniTWO");

        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(b1), address(b2));
        uint256[] memory mins = new uint256[](2);
        uint128[] memory caps = new uint128[](2);
        uint96[] memory rates = new uint96[](2);
        (caps[0], caps[1], rates[0], rates[1]) = (50e18, 60e18, 1e18, 1e18);
        vm.prank(alice);
        vm.expectRevert(MirrorVaultEvm.OnlyOwner.selector);
        vault.listTokens(toks, mins, caps, rates);
        vm.prank(owner);
        vault.listTokens(toks, mins, caps, rates);
        assertEq(vault.releaseLimitAvailable(address(b2)), 60e18);
        (bool listed,,) = vault.tokenCfg(address(b1));
        assertTrue(listed);
    }
}
