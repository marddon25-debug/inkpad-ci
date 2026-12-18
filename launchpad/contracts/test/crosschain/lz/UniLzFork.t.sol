// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {SendParam, MessagingFee, OFTReceipt} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {UlnConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import {ExecutorConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import {SetConfigParam} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import {ILayerZeroEndpointV2, Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {UniLzFactory} from "../../../src/crosschain/lz/UniLzFactory.sol";
import {UniLzChains} from "../../../src/crosschain/lz/UniLzChains.sol";
import {UniLzOFT, UniLzAdapter} from "../../../src/crosschain/lz/UniLzTokens.sol";
import {UniLzRateLimit} from "../../../src/crosschain/lz/UniLzRateLimit.sol";
import {LzHarness, MockLaunchToken, MockTaxToken, MockFeeOnTopToken, IEndpointLite} from "./LzHarness.sol";

interface IOFTLite {
    function send(SendParam calldata p, MessagingFee calldata fee, address refund)
        external
        payable
        returns (bytes32, OFTReceipt memory);
    function quoteSend(SendParam calldata p, bool payInLz) external view returns (MessagingFee memory);
    function setPeer(uint32 eid, bytes32 peer) external;
    function setDelegate(address d) external;
    function owner() external view returns (address);
    function peers(uint32 eid) external view returns (bytes32);
}

