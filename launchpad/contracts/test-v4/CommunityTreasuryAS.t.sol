// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcV4LauncherAS} from "../src/arc/v2/ArcV4LauncherAS.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {CommunityTreasury} from "../src/arc/community/CommunityTreasury.sol";
import {CommunityTreasuryFactory} from "../src/arc/community/CommunityTreasuryFactory.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract CommunityTreasuryASTest
// END TO END against the REAL, UNMODIFIED ArcV4LauncherAS + PadV4Venue + ArcDynFeeHookAS + PoolManager + PadFeeRouter
// + ArcSplitVault (same harness as ArcV4LauncherASTest): opt in BEFORE the launch, `launchAndBundle` disperses the
// bundle share to the pending treasury, bind, lock, vote, execute a real v4 sale, proceeds to the fixed payee.

interface IVenueCT {
    function setHook(address h) external;
    function setFeeRouter(address r) external;
}

contract CommunityTreasuryASTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant BURNER = address(0xB1);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant PAYEE = address(0x9A1EE);
    address internal constant PLATFORM = address(0xFEE);
    uint256 internal constant T0 = 1_790_000_000;

    IERC20 internal usdc;
    ArcV4LauncherAS internal launcher;
    address internal venue;
    PadFeeRouter internal router;
    CommunityTreasuryFactory internal factory;
    bool internal cancun;

    modifier needsCancun() {
        vm.skip(!cancun);
        _;
    }

    function setUp() public {
        vm.etch(address(0xC4C4), hex"600160005d00");
        (cancun,) = address(0xC4C4).call("");
        if (!cancun) return;
        vm.chainId(5042);
        vm.warp(T0);
        MockERC20 q = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(q).code);
        usdc = IERC20(ARC_USDC);
        address pm = deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this)));
        launcher = new ArcV4LauncherAS(ARC_USDC, PLATFORM, 100, 0, address(new ArcSplitVault()));
        venue = deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), pm));
        vm.etch(HOOK, deployCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS", abi.encode(pm, venue, PLATFORM)).code);
        IVenueCT(venue).setHook(HOOK);
        router = new PadFeeRouter(PLATFORM, 30);
        IVenueCT(venue).setFeeRouter(address(router));
        launcher.wireVenue(venue);
        address[] memory ls = new address[](1);
        ls[0] = address(launcher);
        factory = new CommunityTreasuryFactory(ARC_USDC, ls);
        address[4] memory w = [CREATOR, ALICE, BOB, address(this)];
        for (uint256 i; i < w.length; ++i) {
            deal(ARC_USDC, w[i], 1_000_000e6, true);
        }
    }

    function _cfg() internal pure returns (CommunityTreasury.Config memory) {
        return CommunityTreasury.Config(1 days, 3 days, 2 days, 7 days, 100, 50, 2_500);
    }

    function _executed(address tr) internal returns (uint256 tokensOut, uint256 usdcOut) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = CommunityTreasury.ProposalExecuted.selector;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == tr && logs[i].topics[0] == sig) {
                (, tokensOut, usdcOut) = abi.decode(logs[i].data, (uint8, uint256, uint256));
            }
        }
    }

    function test_e2e_launchAndBundleToTreasury_voteSell() public needsCancun {
        // 1. opt in before the launch
        address[] memory insiders = new address[](1);
        insiders[0] = BURNER;
        vm.prank(CREATOR);
        CommunityTreasury tr = CommunityTreasury(
            factory.create(
                address(launcher),
                address(0),
                _cfg(),
                CommunityTreasury.Disclosure("J.Y.", "founder", "bundle for listings", ""),
                insiders
            )
        );
        // 2. atomic launch + bundle: treasury gets 3/4 of the bundle, the burner the rest (still labelled DEV)
        address[] memory rcpt = new address[](2);
        rcpt[0] = address(tr);
        rcpt[1] = BURNER;
        uint256[] memory amts = new uint256[](2);
        amts[0] = 3_000e6;
        amts[1] = 1_000e6;
        uint256[] memory mins = new uint256[](2);
        ArcV4LauncherAS.Allocation[] memory none = new ArcV4LauncherAS.Allocation[](0);
        ArcV4LauncherAS.AllocationPermit memory permit;
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 4_000e6);
        (address token,) = launcher.launchAndBundle(
            ArcV4LauncherAS.LaunchParams("CT", "CT", "ipfs://x", 200, 200, 5_000e6, 5_000, 5_000, 0, address(0), 0, 0, 0, false, 0),
            none,
            permit,
            rcpt,
            amts,
            mins,
            block.timestamp + 1 hours
        );
        // 3. bind (reads the REAL getLaunch 12-word struct, venue, fee router and split vault)
        tr.bind(token);
        vm.stopPrank();
        assertEq(factory.treasuryOf(token), address(tr));
        assertEq(tr.venue(), venue);
        assertEq(tr.feeRouter(), address(router));
        assertEq(tr.dividendVault(), launcher.vaultOf(token));
        uint256 bundle = IERC20(token).balanceOf(address(tr));
        assertGt(bundle, 0);
        assertEq(tr.ownedTokens(), bundle);

        // 4. holders buy after the opening window; ALICE locks >= 1% quorum
        vm.warp(T0 + 400);
        vm.startPrank(ALICE);
        usdc.approve(address(router), 20_000e6);
        uint256 got = router.v4Buy(venue, token, 20_000e6, 1, ALICE, type(uint256).max);
        IERC20(token).approve(address(tr), got);
        tr.lock(got);
        vm.stopPrank();
        assertGt(got, IERC20(token).totalSupply() / 100);
        // the burner (a declared insider) cannot vote
        vm.startPrank(BURNER);
        IERC20(token).approve(address(tr), 1);
        vm.expectRevert(CommunityTreasury.NoVotingRights.selector);
        tr.lock(1);
        vm.stopPrank();

        // 5. propose a 20% sale with a floor, vote, wait out the timelock, execute
        uint256 amt = bundle / 5;
        vm.prank(CREATOR);
        uint256 id = tr.propose(CommunityTreasury.Kind.SellTokens, amt, 1e6, PAYEE, "listing fee");
        vm.warp(tr.getProposal(id).snapshot + 1);
        vm.prank(ALICE);
        tr.castVote(id, true);
        vm.warp(tr.getProposal(id).eta);
        vm.recordLogs();
        vm.prank(BOB);
        tr.execute(id);
        (uint256 tokensOut, uint256 usdcToPayee) = _executed(address(tr));
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Executed));
        assertEq(tokensOut, amt, "sold exactly the proposal amount");
        assertEq(usdc.balanceOf(PAYEE), usdcToPayee, "all proceeds to the fixed payee");
        assertGt(usdcToPayee, 1e6, "above the floor");
        assertEq(usdc.balanceOf(BOB), 1_000_000e6, "the executor gets nothing");
        assertEq(tr.lockedOf(ALICE), got, "locks untouched");
        assertEq(IERC20(token).allowance(address(tr), venue), 0);

        // 6. holder dividends from the split vault are shared with the lockers
        vm.startPrank(BOB);
        usdc.approve(address(router), 10_000e6);
        uint256 b = router.v4Buy(venue, token, 10_000e6, 1, BOB, type(uint256).max);
        IERC20(token).approve(venue, b);
        router.v4Sell(venue, token, b, 1, BOB, type(uint256).max);
        vm.stopPrank();
        ArcSplitVault(launcher.vaultOf(token)).distribute();
        tr.harvest();
        (uint256 rq, uint256 rt) = tr.rewardsOf(ALICE);
        assertGt(rq + rt, 0, "lockers earn dividends while locked");
    }
}
