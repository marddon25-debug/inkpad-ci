// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// REHEARSAL ONLY (copied into script/ of a scratch tree): pad v3.2 + PadV4Venue + PadFeeHook on an anvil
// fork of Base, then one curve launch graduated into its hooked v4 pool. Prints the PoolKey so an
// aggregator route can be built against it. The hook's runtime is deployed at an ordinary address; the
// caller copies it to HOOK (flags 0x2044) with `cast rpc anvil_setCode` BETWEEN step1 and step2.
//   FOUNDRY_PROFILE=execnew forge script ...V4ForkDemo --sig "step1()" --rpc-url $FORK --broadcast
//   cast rpc anvil_setCode 0x00000000000000000000000000000000Fee02044 $(cast code <impl>) --rpc-url $FORK
//   FOUNDRY_PROFILE=execnew forge script ...V4ForkDemo --sig "step2(address)" <venue> --rpc-url $FORK --broadcast
import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {PadV4Venue} from "../src/v4/PadV4Venue.sol";
import {PadFeeHook} from "../src/v4/PadFeeHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IW { function deposit() external payable; }

contract V4ForkDemo is Script {
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant V3F = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant PM = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address constant HOOK = address(uint160(0x00000000000000000000000000000000Fee02044));

    function step1() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        uint16 fee = uint16(vm.envOr("FEE_BPS", uint256(100)));
        address fr = vm.envOr("FEE_RECIPIENT", address(0xFEE0FEE));
        vm.startBroadcast(pk);
        Launchpad pad = new Launchpad(V3F, WETH, fr, fee, 0, 5000, address(new VaultFactory()), 0.4 ether);
        PadV4Venue venue = new PadV4Venue(address(pad), IPoolManager(PM));
        PadFeeHook impl = new PadFeeHook(IPoolManager(PM), address(venue), fr);
        vm.stopBroadcast();
        console2.log("PAD", address(pad));
        console2.log("VENUE", address(venue));
        console2.log("HOOK_IMPL", address(impl));
    }

    function step2(address venueAddr) external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        PadV4Venue venue = PadV4Venue(venueAddr);
        Launchpad pad = Launchpad(venue.pad());
        uint16 tax = uint16(vm.envOr("TAX_BPS", uint256(200)));
        vm.startBroadcast(pk);
        venue.setHook(PadFeeHook(HOOK));
        pad.setRouter(venueAddr);
        pad.setGraduator(venueAddr);
        pad.setV3lpOff();
        Launchpad.LaunchParams memory p;
        p.name = "V4Demo";
        p.symbol = "V4D";
        p.mode = Launchpad.Mode.CURVE;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = tax;
        address token = pad.launch(p);
        IW(WETH).deposit{value: 12 ether}();
        IERC20(WETH).approve(address(pad), 12 ether);
        pad.buy(token, 12 ether, 0, block.timestamp + 600);
        vm.stopBroadcast();
        PoolKey memory k = venue.keyOf(token);
        console2.log("TOKEN", token);
        console2.log("CURRENCY0", Currency.unwrap(k.currency0));
        console2.log("CURRENCY1", Currency.unwrap(k.currency1));
        console2.log("FEE", uint256(k.fee));
        console2.log("TICK_SPACING", int256(k.tickSpacing));
        console2.log("HOOKS", address(k.hooks));
        console2.logBytes32(keccak256(abi.encode(k)));
    }
}
