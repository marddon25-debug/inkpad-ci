// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Script.sol";
import {LaunchOFT} from "../src/LaunchOFT.sol";
import {SendParam, MessagingFee} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";

/// @notice Bridge OFT tokens from the source chain to `DST_EID` (proves the live lane).
///   OFT=<srcOft> DST_EID=40245 AMOUNT=1000 RPC_URL=<src rpc> PRIVATE_KEY=$PK forge script ... --broadcast
contract BridgeSend is Script {
    using OptionsBuilder for bytes;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        LaunchOFT oft = LaunchOFT(vm.envAddress("OFT"));
        uint32 dstEid = uint32(vm.envUint("DST_EID"));
        uint256 amt = vm.envOr("AMOUNT", uint256(1000)) * 1e18;

        bytes memory opts = OptionsBuilder.newOptions().addExecutorLzReceiveOption(100_000, 0);
        SendParam memory sp = SendParam(dstEid, bytes32(uint256(uint160(me))), amt, amt, opts, "", "");
        MessagingFee memory fee = oft.quoteSend(sp, false);
        // Buffer the fee: it tracks the destination gas price, which can rise between the
        // quote and the send (LZ_InsufficientFee). The endpoint refunds the surplus to the
        // refund address, and OAppSender requires msg.value == fee.nativeFee exactly.
        fee.nativeFee = (fee.nativeFee * 125) / 100;

        vm.startBroadcast(pk);
        oft.send{value: fee.nativeFee}(sp, fee, payable(me));
        vm.stopBroadcast();

        console2.log("bridged (wei)", amt);
        console2.log("lz fee (wei)", fee.nativeFee);
    }
}
