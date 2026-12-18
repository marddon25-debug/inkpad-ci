// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniFastLaneArc} from "../../src/crosschain/UniFastLaneArc.sol";

/// Arc MAINNET fork: the live UniWarpHub, Hyperlane mailbox and the dust route proven Arc <-> Starknet on 2026-11-03
/// (contracts/crosschain/starknet-arc-dust.json). ARC_RPC overrides the endpoint.
///   forge test --match-path test/crosschain/UniFastLaneArcFork.t.sol --evm-version prague (Hyperlane's routers use PUSH0)
contract UniFastLaneArcForkTest is Test {
    address constant MAILBOX = 0x7f50C5776722630a0024fAE05fDe8b47571D7B39;
    address constant HUB = 0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B;
    address constant ROUTER = 0x7f2dcE9B05CbFBd7A77b9284096c7a637158e34C; // dust route's home router
    address constant TOKEN = 0xF4e4f7E51640581E551b589ebE4b3297b89FB858;
    bytes32 constant COPY = 0x029155a390947e436d10bd60e1f28e4d0aa1b269fc5bda7cfaa849a48b929b87;
    bytes32 constant LANE = bytes32(uint256(0x0123456789abcdef)); // any Starknet address for the test
    bytes32 constant USER_SN = bytes32(uint256(0x031d8d647c960637e4da07f4cb96b65a368aedd6c3201f9c3274fe2d917f94c3));
    bytes32 constant DISPATCH = keccak256("Dispatch(address,uint32,bytes32,bytes)");

    UniFastLaneArc lane;
    address user = makeAddr("user");

    function setUp() public {
        vm.createSelectFork(vm.envOr("ARC_RPC", string("https://rpc.mainnet.arc.io")));
        lane = new UniFastLaneArc(MAILBOX, HUB, LANE);
        deal(TOKEN, user, 10 ether);
        vm.deal(user, 5 ether);
        vm.prank(user);
        IERC20(TOKEN).approve(address(lane), type(uint256).max);
    }

    function test_send_locks_on_the_route_and_sends_both_messages() public {
        (uint256 wf, uint256 inf) = lane.quote(ROUTER, USER_SN, 1 ether);
        assertGt(wf, 0);
        assertGt(inf, 0);
        uint256 locked0 = IERC20(TOKEN).balanceOf(ROUTER);
        uint256 nat0 = user.balance;
        vm.recordLogs();
        vm.prank(user);
        uint256 n = lane.send{value: wf + inf + 0.5 ether}(ROUTER, USER_SN, 1 ether);
        assertEq(n, 1);
        assertEq(IERC20(TOKEN).balanceOf(ROUTER) - locked0, 1 ether, "locked on the route");
        assertEq(IERC20(TOKEN).balanceOf(address(lane)), 0, "nothing held");
        assertEq(nat0 - user.balance, wf + inf, "only the two fees; the rest refunded");
        // two Starknet-bound messages: the Warp transfer to the lane, then the intent to the lane
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes[] memory msgs = new bytes[](2);
        uint256 k;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == MAILBOX && logs[i].topics[0] == DISPATCH) {
                assertEq(uint32(uint256(logs[i].topics[2])), lane.STARKNET());
                // the Warp message goes to the copy (which mints to the lane), the intent to the lane itself
                assertEq(logs[i].topics[3], k == 0 ? COPY : LANE);
                msgs[k++] = abi.decode(logs[i].data, (bytes));
            }
        }
        assertEq(k, 2);
        // Warp body: recipient = the lane, amount
        (bytes32 to, uint256 amt) = abi.decode(_body(msgs[0]), (bytes32, uint256));
        assertEq(to, LANE);
        assertEq(amt, 1 ether);
        // the intent the Starknet side decodes
        (uint256 n2, bytes32 r, bytes32 copy, bytes32 u, uint256 a) = abi.decode(_body(msgs[1]), (uint256, bytes32, bytes32, bytes32, uint256));
        assertEq(n2, 1);
        assertEq(r, bytes32(uint256(uint160(ROUTER))));
        assertEq(copy, COPY);
        assertEq(u, USER_SN);
        assertEq(a, 1 ether);
        assertEq(_body(msgs[1]).length, 160);
    }

    function test_nonce_is_unique() public {
        (uint256 wf, uint256 inf) = lane.quote(ROUTER, USER_SN, 1);
        vm.startPrank(user);
        assertEq(lane.send{value: wf + inf}(ROUTER, USER_SN, 1), 1);
        assertEq(lane.send{value: wf + inf}(ROUTER, USER_SN, 1), 2);
        vm.stopPrank();
    }

    function test_refuses_a_router_the_hub_did_not_deploy() public {
        Fake f = new Fake(TOKEN);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(UniFastLaneArc.Bad.selector, "not a UniPad route"));
        lane.send{value: 1 ether}(address(f), USER_SN, 1 ether);
    }

    function test_refuses_short_fees_and_empty_moves() public {
        vm.startPrank(user);
        vm.expectRevert();
        lane.send{value: 1}(ROUTER, USER_SN, 1 ether);
        vm.expectRevert(abi.encodeWithSelector(UniFastLaneArc.Bad.selector, "user/amount"));
        lane.send{value: 1 ether}(ROUTER, bytes32(0), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(UniFastLaneArc.Bad.selector, "user/amount"));
        lane.send{value: 1 ether}(ROUTER, USER_SN, 0);
        // review #2: a recipient Starknet can't take as an address
        vm.expectRevert(abi.encodeWithSelector(UniFastLaneArc.Bad.selector, "not a Starknet address"));
        lane.send{value: 1 ether}(ROUTER, bytes32(uint256(2 ** 251)), 1 ether);
        vm.stopPrank();
    }

    /// The body of a packed Hyperlane message (after the 77-byte header).
    function _body(bytes memory m) internal pure returns (bytes memory b) {
        b = new bytes(m.length - 77);
        for (uint256 i; i < b.length; i++) b[i] = m[77 + i];
    }
}

/// A router-shaped contract the hub never deployed (would take the tokens and send nothing).
contract Fake {
    address public wrappedToken;
    constructor(address t) { wrappedToken = t; }
    function routers(uint32) external pure returns (bytes32) { return bytes32(uint256(1)); }
    function quoteGasPayment(uint32) external pure returns (uint256) { return 0; }
    function transferRemote(uint32, bytes32, uint256) external payable returns (bytes32) { return bytes32(0); }
}
