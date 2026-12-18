// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../ArcV4Launcher.t.sol";

/// FiatToken-style blacklist (Arc USDC 0x3600.. is FiatToken v2: isBlacklisted/blacklister).
contract FiatBlacklistUSDC is MockERC20 {
    mapping(address => bool) public isBlacklisted;
    constructor() MockERC20("USD Coin", "USDC", 6, 0) {}
    function blacklist(address a) external { isBlacklisted[a] = true; }
    function unBlacklist(address a) external { isBlacklisted[a] = false; }
    function _update(address from, address to, uint256 v) internal override {
        require(!isBlacklisted[from] && !isBlacklisted[to], "Blacklistable: account is blacklisted");
        super._update(from, to, v);
    }
}

/// Internal audit 2026-10-16, reviewer (c) admin powers and takeover (ops/arc-alloc-2026-10-16/INTERNAL_AUDIT.md).
/// C-3 (= A-1/B-1) reverted every sell on PadFeeHook; on ArcFeeHook the sells go through and the cut is
/// escrowed. C-5 (Low, accepted, ops runbook) is asserted as the documented behaviour.
/// Run: FOUNDRY_PROFILE=execnew forge test --match-contract ArcAuditAdminTest -j 1
contract ArcAuditAdminTest is ArcV4LauncherTest {
    address internal constant BLK = address(0xB1AC);

    function _blacklistable() internal {
        FiatBlacklistUSDC b = new FiatBlacklistUSDC();
        vm.etch(ARC_USDC, address(b).code); // storage (balances) kept; blacklist map is a fresh slot
    }

    /// C-3: the owner's receiver power (or Circle blacklisting the creator) turns a launch buy-only.
    function test_revC_blacklistedTreasury_sellsSurvive() public needsCancun {
        _blacklistable();
        (address token,) = _launch(0);
        // a holder buys
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 1_000e6);
        uint256 got = venue.buy(token, 1_000e6, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        assertGt(got, 0);
        // owner redirects the creator share to an address USDC refuses
        FiatBlacklistUSDC(ARC_USDC).blacklist(BLK);
        launcher.locker().setTaxReceiver(token, BLK);
        assertEq(LaunchToken(token).treasury(), BLK);
        // buys still work (token-side cut is escrowed) ...
        vm.startPrank(BOB);
        usdc.approve(address(venue), 100e6);
        venue.buy(token, 100e6, 0, BOB, type(uint256).max);
        vm.stopPrank();
        // ... and so do exact-input sells (PadFeeHook reverted them: it `take`s the USDC cut to BLK);
        // ArcFeeHook escrows that cut for BLK instead
        vm.startPrank(ALICE);
        IERC20(token).approve(address(venue), got);
        assertGt(venue.sell(token, got / 10, 0, ALICE, type(uint256).max), 0, "app sell");
        vm.stopPrank();
        ArcPoolKey memory k = venue.keyOf(token);
        vm.startPrank(ALICE);
        IERC20(token).approve(address(direct), got / 10);
        assertGt(direct.swapExactIn(k, token, got / 10, ALICE), 0, "any router, exact-in sell");
        vm.stopPrank();
        assertGt(_esc(BLK, ARC_USDC), 0, "the cut BLK cannot receive is escrowed");
        // setting the receiver back un-bricks it
        launcher.locker().setTaxReceiver(token, address(0));
        vm.startPrank(ALICE);
        assertGt(venue.sell(token, got / 10, 0, ALICE, type(uint256).max), 0);
        vm.stopPrank();
    }

    /// Same brick with NO owner action: Circle blacklists the creator (the default treasury).
    function test_revC_blacklistedCreator_sellsSurvive() public needsCancun {
        _blacklistable();
        (address token,) = _launch(0);
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 1_000e6);
        uint256 got = venue.buy(token, 1_000e6, 0, ALICE, type(uint256).max);
        IERC20(token).approve(address(venue), got);
        vm.stopPrank();
        FiatBlacklistUSDC(ARC_USDC).blacklist(CREATOR);
        vm.prank(ALICE);
        assertGt(venue.sell(token, got / 10, 0, ALICE, type(uint256).max), 0, "sells survive a blacklisted creator");
    }

    /// C-5: token-side creator cuts escrowed for the community pool during an epoch but redeemed after
    /// the owner moved the receiver away are not attributed to that epoch (stranded until a new epoch).
    function test_revC_communityEscrowMisattributed() public needsCancun {
        (address token,) = _launch(0);
        TimelockLocker lock = launcher.locker();
        lock.setCommunityImpl(address(new CommunityPool()));
        (address community, uint256 e) = lock.setCommunity(token, keccak256("root"), 1e18, "ipfs://snap");
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 1_000e6);
        venue.buy(token, 1_000e6, 0, ALICE, type(uint256).max); // exact-in buy: token cut ESCROWED to community
        vm.stopPrank();
        uint256 esc = _esc(community, token);
        assertGt(esc, 0, "escrowed for the community during epoch 1");
        // owner moves both streams away before anyone redeems
        lock.setTaxReceiver(token, BOB);
        lock.setCreatorReceiver(token, BOB);
        assertEq(CommunityPool(community).accrued(e, 0), 0, "epoch 1 closed with 0 token accrued");
        hook.redeemEscrow(token, community);
        assertEq(IERC20(token).balanceOf(community), esc);
        assertEq(CommunityPool(community).accrued(e, 0), 0, "redeemed after close: epoch 1 never gets it");
    }

    /// The platform fee recipient is immutable in the launcher AND the frozen hook: if USDC ever refuses
    /// it, exact-input sells of EVERY launch revert and nothing on chain can repoint it.
    function test_revC_blacklistedFeeRecipient_sellsSurvive() public needsCancun {
        _blacklistable();
        (address token,) = _launch(0);
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 1_000e6);
        uint256 got = venue.buy(token, 1_000e6, 0, ALICE, type(uint256).max);
        IERC20(token).approve(address(venue), got);
        vm.stopPrank();
        FiatBlacklistUSDC(ARC_USDC).blacklist(TREASURY); // TREASURY is the launcher's feeRecipient / hook.platform
        vm.prank(ALICE);
        assertGt(venue.sell(token, got / 10, 0, ALICE, type(uint256).max), 0, "sells survive a blacklisted fee recipient");
        assertGt(_esc(TREASURY, ARC_USDC), 0, "platform cut escrowed");
    }
}
