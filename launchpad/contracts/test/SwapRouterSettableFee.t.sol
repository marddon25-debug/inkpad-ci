// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";
import {CappedSwapRouter} from "../src/CappedSwapRouter.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// Owner decision 2026-10-17 #5: the new swap routers ship at 50 bps, the owner can move the fee (event), the hard
/// cap is 100 bps (constructor and setter), and a fee recipient that cannot receive is escrowed, never a revert.
contract SwapRouterSettableFeeTest is Test {
    address constant FEE = address(0xFEE);
    address constant ALICE = address(0xA11CE);
    IUniswapV3Factory factory;
    MockERC20 a;
    MockERC20 b;
    IUniswapV3Pool pool;
    ArcSwapRouter arc;
    CappedSwapRouter capped;

    event FeeBpsSet(uint16 oldBps, uint16 newBps);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        a = new MockERC20("A", "A", 18, 0);
        b = new MockERC20("B", "B", 18, 0);
        pool = IUniswapV3Pool(factory.createPool(address(a), address(b), 3000));
        pool.initialize(1 << 96);
        a.mint(address(this), 1e30);
        b.mint(address(this), 1e30);
        pool.mint(address(this), -887220, 887220, 1e24, "");
        arc = new ArcSwapRouter(address(factory), FEE, 50);
        capped = new CappedSwapRouter(address(factory), FEE, 50);
        a.mint(ALICE, 1e24);
        vm.startPrank(ALICE);
        a.approve(address(arc), type(uint256).max);
        a.approve(address(capped), type(uint256).max);
        vm.stopPrank();
    }

    function uniswapV3MintCallback(uint256 o0, uint256 o1, bytes calldata) external {
        address t0 = pool.token0();
        address t1 = t0 == address(a) ? address(b) : address(a);
        if (o0 > 0) IERC20(t0).transfer(msg.sender, o0);
        if (o1 > 0) IERC20(t1).transfer(msg.sender, o1);
    }

    function _swapBoth(uint256 amt) internal returns (uint256 feeArc, uint256 feeCap) {
        uint256 f0 = a.balanceOf(FEE);
        vm.prank(ALICE);
        arc.swap(address(a), address(b), 3000, amt, 1, ALICE, block.timestamp);
        feeArc = a.balanceOf(FEE) - f0;
        f0 = a.balanceOf(FEE);
        vm.prank(ALICE);
        capped.swap(address(a), address(b), 3000, amt, 1, ALICE, block.timestamp);
        feeCap = a.balanceOf(FEE) - f0;
    }

    function test_deployedAt50_settable_capped() public {
        (uint256 f1, uint256 f2) = _swapBoth(1e18);
        assertEq(f1, 5e15, "arc 50 bps");
        assertEq(f2, 5e15, "capped 50 bps");

        vm.expectEmit(address(arc));
        emit FeeBpsSet(50, 100);
        arc.setFeeBps(100);
        capped.setFeeBps(10);
        (f1, f2) = _swapBoth(1e18);
        assertEq(f1, 1e16, "arc moved to 100 bps");
        assertEq(f2, 1e15, "capped moved to 10 bps");

        vm.expectRevert(ArcSwapRouter.BadFee.selector);
        arc.setFeeBps(101);
        vm.expectRevert(CappedSwapRouter.BadFee.selector);
        capped.setFeeBps(101);
        vm.expectRevert(ArcSwapRouter.BadFee.selector);
        new ArcSwapRouter(address(factory), FEE, 101);
        vm.expectRevert(CappedSwapRouter.BadFee.selector);
        new CappedSwapRouter(address(factory), FEE, 101);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, ALICE));
        arc.setFeeBps(0);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, ALICE));
        capped.setFeeBps(0);

        arc.setFeeBps(0);
        (f1,) = _swapBoth(1e18);
        assertEq(f1, 0, "zero is allowed");
    }

    function test_twoStepOwnership() public {
        arc.transferOwnership(ALICE);
        assertEq(arc.owner(), address(this), "pending until accepted");
        vm.prank(ALICE);
        arc.acceptOwnership();
        vm.prank(ALICE);
        arc.setFeeBps(20);
        assertEq(arc.feeBps(), 20);
    }

    function test_blocklistedRecipient_escrowsNeverReverts() public {
        vm.mockCallRevert(address(a), abi.encodeWithSelector(IERC20.transfer.selector, FEE), "Blocked address");
        (uint256 f1, uint256 f2) = _swapBoth(1e18);
        assertEq(f1 + f2, 0);
        assertEq(arc.escrowedFee(address(a)), 5e15);
        assertEq(capped.escrowedFee(address(a)), 5e15);
        vm.expectRevert();
        arc.claimEscrow(address(a));
        vm.clearMockedCalls();
        arc.claimEscrow(address(a));
        capped.claimEscrow(address(a));
        assertEq(a.balanceOf(FEE), 1e16);
        vm.expectRevert(ArcSwapRouter.Zero.selector);
        arc.claimEscrow(address(a));
    }
}
