// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./DaoFixture.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

contract DaoLaunchpadTest is DaoFixture {
    // ─────────────────────────── fee split on real trades ───────────────────────────

    function test_routerDetectsTheFeeRouter() public view {
        assertTrue(router.feeCollector(), "router must hand fees to the FeeRouter");
        assertEq(router.platformFeeBps(), 100, "1% fee");
    }

    function test_buyWithReferrerSplitsTheOnePercentExactly() public {
        address token = _launch();
        vm.prank(alice);
        refs.bind(bob);

        _buy(alice, token, 1_000e6); // fee = 10 USDC
        address u = address(usdc);
        assertEq(fees.claimable(u, creator), 3e6, "creator 30%");
        assertEq(fees.claimable(u, bob), 1e6, "referrer 10%");
        assertEq(fees.holderPool(u, token), 2e6, "holders 20%");
        assertEq(fees.airdropPool(u), 0.5e6, "airdrop 5%");
        assertEq(fees.stakerPending(u), 2e6, "stakers 20%");
        assertEq(fees.treasuryPending(u), 1.5e6, "treasury 15%");
        assertEq(fees.owed(u), 10e6);
        assertEq(usdc.balanceOf(address(fees)), 10e6);
    }

    function test_noReferrerSendsTheReferrerSliceToTheAirdropPool() public {
        address token = _launch();
        _buy(carol, token, 1_000e6);
        assertEq(fees.airdropPool(address(usdc)), 1.5e6, "5% + the unclaimed 10%");
        assertEq(fees.claimable(address(usdc), address(0)), 0);
    }

    function test_sellsAreAttributedToo() public {
        address token = _launch();
        vm.prank(alice);
        refs.bind(bob);
        uint256 got = _buy(alice, token, 1_000e6);
        uint256 creatorBefore = fees.claimable(address(usdc), creator);
        _sell(alice, token, got / 2);
        assertGt(fees.claimable(address(usdc), creator), creatorBefore, "sell fee credited the creator");
        _assertSolvent();
        assertEq(usdc.balanceOf(address(fees)), fees.owed(address(usdc)), "every unit booked");
    }

    function test_creatorAndReferrerClaim() public {
        address token = _launch();
        vm.prank(alice);
        refs.bind(bob);
        _buy(alice, token, 1_000e6);

        vm.prank(creator);
        fees.claim(address(usdc));
        assertEq(usdc.balanceOf(creator), 3e6);
        // a relayer may pay the gas; the money still goes to bob
        vm.prank(carol);
        fees.claimFor(address(usdc), bob);
        assertEq(usdc.balanceOf(bob), 1e6);
        assertEq(usdc.balanceOf(carol), 0);
        _assertSolvent();
    }

    function test_aBrokenFeeRouterNeverStopsTrading() public {
        address token = _launch();
        // the DAO de-lists the router as a collector (or the FeeRouter is broken): collect reverts
        vm.prank(address(timelock));
        fees.setCollector(address(router), false);
        uint256 got = _buy(alice, token, 1_000e6);
        assertGt(got, 0, "trade still went through");
        assertEq(usdc.balanceOf(address(fees)), 10e6, "fee still arrived");
        assertEq(fees.unattributed(address(usdc)), 10e6, "as unattributed money");
        assertEq(usdc.allowance(address(router), address(fees)), 0, "no dangling allowance");
    }

    function test_onlyRoutersCanCollect() public {
        MockERC20(address(usdc)).mint(alice, 10e6);
        vm.startPrank(alice);
        usdc.approve(address(fees), 10e6);
        vm.expectRevert(FeeRouter.NotCollector.selector);
        fees.collect(address(usdc), address(0x1234), alice, 10e6);
        vm.stopPrank();
    }

    function test_plainRecipientKeepsTheOldBehaviour() public {
        address eoa = makeAddr("feeEoa");
        Launchpad p2 = new Launchpad(
            deployCode("UniswapV3Factory.sol:UniswapV3Factory"), address(usdc), eoa, 100, 0, 5000,
            address(new VaultFactory()), 1_000e6
        );
        DaoLaunchRouter r2 = new DaoLaunchRouter(address(p2.factory()), address(usdc), p2.FEE_TIER(), address(p2));
        assertFalse(r2.feeCollector(), "an EOA recipient must not switch the router to collect()");
    }

    // ─────────────────────────── distribute → stakers + treasury ───────────────────────────

    function test_distributeStreamsStakersAndPaysTreasury() public {
        address token = _launch();
        _stake(alice, 10_000_000e18);
        _buy(carol, token, 10_000e6); // fee 100: stakers 20, treasury 15
        uint256 tBefore = usdc.balanceOf(address(timelock));
        fees.distribute(address(usdc));
        assertEq(usdc.balanceOf(address(timelock)) - tBefore, 15e6, "treasury got 15%");
        assertEq(usdc.balanceOf(address(staking)), 20e6, "staking got 20%");

        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        uint256 r = staking.getReward();
        assertApproxEqAbs(r, 20e6, 1, "the only staker earns the whole stream");
        _assertSolvent();
    }

    function test_noStakersYetHoldsTheStakerSliceBooked() public {
        address token = _launch();
        _buy(carol, token, 10_000e6);
        fees.distribute(address(usdc));
        assertEq(fees.stakerPending(address(usdc)), 20e6, "waits for the first staker");
        assertEq(usdc.balanceOf(address(staking)), 0);
        _assertSolvent();
    }

    function test_unattributedMoneyIsSplitBetweenStakersTreasuryAirdrop() public {
        _stake(alice, 1e18);
        MockERC20(address(usdc)).mint(address(fees), 40e6); // e.g. LP fees from the locker
        fees.distribute(address(usdc));
        // stakers 2000 : treasury 1500 : airdrop 500 of 4000
        assertEq(usdc.balanceOf(address(staking)), 20e6);
        assertEq(fees.airdropPool(address(usdc)), 5e6);
        assertEq(usdc.balanceOf(address(timelock)), 15e6);
    }

    function test_distributeCannotBeSpammedToStallTheStream() public {
        address token = _launch();
        _stake(alice, 1e18);
        _buy(carol, token, 10_000e6);
        fees.distribute(address(usdc));
        uint256 finish = staking.periodFinish();
        _buy(carol, token, 10_000e6);
        vm.warp(block.timestamp + 10 minutes);
        fees.distribute(address(usdc)); // inside the hour: stakers' slice waits
        assertEq(staking.periodFinish(), finish, "stream not re-spread");
        assertEq(fees.stakerPending(address(usdc)), 20e6);
    }

    // ─────────────────────────── staking ───────────────────────────

    function test_lateStakerEarnsOnlyForTheTimeStaked() public {
        address token = _launch();
        _stake(alice, 1_000e18);
        _buy(carol, token, 10_000e6);
        fees.distribute(address(usdc)); // 20 USDC over 7 days
        vm.warp(block.timestamp + 7 days - 1 hours);
        _stake(bob, 1_000_000e18); // whale arrives one hour before the end
        vm.warp(block.timestamp + 1 hours);
        assertLt(staking.earned(bob), 0.2e6, "the late whale gets about one hour's share");
        assertGt(staking.earned(alice), 19.7e6);
    }

    function test_unstakeCooldownAndVotes() public {
        _stake(alice, 5_000e18);
        assertEq(staking.getVotes(alice), 5_000e18, "auto self-delegated");
        vm.prank(alice);
        staking.requestUnstake(2_000e18);
        assertEq(staking.getVotes(alice), 3_000e18, "votes drop at request");
        vm.prank(alice);
        vm.expectRevert(DaoStaking.CoolingDown.selector);
        staking.withdraw();
        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        staking.withdraw();
        assertEq(padToken.balanceOf(alice), 2_000e18);
    }

    function test_receiptIsNotTransferable() public {
        _stake(alice, 1e18);
        vm.prank(alice);
        vm.expectRevert(DaoStaking.NonTransferable.selector);
        staking.transfer(bob, 1e18);
    }

    function test_streamPausesWhileNobodyIsStaked() public {
        address token = _launch();
        _stake(alice, 1e18);
        _buy(carol, token, 10_000e6);
        fees.distribute(address(usdc));
        vm.warp(block.timestamp + 1 days);
        vm.startPrank(alice);
        staking.requestUnstake(1e18);
        staking.getReward();
        vm.stopPrank();
        uint256 paid = usdc.balanceOf(alice);
        vm.warp(block.timestamp + 3 days); // nobody staked for 3 days
        _stake(bob, 1e18);
        vm.warp(block.timestamp + 30 days);
        vm.prank(bob);
        staking.getReward();
        assertApproxEqAbs(paid + usdc.balanceOf(bob), 20e6, 2, "no reward stranded by the empty days");
    }

    // ─────────────────────────── epochs (holders + airdrop) ───────────────────────────

    function _epochSetup() internal returns (address token, bytes32 root, bytes32 leafA, bytes32 leafB) {
        token = _launch();
        _buy(alice, token, 10_000e6); // holders pool 20, airdrop 5+10
        leafA = _leaf(alice, 12e6);
        leafB = _leaf(bob, 8e6);
        root = _hashPair(leafA, leafB);
    }

    function _one(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function _oneU(uint256 a) internal pure returns (uint256[] memory r) {
        r = new uint256[](1);
        r[0] = a;
    }

    function test_epochPaysHoldersByProof() public {
        (address token, bytes32 root, bytes32 leafA, bytes32 leafB) = _epochSetup();
        vm.prank(poster);
        uint256 id = epochs.propose(address(usdc), root, 20e6, _one(token), _oneU(20e6), 0, "ipfs://epoch0");
        assertEq(fees.holderPool(address(usdc), token), 0);

        bytes32[] memory pA = new bytes32[](1);
        pA[0] = leafB;
        vm.expectRevert(EpochDistributor.NotClaimable.selector);
        epochs.claim(id, alice, 12e6, pA); // still inside the challenge window

        vm.warp(block.timestamp + 24 hours);
        epochs.claim(id, alice, 12e6, pA);
        assertEq(usdc.balanceOf(alice), 12e6);
        vm.expectRevert(EpochDistributor.AlreadyClaimed.selector);
        epochs.claim(id, alice, 12e6, pA);

        bytes32[] memory pB = new bytes32[](1);
        pB[0] = leafA;
        vm.expectRevert(EpochDistributor.BadProof.selector);
        epochs.claim(id, bob, 9e6, pB); // lying about the amount
        epochs.claim(id, bob, 8e6, pB);
        assertEq(usdc.balanceOf(bob), 8e6);
        _assertSolvent();
    }

    function test_epochCannotDrawMoreThanATokensOwnPool() public {
        (address token, bytes32 root,,) = _epochSetup();
        address other = _launch();
        _buy(carol, other, 100e6); // other's pool = 0.2
        address[] memory ts = new address[](1);
        ts[0] = other;
        vm.prank(poster);
        vm.expectRevert(FeeRouter.Insufficient.selector);
        epochs.propose(address(usdc), root, 20e6, ts, _oneU(20e6), 0, "");
        token; // the 20 USDC in `token`'s pool cannot pay `other`'s holders
    }

    function test_totalCannotExceedWhatWasDrawn() public {
        (address token, bytes32 root,,) = _epochSetup();
        vm.prank(poster);
        vm.expectRevert(EpochDistributor.Underfunded.selector);
        epochs.propose(address(usdc), root, 25e6, _one(token), _oneU(20e6), 0, "");
    }

    function test_vetoReturnsMoneyToTheSamePools() public {
        (address token, bytes32 root,,) = _epochSetup();
        uint256 air = fees.airdropPool(address(usdc));
        vm.prank(poster);
        uint256 id = epochs.propose(address(usdc), root, 20e6 + air, _one(token), _oneU(20e6), air, "");
        vm.prank(guardian);
        guardianC.vetoEpoch(id, _one(token), _oneU(20e6), air);
        assertEq(fees.holderPool(address(usdc), token), 20e6);
        assertEq(fees.airdropPool(address(usdc)), air);
        assertEq(usdc.balanceOf(address(epochs)), 0);
        _assertSolvent();
        assertEq(usdc.balanceOf(address(fees)), fees.owed(address(usdc)));
    }

    function test_vetoNeedsTheOriginalDrawAndTheWindow() public {
        (address token, bytes32 root,,) = _epochSetup();
        vm.prank(poster);
        uint256 id = epochs.propose(address(usdc), root, 20e6, _one(token), _oneU(20e6), 0, "");
        vm.prank(guardian);
        vm.expectRevert(EpochDistributor.BadEpoch.selector);
        guardianC.vetoEpoch(id, _one(token), _oneU(19e6), 0); // different arrays
        vm.prank(alice);
        vm.expectRevert(EpochDistributor.NotVetoer.selector);
        epochs.veto(id, _one(token), _oneU(20e6), 0);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(guardian);
        vm.expectRevert(EpochDistributor.BadEpoch.selector);
        guardianC.vetoEpoch(id, _one(token), _oneU(20e6), 0);
    }

    function test_overstatedTreeIsCappedByTotal() public {
        address token = _launch();
        _buy(alice, token, 10_000e6);
        // a bad tree promising 15 + 15 against a 20 total: second claimer is refused
        bytes32 la = _leaf(alice, 15e6);
        bytes32 lb = _leaf(bob, 15e6);
        vm.prank(poster);
        uint256 id = epochs.propose(address(usdc), _hashPair(la, lb), 20e6, _one(token), _oneU(20e6), 0, "");
        vm.warp(block.timestamp + 1 days);
        bytes32[] memory p = new bytes32[](1);
        p[0] = lb;
        epochs.claim(id, alice, 15e6, p);
        p[0] = la;
        vm.expectRevert(EpochDistributor.OverClaim.selector);
        epochs.claim(id, bob, 15e6, p);
    }

    function test_expiredEpochIsRecycledToFeeRouter() public {
        (address token, bytes32 root,,) = _epochSetup();
        vm.prank(poster);
        uint256 id = epochs.propose(address(usdc), root, 20e6, _one(token), _oneU(20e6), 0, "");
        vm.warp(block.timestamp + 24 hours + 180 days);
        epochs.sweepExpired(id);
        assertEq(fees.unattributed(address(usdc)), 20e6, "back as unattributed, re-split next distribute");
    }

    function test_daoFundedPlatformTokenAirdrop() public {
        // the DAO deposits platform tokens and posts a root with no fee draw
        vm.prank(community);
        padToken.transfer(address(epochs), 1_000e18);
        bytes32 la = _leaf(alice, 600e18);
        bytes32 lb = _leaf(bob, 400e18);
        address[] memory none = new address[](0);
        vm.prank(poster);
        uint256 id = epochs.propose(address(padToken), _hashPair(la, lb), 1_000e18, none, new uint256[](0), 0, "");
        assertEq(epochs.unallocated(address(padToken)), 0);
        vm.warp(block.timestamp + 1 days);
        bytes32[] memory p = new bytes32[](1);
        p[0] = lb;
        epochs.claim(id, alice, 600e18, p);
        assertEq(padToken.balanceOf(alice), 600e18);
        none;
    }

    // ─────────────────────────── referrals ───────────────────────────

    function test_referralRules() public {
        vm.prank(alice);
        vm.expectRevert(ReferralRegistry.SelfReferral.selector);
        refs.bind(alice);
        vm.prank(alice);
        refs.bind(bob);
        vm.prank(alice);
        vm.expectRevert(ReferralRegistry.AlreadyBound.selector);
        refs.bind(carol);
        vm.prank(bob);
        vm.expectRevert(ReferralRegistry.Cycle.selector);
        refs.bind(alice);
        assertEq(refs.referredCount(bob), 1);
    }

    function test_relayedBindingNeedsTheTradersSignature() public {
        (address trader, uint256 pk) = makeAddrAndKey("trader");
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(refs.BIND_TYPEHASH(), trader, bob, deadline));
        bytes32 digest = MessageHashUtils.toTypedDataHash(refs.domainSeparator(), structHash);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        // a stranger cannot bind the trader to carol with the trader's signature for bob
        vm.expectRevert(ReferralRegistry.BadSignature.selector);
        refs.bindFor(trader, carol, deadline, abi.encodePacked(r, s, v));
        refs.bindFor(trader, bob, deadline, abi.encodePacked(r, s, v));
        assertEq(refs.referrerOf(trader), bob);
    }

    // ─────────────────────────── split bounds + farming ───────────────────────────

    function test_splitMustKeepTheProtocolFloor() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(FeeRouter.BadSplit.selector);
        fees.setSplit(FeeRouter.Split(5000, 2000, 1000, 0, 1000, 1000)); // protocol only 20%
        vm.expectRevert(FeeRouter.BadSplit.selector);
        fees.setSplit(FeeRouter.Split(3000, 2000, 1000, 500, 2000, 1000)); // sums to 95%
        fees.setSplit(FeeRouter.Split(2500, 2500, 1000, 1500, 1500, 1000));
        vm.stopPrank();
    }

    function test_onlyTheTimelockGoverns() public {
        vm.expectRevert();
        fees.setSplit(_split());
        vm.expectRevert();
        fees.setCollector(alice, true);
        vm.expectRevert();
        epochs.setRoles(alice, alice);
    }

    /// The worst case for the DAO: one person is the creator, the sole holder, the trader
    /// AND the referrer (second wallet). For EVERY split the DAO is allowed to vote in, and
    /// any amount of volume, wash trading through the real pad must lose money - even when
    /// the farmer is credited the WHOLE holder pool and the WHOLE airdrop pool.
    function testFuzz_washTradingNeverPays(uint16 c, uint16 h, uint16 r, uint16 a, uint16 st, uint8 rounds) public {
        c = uint16(bound(c, 0, 5000));
        h = uint16(bound(h, 0, 5000));
        r = uint16(bound(r, 0, 2000));
        a = uint16(bound(a, 0, 2000));
        vm.assume(uint256(c) + h + r + a <= 7500);
        uint256 rest = 10_000 - uint256(c) - h - r - a;
        st = uint16(bound(st, 0, rest));
        vm.prank(address(timelock));
        fees.setSplit(FeeRouter.Split(c, h, r, a, st, uint16(rest - st)));

        address farmer = creator;
        address sybil = makeAddr("sybil");
        address token = _launch();
        vm.prank(farmer);
        refs.bind(sybil);

        uint256 start = 10_000e6;
        _fund(farmer, start);
        rounds = uint8(bound(rounds, 1, 20));
        for (uint256 i; i < rounds; ++i) {
            uint256 bal = usdc.balanceOf(farmer); // read BEFORE the prank, or the prank is spent on it
            vm.prank(farmer);
            uint256 got = router.buy(token, bal, 0, farmer, DL);
            _sell(farmer, token, got);
        }
        // everything the farmer could possibly get back
        address u = address(usdc);
        uint256 back = fees.claimable(u, farmer) + fees.claimable(u, sybil) + fees.holderPool(u, token)
            + fees.airdropPool(u);
        uint256 end_ = usdc.balanceOf(farmer) + back;
        assertLt(end_, start, "wash trading must never pay");
        // and at least a quarter of every fee is gone for good
        assertGe(fees.totalCollected(u) - back, fees.totalCollected(u) / 4 - 1);
    }

    function testFuzz_invalidSplitsAreRefused(uint16 c, uint16 h, uint16 r, uint16 a, uint16 st, uint16 t) public {
        uint256 sum = uint256(c) + h + r + a + st + t;
        bool ok = sum == 10_000 && c <= 5000 && h <= 5000 && r <= 2000 && a <= 2000 && uint256(st) + t >= 2500;
        vm.prank(address(timelock));
        if (!ok) vm.expectRevert(FeeRouter.BadSplit.selector);
        fees.setSplit(FeeRouter.Split(c, h, r, a, st, t));
    }

    // ─────────────────────────── governance end to end ───────────────────────────

    function test_daoChangesTheSplitThroughTheTimelock() public {
        _stake(alice, 50_000_000e18); // 5% of supply staked
        vm.warp(block.timestamp + 1);

        FeeRouter.Split memory next = FeeRouter.Split(2500, 2500, 1000, 500, 2000, 1500);
        address[] memory t = new address[](1);
        t[0] = address(fees);
        uint256[] memory v = new uint256[](1);
        bytes[] memory d = new bytes[](1);
        d[0] = abi.encodeCall(FeeRouter.setSplit, (next));
        string memory desc = "Holders 25%, creators 25%";

        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, desc);
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        governor.castVote(id, 1);
        vm.warp(block.timestamp + 5 days + 1);
        assertEq(uint256(governor.state(id)), uint256(IGovernor.ProposalState.Succeeded));
        governor.queue(t, v, d, keccak256(bytes(desc)));
        vm.expectRevert();
        governor.execute(t, v, d, keccak256(bytes(desc))); // timelock delay not over
        vm.warp(block.timestamp + 2 days);
        governor.execute(t, v, d, keccak256(bytes(desc)));
        (uint16 cr, uint16 ho,,,,) = fees.split();
        assertEq(cr, 2500);
        assertEq(ho, 2500);
    }

    function test_guardianCanCancelAQueuedProposal() public {
        _stake(alice, 50_000_000e18);
        vm.warp(block.timestamp + 1);
        address[] memory t = new address[](1);
        t[0] = address(fees);
        uint256[] memory v = new uint256[](1);
        bytes[] memory d = new bytes[](1);
        d[0] = abi.encodeCall(FeeRouter.setCollector, (alice, true)); // malicious: lets alice book fake trades
        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, "x");
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        governor.castVote(id, 1);
        vm.warp(block.timestamp + 5 days + 1);
        governor.queue(t, v, d, keccak256("x"));
        vm.prank(guardian);
        guardianC.cancel(t, v, d, 0, bytes20(address(governor)) ^ keccak256("x"));
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert();
        governor.execute(t, v, d, keccak256("x"));
        assertFalse(fees.isCollector(alice));
    }

    function test_flashStakeCannotVoteOnAnOpenProposal() public {
        _stake(alice, 50_000_000e18);
        vm.warp(block.timestamp + 1);
        address[] memory t = new address[](1);
        t[0] = address(fees);
        uint256[] memory v = new uint256[](1);
        bytes[] memory d = new bytes[](1);
        d[0] = abi.encodeCall(FeeRouter.setCollector, (alice, false));
        vm.prank(alice);
        uint256 id = governor.propose(t, v, d, "y");
        vm.warp(block.timestamp + 1 days + 1);
        _stake(bob, 300_000_000e18); // stakes after the snapshot
        vm.prank(bob);
        uint256 w = governor.castVote(id, 0);
        assertEq(w, 0, "votes are read at the snapshot");
    }

    function test_deployerKeepsNoPower() public view {
        assertEq(fees.owner(), address(timelock));
        assertEq(staking.owner(), address(timelock));
        assertEq(epochs.owner(), address(timelock));
        assertEq(pad.admin(), address(timelock));
        assertEq(pad.locker().owner(), address(timelock));
        assertFalse(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), address(this)));
        assertFalse(timelock.hasRole(timelock.PROPOSER_ROLE(), address(this)));
        assertEq(timelock.getMinDelay(), 2 days);
    }
}
