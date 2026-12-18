// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchpadSplit} from "../src/split/LaunchpadSplit.sol";
import {PadSplitKit} from "../src/lib/PadSplitKit.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {PoolSnapper} from "../src/PoolSnapper.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {PadV32PlatformSupplyTest} from "./PadV32PlatformSupply.t.sol";
import {PadV32OnchainFeeTest} from "./PadV32OnchainFee.t.sol";

/// THE WHOLE pad v3.2 PLATFORM-SUPPLY SUITE, on the two-transaction pad: every launch, curve trade, graduation,
/// bundle and fee-router path that suite proves on `Launchpad`, proven on `LaunchpadSplit` unchanged.
contract SplitPadPlatformSupplySuite is PadV32PlatformSupplyTest {
    function _newPad(address v3) internal override returns (Launchpad p) {
        LaunchpadSplit s =
            new LaunchpadSplit(v3, WETH, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        s.finish();
        p = s;
    }
}

/// THE WHOLE pad v3.2 ON-CHAIN-FEE SUITE, on the two-transaction pad.
contract SplitPadOnchainFeeSuite is PadV32OnchainFeeTest {
    function _newPad(address v3, uint16 feeBps) internal override returns (Launchpad p) {
        LaunchpadSplit s =
            new LaunchpadSplit(v3, WETH, feeRecipient, feeBps, 0, 5000, address(new VaultFactory()), 0.4 ether);
        s.finish();
        p = s;
    }
}

interface IWETH9x {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice `LaunchpadSplit`: the pad for a chain whose block cannot hold `Launchpad`'s constructor (DogeOS, 10M
/// gas). What is specific to the split: each half fits the block, the result is the standard pad's, nothing
/// works between the halves, and the second half runs once, by the admin only.
contract LaunchpadSplitTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant V2_FACTORY = 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether;
    /// DogeOS Chikyu's block gas limit, and what a transaction may USE for forge's default 1.3x gas limit
    /// to still fit it.
    uint256 constant BLOCK_GAS = 10_000_000;
    uint256 constant FITS_AT_130 = BLOCK_GAS * 100 / 130;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address v3;
    address vaults;

    function setUp() public {
        vm.etch(WETH, vm.parseBytes(vm.readFile("test/fixtures/univ2/weth9.runtime.hex")));
        vm.store(WETH, bytes32(uint256(2)), bytes32(uint256(18)));
        vm.etch(V2_FACTORY, vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.runtime.hex")));
        v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        vaults = address(new VaultFactory());
    }

    function _split() internal returns (LaunchpadSplit p) {
        p = new LaunchpadSplit(v3, WETH, feeRecipient, 100, 0, 5000, vaults, 0.4 ether);
    }

    function _standard() internal returns (Launchpad p) {
        p = new Launchpad(v3, WETH, feeRecipient, 100, 0, 5000, vaults, 0.4 ether);
    }

    function _params(Launchpad.Mode mode) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "Split";
        p.symbol = "SPLIT";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    /// What a transaction carrying `data` pays before its first opcode: base + CREATE + calldata + initcode words.
    function _intrinsicCreate(bytes memory data) internal pure returns (uint256 g) {
        g = 21000 + 32000 + 2 * ((data.length + 31) / 32);
        for (uint256 i; i < data.length; i++) g += data[i] == 0 ? 4 : 16;
    }

    // ── each half fits a 10M block; the standard constructor does not ────────────────────

    function test_each_half_fits_a_10M_block_and_the_standard_pad_does_not() public {
        bytes memory args = abi.encode(v3, WETH, feeRecipient, uint16(100), uint256(0), uint16(5000), vaults, 0.4 ether);

        uint256 g = gasleft();
        Launchpad std = _standard();
        uint256 stdGas = g - gasleft() + _intrinsicCreate(abi.encodePacked(vm.getCode("Launchpad.sol:Launchpad"), args));

        g = gasleft();
        LaunchpadSplit p = _split();
        uint256 createGas =
            g - gasleft() + _intrinsicCreate(abi.encodePacked(vm.getCode("LaunchpadSplit.sol:LaunchpadSplit"), args));

        g = gasleft();
        p.finish();
        uint256 finishGas = g - gasleft() + 21000 + 4 * 16;

        emit log_named_uint("Launchpad CREATE (one tx)", stdGas);
        emit log_named_uint("LaunchpadSplit CREATE", createGas);
        emit log_named_uint("LaunchpadSplit finish()", finishGas);

        assertGt(stdGas, BLOCK_GAS, "the standard constructor no longer needs splitting: revisit");
        assertLt(createGas, FITS_AT_130, "split CREATE must fit a 10M block at forge's 1.3x limit");
        assertLt(finishGas, FITS_AT_130, "finish() must fit a 10M block at forge's 1.3x limit");
        assertTrue(address(std) != address(0));
    }

    function test_runtime_sizes_are_deployable() public {
        LaunchpadSplit p = _split();
        assertLe(address(p).code.length, 24576, "LaunchpadSplit runtime over EIP-170");
        assertLe(vm.getDeployedCode("PadSplitKit.sol:PadSplitKit").length, 24576, "PadSplitKit runtime over EIP-170");
        assertLe(vm.getCode("LaunchpadSplit.sol:LaunchpadSplit").length, 49152, "LaunchpadSplit initcode over EIP-3860");
    }

    // ── the finished pad is the standard pad ─────────────────────────────────────────────

    function test_finished_split_pad_has_the_standard_pads_children() public {
        Launchpad std = _standard();
        LaunchpadSplit p = _split();
        p.finish();

        PoolSnapper s = p.snapper();
        TimelockLocker l = p.locker();
        PlatformSupply ps = PlatformSupply(p.platformSupply());
        TimelockLocker sl = std.locker();
        PlatformSupply sps = PlatformSupply(std.platformSupply());

        // Same three CREATE nonces as the standard constructor, in the same order.
        assertEq(address(s), vm.computeCreateAddress(address(p), 1), "snapper at nonce 1");
        assertEq(address(l), vm.computeCreateAddress(address(p), 2), "locker at nonce 2");
        assertEq(address(ps), vm.computeCreateAddress(address(p), 3), "vault at nonce 3");
        assertEq(address(std.snapper()), vm.computeCreateAddress(address(std), 1));
        assertEq(address(sl), vm.computeCreateAddress(address(std), 2));
        assertEq(address(sps), vm.computeCreateAddress(address(std), 3));
        assertEq(vm.getNonce(address(p)), vm.getNonce(address(std)), "same pad nonce after deployment");

        // Each child knows this pad as its pad, and carries the standard constructor's arguments.
        assertEq(s.pad(), address(p));
        assertEq(l.launchpad(), address(p));
        assertEq(ps.pad(), address(p));
        assertEq(l.owner(), sl.owner(), "locker owner = the deployer");
        assertEq(l.owner(), address(this));
        assertEq(l.protocolFeeRecipient(), sl.protocolFeeRecipient());
        assertEq(l.creatorFeeBps(), sl.creatorFeeBps());
        assertEq(l.creatorFeeBps(), 5000);
        assertEq(ps.supplyRecipient(), sps.supplyRecipient(), "supply recipient = the deployer");
        assertEq(ps.platformSupplyBps(), sps.platformSupplyBps());

        // The same code as the standard pad's children (the lengths; the bytes differ only in immutables).
        assertEq(address(s).code.length, address(std.snapper()).code.length);
        assertEq(address(l).code.length, address(sl).code.length);
        assertEq(address(ps).code.length, address(sps).code.length);

        // The constructor's standing approval reached the snapper that was created later.
        assertEq(IERC20(WETH).allowance(address(p), address(s)), type(uint256).max);
        assertEq(p.admin(), std.admin());
        assertEq(p.FEE_TIER(), std.FEE_TIER());
        assertEq(p.MIN_CURVE_VIRTUAL_BASE(), std.MIN_CURVE_VIRTUAL_BASE());
        assertTrue(p.quoteAllowed(WETH));
    }

    // ── nothing works between the halves ─────────────────────────────────────────────────

    function test_children_hold_no_code_until_finish() public {
        LaunchpadSplit p = _split();
        assertEq(address(p.snapper()).code.length, 0);
        assertEq(address(p.locker()).code.length, 0);
        assertEq(p.platformSupply().code.length, 0);
        assertEq(vm.getNonce(address(p)), 1, "the constructor created nothing");
        p.finish();
        assertGt(address(p.snapper()).code.length, 0);
        assertGt(address(p.locker()).code.length, 0);
        assertGt(p.platformSupply().code.length, 0);
        assertEq(vm.getNonce(address(p)), 4);
    }

    /// The same launch that succeeds after `finish` reverts before it, on both modes - and a reverted launch
    /// hands back the nonce its token CREATE took, so the children's addresses cannot be moved from outside.
    function test_no_launch_before_finish_curve() public {
        _noLaunchBeforeFinish(Launchpad.Mode.CURVE, true);
    }

    function test_no_launch_before_finish_direct_pool() public {
        _noLaunchBeforeFinish(Launchpad.Mode.V3LP, false);
    }

    function test_no_custom_curve_before_finish() public {
        LaunchpadSplit p = _split();
        p.setGraduator(address(new CurveGraduator(address(p), V2_FACTORY, GRAD_LP_SUPPLY, address(this))));
        uint256 snap = vm.snapshotState();
        p.finish();
        vm.prank(creator);
        assertTrue(p.launchCurve(_params(Launchpad.Mode.CURVE), 1 ether) != address(0), "works once finished");
        vm.revertToState(snap);
        vm.prank(creator);
        vm.expectRevert();
        p.launchCurve(_params(Launchpad.Mode.CURVE), 1 ether);
        assertEq(vm.getNonce(address(p)), 1);
    }

    function _noLaunchBeforeFinish(Launchpad.Mode mode, bool v2Venue) internal {
        LaunchpadSplit p = _split();
        if (v2Venue) p.setGraduator(address(new CurveGraduator(address(p), V2_FACTORY, GRAD_LP_SUPPLY, address(this))));

        uint256 snap = vm.snapshotState();
        p.finish();
        vm.prank(creator);
        assertTrue(p.launch(_params(mode)) != address(0), "the same launch works once finished");
        vm.revertToState(snap);

        vm.prank(creator);
        vm.expectRevert();
        p.launch(_params(mode));
        assertEq(vm.getNonce(address(p)), 1, "a reverted launch must not move the pad's nonce");

        // ...and the pad still finishes afterwards.
        p.finish();
        vm.prank(creator);
        assertTrue(p.launch(_params(mode)) != address(0));
    }

    // ── finish: the admin, once ──────────────────────────────────────────────────────────

    function test_finish_is_admin_only() public {
        LaunchpadSplit p = _split();
        vm.prank(address(0xBAD));
        vm.expectRevert(Launchpad.NotAdmin.selector);
        p.finish();
        assertEq(vm.getNonce(address(p)), 1);
        p.finish();
    }

    function test_finish_runs_once() public {
        LaunchpadSplit p = _split();
        p.finish();
        vm.expectRevert(Launchpad.Cfg.selector);
        p.finish();
        assertEq(vm.getNonce(address(p)), 4, "the failed second call created nothing");
    }

    /// If the pad's nonce is not where the constructor assumed, the children would land elsewhere: refused.
    function test_finish_refuses_children_at_other_addresses() public {
        LaunchpadSplit p = _split();
        vm.setNonce(address(p), 2);
        vm.expectRevert(Launchpad.Cfg.selector);
        p.finish();
    }

    /// The locker's own bound on the creator LP fee is checked by the first transaction, not discovered by
    /// the second.
    function test_constructor_refuses_a_creator_fee_the_locker_would_refuse() public {
        vm.expectRevert(Launchpad.Cfg.selector);
        new LaunchpadSplit(v3, WETH, feeRecipient, 100, 0, 10001, vaults, 0.4 ether);
    }

    // ── a finished split pad trades ──────────────────────────────────────────────────────

    function test_launch_buy_sell_on_a_finished_split_pad() public {
        LaunchpadSplit p = _split();
        p.finish();
        p.setGraduator(address(new CurveGraduator(address(p), V2_FACTORY, GRAD_LP_SUPPLY, address(this))));
        p.setV3lpOff();
        vm.prank(creator);
        address token = p.launch(_params(Launchpad.Mode.CURVE));

        address alice = address(0xA11CE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        IWETH9x(WETH).deposit{value: 1 ether}();
        IWETH9x(WETH).approve(address(p), type(uint256).max);
        uint256 got = p.buy(token, 0.5 ether, 0, type(uint256).max);
        assertGt(got, 0);
        IERC20(token).approve(address(p), type(uint256).max);
        uint256 back = p.sell(token, got / 2, 0, type(uint256).max);
        vm.stopPrank();
        assertGt(back, 0);
    }
}
