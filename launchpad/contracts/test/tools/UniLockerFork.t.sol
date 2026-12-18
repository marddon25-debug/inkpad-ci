// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UniLocker} from "../../src/tools/UniLocker.sol";

interface INpm {
    function totalSupply() external view returns (uint256);
    function tokenByIndex(uint256) external view returns (uint256);
    function ownerOf(uint256) external view returns (address);
    function approve(address, uint256) external;
}

/// UniLocker on a fork of a real chain, deployed the way the page does it (the deterministic CREATE2 deployer, the
/// exact initcode the site ships). Skipped unless FORK_URL is set; script/tools/fork-locker.mjs runs it per chain.
/// Env: FORK_URL, LOCKER_INITCODE, TOOLS_SALT, LOCKER_ADDRESS, and optionally USDC, USDT (no-return approve token),
/// NPM (a Uniswap v3 position manager).
contract UniLockerForkTest is Test {
    using SafeERC20 for IERC20;

    address constant DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    UniLocker locker;
    address alice = makeAddr("fork-alice");
    address eve = makeAddr("fork-eve");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) { vm.skip(true); return; }
        vm.createSelectFork(url);
        address want = vm.envAddress("LOCKER_ADDRESS");
        if (want.code.length == 0) {
            assertGt(DEPLOYER.code.length, 0, "no CREATE2 deployer on this chain");
            (bool ok,) = DEPLOYER.call(bytes.concat(vm.envBytes32("TOOLS_SALT"), vm.envBytes("LOCKER_INITCODE")));
            assertTrue(ok, "deploy call failed");
        }
        assertGt(want.code.length, 0, "locker not at the predicted address");
        locker = UniLocker(want);
    }

    function test_fork_deployedAtPredictedAddress() public view {
        assertEq(locker.KIND_TOKEN(), 0);
        assertEq(locker.KIND_NFT(), 1);
    }

    /// cliff + vesting + early refusal + extend + transfer, with the chain's real USDC
    function test_fork_usdc() public {
        address usdc = vm.envOr("USDC", address(0));
        if (usdc == address(0)) { vm.skip(true); return; }
        _tokenPaths(IERC20(usdc), 1_000 * 1e6);
    }

    /// USDT on Ethereum: approve/transfer return nothing; SafeERC20 must cope
    function test_fork_usdt() public {
        address usdt = vm.envOr("USDT", address(0));
        if (usdt == address(0)) { vm.skip(true); return; }
        _tokenPaths(IERC20(usdt), 1_000 * 1e6);
    }

    function _tokenPaths(IERC20 t, uint256 amt) internal {
        deal(address(t), alice, amt * 2);
        vm.startPrank(alice);
        t.forceApprove(address(locker), type(uint256).max);
        uint64 now_ = uint64(block.timestamp);
        // cliff: nothing before the date, everything at it
        uint256 cliff = locker.lockToken(address(t), amt, alice, now_ + 1 days, now_ + 1 days);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.withdraw(cliff);
        // vesting over 100 s
        uint256 vest = locker.lockToken(address(t), amt, alice, now_, now_ + 100);
        vm.stopPrank();
        assertEq(t.balanceOf(alice), 0);
        assertEq(locker.lockInfo(cliff).amount, amt, "recorded what arrived");
        // only the beneficiary can act
        vm.prank(eve);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.withdraw(vest);
        // half way: half is claimable
        vm.warp(now_ + 50);
        assertEq(locker.claimable(vest), amt / 2);
        vm.prank(alice);
        assertEq(locker.withdraw(vest), amt / 2);
        // extend the vesting end; never pays more than vested
        vm.prank(alice);
        locker.extend(vest, now_ + 200);
        assertEq(locker.claimable(vest), 0, "extending re-spreads, nothing extra now");
        vm.prank(alice);
        vm.expectRevert(UniLocker.NotLater.selector);
        locker.extend(vest, now_ + 150);
        // transfer the cliff lock, then unlock it
        vm.prank(alice);
        locker.transferLock(cliff, eve);
        vm.warp(now_ + 1 days);
        vm.prank(alice);
        vm.expectRevert(UniLocker.NotBeneficiary.selector);
        locker.withdraw(cliff);
        vm.prank(eve);
        locker.withdraw(cliff);
        assertEq(t.balanceOf(eve), amt);
        vm.prank(alice);
        locker.withdraw(vest);
        assertEq(t.balanceOf(alice), amt, "vesting paid in full, exactly");
        vm.prank(alice);
        vm.expectRevert(UniLocker.NothingToWithdraw.selector);
        locker.withdraw(vest);
        console2.log("token paths ok", address(t));
    }

    /// a real Uniswap v3 position: lock, collect fees while locked, refused before the date, returned after
    function test_fork_v3Position() public {
        address npmA = vm.envOr("NPM", address(0));
        if (npmA == address(0)) { vm.skip(true); return; }
        INpm npm = INpm(npmA);
        uint256 id = npm.tokenByIndex(npm.totalSupply() - 1);
        address owner = npm.ownerOf(id);
        vm.startPrank(owner);
        npm.approve(address(locker), id);
        uint256 lid = locker.lockNft(npmA, id, alice, uint64(block.timestamp + 30 days));
        vm.stopPrank();
        assertEq(npm.ownerOf(id), address(locker));
        vm.startPrank(alice);
        // collecting can fail inside the pool for a token that refuses transfers ("TF"): that is the token, not the lock
        try locker.collectFees(lid) { console2.log("fees collected while locked"); } catch { console2.log("collect refused by the position's token"); }
        vm.expectRevert(UniLocker.StillLocked.selector);
        locker.withdraw(lid);
        vm.warp(block.timestamp + 30 days);
        locker.withdraw(lid);
        vm.stopPrank();
        assertEq(npm.ownerOf(id), alice);
        console2.log("v3 position ok", id);
    }
}
