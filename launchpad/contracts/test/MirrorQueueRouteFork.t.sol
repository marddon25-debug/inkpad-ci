// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorQueueRouter} from "../src/mirror/MirrorQueueRouter.sol";
import {MirrorBatchCourier} from "../src/mirror/MirrorBatchCourier.sol";
import {MirrorBuyRouter} from "../src/mirror/MirrorBuyRouter.sol";
import {IQuorum} from "../src/mirror/MirrorQuorum.sol";

interface ILiveVault {
    function quoteDeposit(address token, uint256 amount, address to) external view returns (uint256);
    function deposits() external view returns (uint64);
}

interface ILiveHub {
    function fastSigner() external view returns (address);
    function fastFeeBps() external view returns (uint16);
    function fastOutstanding(address) external view returns (uint256);
}

/// The Robinhood Chain half of the v6 rehearsal runs on the LIVE node (script/mirror-queue-rehearsal.mjs: eth_call with
/// state overrides), since its stock tokens are Stylus programs forge's EVM can't execute (NotActivated).
/// Arc side on a fork of the live chain: the batch courier fast-mints one deposit from the LIVE hub and splits it per
/// buyer (the 2-of-2 quorum's check mocked true: the real keys don't sign test vouchers). Gas against the v5 courier.
contract MirrorBatchCourierArcForkTest is Test {
    address constant HUB = 0xD38be193906Dc4e4996858915a5fb75EA21Bae50;
    address constant QUORUM = 0x9d5728b98B7266A98223E91c4ebFC7Df71519B15;
    address constant COURIER_V5 = 0x8F69b087AAf893bDa702f5E441e87C20A112657B;
    address constant UNI_TSLA = 0x19927097ae160a8689604d847f8316fA5778Cd5D;

    function test_fork_batch_delivery_on_the_live_hub() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://rpc.mainnet.arc.io")));
        assertEq(ILiveHub(HUB).fastSigner(), QUORUM);
        vm.mockCall(QUORUM, abi.encodeWithSelector(IQuorum.check.selector), abi.encode(true));
        MirrorBatchCourier c = new MirrorBatchCourier(HUB, QUORUM, makeAddr("owner"));
        MirrorBatchCourier.Leg[] memory legs = new MirrorBatchCourier.Leg[](3);
        legs[0] = MirrorBatchCourier.Leg(1, makeAddr("a"), address(0), 0.024e18);
        legs[1] = MirrorBatchCourier.Leg(2, makeAddr("b"), address(0), 0.24e18);
        legs[2] = MirrorBatchCourier.Leg(3, makeAddr("c"), address(0), 2.4e18);
        uint64 id = 900_000_001; // a deposit id the live hub hasn't seen
        uint256 o0 = ILiveHub(HUB).fastOutstanding(UNI_TSLA);
        uint256 g = gasleft();
        c.deliver(UNI_TSLA, id, 2.664e18, legs, hex"01", uint64(block.timestamp + 600), hex"01");
        emit log_named_uint("v6 batch courier, 3 buyers, one fast mint: gas", g - gasleft());
        assertEq(ILiveHub(HUB).fastOutstanding(UNI_TSLA), o0 + 2.664e18);
        uint256 fee = ILiveHub(HUB).fastFeeBps();
        assertEq(IERC20(UNI_TSLA).balanceOf(makeAddr("b")), (0.24e18 * (10_000 - fee)) / 10_000);
        assertEq(IERC20(UNI_TSLA).balanceOf(address(c)), 0);
        // a single-buyer batch, and the v5 courier for the same delivery
        MirrorBatchCourier.Leg[] memory one = new MirrorBatchCourier.Leg[](1);
        one[0] = legs[0];
        g = gasleft();
        c.deliver(UNI_TSLA, id + 1, 0.024e18, one, hex"01", uint64(block.timestamp + 600), hex"01");
        emit log_named_uint("v6 batch courier, 1 buyer: gas", g - gasleft());
        g = gasleft();
        (bool ok,) = COURIER_V5.call(abi.encodeWithSignature("deliver(address,uint256,uint64,address,address,bytes,uint64,bytes)", UNI_TSLA, 0.024e18, id + 2, makeAddr("a"), address(0), hex"01", uint64(block.timestamp + 600), hex"01"));
        emit log_named_uint("v5 courier, 1 buyer: gas", g - gasleft());
        assertTrue(ok);
    }
}
