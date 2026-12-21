// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// INK Launcher (owner 2026-12-21): a pool launch sent straight from the dev's wallet keeps 30% of supply in that
// wallet; every other launch is exactly as before. Same stand-ins as PadV32PlatformSupply.t.sol.

contract DevMockVenue {
    uint256 public received;
    function openDirect(address token, address, uint256) external returns (address) {
        received = IERC20(token).balanceOf(address(this));
        return address(this);
    }
    function poolManager() external pure returns (address) { return address(0x4444); }
    function buy(address, uint256, uint256, address, uint256) external pure returns (uint256) { revert("n/a"); }
}

/// A contract in between (as the launch bundler is): the dev's share must not follow it.
contract Relay {
    function launch(Launchpad pad, Launchpad.LaunchParams calldata p) external returns (address) { return pad.launch(p); }
}

contract InkPadDevSupplyTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant V2_FACTORY = 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f;
    address constant V2_ROUTER = 0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D;
    address constant DEV = 0xa6274c9b22C127143B201294EDdc51C344444444;
    uint256 constant TOTAL = 1_000_000_000 ether;

    event DevSupplyTaken(address indexed token, address indexed to, uint256 amount);

    Launchpad pad;
    PlatformSupply ps;
    DevMockVenue venue;
    address feeRecipient = address(0xFEE);
    address supplyTo = address(0x5A1E);
    address creator = address(0xC0FFEE);

    function setUp() public {
        vm.etch(WETH, vm.parseBytes(vm.readFile("test/fixtures/univ2/weth9.runtime.hex")));
        vm.store(WETH, bytes32(uint256(2)), bytes32(uint256(18)));
        vm.etch(V2_FACTORY, vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.runtime.hex")));
        vm.etch(V2_ROUTER, vm.parseBytes(vm.readFile("test/fixtures/univ2/router02.runtime.hex")));
        address v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        pad = new Launchpad(v3, WETH, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        ps = PlatformSupply(pad.platformSupply());
        ps.setSupplyRecipient(supplyTo);
        ps.setPlatformSupplyBps(30); // as live on Ink: 0.3%
        pad.setGraduator(address(new CurveGraduator(address(pad), V2_FACTORY, 190_000_000 ether, address(0x9111))));
        pad.setV3lpOff();
        venue = new DevMockVenue();
        pad.setRouter(address(venue));
    }

    function _p(Launchpad.Mode mode) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "Dev";
        p.symbol = "DEV";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    function test_dev_pool_launch_keeps_30pct_in_the_dev_wallet() public {
        vm.expectEmit(false, true, false, true, address(pad));
        emit DevSupplyTaken(address(0), DEV, (TOTAL * 3000) / 10000);
        vm.prank(DEV);
        address token = pad.launch(_p(Launchpad.Mode.V3LP));
        uint256 cut = (TOTAL * 30) / 10000;
        assertEq(IERC20(token).balanceOf(DEV), (TOTAL * 3000) / 10000, "30% to the dev wallet");
        assertEq(IERC20(token).balanceOf(supplyTo), cut, "the 0.3% supply cut unchanged");
        assertEq(venue.received(), TOTAL - (TOTAL * 3000) / 10000 - cut, "the pool opens on the rest");
        assertEq(IERC20(token).balanceOf(address(pad)), 0, "the pad keeps nothing");
    }

    function test_other_creators_get_no_share() public {
        vm.prank(creator);
        address token = pad.launch(_p(Launchpad.Mode.V3LP));
        assertEq(IERC20(token).balanceOf(creator), 0, "a creator who is not the dev gets nothing at launch");
        assertEq(IERC20(token).balanceOf(DEV), 0);
        assertEq(venue.received(), TOTAL - (TOTAL * 30) / 10000, "the pool gets everything bar the 0.3% cut, as before");
    }

    function test_dev_launch_through_a_contract_gets_no_share() public {
        Relay r = new Relay();
        vm.prank(DEV);
        address token = r.launch(pad, _p(Launchpad.Mode.V3LP));
        assertEq(IERC20(token).balanceOf(DEV), 0, "the share follows only a launch sent from the dev wallet itself");
        assertEq(IERC20(token).balanceOf(address(r)), 0);
        assertEq(venue.received(), TOTAL - (TOTAL * 30) / 10000);
    }

    function test_dev_curve_launch_is_unchanged() public {
        vm.prank(DEV);
        address token = pad.launch(_p(Launchpad.Mode.CURVE));
        assertEq(IERC20(token).balanceOf(DEV), 0, "a curve launch carries no dev share");
    }
}
