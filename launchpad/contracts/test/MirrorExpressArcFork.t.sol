// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MirrorExpress} from "../src/mirror/MirrorExpress.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";

/// MirrorExpress against the LIVE Arc mainnet Uni-stock stack (oracle, desk, hub, CCIP router):
///   ARC_RPC_URL=https://arc.drpc.org forge test --match-contract MirrorExpressArcFork
/// A stock fork can't run Arc USDC's precompile, so a 6-dp ERC-20 is etched at 0x3600. The hub's CCIP
/// mint is stood in for by a prank as the hub (the real mint path is test/MirrorEvm.t.sol + the
/// mainnet deposits). The redeem goes through the real hub and the real router's getFee; its
/// ccipSend is mocked (it reaches an Arc precompile a stock fork can't run: NotActivated).
interface MirrorHubLike {
    function router() external view returns (address);
}

contract MirrorExpressArcFork is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant OWNER = 0xa6274c9b22C127143B201294EDdc51C344444444;
    MirrorOracle constant ORACLE = MirrorOracle(0x210c4c14a01EEa909e000AB1990473663Cac3d45);
    MirrorDesk constant DESK = MirrorDesk(0x45Af6B7635c56c345aFb4862Ac510F327649e445);
    MirrorToken constant UNI_TSLA = MirrorToken(0xF772bD00BAF18F3035A0edEb64c36FD4e65AcC50);
    bool onArc;
    MirrorExpress ex;
    address op = makeAddr("operator");
    address home = makeAddr("operatorOnRobinhood");
    address alice = makeAddr("alice");

    function setUp() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://arc.drpc.org")));
        onArc = block.chainid == 5042;
        if (!onArc) return;
        vm.etch(USDC, address(new MockERC20("USD Coin", "USDC", 6, 0)).code);
        (uint256 p,,) = ORACLE.priceOf(address(UNI_TSLA));
        vm.startPrank(OWNER); // the owner is the oracle's guardian: a fresh price, as the keeper keeps it
        ORACLE.confirmPrice(address(UNI_TSLA), uint128(p), uint64(block.timestamp));
        ex = new MirrorExpress(USDC, address(ORACLE), address(DESK), OWNER, op, home, OWNER, 30, 10_000e6);
        address[] memory t = new address[](1);
        t[0] = address(UNI_TSLA);
        ex.list(t, true);
        ex.setOperatorLimit(5_000e6, 1e6);
        vm.stopPrank();
        MockERC20(USDC).mint(alice, 1_000e6);
        vm.deal(op, 10 ether);
    }

    function test_live_stack_buy_sell_and_redeem_home() public {
        if (!onArc) return;
        (uint256 p,, bool fresh) = ORACLE.priceOf(address(UNI_TSLA));
        assertTrue(fresh);
        // a real purchase lands: the hub mints 1 UniTSLA to the express (CCIP stand-in)
        vm.prank(UNI_TSLA.hub());
        UNI_TSLA.mint(address(ex), 1e18);
        vm.startPrank(alice);
        DESK.attest();
        MockERC20(USDC).approve(address(ex), type(uint256).max);
        UNI_TSLA.approve(address(ex), type(uint256).max);
        (uint256 q,, bool instant) = ex.quoteBuy(address(UNI_TSLA), 100e6);
        assertTrue(instant);
        ex.buy(address(UNI_TSLA), 100e6, q, false);
        assertEq(UNI_TSLA.balanceOf(alice), q);
        assertApproxEqRel(q * p / 1e20, 99.7e6, 1e14, "at the on-chain price less 0.3%");
        ex.sell(address(UNI_TSLA), q / 2, 0, false);
        vm.stopPrank();
        // the operator redeems the free stock home through the real hub + CCIP router
        uint256 free = ex.freeTokens(address(UNI_TSLA));
        uint256 supply0 = UNI_TSLA.totalSupply();
        address router = address(MirrorHubLike(UNI_TSLA.hub()).router());
        vm.mockCall(router, abi.encodeWithSignature("ccipSend(uint64,(bytes,bytes,(address,uint256)[],address,bytes))"), abi.encode(bytes32(uint256(1))));
        vm.prank(op);
        ex.redeem{value: 1 ether}(address(UNI_TSLA), free);
        assertEq(UNI_TSLA.totalSupply(), supply0 - free, "burned on Arc, released on Robinhood");
        assertGt(op.balance, 9 ether, "unused CCIP fee came back");
    }
}
