// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SendParam, MessagingFee, OFTReceipt} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {UniLzFactory} from "../../../src/crosschain/lz/UniLzFactory.sol";
import {UniLzChains} from "../../../src/crosschain/lz/UniLzChains.sol";
import {UniLzRateLimit} from "../../../src/crosschain/lz/UniLzRateLimit.sol";
import {LzHarness, MockLaunchToken} from "./LzHarness.sol";
import {Errors} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Errors.sol";
import {IOAppCore} from "@layerzerolabs/oapp-evm/contracts/oapp/interfaces/IOAppCore.sol";
import {Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {UniLzOFT} from "../../../src/crosschain/lz/UniLzTokens.sol";

interface IOFTLane {
    function send(SendParam calldata p, MessagingFee calldata fee, address refund)
        external
        payable
        returns (bytes32, OFTReceipt memory);
    function quoteSend(SendParam calldata p, bool payInLz) external view returns (MessagingFee memory);
}

/// Batch 2 lanes: Arc (home, lock) <-> Robinhood Chain, Monad, HyperEVM, each on forks of LayerZero's live contracts
/// (DVNs simulated by LzHarness, exactly as UniLzFork.t.sol does for Base and BNB Chain). Per lane: round trip with
/// lock == minted, a wrong peer refused even when fully verified, the rate limit stopping a bunched delivery, and the
/// retry (permissionless EndpointV2.lzReceive) landing it once the bucket has room.
///   forge test --match-path 'test/crosschain/lz/UniLzForkLanes.t.sol' --threads 1 -vv
contract UniLzForkLanesTest is LzHarness {
    address creator = makeAddr("creator");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address squatter = makeAddr("squatter");

    function _rpc(uint256 chainId) internal view returns (string memory) {
        if (chainId == 5042) return vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org"));
        if (chainId == 4663) return vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com"));
        if (chainId == 143) return vm.envOr("MONAD_FORK_RPC", string("https://rpc.monad.xyz"));
        return vm.envOr("HYPEREVM_FORK_RPC", string("https://rpc.hypurrscan.io"));
    }

    function _c(uint256 id) internal pure returns (UniLzChains.Chain memory c) {
        (, c) = UniLzChains.find(id);
    }

    function _dvns(UniLzChains.Chain memory c) internal pure returns (address[] memory d) {
        d = new address[](2);
        (d[0], d[1]) = (c.dvnLzLabs, c.dvnTwinstake);
    }

    function _send(uint256 fork, address oapp, address from, uint32 dst, address to, uint256 amt) internal returns (bytes memory) {
        vm.selectFork(fork);
        SendParam memory p = SendParam(dst, bytes32(uint256(uint160(to))), amt, 0, "", "", "");
        MessagingFee memory fee = IOFTLane(oapp).quoteSend(p, false);
        assertGt(fee.nativeFee, 0, "quoted before signing");
        vm.deal(from, from.balance + fee.nativeFee);
        vm.recordLogs();
        vm.prank(from);
        IOFTLane(oapp).send{value: fee.nativeFee}(p, fee, from);
        return lastPacket();
    }

    function _lane(uint256 remoteId) internal {
        UniLzChains.Chain memory arc = _c(5042);
        UniLzChains.Chain memory r = _c(remoteId);
        uint256 arcF = vm.createFork(_rpc(5042));
        uint256 rF = vm.createFork(_rpc(remoteId));
        vm.selectFork(arcF);
        UniLzFactory f = deployFactory();
        MockLaunchToken t = new MockLaunchToken("Uni Lane", "ULANE", 1_000_000e18, alice);
        uint256[] memory chains = new uint256[](2);
        (chains[0], chains[1]) = remoteId < 5042 ? (remoteId, uint256(5042)) : (uint256(5042), remoteId);
        UniLzFactory.Spec memory sp = UniLzFactory.Spec(5042, address(t), creator, "Uni Lane", "ULANE", 0, chains, 1_000e18, 1 hours);
        vm.prank(creator);
        address adapter = f.create(sp);
        vm.prank(alice);
        t.approve(adapter, type(uint256).max);
        vm.selectFork(rF);
        assertEq(address(deployFactory()), address(f), "same factory address on the remote");
        address oft = f.create(sp);

        // 1. round trip
        bytes memory out = _send(arcF, adapter, alice, r.eid, bob, 500e18);
        vm.selectFork(rF);
        deliver(out, r.receiveLib, r.endpoint, _dvns(r));
        assertEq(IERC20(oft).balanceOf(bob), 500e18, "minted on the remote");
        bytes memory back = _send(rF, oft, bob, arc.eid, alice, 200e18);
        vm.selectFork(arcF);
        deliver(back, arc.receiveLib, arc.endpoint, _dvns(arc));

        // 2. wrong peer: a squatter's route for the same token, fully verified, is refused by the creator's OFT
        UniLzFactory.Spec memory sq = UniLzFactory.Spec(5042, address(t), squatter, "Uni Lane", "ULANE", 0, chains, 1_000e18, 1 hours);
        vm.prank(squatter);
        address sqAdapter = f.create(sq);
        bytes memory forged = forgePacket(1, arc.eid, sqAdapter, r.eid, oft, abi.encodePacked(bytes32(uint256(uint160(squatter))), uint64(1e6)));
        vm.selectFork(rF);
        verifyWith(forged, r.receiveLib, _dvns(r));
        commitExpect(forged, r.receiveLib, abi.encodeWithSelector(Errors.LZ_PathNotInitializable.selector));
        // and even reaching the OFT through its own endpoint, a sender that is not the enrolled peer is refused
        bytes32 sqSender = bytes32(uint256(uint160(sqAdapter)));
        vm.prank(r.endpoint);
        vm.expectRevert(abi.encodeWithSelector(IOAppCore.OnlyPeer.selector, arc.eid, sqSender));
        UniLzOFT(oft).lzReceive(Origin(arc.eid, sqSender, 1), bytes32(0), abi.encodePacked(bytes32(uint256(uint160(squatter))), uint64(1e6)), address(0), "");

        // 3. rate limit + retry: three full-cap sends an hour apart, delivered together; the third waits, then lands
        vm.selectFork(arcF);
        vm.warp(vm.getBlockTimestamp() + 1 hours); // Arc's outbound bucket drains the round trip's 500
        bytes memory a = _send(arcF, adapter, alice, r.eid, bob, 1_000e18);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        bytes memory b = _send(arcF, adapter, alice, r.eid, bob, 1_000e18);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        bytes memory c = _send(arcF, adapter, alice, r.eid, bob, 1_000e18);
        vm.selectFork(rF);
        vm.warp(vm.getBlockTimestamp() + 2 hours); // the bucket has drained the round trip's 500
        deliver(a, r.receiveLib, r.endpoint, _dvns(r));
        deliver(b, r.receiveLib, r.endpoint, _dvns(r));
        verifyWith(c, r.receiveLib, _dvns(r));
        commit(c, r.receiveLib);
        executeExpect(c, r.endpoint, abi.encodeWithSelector(UniLzRateLimit.RateLimited.selector, arc.eid, true, 0, 1_000e18));
        vm.warp(vm.getBlockTimestamp() + 30 minutes);
        vm.prank(makeAddr("anyone"));
        execute(c, r.endpoint);
        uint256 minted = IERC20(oft).totalSupply();
        assertEq(minted, 300e18 + 3_000e18);

        // 4. lock == minted
        vm.selectFork(arcF);
        assertEq(t.balanceOf(adapter), minted, "lock == minted");
        assertEq(UniLzRateLimit(adapter).RATE_LIMIT(), 1_000e18);
    }

    function test_lane_arc_robinhood() public {
        _lane(4663);
    }

    function test_lane_arc_monad() public {
        _lane(143);
    }

    function test_lane_arc_hyperevm() public {
        _lane(999);
    }
}
