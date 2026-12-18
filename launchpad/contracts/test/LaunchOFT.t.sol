// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {TestHelperOz5} from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import {SendParam, MessagingFee} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {LaunchOFT} from "../src/LaunchOFT.sol";

/// @notice Proves the omnichain LaunchOFT actually moves value cross-chain - using
/// LayerZero's own mock-endpoint harness (two simulated chains). No live RPCs.
contract LaunchOFTTest is TestHelperOz5 {
    using OptionsBuilder for bytes;

    LaunchOFT aOFT; // chain A (home, full supply)
    LaunchOFT bOFT; // chain B (starts empty)
    uint32 aEid = 1;
    uint32 bEid = 2;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public virtual override {
        super.setUp();
        setUpEndpoints(2, LibraryType.UltraLightNode); // two simulated LayerZero endpoints

        aOFT = new LaunchOFT("Omni Coin", "OMNI", 1_000_000 ether, endpoints[aEid], address(this));
        bOFT = new LaunchOFT("Omni Coin", "OMNI", 0, endpoints[bEid], address(this));

        // wire the two OFTs as peers so they trust each other's messages
        aOFT.setPeer(bEid, addressToBytes32(address(bOFT)));
        bOFT.setPeer(aEid, addressToBytes32(address(aOFT)));

        aOFT.transfer(alice, 1000 ether);
        vm.deal(alice, 100 ether); // native for the LayerZero fee
    }

    function test_omnichain_bridge_A_to_B() public {
        uint256 amt = 100 ether;
        bytes memory options = OptionsBuilder.newOptions().addExecutorLzReceiveOption(200_000, 0);
        SendParam memory sp = SendParam(bEid, addressToBytes32(bob), amt, amt, options, "", "");
        MessagingFee memory fee = aOFT.quoteSend(sp, false);

        assertEq(aOFT.balanceOf(alice), 1000 ether, "alice starts with 1000 on A");
        assertEq(bOFT.balanceOf(bob), 0, "bob starts with 0 on B");

        // alice sends 100 to bob on chain B - burns on A
        vm.prank(alice);
        aOFT.send{value: fee.nativeFee}(sp, fee, payable(alice));
        assertEq(aOFT.balanceOf(alice), 900 ether, "100 burned on A immediately");

        // deliver the queued LayerZero packet to chain B - mints on B
        verifyPackets(bEid, addressToBytes32(address(bOFT)));
        assertEq(bOFT.balanceOf(bob), 100 ether, "100 minted on B after relay");

        // total supply across both chains is conserved (no inflation / no IOU)
        assertEq(aOFT.totalSupply() + bOFT.totalSupply(), 1_000_000 ether, "supply conserved across chains");
    }
}
