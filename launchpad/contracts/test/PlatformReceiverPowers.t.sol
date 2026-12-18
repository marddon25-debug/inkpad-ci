// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title PlatformReceiverPowers
/// @notice The platform owner's per-launch receiver powers (pad v3.1, 2026-10-15): reassign the
/// creator rewards (the creator's share of the locked LP's fees), reassign the creator tax, or hand
/// both to the token's COMMUNITY (holders at a snapshot claim pro rata, epoch by epoch).
/// The hard line under test as much as the powers: no new function moves, burns or withdraws
/// liquidity, touches a pool's reserves or a trader's funds, or changes who the locked principal is
/// released to.
contract PlatformReceiverPowersTest is Test {
    uint256 constant DL = type(uint256).max;
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;
    TimelockLocker locker;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address stranger = address(0xBAD);
    address newReceiver = address(0x4EC1);
    address h1 = address(0x1001);
    address h2 = address(0x1002);
    address h3 = address(0x1003);
    address h4 = address(0x1004);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 10, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        locker = pad.locker();
        locker.setCommunityImpl(address(new CommunityPool())); // this test contract is the platform owner
    }

    // ─── helpers ──────────────────────────────────────────────────────────────────────────

    function _p(Launchpad.Mode mode, uint16 tax, uint16 holdersBps) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "Recv", "RCV", "u", mode, Launchpad.Category.MEME, tax, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, holdersBps, 0, address(0)
        );
    }

    function _launch(Launchpad.Mode mode, uint16 tax, uint16 holdersBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(_p(mode, tax, holdersBps));
    }

    function _fund(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    /// buy and sell on the v3 pool through the router: LP fees + creator tax on both legs
    function _trade(address token, uint256 amt) internal {
        _fund(alice, amt);
        vm.startPrank(alice);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, amt, 0, alice, DL);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, got / 2, 0, alice, DL);
        vm.stopPrank();
    }

    function _leaf(address holder, uint256 weight) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(holder, weight))));
    }

    function _h(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    /// 4-leaf tree: holders h1..h4 with the given weights. Returns the root and each leaf's proof.
    function _tree(uint256[4] memory w) internal view returns (bytes32 root, bytes32[][] memory proofs) {
        bytes32[4] memory l = [_leaf(h1, w[0]), _leaf(h2, w[1]), _leaf(h3, w[2]), _leaf(h4, w[3])];
        bytes32 n01 = _h(l[0], l[1]);
        bytes32 n23 = _h(l[2], l[3]);
        root = _h(n01, n23);
        proofs = new bytes32[][](4);
        for (uint256 i; i < 4; i++) proofs[i] = new bytes32[](2);
        proofs[0][0] = l[1]; proofs[0][1] = n23;
        proofs[1][0] = l[0]; proofs[1][1] = n23;
        proofs[2][0] = l[3]; proofs[2][1] = n01;
        proofs[3][0] = l[2]; proofs[3][1] = n01;
    }

    function _holders() internal view returns (address[4] memory) {
        return [h1, h2, h3, h4];
    }

    struct LpState {
        uint128 positionLiquidity;
        uint128 poolLiquidity;
        uint160 sqrtPrice;
        uint256 poolToken;
        uint256 poolBase;
        address beneficiary;
        uint64 unlockTime;
    }

    function _lp(address token) internal view returns (LpState memory s) {
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        IUniswapV3Pool pool = IUniswapV3Pool(L.pool);
        (s.positionLiquidity,,,,) = pool.positions(keccak256(abi.encodePacked(address(locker), L.tickLower, L.tickUpper)));
        s.poolLiquidity = pool.liquidity();
        (s.sqrtPrice,,,,,,) = pool.slot0();
        s.poolToken = IERC20(token).balanceOf(L.pool);
        s.poolBase = weth.balanceOf(L.pool);
        (, s.beneficiary, s.unlockTime,,,) = locker.lockInfo(token);
    }

    function _assertLpSame(LpState memory a, LpState memory b) internal pure {
        assertEq(a.positionLiquidity, b.positionLiquidity, "locked position liquidity moved");
        assertEq(a.poolLiquidity, b.poolLiquidity, "pool liquidity moved");
        assertEq(a.sqrtPrice, b.sqrtPrice, "pool price moved");
        assertEq(a.poolToken, b.poolToken, "pool token reserve moved");
        assertEq(a.poolBase, b.poolBase, "pool base reserve moved");
        assertEq(a.beneficiary, b.beneficiary, "principal beneficiary moved");
        assertEq(a.unlockTime, b.unlockTime, "unlock time moved");
    }

    // ─── owner-only ───────────────────────────────────────────────────────────────────────

    function test_every_power_is_platform_owner_only() public {
        address token = _launch(Launchpad.Mode.V3LP, 100, 0);
        vm.startPrank(stranger);
        vm.expectRevert();
        locker.setCreatorReceiver(token, stranger);
        vm.expectRevert();
        locker.setTaxReceiver(token, stranger);
        vm.expectRevert();
        locker.setCommunity(token, bytes32(uint256(1)), 1, "x");
        vm.stopPrank();
        // the creator cannot use them either
        vm.prank(creator);
        vm.expectRevert();
        locker.setTaxReceiver(token, creator);
        // nobody but the locker reaches the token's or the vault's hooks - not even the owner
        vm.expectRevert(LaunchToken.NotLaunchpad.selector);
        LaunchToken(token).setTaxReceiver(address(this), false);
        address vtoken = _launch(Launchpad.Mode.V3LP, 100, 5000);
        address vault = pad.vaultOf(vtoken);
        vm.expectRevert(bytes("vault: not locker"));
        RewardsVault(vault).setPayee(address(this));
        // and a pool's epochs open only through the locker
        locker.setCommunity(token, bytes32(uint256(1)), 1, "x");
        (,,,, address pool) = locker.receiverOf(token);
        vm.expectRevert(CommunityPool.NotHub.selector);
        CommunityPool(pool).startEpoch(bytes32(uint256(2)), 1);
        // the implementation is wired once
        vm.expectRevert(bytes("locker: impl"));
        locker.setCommunityImpl(address(1));
    }

    // ─── creator rewards (LP-fee share) ───────────────────────────────────────────────────

    function test_setCreatorReceiver_moves_the_fee_share_never_the_principal() public {
        address token = _launch(Launchpad.Mode.V3LP, 0, 0);
        LpState memory before = _lp(token);
        vm.expectEmit(true, false, false, true, address(locker));
        emit TimelockLocker.CreatorReceiverChanged(token, address(0), newReceiver, TimelockLocker.ReceiverMode.REASSIGNED);
        locker.setCreatorReceiver(token, newReceiver);
        _assertLpSame(before, _lp(token));

        (address cr, TimelockLocker.ReceiverMode cm,,,) = locker.receiverOf(token);
        assertEq(cr, newReceiver);
        assertEq(uint8(cm), uint8(TimelockLocker.ReceiverMode.REASSIGNED));

        _trade(token, 5 ether);
        locker.collectFees(token);
        assertGt(weth.balanceOf(newReceiver) + IERC20(token).balanceOf(newReceiver), 0, "fee share reached the new receiver");
        assertEq(weth.balanceOf(creator), 0, "creator got no fee share");

        // the lock still releases principal to the CREATOR, after the timelock, and only then
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(token);
        vm.warp(block.timestamp + 366 days);
        locker.unlock(token);
        assertEq(IERC20(token).balanceOf(newReceiver) > 0 || weth.balanceOf(newReceiver) > 0, true);
        assertGt(IERC20(token).balanceOf(creator), 0, "principal went to the creator, not the new receiver");

        // back to the creator
        address t2 = _launch(Launchpad.Mode.V3LP, 0, 0);
        locker.setCreatorReceiver(t2, newReceiver);
        locker.setCreatorReceiver(t2, address(0));
        (cr, cm,,,) = locker.receiverOf(t2);
        assertEq(cr, creator);
        assertEq(uint8(cm), uint8(TimelockLocker.ReceiverMode.CREATOR));
    }

    // ─── creator tax ──────────────────────────────────────────────────────────────────────

    function test_setTaxReceiver_without_a_vault_moves_the_token_and_curve_tax() public {
        // curve launch with a 1% creator tax: the curve's tax AND (after graduation) the token levy
        address token = _launch(Launchpad.Mode.CURVE, 100, 0);
        vm.expectEmit(true, false, false, true, address(locker));
        emit TimelockLocker.TaxReceiverChanged(token, creator, newReceiver, TimelockLocker.ReceiverMode.REASSIGNED);
        locker.setTaxReceiver(token, newReceiver);
        assertEq(LaunchToken(token).treasury(), newReceiver);

        _fund(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), 1 ether);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        assertGt(IERC20(token).balanceOf(newReceiver), 0, "curve tax reached the new receiver");
        assertEq(IERC20(token).balanceOf(creator), 0, "the creator got none");

        // back to the creator
        locker.setTaxReceiver(token, address(0));
        assertEq(LaunchToken(token).treasury(), creator);
    }

    function test_setTaxReceiver_with_a_vault_moves_only_the_creator_slice() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 5000); // 2% tax, half to holders
        RewardsVault vault = RewardsVault(pad.vaultOf(token));
        locker.setTaxReceiver(token, newReceiver);
        assertEq(vault.payee(), newReceiver);
        assertEq(vault.creator(), creator, "the creator keeps the creator role");
        (,, address tr,,) = locker.receiverOf(token);
        assertEq(tr, newReceiver);

        _trade(token, 5 ether);
        uint256 credBefore = IERC20(token).balanceOf(creator);
        vault.distribute();
        assertGt(IERC20(token).balanceOf(newReceiver) + weth.balanceOf(newReceiver), 0, "creator slice reached the payee");
        assertEq(IERC20(token).balanceOf(creator), credBefore, "creator got no tax slice");
    }

    // ─── community ────────────────────────────────────────────────────────────────────────

    function _community(address token, uint256[4] memory w, string memory ref)
        internal
        returns (CommunityPool pool, uint256 epoch, bytes32[][] memory proofs)
    {
        bytes32 root;
        (root, proofs) = _tree(w);
        address p;
        (p, epoch) = locker.setCommunity(token, root, w[0] + w[1] + w[2] + w[3], ref);
        pool = CommunityPool(p);
    }

    function test_community_claims_sum_exactly_to_what_accrued() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 0);
        LpState memory before = _lp(token);
        (CommunityPool pool, uint256 e, bytes32[][] memory proofs) = _community(token, [uint256(1), 2, 3, 4], "ipfs://snap1");
        _assertLpSame(before, _lp(token)); // setCommunity itself moved nothing
        assertEq(e, 1);
        (address cr, TimelockLocker.ReceiverMode cm, address tr, TimelockLocker.ReceiverMode tm, address p) = locker.receiverOf(token);
        assertEq(cr, address(pool));
        assertEq(tr, address(pool));
        assertEq(p, address(pool));
        assertEq(uint8(cm), uint8(TimelockLocker.ReceiverMode.COMMUNITY));
        assertEq(uint8(tm), uint8(TimelockLocker.ReceiverMode.COMMUNITY));

        // exact: an amount the weights divide (10 parts)
        _fund(address(this), 10 ether);
        weth.transfer(address(pool), 10 ether);
        assertEq(pool.accrued(1, 1), 10 ether);
        address[4] memory hs = _holders();
        uint256 paid;
        for (uint256 i; i < 4; i++) {
            (, uint256 q) = pool.claim(1, hs[i], i + 1, proofs[i]);
            paid += q;
        }
        assertEq(paid, 10 ether, "claims sum exactly to the accrued amount");
        assertEq(weth.balanceOf(address(pool)), 0);

        // real flow: trading tax + LP fees accrue to the pool; holders claim all of it (rounding
        // leaves at most one wei per holder)
        _trade(token, 5 ether);
        locker.collectFees(token);
        uint256 accT = pool.accrued(1, 0);
        uint256 accQ = pool.accrued(1, 1) - 10 ether;
        assertGt(accT, 0, "token tax + token-side fees accrued");
        assertGt(accQ, 0, "quote-side LP fees accrued");
        uint256 sumT;
        uint256 sumQ;
        for (uint256 i; i < 4; i++) {
            (uint256 t, uint256 q) = pool.claim(1, hs[i], i + 1, proofs[i]);
            sumT += t;
            sumQ += q;
        }
        assertLe(sumT, accT);
        assertLe(accT - sumT, 4, "token: all but rounding dust");
        assertLe(sumQ, accQ);
        assertLe(accQ - sumQ, 4, "quote: all but rounding dust");
    }

    function test_double_claim_and_bad_proofs_are_refused() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 0);
        (CommunityPool pool,, bytes32[][] memory proofs) = _community(token, [uint256(1), 2, 3, 4], "ipfs://snap1");
        _fund(address(this), 10 ether);
        weth.transfer(address(pool), 10 ether);

        pool.claim(1, h2, 2, proofs[1]);
        vm.expectRevert(CommunityPool.NothingToClaim.selector);
        pool.claim(1, h2, 2, proofs[1]); // double claim
        vm.expectRevert(CommunityPool.BadProof.selector);
        pool.claim(1, h2, 4, proofs[1]); // inflated weight
        vm.expectRevert(CommunityPool.BadProof.selector);
        pool.claim(1, alice, 2, proofs[1]); // not in the snapshot
        vm.expectRevert(CommunityPool.BadProof.selector);
        pool.claim(1, h1, 1, proofs[1]); // someone else's proof
        vm.expectRevert(CommunityPool.BadEpoch.selector);
        pool.claim(2, h1, 1, proofs[0]); // no such epoch
        assertEq(weth.balanceOf(h2), 2 ether);
    }

    function test_resnapshot_starts_an_epoch_and_the_old_one_stays_claimable() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 0);
        (CommunityPool pool,, bytes32[][] memory p1) = _community(token, [uint256(1), 1, 1, 1], "ipfs://snap1");
        _fund(address(this), 20 ether);
        weth.transfer(address(pool), 4 ether); // epoch 1 accrues 4

        // re-snapshot: epoch 2 with other weights
        (CommunityPool same, uint256 e2, bytes32[][] memory p2) = _community(token, [uint256(0), 0, 1, 3], "ipfs://snap2");
        assertEq(address(same), address(pool), "one pool per launch");
        assertEq(e2, 2);
        weth.transfer(address(pool), 8 ether); // epoch 2 accrues 8
        assertEq(pool.accrued(1, 1), 4 ether, "epoch 1 frozen at re-snapshot");
        assertEq(pool.accrued(2, 1), 8 ether);

        // epoch 1: each of the four takes 1
        address[4] memory hs = _holders();
        for (uint256 i; i < 4; i++) pool.claim(1, hs[i], 1, p1[i]);
        // epoch 2: h3 2, h4 6; h1/h2 (weight 0) get nothing
        pool.claim(2, h3, 1, p2[2]);
        pool.claim(2, h4, 3, p2[3]);
        vm.expectRevert(CommunityPool.NothingToClaim.selector);
        pool.claim(2, h1, 0, p2[0]);
        assertEq(weth.balanceOf(h1), 1 ether);
        assertEq(weth.balanceOf(h3), 1 ether + 2 ether);
        assertEq(weth.balanceOf(h4), 1 ether + 6 ether);
        assertEq(weth.balanceOf(address(pool)), 0);

        // leaving community mode closes the open epoch; what it accrued stays claimable
        weth.transfer(address(pool), 4 ether);
        locker.setCreatorReceiver(token, creator);
        assertTrue(pool.open(), "tax still points at the community: epoch stays open");
        locker.setTaxReceiver(token, address(0));
        assertFalse(pool.open(), "neither stream is community: epoch closed");
        assertEq(pool.accrued(2, 1), 12 ether);
        pool.claim(2, h4, 3, p2[3]);
        assertEq(weth.balanceOf(h4), 1 ether + 6 ether + 3 ether);
    }

    function test_an_oversized_snapshot_cannot_drain_another_epoch() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 0);
        // weights sum to 10 but the owner commits total = 5: claims are still capped at what the
        // epoch accrued
        (bytes32 root, bytes32[][] memory proofs) = _tree([uint256(1), 2, 3, 4]);
        (address p,) = locker.setCommunity(token, root, 5, "bad");
        CommunityPool pool = CommunityPool(p);
        _fund(address(this), 10 ether);
        weth.transfer(p, 10 ether);
        address[4] memory hs = _holders();
        uint256 paid;
        for (uint256 i; i < 4; i++) {
            try pool.claim(1, hs[i], i + 1, proofs[i]) returns (uint256, uint256 q) { paid += q; } catch {}
        }
        assertEq(paid, 10 ether, "never more than the epoch accrued");
    }

    // ─── the hard line ────────────────────────────────────────────────────────────────────

    function test_no_power_touches_liquidity_reserves_or_the_principal_beneficiary() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 0);
        _trade(token, 3 ether);
        LpState memory before = _lp(token);
        uint256 aliceT = IERC20(token).balanceOf(alice);
        uint256 aliceB = weth.balanceOf(alice);

        locker.setCreatorReceiver(token, newReceiver);
        _assertLpSame(before, _lp(token));
        locker.setTaxReceiver(token, newReceiver);
        _assertLpSame(before, _lp(token));
        (bytes32 root,) = _tree([uint256(1), 2, 3, 4]);
        locker.setCommunity(token, root, 10, "s1");
        _assertLpSame(before, _lp(token));
        locker.setCommunity(token, root, 10, "s2");
        _assertLpSame(before, _lp(token));
        locker.setCreatorReceiver(token, address(0));
        locker.setTaxReceiver(token, address(0));
        _assertLpSame(before, _lp(token));

        assertEq(IERC20(token).balanceOf(alice), aliceT, "a trader's tokens moved");
        assertEq(weth.balanceOf(alice), aliceB, "a trader's base moved");
        // nothing in the pool or the locker can be pulled by the owner before the timelock
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(token);
    }

    function test_vault_launch_community_routes_the_creator_slice_to_the_pool() public {
        address token = _launch(Launchpad.Mode.V3LP, 200, 5000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));
        (CommunityPool pool,,) = _community(token, [uint256(1), 1, 1, 1], "s");
        assertEq(vault.payee(), address(pool));
        assertTrue(vault.excluded(address(pool)), "the pool earns no holder dividends");
        _trade(token, 5 ether);
        vault.distribute();
        locker.collectFees(token);
        assertGt(pool.accrued(1, 0) + pool.accrued(1, 1), 0, "creator slice + LP share reached the pool");
    }
}
