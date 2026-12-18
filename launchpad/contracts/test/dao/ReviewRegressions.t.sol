// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./DaoFixture.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {DeployDaoPad} from "../../script/DeployDaoPad.s.sol";

interface IV3PoolOwner {
    function setFeeProtocol(uint8 feeProtocol0, uint8 feeProtocol1) external;
    function collectProtocol(address recipient, uint128 amount0Requested, uint128 amount1Requested)
        external
        returns (uint128, uint128);
    function factory() external view returns (address);
}

interface IV3FactoryOwner {
    function owner() external view returns (address);
}

/// Regression tests for the six findings of the 2026-10-15 adversarial review. Each one was
/// first reproduced as a working exploit; each test here asserts the fix holds.
contract ReviewRegressionTest is DaoFixture {
    // F1 - an idle gap that runs PAST periodFinish must not strand the unstreamed remainder
    function test_F1_idlePastFinishStillPaysEverything() public {
        address token = _launch();
        _stake(alice, 1e18);
        _buy(carol, token, 10_000e6); // stakers slice = 20 USDC
        fees.distribute(address(usdc));
        vm.warp(block.timestamp + 1 days);
        vm.startPrank(alice);
        staking.requestUnstake(1e18);
        staking.getReward();
        vm.stopPrank();
        vm.warp(block.timestamp + 20 days); // nobody staked until well past the old finish
        _stake(bob, 1e18);
        vm.warp(block.timestamp + 60 days);
        vm.prank(bob);
        staking.getReward();
        assertApproxEqAbs(usdc.balanceOf(alice) + usdc.balanceOf(bob), 20e6, 2, "every unit paid out");
        assertLe(usdc.balanceOf(address(staking)), 2, "nothing stranded");
    }

    function _removalBatch() internal returns (address[] memory t, uint256[] memory v, bytes[] memory d) {
        t = new address[](2);
        t[0] = address(timelock);
        t[1] = address(epochs);
        v = new uint256[](2);
        d = new bytes[](2);
        d[0] = abi.encodeCall(timelock.revokeRole, (timelock.CANCELLER_ROLE(), address(guardianC)));
        d[1] = abi.encodeCall(EpochDistributor.setRoles, (poster, makeAddr("newGuardian")));
    }

    // F2 - the guardian cannot cancel its own removal, and its timelock veto expires
    function test_F2_daoCanAlwaysRemoveTheGuardian() public {
        _stake(alice, 50_000_000e18);
        vm.warp(block.timestamp + 1);
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _removalBatch();
        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, "remove guardian");
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        governor.castVote(id, 1);
        vm.warp(block.timestamp + 5 days + 1);
        governor.queue(t, v, d, keccak256("remove guardian"));
        vm.prank(guardian);
        vm.expectRevert(Guardian.SelfProtection.selector);
        guardianC.cancel(t, v, d, 0, bytes20(address(governor)) ^ keccak256("remove guardian"));
        vm.warp(block.timestamp + 2 days);
        governor.execute(t, v, d, keccak256("remove guardian"));
        assertFalse(timelock.hasRole(timelock.CANCELLER_ROLE(), address(guardianC)));
        assertEq(epochs.guardian(), makeAddr("newGuardian"));
    }

    function test_F2_guardianVetoOverProposalsSunsets() public {
        _stake(alice, 50_000_000e18);
        vm.warp(block.timestamp + 1);
        address[] memory t = new address[](1);
        t[0] = address(fees);
        uint256[] memory v = new uint256[](1);
        bytes[] memory d = new bytes[](1);
        d[0] = abi.encodeCall(FeeRouter.setCollector, (alice, false));
        vm.warp(guardianC.sunset());
        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, "late");
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        governor.castVote(id, 1);
        vm.warp(block.timestamp + 5 days + 1);
        governor.queue(t, v, d, keccak256("late"));
        vm.prank(guardian);
        vm.expectRevert(Guardian.Expired.selector);
        guardianC.cancel(t, v, d, 0, bytes20(address(governor)) ^ keccak256("late"));
    }

    function test_F2_onlyTheSignerActsAndOnlyTheDaoReplacesIt() public {
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _removalBatch();
        vm.prank(alice);
        vm.expectRevert(Guardian.NotSigner.selector);
        guardianC.cancel(t, v, d, 0, 0);
        vm.prank(guardian);
        vm.expectRevert(Guardian.NotTimelock.selector);
        guardianC.setSigner(alice);
        vm.prank(address(timelock));
        guardianC.setSigner(alice);
        assertEq(guardianC.signer(), alice);
    }

    // F3 + F4 - mainnet refuses default roles; testnet defaults leave the deployer no cancel power
    function test_F3_mainnetRefusesDefaultRoles() public {
        DeployDaoPad s = new DeployDaoPad();
        address d = address(0xD);
        address g = address(0x6);
        address p = address(0x9);
        address l = address(0x1);
        vm.expectRevert(bytes("mainnet: roles must not be the deployer"));
        s.checkRoles(true, d, d, d, d); // every role defaulted to the deployer
        vm.expectRevert(bytes("mainnet: guardian and epoch poster must be different keys"));
        s.checkRoles(true, d, g, g, l);
        vm.expectRevert(bytes("mainnet: liquidity wallet must be its own key"));
        s.checkRoles(true, d, g, p, g);
        s.checkRoles(true, d, g, p, l); // independent keys pass
        s.checkRoles(false, d, d, d, d); // testnets may use one wallet
    }

    function test_F3_deployerKeepsNoCancelAndGuardianIsTheContract() public {
        D memory x = _deployWithDefaults(990003);
        assertFalse(x.timelock.hasRole(x.timelock.CANCELLER_ROLE(), x.deployer), "deployer cannot cancel");
        assertTrue(x.timelock.hasRole(x.timelock.CANCELLER_ROLE(), address(x.guardian)));
        assertEq(x.epochs.guardian(), address(x.guardian));
    }

    function test_F4_quorumFloorStopsAThinStakeTakeover() public {
        _stake(alice, 5_000_000e18); // the only staker, but under the 10M floor
        vm.warp(block.timestamp + 1);
        address[] memory t = new address[](1);
        t[0] = address(padToken);
        uint256[] memory v = new uint256[](1);
        bytes[] memory d = new bytes[](1);
        d[0] = abi.encodeCall(IERC20.transfer, (alice, 1));
        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, "grab");
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        governor.castVote(id, 1);
        vm.warp(block.timestamp + 5 days + 1);
        assertEq(uint256(governor.state(id)), uint256(IGovernor.ProposalState.Defeated), "100% of a thin stake is not enough");
    }

    // F5 - a self-deployed factory belongs to the timelock, so nobody can switch on protocol fees
    function test_F5_selfDeployedFactoryIsHandedToTheTimelock() public {
        D memory x = _deployWithDefaults(990005);
        assertEq(IV3FactoryOwner(x.factory).owner(), address(x.timelock));
        address token = _launchOn(x);
        IV3PoolOwner pool = IV3PoolOwner(x.pad.poolOf(token)); // read first: a prank is spent on the next call
        vm.prank(x.deployer);
        vm.expectRevert();
        pool.setFeeProtocol(4, 4);
    }

    // F6 - the creator's atomic opening buy credits the creator's referrer
    function test_F6_openingBuyPaysTheBuyersReferrer() public {
        vm.prank(creator);
        refs.bind(bob);
        Launchpad.LaunchParams memory p = Launchpad.LaunchParams(
            "Meme", "MEME", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0,
            address(0), 0, 0, 0, address(0)
        );
        _fund(creator, 10_000e6);
        vm.prank(creator);
        pad.launchAndBuyV3(p, 10_000e6, 1, DL); // fee 100 USDC
        assertEq(fees.claimable(address(usdc), bob), 10e6, "bob gets the 10% referrer slice");
        assertEq(fees.airdropPool(address(usdc)), 5e6);
    }

    // sweeping an expired DAO-funded epoch leaves the tokens with the DAO, not in the fee pools
    function test_expiredDaoFundedEpochStaysUnallocated() public {
        vm.prank(community);
        padToken.transfer(address(epochs), 1_000e18);
        vm.prank(poster);
        uint256 id = epochs.propose(address(padToken), _leaf(alice, 1_000e18), 1_000e18, new address[](0), new uint256[](0), 0, "");
        vm.warp(block.timestamp + 1 days + 180 days);
        epochs.sweepExpired(id);
        assertEq(epochs.unallocated(address(padToken)), 1_000e18);
        assertEq(padToken.balanceOf(address(fees)), 0);
    }

    // ───────────────────────── deploy-script defaults ─────────────────────────
    struct D {
        address deployer;
        address factory;
        PadToken token;
        DaoStaking staking;
        PadGovernor governor;
        TimelockController timelock;
        FeeRouter fees;
        EpochDistributor epochs;
        Launchpad pad;
        DaoLaunchRouter router;
        Guardian guardian;
    }

    uint256 constant PK = 0xA11CE5EED;

    /// Runs script/DeployDaoPad.s.sol with ONLY the required env (PRIVATE_KEY + BASE_ASSET),
    /// i.e. every optional role/wallet at its default, and reads back its deployment JSON.
    function _deployWithDefaults(uint256 cid) internal returns (D memory x) {
        vm.chainId(cid);
        vm.setEnv("PRIVATE_KEY", vm.toString(bytes32(PK)));
        vm.setEnv("BASE_ASSET", vm.toString(address(usdc)));
        DeployDaoPad s = new DeployDaoPad();
        s.run();
        string memory path = string.concat("deployments/dao-", vm.toString(cid), ".json");
        string memory j = vm.readFile(path);
        vm.removeFile(path);
        x.deployer = vm.addr(PK);
        x.factory = vm.parseJsonAddress(j, ".factory");
        x.token = PadToken(vm.parseJsonAddress(j, ".padToken"));
        x.staking = DaoStaking(vm.parseJsonAddress(j, ".staking"));
        x.governor = PadGovernor(payable(vm.parseJsonAddress(j, ".governor")));
        x.timelock = TimelockController(payable(vm.parseJsonAddress(j, ".timelock")));
        x.fees = FeeRouter(vm.parseJsonAddress(j, ".feeRouter"));
        x.epochs = EpochDistributor(vm.parseJsonAddress(j, ".epochDistributor"));
        x.pad = Launchpad(vm.parseJsonAddress(j, ".launchpad"));
        x.router = DaoLaunchRouter(vm.parseJsonAddress(j, ".router"));
        x.guardian = Guardian(vm.parseJsonAddress(j, ".guardian"));
    }

    function _launchOn(D memory x) internal returns (address token) {
        Launchpad.LaunchParams memory p = Launchpad.LaunchParams(
            "Meme", "MEME", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0,
            address(0), 0, 0, 0, address(0)
        );
        vm.prank(creator);
        token = x.pad.launch(p);
    }

    function _buyOn(D memory x, address who, address token, uint256 amt) internal returns (uint256) {
        MockERC20(address(usdc)).mint(who, amt);
        vm.startPrank(who);
        usdc.approve(address(x.router), amt);
        uint256 got = x.router.buy(token, amt, 0, who, DL);
        vm.stopPrank();
        return got;
    }

}