/// Arc (home) + Base + BNB Chain forks on LayerZero's REAL EndpointV2 / SendUln302 / ReceiveUln302 / DVN / executor
/// contracts. Only the off-chain workers are simulated (LzHarness): the destination's real ReceiveUln302 must accept the
/// two DVNs this route pinned, or nothing lands.
///   forge test --match-path 'test/crosschain/lz/UniLzFork.t.sol' -vv
contract UniLzForkTest is LzHarness {
    uint256 arcF;
    uint256 baseF;
    uint256 bscF;
    UniLzChains.Chain arc;
    UniLzChains.Chain base;
    UniLzChains.Chain bsc;
    UniLzFactory f;

    address creator = makeAddr("creator");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address squatter = makeAddr("squatter");

    function setUp() public {
        // latest block by default (pruned public nodes refuse old state); pin with *_FORK_BLOCK on an archive RPC
        arcF = _fork(vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org")), "ARC_FORK_BLOCK");
        baseF = _fork(vm.envOr("BASE_FORK_RPC", string("https://mainnet.base.org")), "BASE_FORK_BLOCK");
        bscF = _fork(vm.envOr("BSC_FORK_RPC", string("https://bsc-dataseed.bnbchain.org")), "BSC_FORK_BLOCK");
        bsc = UniLzChains.at(0);
        arc = UniLzChains.at(4);
        base = UniLzChains.at(5);
        address[3] memory addrs;
        uint256[3] memory forks = [arcF, baseF, bscF];
        for (uint256 i; i < 3; ++i) {
            vm.selectFork(forks[i]);
            addrs[i] = address(deployFactory());
        }
        require(addrs[0] == addrs[1] && addrs[1] == addrs[2], "factory address differs");
        f = UniLzFactory(addrs[0]);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _fork(string memory rpc, string memory blockEnv) internal returns (uint256) {
        uint256 b = vm.envOr(blockEnv, uint256(0));
        return b == 0 ? vm.createFork(rpc) : vm.createFork(rpc, b);
    }

    function _chains3() internal pure returns (uint256[] memory c) {
        c = new uint256[](3);
        (c[0], c[1], c[2]) = (56, 5042, 8453);
    }

    function _spec(address token, string memory n, string memory s, uint256 supply, uint256 limit)
        internal
        view
        returns (UniLzFactory.Spec memory)
    {
        return UniLzFactory.Spec(5042, token, creator, n, s, supply, _chains3(), limit, 1 hours);
    }

    function _dvns(UniLzChains.Chain memory c) internal pure returns (address[] memory d) {
        d = new address[](2);
        (d[0], d[1]) = (c.dvnLzLabs, c.dvnTwinstake);
    }

    function _param(uint32 dst, address to, uint256 amt) internal pure returns (SendParam memory) {
        return SendParam(dst, bytes32(uint256(uint160(to))), amt, 0, "", "", "");
    }

    /// quote, then send with exactly the quoted fee; returns the packet
    function _send(address oapp, address from, uint32 dst, address to, uint256 amt) internal returns (bytes memory) {
        SendParam memory p = _param(dst, to, amt);
        MessagingFee memory fee = IOFTLite(oapp).quoteSend(p, false);
        assertGt(fee.nativeFee, 0, "fee quoted");
        vm.deal(from, from.balance + fee.nativeFee);
        vm.recordLogs();
        vm.prank(from);
        IOFTLite(oapp).send{value: fee.nativeFee}(p, fee, from);
        return lastPacket();
    }

    /// Adapter route: Arc token locked, OFTs on Base + BSC. Returns (token, adapter, oft).
    function _adapterRoute(uint256 limit) internal returns (MockLaunchToken t, address adapter, address oft, UniLzFactory.Spec memory sp) {
        vm.selectFork(arcF);
        t = new MockLaunchToken("Uni Test", "UTST", 1_000_000e18, alice);
        sp = _spec(address(t), "Uni Test", "UTST", 0, limit);
        vm.prank(creator);
        adapter = f.create(sp);
        vm.selectFork(baseF);
        vm.prank(bob); // anyone may create a remote side
        oft = f.create(sp);
        vm.selectFork(bscF);
        vm.prank(bob);
        assertEq(f.create(sp), oft, "same OFT address on every remote");
    }

    // ───────────────────────────── tests ─────────────────────────────

    function test_adapterRoundTrip_lockEqualsSupply() public {
        (MockLaunchToken t, address adapter, address oft,) = _adapterRoute(500_000e18);
        uint256 amt = 1234.567890123456789e18; // 18-decimal amount: 0.000000123456789 is dust under 6 shared decimals
        uint256 clean = 1234.567890e18;

        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        bytes memory p1 = _send(adapter, alice, base.eid, bob, amt);
        assertEq(t.balanceOf(adapter), clean, "locked = dust-free amount");
        assertEq(t.balanceOf(alice), 1_000_000e18 - clean, "dust stays with the sender");

        vm.selectFork(baseF);
        assertEq(IERC20(oft).balanceOf(bob), 0, "nothing before delivery");
        deliver(p1, base.receiveLib, base.endpoint, _dvns(base));
        assertEq(IERC20(oft).balanceOf(bob), clean, "minted on Base");

        // Base -> BSC (OFT to OFT), then BSC -> Arc (back into the lock)
        bytes memory p2 = _send(oft, bob, bsc.eid, bob, 1000e18);
        assertEq(IERC20(oft).totalSupply(), clean - 1000e18);
        vm.selectFork(bscF);
        deliver(p2, bsc.receiveLib, bsc.endpoint, _dvns(bsc));
        assertEq(IERC20(oft).balanceOf(bob), 1000e18);
        bytes memory p3 = _send(oft, bob, arc.eid, alice, 400e18);

        vm.selectFork(arcF);
        deliver(p3, arc.receiveLib, arc.endpoint, _dvns(arc));
        assertEq(t.balanceOf(alice), 1_000_000e18 - clean + 400e18, "unlocked on Arc");

        // the invariant: what is locked on Arc == what exists on Base + BSC
        uint256 locked = t.balanceOf(adapter);
        vm.selectFork(baseF);
        uint256 onBase = IERC20(oft).totalSupply();
        vm.selectFork(bscF);
        uint256 onBsc = IERC20(oft).totalSupply();
        assertEq(locked, onBase + onBsc, "lock == remote supply");
        assertEq(locked, clean - 400e18);
    }

    function test_nativeLaunch_supplyConstant() public {
        uint256 S = 1_000_000_000e18;
        UniLzFactory.Spec memory sp = UniLzFactory.Spec(5042, address(0), creator, "Native Uni", "NUNI", S, _chains3(), S / 10, 1 hours);
        vm.selectFork(arcF);
        vm.prank(creator);
        address home = f.create(sp);
        assertEq(IERC20(home).balanceOf(creator), S, "minted once at home");
        vm.selectFork(baseF);
        address remote = f.create(sp);
        assertEq(remote, home, "one address everywhere");
        assertEq(IERC20(remote).totalSupply(), 0, "remote starts empty");

        vm.selectFork(arcF);
        bytes memory p = _send(home, creator, base.eid, alice, 5_000e18);
        vm.selectFork(baseF);
        deliver(p, base.receiveLib, base.endpoint, _dvns(base));
        bytes memory back = _send(remote, alice, arc.eid, creator, 2_000e18);
        vm.selectFork(arcF);
        deliver(back, arc.receiveLib, arc.endpoint, _dvns(arc));
        uint256 a = IERC20(home).totalSupply();
        vm.selectFork(baseF);
        assertEq(a + IERC20(remote).totalSupply(), S, "total supply across chains is constant");
        assertEq(IERC20(remote).totalSupply(), 3_000e18);
    }

    function test_feeOnTransfer_lockNeverShort() public {
        vm.selectFork(arcF);
        MockTaxToken t = new MockTaxToken(500, 1_000_000e18, alice); // 5% on every transfer
        UniLzFactory.Spec memory sp = _spec(address(t), "Tax Token", "TAX", 0, 500_000e18);
        vm.prank(creator);
        address adapter = f.create(sp);
        vm.selectFork(baseF);
        address oft = f.create(sp);

        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        uint256 before = t.balanceOf(alice);
        bytes memory p = _send(adapter, alice, base.eid, bob, 1000e18);
        uint256 locked = t.balanceOf(adapter);
        assertEq(locked, 950e18, "the lock holds what arrived (95%)");
        assertEq(before - t.balanceOf(alice), 1000e18, "sender paid 1000");

        vm.selectFork(baseF);
        deliver(p, base.receiveLib, base.endpoint, _dvns(base));
        assertEq(IERC20(oft).totalSupply(), locked, "minted exactly what is locked, not what was sent");

        // odd amount: arrival not on the 6-decimal grid, the remainder is refunded and the lock stays exact
        vm.selectFork(arcF);
        bytes memory p2 = _send(adapter, alice, base.eid, bob, 333.333333e18);
        uint256 locked2 = t.balanceOf(adapter);
        vm.selectFork(baseF);
        deliver(p2, base.receiveLib, base.endpoint, _dvns(base));
        assertEq(IERC20(oft).totalSupply(), locked2, "lock == supply after an off-grid taxed send");

        // and back: unlocking a taxed token reduces the lock by the full amount burned
        bytes memory p3 = _send(oft, bob, arc.eid, bob, 100e18);
        vm.selectFork(arcF);
        deliver(p3, arc.receiveLib, arc.endpoint, _dvns(arc));
        assertEq(t.balanceOf(adapter), locked2 - 100e18);
        assertEq(t.balanceOf(bob), 95e18, "recipient pays the tax on the way out");
    }

    function test_configPinnedAndOwnerRenounced() public {
        (, address adapter, address oft,) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        IEndpointLite ep = IEndpointLite(arc.endpoint);
        assertEq(IOFTLite(adapter).owner(), address(0), "owner renounced");
        assertEq(ep.delegates(adapter), address(0), "delegate cleared");
        assertEq(ep.getSendLibrary(adapter, base.eid), arc.sendLib);
        assertFalse(ep.isDefaultSendLibrary(adapter, base.eid), "send library pinned");
        (address rl, bool isDef) = ep.getReceiveLibrary(adapter, base.eid);
        assertEq(rl, arc.receiveLib);
        assertFalse(isDef, "receive library pinned");
        UlnConfig memory u = abi.decode(ep.getConfig(adapter, arc.sendLib, base.eid, 2), (UlnConfig));
        assertEq(u.confirmations, 5);
        assertEq(u.requiredDVNCount, 2);
        assertEq(u.optionalDVNCount, 0);
        assertTrue(
            (u.requiredDVNs[0] == arc.dvnLzLabs && u.requiredDVNs[1] == arc.dvnTwinstake)
                || (u.requiredDVNs[1] == arc.dvnLzLabs && u.requiredDVNs[0] == arc.dvnTwinstake),
            "LZ Labs + Twinstake"
        );
        UlnConfig memory r = abi.decode(ep.getConfig(adapter, arc.receiveLib, base.eid, 2), (UlnConfig));
        assertEq(r.confirmations, 10, "incoming waits for Base's confirmations");
        ExecutorConfig memory e = abi.decode(ep.getConfig(adapter, arc.sendLib, base.eid, 1), (ExecutorConfig));
        assertEq(e.executor, arc.executor);
        assertEq(IOFTLite(adapter).peers(base.eid), bytes32(uint256(uint160(oft))));

        // nobody can change anything: not the creator, not the factory, not a stranger
        address[3] memory who = [creator, address(f), squatter];
        for (uint256 i; i < 3; ++i) {
            vm.startPrank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who[i]));
            IOFTLite(adapter).setPeer(base.eid, bytes32(uint256(1)));
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who[i]));
            IOFTLite(adapter).setDelegate(who[i]);
            SetConfigParam[] memory c = new SetConfigParam[](0);
            vm.expectRevert();
            ILayerZeroEndpointV2(arc.endpoint).setConfig(adapter, arc.sendLib, c);
            vm.expectRevert();
            ILayerZeroEndpointV2(arc.endpoint).setSendLibrary(adapter, base.eid, arc.sendLib);
            vm.stopPrank();
        }
    }

    function test_rateLimit() public {
        (MockLaunchToken t, address adapter,,) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        _send(adapter, alice, base.eid, bob, 800e18);
        SendParam memory p = _param(base.eid, bob, 300e18);
        MessagingFee memory fee = IOFTLite(adapter).quoteSend(p, false);
        vm.deal(alice, fee.nativeFee);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniLzRateLimit.RateLimited.selector, base.eid, false, 200e18, 300e18));
        IOFTLite(adapter).send{value: fee.nativeFee}(p, fee, alice);
        // the other lane has its own bucket
        _send(adapter, alice, bsc.eid, bob, 300e18);
        // half a window refills half the cap
        vm.warp(block.timestamp + 30 minutes);
        assertEq(UniLzRateLimit(adapter).outboundAvailable(base.eid), 700e18);
        _send(adapter, alice, base.eid, bob, 300e18);
    }

    function test_forgedOrWrongPeerRefused() public {
        (MockLaunchToken t, address adapter, address oft, UniLzFactory.Spec memory sp) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        bytes memory p = _send(adapter, alice, base.eid, bob, 10e18);

        vm.selectFork(baseF);
        // 1. one DVN alone cannot land it
        address[] memory one = new address[](1);
        one[0] = base.dvnLzLabs;
        verifyWith(p, base.receiveLib, one);
        commit(p, base.receiveLib, true);
        // 2. a DVN the route did not pick (Canary on Base) does not count either
        address[] memory canary = new address[](1);
        canary[0] = 0x554833698Ae0FB22ECC90B01222903fD62CA4B47;
        verifyWith(p, base.receiveLib, canary);
        commit(p, base.receiveLib, true);
        // 3. calling the OFT directly (not via the endpoint) is refused
        bytes memory m = this.messageOf(p);
        vm.expectRevert();
        UniLzOFT(oft).lzReceive(Origin_(arc.eid, bytes32(uint256(uint160(adapter))), 99), bytes32(0), m, address(0), "");
        // 4. both pinned DVNs: it lands
        one[0] = base.dvnTwinstake;
        verifyWith(p, base.receiveLib, one);
        commit(p, base.receiveLib);
        execute(p, base.endpoint);
        assertEq(IERC20(oft).balanceOf(bob), 10e18);

        // 5. WRONG PEER: a squatter's adapter for the same token (its own spec, so its own salt) - even fully verified by
        //    the right DVNs, the creator's OFT refuses a path from a sender it never enrolled
        UniLzFactory.Spec memory sq = _spec(address(t), "Uni Test", "UTST", 0, 1_000e18); // a COPY (memory structs alias)
        sq.creator = squatter;
        vm.selectFork(arcF);
        vm.prank(squatter);
        address sqAdapter = f.create(sq);
        assertTrue(sqAdapter != adapter, "squatter lands elsewhere");
        bytes memory forged = forgePacket(1, arc.eid, sqAdapter, base.eid, oft, abi.encodePacked(bytes32(uint256(uint160(squatter))), uint64(1e6)));
        vm.selectFork(baseF);
        verifyWith(forged, base.receiveLib, _dvns(base));
        commit(forged, base.receiveLib, true);

        // 6. squatting the creator's own home side is impossible
        vm.selectFork(arcF);
        vm.prank(squatter);
        assertEq(sp.creator, creator);
        vm.expectRevert(UniLzFactory.NotCreator.selector);
        f.create(sp);
    }

    /// A message from the RIGHT peer, verified by the right DVNs, that no honest sender could produce (3x the cap at once):
    /// the inbound cap refuses it until the bucket has room; it stays retriable, nothing is lost or minted early.
    function test_inboundCapBoundsAForgedMint() public {
        (, address adapter, address oft,) = _adapterRoute(1_000e18);
        bytes memory forged =
            forgePacket(1, arc.eid, adapter, base.eid, oft, abi.encodePacked(bytes32(uint256(uint160(squatter))), uint64(3_000e6)));
        vm.selectFork(baseF);
        deliver_expectRevert(forged);
        assertEq(IERC20(oft).totalSupply(), 0, "nothing minted");
        // a 1.5x-cap message from the right peer lands only once the bucket has room; until then it stays verified
        // and retriable (permissionless EndpointV2.lzReceive), so nothing honest is lost
        bytes memory big = forgePacket(2, arc.eid, adapter, base.eid, oft, abi.encodePacked(bytes32(uint256(uint160(bob))), uint64(1_500e6)));
        bytes memory big2 = forgePacket(3, arc.eid, adapter, base.eid, oft, abi.encodePacked(bytes32(uint256(uint160(bob))), uint64(1_500e6)));
        deliver(big, base.receiveLib, base.endpoint, _dvns(base));
        verifyWith(big2, base.receiveLib, _dvns(base));
        commit(big2, base.receiveLib);
        execute(big2, base.endpoint, true); // 3000 inside one window > 2000
        vm.warp(block.timestamp + 1 hours);
        execute(big2, base.endpoint); // retried after the window: lands
        assertEq(IERC20(oft).balanceOf(bob), 3_000e18);
    }

    function deliver_expectRevert(bytes memory p) internal {
        verifyWith(p, base.receiveLib, _dvns(base));
        commit(p, base.receiveLib);
        execute(p, base.endpoint, true);
    }

    function test_feeQuotedBeforeSigning() public {
        (MockLaunchToken t, address adapter,,) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        SendParam memory p = _param(base.eid, bob, 1e18);
        MessagingFee memory fee = IOFTLite(adapter).quoteSend(p, false);
        console2.log("LANE arc->base fee wei", fee.nativeFee);
        vm.deal(alice, fee.nativeFee);
        vm.prank(alice);
        vm.expectRevert(); // underpaying the quote is refused by the endpoint
        IOFTLite(adapter).send{value: fee.nativeFee - 1}(p, MessagingFee(fee.nativeFee - 1, 0), alice);
    }

    /// Review finding 1: a sender-pays-on-top token would make every unlock overdraw the lock. The unlock is refused
    /// (LockOverdrawn) instead, so the lock never goes short of the remote supply.
    function test_feeOnTop_unlockRefused_lockNeverShort() public {
        vm.selectFork(arcF);
        MockFeeOnTopToken t = new MockFeeOnTopToken(10_000e18, alice);
        UniLzFactory.Spec memory sp = _spec(address(t), "Top Fee", "TOP", 0, 100_000e18);
        vm.prank(creator);
        address adapter = f.create(sp);
        vm.selectFork(baseF);
        address oft = f.create(sp);
        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        bytes memory p1 = _send(adapter, alice, base.eid, bob, 2_000e18);
        assertEq(t.balanceOf(adapter), 2_000e18);
        vm.selectFork(baseF);
        deliver(p1, base.receiveLib, base.endpoint, _dvns(base));
        bytes memory back = _send(oft, bob, arc.eid, bob, 1_000e18);
        uint256 remote = IERC20(oft).totalSupply();
        vm.selectFork(arcF);
        verifyWith(back, arc.receiveLib, _dvns(arc));
        commit(back, arc.receiveLib);
        execute(back, arc.endpoint, true);
        assertGe(t.balanceOf(adapter), remote, "lock >= remote supply");
    }

    /// Review finding 2: strangers can record routes for any token under their OWN name; the per-creator list the web
    /// reads still holds exactly the creator's route.
    function test_registryPerCreator_survivesSpam() public {
        (MockLaunchToken t, address adapter,,) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        for (uint256 i; i < 40; ++i) {
            UniLzFactory.Spec memory junk = _spec(address(t), "Uni Test", "UTST", 0, 1_000e18 + i + 1);
            junk.creator = squatter;
            vm.prank(squatter);
            f.create(junk);
        }
        assertEq(f.routesOf(address(t)).length, 41);
        bytes32[] memory mine = f.routesBy(address(t), creator);
        assertEq(mine.length, 1);
        assertEq(f.oappOf(mine[0]), adapter);
    }

    /// An honest burst the inbound cap stops: three full-cap sends an hour apart, all delivered at once (a delivery outage).
    /// The third execution reverts on the inbound limit; the message stays verified; after the bucket drains, a retry of the
    /// stored payload through EndpointV2.lzReceive (permissionless; the web's "Retry delivery") lands it. lock == minted.
    function test_rateLimitRetry_deliversAfterReset() public {
        (MockLaunchToken t, address adapter, address oft,) = _adapterRoute(1_000e18);
        vm.selectFork(arcF);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        bytes memory a = _send(adapter, alice, base.eid, bob, 1_000e18);
        vm.warp(vm.getBlockTimestamp() + 1 hours); // (getBlockTimestamp: via_ir caches block.timestamp)
        bytes memory b = _send(adapter, alice, base.eid, bob, 1_000e18);
        vm.warp(vm.getBlockTimestamp() + 1 hours); // (getBlockTimestamp: via_ir caches block.timestamp)
        bytes memory c = _send(adapter, alice, base.eid, bob, 1_000e18);
        uint256 locked = t.balanceOf(adapter);
        assertEq(locked, 3_000e18);

        vm.selectFork(baseF);
        deliver(a, base.receiveLib, base.endpoint, _dvns(base));
        deliver(b, base.receiveLib, base.endpoint, _dvns(base));
        verifyWith(c, base.receiveLib, _dvns(base));
        commit(c, base.receiveLib);
        execute(c, base.endpoint, true); // 3,000 inside one window > the 2,000 inbound cap
        assertEq(IERC20(oft).totalSupply(), 2_000e18, "nothing extra minted");
        assertEq(UniLzRateLimit(oft).inboundAvailable(arc.eid), 0);
        vm.warp(vm.getBlockTimestamp() + 30 minutes); // half the window: 1,000 of room
        assertEq(UniLzRateLimit(oft).inboundAvailable(arc.eid), 1_000e18);
        vm.prank(makeAddr("anyone"));
        execute(c, base.endpoint); // the retry
        assertEq(IERC20(oft).balanceOf(bob), 3_000e18);
        assertEq(IERC20(oft).totalSupply(), locked, "lock == minted");
    }

    function Origin_(uint32 e, bytes32 s, uint64 n) internal pure returns (Origin memory) {
        return Origin(e, s, n);
    }
}

