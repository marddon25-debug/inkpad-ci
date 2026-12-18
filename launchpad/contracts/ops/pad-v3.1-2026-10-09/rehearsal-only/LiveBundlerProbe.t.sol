// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// REHEARSAL ONLY (forks). Copied into the scratch tree's test/ and run against a fork of a chain
// whose LIVE pad v3 + LaunchBundler are given by env PAD / BUNDLER:
//   PAD=0x.. BUNDLER=0x.. forge test --fork-url <rpc> --match-contract LiveBundlerProbe -vv
// It never broadcasts: every call happens inside the forked test EVM, with dealt balances.
// It answers, for the DEPLOYED bundler, the two bugs fixed on 2026-10-15 (LaunchBundler.sol):
//   bug 1: a bundle on a curve launch with a creator tax reverts (gross vs net forwarding)
//   bug 2: a bundle whose legs over-fill the curve reverts NotCurve on the leg after graduation,
//          and a single filling leg leaves the clamp refund stranded in the bundler.

import "forge-std/Test.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IOldBundler {
    function pad() external view returns (address);
    function bundleBuyCurve(address, address[] calldata, uint256[] calldata, uint16, uint256) external payable;
}

contract LiveBundlerProbe is Test {
    function _launch(Launchpad pad, uint16 tax) internal returns (address token) {
        vm.prank(address(0xC0FFEE));
        token = pad.launch(
            Launchpad.LaunchParams("Probe", "PRB", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, tax,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
    }

    function _bundle(IOldBundler b, address token, uint256[] memory am) internal returns (bool ok, bytes memory err) {
        address[] memory rs = new address[](am.length);
        uint256 total;
        for (uint256 i; i < am.length; i++) { rs[i] = address(uint160(0xB1 + i)); total += am[i]; }
        address caller = address(0xCA11E2);
        vm.deal(caller, total * 2);
        vm.prank(caller);
        (ok, err) = address(b).call{value: total * 2}(abi.encodeCall(IOldBundler.bundleBuyCurve, (token, rs, am, 0, type(uint256).max)));
    }

    function test_live_bundler() public {
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        IOldBundler b = IOldBundler(vm.envAddress("BUNDLER"));
        console2.log("chain", block.chainid);
        console2.log("bundler bound to pad", b.pad() == address(pad));
        bool is18 = pad.BASE_IS_18();
        console2.log("pad base is 18 dp (curves possible)", is18);
        if (!is18) { console2.log("VERDICT: V3LP-only pad: bundleBuyCurve cannot be used here, the curve bugs do not apply"); return; }
        uint256 one = 1 ether;
        // bug 1: taxed curve (1%)
        address t1 = _launch(pad, 100);
        uint256[] memory am = new uint256[](2);
        am[0] = one / 100; am[1] = one / 100;
        (bool ok1, bytes memory e1) = _bundle(b, t1, am);
        console2.log("BUG1 taxed-curve bundle succeeded", ok1);
        if (!ok1) console2.logBytes(e1);
        // bug 2a: over-fill, a leg after graduation
        address t2 = _launch(pad, 0);
        am[0] = 9 ether; am[1] = one / 100;
        (bool ok2, bytes memory e2) = _bundle(b, t2, am);
        console2.log("BUG2a over-filling bundle succeeded", ok2);
        if (!ok2) console2.logBytes(e2);
        // bug 2b: one filling leg: is the clamp refund left in the bundler?
        address t3 = _launch(pad, 0);
        IERC20 base = IERC20(address(pad.base()));
        uint256 before = base.balanceOf(address(b));
        uint256[] memory one1 = new uint256[](1);
        one1[0] = 9 ether;
        (bool ok3,) = _bundle(b, t3, one1);
        uint256 stranded = base.balanceOf(address(b)) - before;
        console2.log("BUG2b single filling leg succeeded", ok3);
        console2.log("BUG2b base stranded in the bundler (wei)", stranded);
    }
}
