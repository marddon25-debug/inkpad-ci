// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {ArcAllocationVault} from "../src/arc/ArcAllocationVault.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// Supply kept aside on the Arc launcher: caps, sums, permit gating, vesting, beneficiary-only
/// claims, and that nothing else about a launch (price, fees, takeover powers, LP) moves.
contract ArcAllocationsTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant ALICE = address(0xA11CE);
    address internal constant TREASURY = address(0xFEE);
    address internal constant TEAM = address(0x7EA1);
    address internal constant VAULTED = address(0xC1FF);
    address internal constant VESTED = address(0x7E57);

    uint256 internal constant SIGNER_PK = 0xA11C5167; // throwaway, tests only
    uint256 internal constant OTHER_PK = 0xBADBAD;
    uint256 internal constant SUPPLY = 1_000_000_000 ether;
    uint256 internal constant T0 = 1_790_000_000;

    IUniswapV3Factory internal factory;
    IERC20 internal usdc;
    ArcV3Launcher internal launcher;
    LaunchRouter internal router;
    ArcAllocationVault internal vault;
    address internal signer;
    uint256 internal nextNonce = 1;

    function setUp() public {
        vm.chainId(5042);
        vm.warp(T0);
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        MockERC20 q = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(q).code);
        usdc = IERC20(ARC_USDC);
        signer = vm.addr(SIGNER_PK);
        _configure(10, 100, 0);
        deal(ARC_USDC, CREATOR, 10_000e6, true);
        deal(ARC_USDC, ALICE, 10_000e6, true);
        deal(ARC_USDC, TEAM, 10_000e6, true);
    }

    function _configure(uint16 tradeFee, uint16 tokenFee, uint256 creationFee) internal {
        launcher = new ArcV3Launcher(address(factory), ARC_USDC, TREASURY, tradeFee, tokenFee, creationFee, 5_000);
        router = new LaunchRouter(address(factory), ARC_USDC, launcher.FEE_TIER(), address(launcher));
        launcher.wireRouter(address(router));
        launcher.setAllocSigner(signer);
        vault = launcher.allocVault();
    }

    // ── fixtures ──────────────────────────────────────────────────────────────────────────

    function _params(ArcV3Launcher.LpMode mode) internal pure returns (ArcV3Launcher.LaunchParams memory) {
        return ArcV3Launcher.LaunchParams({
            name: "Kept Aside",
            symbol: "KEPT",
            metadataURI: "ipfs://kept",
            taxBps: 0,
            launchTaxBps: 0,
            launchTaxDuration: 0,
            lpMode: mode,
            lockDuration: 0,
            startMarketCapUsdc: 3_000e6,
            endMarketCapUsdc: 69_000e6
        });
    }

    function _three() internal view returns (ArcV3Launcher.Allocation[] memory a) {
        a = new ArcV3Launcher.Allocation[](3);
        a[0] = ArcV3Launcher.Allocation(TEAM, 500, 0, 0, 0); // 5% unlocked
        a[1] = ArcV3Launcher.Allocation(VAULTED, 700, 1, uint64(block.timestamp + 180 days), 0); // 7% cliff
        a[2] = ArcV3Launcher.Allocation(VESTED, 800, 2, uint64(block.timestamp + 30 days), 365 days); // 8% vesting
    }

    function _one(address who, uint16 bps) internal pure returns (ArcV3Launcher.Allocation[] memory a) {
        a = new ArcV3Launcher.Allocation[](1);
        a[0] = ArcV3Launcher.Allocation(who, bps, 0, 0, 0);
    }

    /// Independent EIP-712 encoding (not the launcher's own helper) so the test pins the format
    /// the server signs with viem.
    function _digest(
        address verifying,
        address creator,
        ArcV3Launcher.Allocation[] memory a,
        bytes32 salt,
        string memory name,
        string memory symbol,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes32) {
        bytes32 allocType = keccak256("Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)");
        bytes32[] memory h = new bytes32[](a.length);
        for (uint256 i; i < a.length; ++i) {
            h[i] = keccak256(abi.encode(allocType, a[i].recipient, a[i].bps, a[i].lock, a[i].cliff, a[i].duration));
        }
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "AllocationPermit(address creator,Allocation[] allocations,bytes32 salt,string name,string symbol,uint256 nonce,uint256 deadline)Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)"
                ),
                creator,
                keccak256(abi.encodePacked(h)),
                salt,
                keccak256(bytes(name)),
                keccak256(bytes(symbol)),
                nonce,
                deadline
            )
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ArcV3Launcher"),
                keccak256("1"),
                block.chainid,
                verifying
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _sign(
        uint256 pk,
        address creator,
        ArcV3Launcher.Allocation[] memory a,
        ArcV3Launcher.LaunchParams memory p,
        bytes32 salt,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (ArcV3Launcher.AllocationPermit memory) {
        bytes32 d = _digest(address(launcher), creator, a, salt, p.name, p.symbol, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return ArcV3Launcher.AllocationPermit(salt, nonce, deadline, abi.encodePacked(r, s, v));
    }

    function _permitFor(address creator, ArcV3Launcher.Allocation[] memory a, ArcV3Launcher.LaunchParams memory p)
        internal
        returns (ArcV3Launcher.AllocationPermit memory)
    {
        return _sign(SIGNER_PK, creator, a, p, keccak256("salt"), nextNonce++, block.timestamp + 10 minutes);
    }

    function _launchAs(
        address who,
        ArcV3Launcher.LaunchParams memory p,
        ArcV3Launcher.Allocation[] memory a,
        ArcV3Launcher.AllocationPermit memory permit,
        uint256 openingBuy
    ) internal returns (address token, address pool, uint256 bought) {
        vm.startPrank(who);
        usdc.approve(address(launcher), openingBuy + launcher.creationFeeUsdc());
        (token, pool, bought) =
            launcher.launchWithAllocations(p, a, permit, openingBuy, openingBuy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _launchAlloc(ArcV3Launcher.Allocation[] memory a, uint256 openingBuy)
        internal
        returns (address token, address pool, uint256 bought)
    {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        return _launchAs(CREATOR, p, a, _permitFor(CREATOR, a, p), openingBuy);
    }

    function _launchPlain(ArcV3Launcher.LaunchParams memory p, uint256 openingBuy)
        internal
        returns (address token, address pool, uint256 bought)
    {
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), openingBuy + launcher.creationFeeUsdc());
        (token, pool, bought) = launcher.launch(p, openingBuy, openingBuy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _expectLaunchRevert(ArcV3Launcher.Allocation[] memory a, bytes4 err) internal {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.AllocationPermit memory permit = _permitFor(CREATOR, a, p);
        vm.prank(CREATOR);
        vm.expectRevert(err);
        launcher.launchWithAllocations(p, a, permit, 0, 0, block.timestamp + 1 hours);
    }

    // ── defaults ──────────────────────────────────────────────────────────────────────────

    function test_defaults() public {
        ArcV3Launcher fresh =
            new ArcV3Launcher(address(factory), ARC_USDC, TREASURY, 0, 0, 0, 5_000);
        assertEq(fresh.allocSigner(), 0x9563F5922Cc843f5a9fD898891ED39057289D7FE);
        assertEq(fresh.allocCapBps(), 2_000);
        assertEq(fresh.HARD_ALLOC_CAP_BPS(), 3_000);
        assertEq(fresh.MAX_ALLOCATIONS(), 20);
        assertEq(fresh.allocVault().launcher(), address(fresh));
    }

    /// The same digest viem's hashTypedData produces for the fixture in
    /// web/scripts/arc-allocation-permit.test.mjs (verifyingContract 0x…A11C, chain 5042).
    function test_digestMatchesViemFixture() public view {
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](2);
        a[0] = ArcV3Launcher.Allocation(address(0x1111), 500, 0, 0, 0);
        a[1] = ArcV3Launcher.Allocation(address(0x2222), 750, 2, 1_800_000_000, 31_536_000);
        bytes32 d = _digest(
            address(0xA11C),
            address(0xC0FFEE),
            a,
            bytes32(uint256(0x5a17)),
            "Kept Aside",
            "KEPT",
            42,
            1_790_000_600
        );
        assertEq(d, 0x01c1381687be54d77ad31fc17e3aa8d15525e13a89fa697d912568ba9233c4c8, "viem hashTypedData");
        // and the launcher's own helper agrees with the independent encoding
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        assertEq(
            launcher.permitDigest(CREATOR, a, bytes32(uint256(1)), p.name, p.symbol, 7, 123),
            _digest(address(launcher), CREATOR, a, bytes32(uint256(1)), p.name, p.symbol, 7, 123)
        );
    }

    // ── the three-way launch and supply conservation ──────────────────────────────────────

    function test_threeAllocationsConserveSupplyAndPoolTheRest() public {
        (address token, address pool,) = _launchAlloc(_three(), 0);
        IERC20 t = IERC20(token);
        assertEq(t.balanceOf(TEAM), (SUPPLY * 500) / 10_000, "unlocked delivered at launch");
        assertEq(t.balanceOf(VAULTED), 0);
        assertEq(t.balanceOf(VESTED), 0);
        assertEq(t.balanceOf(address(vault)), (SUPPLY * 1_500) / 10_000, "locked held by the vault");
        assertEq(vault.outstanding(token), (SUPPLY * 1_500) / 10_000);
        assertEq(t.balanceOf(address(launcher)), 0, "launcher keeps nothing");
        assertEq(
            t.balanceOf(pool) + t.balanceOf(DEAD) + t.balanceOf(TEAM) + t.balanceOf(address(vault)),
            SUPPLY,
            "every token accounted for"
        );
        assertApproxEqAbs(t.balanceOf(pool), (SUPPLY * 8_000) / 10_000, 1e9, "80% pooled");
        assertEq(launcher.getLaunch(token).allocatedBps, 2_000);
        assertEq(launcher.getLaunch(token).quote, ARC_USDC);

        ArcAllocationVault.Grant[] memory g = vault.grantsOf(token);
        assertEq(g.length, 3);
        assertEq(g[0].beneficiary, TEAM);
        assertEq(uint8(g[0].lock), 0);
        assertEq(g[0].claimed, g[0].amount, "unlocked is recorded as delivered");
        assertEq(uint8(g[1].lock), 1);
        assertEq(g[1].start, uint64(block.timestamp + 180 days));
        assertEq(uint8(g[2].lock), 2);
        assertEq(g[2].start, uint64(block.timestamp + 30 days));
        assertEq(g[2].duration, 365 days);
    }

    function test_plainLaunchUnchangedAndRecordsNothing() public {
        (address token,,) = _launchPlain(_params(ArcV3Launcher.LpMode.LOCK), 0);
        assertEq(vault.grantCount(token), 0);
        assertEq(launcher.getLaunch(token).allocatedBps, 0);
        assertEq(IERC20(token).balanceOf(address(vault)), 0);
    }

    // ── caps and sums ─────────────────────────────────────────────────────────────────────

    function test_nonOwnerCapIsTwentyPercent() public {
        (address token,,) = _launchAlloc(_one(TEAM, 2_000), 0);
        assertEq(launcher.getLaunch(token).allocatedBps, 2_000);
        _expectLaunchRevert(_one(TEAM, 2_001), ArcV3Launcher.AllocationCap.selector);
    }

    function test_ownerMayExceedTheDefaultButNotTheHardCap() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.AllocationPermit memory none;
        deal(ARC_USDC, address(this), 100e6, true);
        (address token,,) = _launchAs(address(this), p, _one(TEAM, 3_000), none, 0);
        assertEq(launcher.getLaunch(token).allocatedBps, 3_000, "owner: 30%, no permit");
        vm.expectRevert(ArcV3Launcher.AllocationCap.selector);
        launcher.launchWithAllocations(p, _one(TEAM, 3_001), none, 0, 0, block.timestamp + 1 hours);
    }

    function test_capSetterBoundedByHardCap() public {
        vm.expectRevert(ArcV3Launcher.AllocationCap.selector);
        launcher.setAllocCapBps(3_001);
        launcher.setAllocCapBps(2_500);
        (address token,,) = _launchAlloc(_one(TEAM, 2_500), 0);
        assertEq(launcher.getLaunch(token).allocatedBps, 2_500);
        launcher.setAllocCapBps(0);
        _expectLaunchRevert(_one(TEAM, 1), ArcV3Launcher.AllocationCap.selector);
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setAllocCapBps(100);
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setAllocSigner(ALICE);
    }

    function test_twentyRecipientsMaxAndSumChecked() public {
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](20);
        for (uint256 i; i < 20; ++i) {
            a[i] = ArcV3Launcher.Allocation(address(uint160(0x1000 + i)), 100, 0, 0, 0);
        }
        (address token,,) = _launchAlloc(a, 0);
        assertEq(vault.grantCount(token), 20);
        assertEq(launcher.getLaunch(token).allocatedBps, 2_000);

        ArcV3Launcher.Allocation[] memory b = new ArcV3Launcher.Allocation[](21);
        for (uint256 i; i < 21; ++i) {
            b[i] = ArcV3Launcher.Allocation(address(uint160(0x2000 + i)), 10, 0, 0, 0);
        }
        _expectLaunchRevert(b, ArcV3Launcher.BadAllocation.selector);
        a[19].bps = 101; // sum 2001
        _expectLaunchRevert(a, ArcV3Launcher.AllocationCap.selector);
    }

    function test_shapeChecks() public {
        ArcV3Launcher.Allocation[] memory a;
        a = _one(TEAM, 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        address[9] memory banned = [
            address(0),
            DEAD,
            address(launcher),
            address(launcher.locker()),
            address(vault),
            address(router),
            TREASURY,
            ARC_USDC,
            address(0)
        ];
        for (uint256 i; i < 8; ++i) {
            _expectLaunchRevert(_one(banned[i], 100), ArcV3Launcher.BadAllocation.selector);
        }
        // duplicates
        a = new ArcV3Launcher.Allocation[](2);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 0, 0, 0);
        a[1] = ArcV3Launcher.Allocation(TEAM, 100, 0, 0, 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        // unlocked with a date, cliff not in the future, cliff with a duration, linear without one,
        // unknown kind, past the 10-year horizon
        a = _one(TEAM, 100);
        a[0].cliff = uint64(block.timestamp + 1);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 1, uint64(block.timestamp), 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 1, uint64(block.timestamp + 1 days), 1 days);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 2, uint64(block.timestamp + 1 days), 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 3, uint64(block.timestamp + 1 days), 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 1, uint64(block.timestamp + 3651 days), 0);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        a[0] = ArcV3Launcher.Allocation(TEAM, 100, 2, uint64(block.timestamp), 3651 days);
        _expectLaunchRevert(a, ArcV3Launcher.BadAllocation.selector);
        // an empty list goes through launch(), not here
        _expectLaunchRevert(new ArcV3Launcher.Allocation[](0), ArcV3Launcher.BadAllocation.selector);
    }

    function testFuzz_capsAndSums(uint16[4] memory bps) public {
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](4);
        uint256 sum;
        bool zero;
        for (uint256 i; i < 4; ++i) {
            uint16 b = uint16(bound(bps[i], 0, 1_200));
            a[i] = ArcV3Launcher.Allocation(address(uint160(0x3000 + i)), b, 0, 0, 0);
            sum += b;
            if (b == 0) zero = true;
        }
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.AllocationPermit memory permit = _permitFor(CREATOR, a, p);
        vm.prank(CREATOR);
        if (zero) {
            vm.expectRevert(ArcV3Launcher.BadAllocation.selector);
            launcher.launchWithAllocations(p, a, permit, 0, 0, block.timestamp + 1 hours);
        } else if (sum > 2_000) {
            vm.expectRevert(ArcV3Launcher.AllocationCap.selector);
            launcher.launchWithAllocations(p, a, permit, 0, 0, block.timestamp + 1 hours);
        } else {
            (address token, address pool,) =
                launcher.launchWithAllocations(p, a, permit, 0, 0, block.timestamp + 1 hours);
            uint256 held;
            for (uint256 i; i < 4; ++i) {
                held += IERC20(token).balanceOf(a[i].recipient);
                assertEq(IERC20(token).balanceOf(a[i].recipient), (SUPPLY * a[i].bps) / 10_000);
            }
            assertEq(held, (SUPPLY * sum) / 10_000);
            assertEq(IERC20(token).balanceOf(pool) + IERC20(token).balanceOf(DEAD) + held, SUPPLY);
        }
    }

    // ── permit gating ─────────────────────────────────────────────────────────────────────

    function test_permitRequiredAndBound() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.Allocation[] memory a = _three();
        uint256 dl = block.timestamp + 10 minutes;
        bytes32 salt = keccak256("salt");

        // no signature at all
        ArcV3Launcher.AllocationPermit memory empty = ArcV3Launcher.AllocationPermit(salt, 1, dl, "");
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, empty, 0, 0, dl);

        // bad signer
        ArcV3Launcher.AllocationPermit memory bad = _sign(OTHER_PK, CREATOR, a, p, salt, 2, dl);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, bad, 0, 0, dl);

        // wrong creator: signed for CREATOR, sent by ALICE
        ArcV3Launcher.AllocationPermit memory good = _sign(SIGNER_PK, CREATOR, a, p, salt, 3, dl);
        vm.prank(ALICE);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, good, 0, 0, dl);

        // changed allocations: bump one share, swap a wallet, change a date
        ArcV3Launcher.Allocation[] memory changed = _three();
        changed[0].bps = 600;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, changed, good, 0, 0, dl);
        changed = _three();
        changed[1].recipient = ALICE;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, changed, good, 0, 0, dl);
        changed = _three();
        changed[2].cliff += 1;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, changed, good, 0, 0, dl);

        // changed name / symbol / salt
        ArcV3Launcher.LaunchParams memory p2 = _params(ArcV3Launcher.LpMode.LOCK);
        p2.symbol = "KEPT2";
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p2, a, good, 0, 0, dl);
        ArcV3Launcher.AllocationPermit memory resalted =
            ArcV3Launcher.AllocationPermit(keccak256("other"), good.nonce, good.deadline, good.signature);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, resalted, 0, 0, dl);

        // the genuine one works once ...
        vm.prank(CREATOR);
        launcher.launchWithAllocations(p, a, good, 0, 0, dl);
        assertTrue(launcher.allocNonceUsed(3));
        // ... and never again
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.PermitUsed.selector);
        launcher.launchWithAllocations(p, a, good, 0, 0, dl);
    }

    function test_permitExpires() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.Allocation[] memory a = _one(TEAM, 100);
        uint256 dl = block.timestamp + 10 minutes;
        ArcV3Launcher.AllocationPermit memory permit = _sign(SIGNER_PK, CREATOR, a, p, bytes32(0), 9, dl);
        vm.warp(dl + 1);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.PermitExpired.selector);
        launcher.launchWithAllocations(p, a, permit, 0, 0, block.timestamp + 1 hours);
    }

    function test_rotatedSignerAndDisabledSigner() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.Allocation[] memory a = _one(TEAM, 100);
        uint256 dl = block.timestamp + 10 minutes;
        ArcV3Launcher.AllocationPermit memory oldKey = _sign(SIGNER_PK, CREATOR, a, p, bytes32(0), 11, dl);
        launcher.setAllocSigner(vm.addr(OTHER_PK));
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, oldKey, 0, 0, dl);
        ArcV3Launcher.AllocationPermit memory newKey = _sign(OTHER_PK, CREATOR, a, p, bytes32(0), 12, dl);
        vm.prank(CREATOR);
        launcher.launchWithAllocations(p, a, newKey, 0, 0, dl);
        // zero signer: nobody but the owner
        launcher.setAllocSigner(address(0));
        ArcV3Launcher.AllocationPermit memory any = _sign(OTHER_PK, CREATOR, a, p, bytes32(0), 13, dl);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, any, 0, 0, dl);
        ArcV3Launcher.AllocationPermit memory none;
        launcher.launchWithAllocations(p, a, none, 0, 0, dl); // owner
    }

    function test_malleableSignatureRefused() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.Allocation[] memory a = _one(TEAM, 100);
        uint256 dl = block.timestamp + 10 minutes;
        bytes32 d = _digest(address(launcher), CREATOR, a, bytes32(0), p.name, p.symbol, 21, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, d);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.BadPermit.selector);
        launcher.launchWithAllocations(p, a, ArcV3Launcher.AllocationPermit(bytes32(0), 21, dl, flipped), 0, 0, dl);
    }

    // ── vesting math, no early withdraw, beneficiary only ─────────────────────────────────

    function test_claimsOverTime() public {
        (address token,,) = _launchAlloc(_three(), 0);
        IERC20 t = IERC20(token);
        uint256 t0 = T0; // a constant: via-IR may re-read block.timestamp after a warp
        uint256 cliffAmt = (SUPPLY * 700) / 10_000;
        uint256 vestAmt = (SUPPLY * 800) / 10_000;

        // unlocked: nothing left to claim, already delivered
        vm.prank(TEAM);
        vm.expectRevert(ArcAllocationVault.NothingToClaim.selector);
        vault.claim(token, 0);

        // before the cliff: nothing, for anyone
        vm.warp(t0 + 180 days - 1);
        assertEq(vault.claimable(token, 1), 0);
        vm.prank(VAULTED);
        vm.expectRevert(ArcAllocationVault.NothingToClaim.selector);
        vault.claim(token, 1);

        // not the beneficiary: refused even when something is claimable - owner included
        vm.warp(t0 + 180 days);
        vm.prank(ALICE);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 1);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 1); // this test contract is the launcher owner
        vm.prank(CREATOR);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 1);
        vm.prank(VAULTED);
        assertEq(vault.claim(token, 1), cliffAmt, "cliff: everything at the date");
        assertEq(t.balanceOf(VAULTED), cliffAmt);
        vm.prank(VAULTED);
        vm.expectRevert(ArcAllocationVault.NothingToClaim.selector);
        vault.claim(token, 1);

        // vesting: 0 before its start, linear after, exact at the end
        vm.warp(t0 + 30 days - 1);
        assertEq(vault.claimable(token, 2), 0);
        vm.warp(t0 + 30 days + 365 days / 4);
        vm.prank(VESTED);
        uint256 q1 = vault.claim(token, 2);
        assertEq(q1, vestAmt / 4);
        vm.warp(t0 + 30 days + 365 days / 2);
        vm.prank(VESTED);
        uint256 q2 = vault.claim(token, 2);
        assertEq(q1 + q2, vestAmt / 2);
        vm.warp(t0 + 30 days + 365 days + 100 days);
        vm.prank(VESTED);
        uint256 q3 = vault.claim(token, 2);
        assertEq(q1 + q2 + q3, vestAmt, "vesting pays exactly the grant");
        assertEq(t.balanceOf(VESTED), vestAmt, "claims are untaxed wallet transfers");
        assertEq(vault.outstanding(token), 0);
        assertEq(t.balanceOf(address(vault)), 0);
    }

    function test_linearWithPastCliffStartsAtLaunch() public {
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](1);
        a[0] = ArcV3Launcher.Allocation(VESTED, 1_000, 2, 0, 100 days);
        (address token,,) = _launchAlloc(a, 0);
        assertEq(vault.grantsOf(token)[0].start, uint64(block.timestamp), "no back-dated vesting");
        assertEq(vault.claimable(token, 0), 0);
        vm.warp(block.timestamp + 10 days);
        assertEq(vault.claimable(token, 0), (SUPPLY * 1_000) / 10_000 / 10);
    }

    function testFuzz_linearVesting(uint32 cliffIn, uint32 durationIn, uint32[3] memory steps) public {
        uint64 cliff = uint64(T0 + bound(cliffIn, 1, 3 * 365 days));
        uint64 duration = uint64(bound(durationIn, 1, 4 * 365 days));
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](1);
        a[0] = ArcV3Launcher.Allocation(VESTED, 1_234, 2, cliff, duration);
        (address token,,) = _launchAlloc(a, 0);
        uint256 amount = (SUPPLY * 1_234) / 10_000;
        uint256 paid;
        uint256 last;
        uint256 now_ = T0;
        for (uint256 i; i < 3; ++i) {
            now_ += bound(steps[i], 0, 2 * 365 days);
            vm.warp(now_);
            uint256 v = vault.vested(token, 0);
            uint256 expect = now_ < cliff ? 0 : now_ >= cliff + duration ? amount : (amount * (now_ - cliff)) / duration;
            assertEq(v, expect, "schedule");
            assertGe(v, last, "monotone");
            last = v;
            uint256 c = vault.claimable(token, 0);
            if (c != 0) {
                vm.prank(VESTED);
                paid += vault.claim(token, 0);
            }
            assertEq(paid, v, "claimed == vested");
            assertLe(paid, amount);
        }
        vm.warp(uint256(cliff) + duration);
        if (vault.claimable(token, 0) != 0) {
            vm.prank(VESTED);
            paid += vault.claim(token, 0);
        }
        assertEq(paid, amount, "all of it, never more");
        assertEq(IERC20(token).balanceOf(VESTED), amount);
    }

    function test_vaultRegisterIsLauncherOnlyAndOnce() public {
        (address token,,) = _launchAlloc(_three(), 0);
        ArcAllocationVault.Grant[] memory g = new ArcAllocationVault.Grant[](0);
        vm.expectRevert(ArcAllocationVault.NotLauncher.selector);
        vault.register(token, g);
        ArcAllocationVault.Grant[] memory again = vault.grantsOf(token);
        vm.prank(address(launcher));
        vm.expectRevert(ArcAllocationVault.AlreadyRegistered.selector);
        vault.register(token, again);
    }

    // ── existing rules: opening price, anti-snipe, fees, takeover, LP ─────────────────────

    function test_openingPriceIdenticalAndOpeningBuyNeverCheaper() public {
        (address plainToken, address plainPool, uint256 plainOut) = _launchPlain(_params(ArcV3Launcher.LpMode.LOCK), 40e6);
        (address allocToken, address allocPool, uint256 allocOut) = _launchAlloc(_three(), 40e6);
        // Token order can differ between the two addresses; compare per-token price from the ticks.
        ArcV3Launcher.Launch memory a = launcher.getLaunch(allocToken);
        ArcV3Launcher.Launch memory b = launcher.getLaunch(plainToken);
        bool aT0 = IUniswapV3Pool(allocPool).token0() == allocToken;
        bool bT0 = IUniswapV3Pool(plainPool).token0() == plainToken;
        int24 aStart = aT0 ? a.tickLower : a.tickUpper;
        int24 bStart = bT0 ? b.tickLower : b.tickUpper;
        if (aT0 == bT0) assertEq(aStart, bStart, "same opening tick");
        else assertEq(aStart, -bStart, "same opening price, mirrored order");
        assertLe(allocOut, plainOut, "a thinner pool never sells the opening buy cheaper");
        assertGt(allocOut, (plainOut * 99) / 100, "and the first trades price the same");
    }

    function test_allocationsGetNoExemptionAndPayTheLaunchPremium() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        p.taxBps = 200;
        p.launchTaxBps = 3_000;
        p.launchTaxDuration = 1 hours;
        ArcV3Launcher.Allocation[] memory a = _three();
        (address token,,) = _launchAs(CREATOR, p, a, _permitFor(CREATOR, a, p), 0);
        LaunchToken t = LaunchToken(token);
        for (uint256 i; i < 3; ++i) {
            assertFalse(t.taxExempt(a[i].recipient));
            assertFalse(t.limitExempt(a[i].recipient));
        }
        assertFalse(t.taxExempt(address(vault)));
        assertFalse(t.limitExempt(address(vault)));

        // an allocation wallet buying in the window pays the same premium as anyone
        uint256 creatorTax = t.balanceOf(CREATOR);
        vm.startPrank(TEAM);
        usdc.approve(address(router), 10e6);
        uint256 before = t.balanceOf(TEAM);
        router.buy(token, 10e6, 1, TEAM, block.timestamp + 1);
        vm.stopPrank();
        uint256 got = t.balanceOf(TEAM) - before;
        assertGt(t.balanceOf(CREATOR) - creatorTax, 0, "premium charged");
        vm.startPrank(ALICE);
        usdc.approve(address(router), 10e6);
        uint256 aliceBefore = t.balanceOf(ALICE);
        router.buy(token, 10e6, 1, ALICE, block.timestamp + 1);
        vm.stopPrank();
        uint256 aliceGot = t.balanceOf(ALICE) - aliceBefore;
        // ALICE bought second at a slightly higher price; same 30% premium path either way
        assertApproxEqRel(got, aliceGot, 0.01e18);

        // and selling the unlocked allocation in the window pays the router's sell premium
        vm.startPrank(TEAM);
        t.approve(address(router), 1_000_000 ether);
        uint256 creatorUsdc = usdc.balanceOf(CREATOR);
        router.sell(token, 1_000_000 ether, 0, TEAM, block.timestamp + 1);
        vm.stopPrank();
        assertGt(usdc.balanceOf(CREATOR) - creatorUsdc, 0, "sell premium charged to the allocation");
    }

    function test_platformFeesUnchanged() public {
        _configure(10, 100, 5e6);
        (address plainToken,,) = _launchPlain(_params(ArcV3Launcher.LpMode.LOCK), 40e6);
        uint256 treasuryAfterPlain = usdc.balanceOf(TREASURY);
        (address allocToken,,) = _launchAlloc(_three(), 40e6);
        uint256 treasuryAfterAlloc = usdc.balanceOf(TREASURY);
        assertEq(treasuryAfterAlloc - treasuryAfterPlain, treasuryAfterPlain, "creation + trade fee identical");
        assertEq(LaunchToken(allocToken).platformFeeBps(), LaunchToken(plainToken).platformFeeBps());
        assertEq(LaunchToken(allocToken).platformRecipient(), TREASURY);
        assertEq(LaunchToken(allocToken).platformFeeBps(), 100);
    }

    function test_takeoverPowersWorkAndNeverReachAllocations() public {
        (address token, address pool,) = _launchAlloc(_three(), 40e6);
        TimelockLocker lock = launcher.locker();
        (address lpPool, address lpCreator, uint64 unlockTime, bool exists,,) = lock.lockInfo(token);
        uint128 poolLiq = IUniswapV3Pool(pool).liquidity();
        uint256 vaultBal = IERC20(token).balanceOf(address(vault));

        lock.setCreatorReceiver(token, ALICE);
        lock.setTaxReceiver(token, ALICE);
        assertEq(LaunchToken(token).treasury(), ALICE);
        lock.setCommunityImpl(address(new CommunityPool()));
        (address community,) = lock.setCommunity(token, keccak256("root"), 1e18, "ipfs://snap");
        assertEq(LaunchToken(token).treasury(), community);
        assertEq(address(CommunityPool(community).quote()), ARC_USDC, "quote read from getLaunch word 4");

        // allocations untouched
        assertEq(IERC20(token).balanceOf(address(vault)), vaultBal);
        assertEq(vault.grantsOf(token)[1].beneficiary, VAULTED);
        // LP untouched
        (address lpPool2, address lpCreator2, uint64 unlockTime2, bool exists2,,) = lock.lockInfo(token);
        assertEq(lpPool2, lpPool);
        assertEq(lpCreator2, lpCreator);
        assertEq(unlockTime2, unlockTime);
        assertTrue(exists && exists2);
        assertEq(IUniswapV3Pool(pool).liquidity(), poolLiq);
    }

    function test_lpUntouchedByAllocationsAndClaims() public {
        (address token, address pool,) = _launchAlloc(_three(), 40e6);
        TimelockLocker lock = launcher.locker();
        (address lpPool, address lpCreator, uint64 unlockTime, bool exists, bool withdrawn,) = lock.lockInfo(token);
        assertEq(lpPool, pool);
        assertEq(lpCreator, CREATOR);
        assertTrue(exists);
        assertFalse(withdrawn);
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);
        bytes32 key = keccak256(abi.encodePacked(address(lock), info.tickLower, info.tickUpper));
        (uint128 posLiq,,,,) = IUniswapV3Pool(pool).positions(key);
        assertGt(posLiq, 0);
        uint128 poolLiq = IUniswapV3Pool(pool).liquidity();

        vm.warp(block.timestamp + 2 * 365 days);
        vm.prank(VAULTED);
        vault.claim(token, 1);
        vm.prank(VESTED);
        vault.claim(token, 2);

        (uint128 posLiq2,,,,) = IUniswapV3Pool(pool).positions(key);
        assertEq(posLiq2, posLiq, "locked position unchanged");
        assertEq(IUniswapV3Pool(pool).liquidity(), poolLiq, "pool liquidity unchanged");
        (,, uint64 unlockTime2,, bool withdrawn2,) = lock.lockInfo(token);
        assertEq(unlockTime2, unlockTime);
        assertFalse(withdrawn2);
    }

    function test_burnModeWithAllocations() public {
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.BURN);
        ArcV3Launcher.Allocation[] memory a = _three();
        (address token, address pool,) = _launchAs(CREATOR, p, a, _permitFor(CREATOR, a, p), 40e6);
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);
        bytes32 key = keccak256(abi.encodePacked(DEAD, info.tickLower, info.tickUpper));
        (uint128 posLiq,,,,) = IUniswapV3Pool(pool).positions(key);
        assertGt(posLiq, 0, "LP minted to dead: locked forever");
        (,,, bool exists,,) = launcher.locker().lockInfo(token);
        assertFalse(exists);
    }
}
