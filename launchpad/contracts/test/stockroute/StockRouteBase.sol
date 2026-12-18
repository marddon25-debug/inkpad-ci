// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {
    BuyOrder,
    SellOrder,
    Venue,
    VENUE_KYBER,
    VENUE_GENERIC,
    SN_DOMAIN,
    IHypCollateral
} from "../../src/stockroute/lib/Types.sol";
import {
    MockToken,
    MockHypMailbox,
    MockIsm,
    MockVenue,
    MockKyberRouter,
    MockDepository,
    kyberWrap
} from "./StockRouteMocks.sol";

/// Local (no fork) world: Hyperlane's REAL pinned HypERC20Collateral v12.2.0 bytecode on a mailbox stand-in that keeps
/// the real message format, so routes, dispatch bodies and releases are the production code paths.
abstract contract StockRouteBase is Test {
    uint32 constant SN = SN_DOMAIN;
    uint32 constant RH = 4663;
    bytes32 constant SN_USDG = bytes32(uint256(0x05a1d0115d0e6e5a7c3f1f6c0d2b3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d));
    bytes32 constant SN_NVDA = bytes32(uint256(0x0712c0ffee0000000000000000000000000000000000000000000000000000aa));
    bytes32 constant SN_TSLA = bytes32(uint256(0x0712c0ffee0000000000000000000000000000000000000000000000000000bb));
    bytes32 constant USER = bytes32(uint256(0x04a3b2c1d0e0f00112233445566778899aabbccddeeff00112233445566778));
    uint256 constant FEE = 0.0001 ether; // Hyperlane fee per dispatch (IGP stand-in)
    /// EXIT_GRACE of the test world: refund / return / sweep / flush are keeper-only this long after the deadline (H1).
    uint64 constant GRACE = 24 hours;
    /// NVDA at $100: one USDG unit (1e-6 $) buys 1e10 NVDA wei; minRate is 1e18-scaled.
    uint256 constant PAR = 1e10 * 1e18;

    bytes collateralCode;
    MockHypMailbox mailbox;
    MockIsm defaultIsm;
    MockToken usdg;
    MockToken nvda;
    MockToken tsla;
    MockDepository depository;
    MockKyberRouter kyber;
    MockVenue generic;
    RhStockRoute route;
    SStockGuardIsm guard;
    address usdgRouter;
    address nvdaRouter;

    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address pauser = makeAddr("pauser");
    address feeTo = makeAddr("feeTo");
    address keeperA = makeAddr("keeperA");
    address stranger = makeAddr("stranger");
    address lsReceiver = makeAddr("layerswapReceiver");

    uint8 constant KYBER_ID = 1;
    /// Never enrolled: a balance-delta-only (generic) venue can no longer be added (audit round 2 L-3).
    uint8 constant GENERIC_ID = 2;
    /// MockVenue behind KyberShim, enrolled as a Kyber venue: the balance-delta tests (hostile venue behaviour after the
    /// calldata check passed) run on it.
    uint8 constant DELTA_ID = 3;

    function setUp() public virtual {
        // Hyperlane's routers are cancun bytecode (PUSH0, TSTORE); this repo compiles at berlin for the 0.7.6 vendor code
        vm.setEvmVersion("cancun");
        vm.warp(1_800_000_000);
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        mailbox = new MockHypMailbox(RH);
        defaultIsm = new MockIsm();
        mailbox.setDefaultIsm(address(defaultIsm));
        mailbox.setFee(FEE);
        usdg = new MockToken("Global Dollar", "USDG", 6);
        nvda = new MockToken("NVIDIA", "NVDA", 18);
        tsla = new MockToken("Tesla", "TSLA", 18);
        depository = new MockDepository();
        kyber = new MockKyberRouter();
        kyber.setRate(PAR);
        generic = new MockVenue();

        route = new RhStockRoute(_config(100));
        guard = route.ISM();
        vm.startPrank(owner);
        usdgRouter = route.deployRoute(address(usdg), SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        nvdaRouter = route.deployRoute(address(nvda), SN_NVDA, collateralCode, address(0), 100e18, 1 hours);
        route.setKeeper(keeperA, true);
        route.addVenue(KYBER_ID, Venue(address(kyber), address(kyber), VENUE_KYBER, true));
        route.addVenue(DELTA_ID, Venue(address(generic), address(generic), VENUE_KYBER, true));
        vm.stopPrank();
        vm.deal(keeperA, 100 ether);
        vm.deal(stranger, 100 ether);
    }

    function _config(uint16 maxFeeBps) internal view returns (RhStockRoute.Config memory c) {
        c = RhStockRoute.Config({
            usdg: address(usdg),
            mailbox: address(mailbox),
            feeRecipient: feeTo,
            maxFeeBps: maxFeeBps,
            maxKeeperFee: 1e6,
            lsDepository: address(depository),
            collateralCodeHash: keccak256(collateralCode),
            rescueDelay: 2 hours,
            gasToStarknet: 64_000,
            surplusMin: 500_000,
            owner: owner,
            guardian: guardian,
            pauser: pauser,
            maxPause: 3 days,
            loosenDelay: 2 days,
            maxLsDeposit: 50_000e6,
            exitGrace: GRACE,
            rescueDelayEvm: 2 hours,
            feeBps: maxFeeBps // the route's rate at the cap: every order pays exactly the feeBps it signed
        });
    }

    // ───────────────────────────── orders ─────────────────────────────

    function _buyOrder(uint256 minIn) internal view returns (BuyOrder memory o) {
        o = BuyOrder({
            snUser: USER,
            stock: address(nvda),
            minIn: minIn,
            minRate: PAR * 995 / 1000,
            keeperFee: 250_000,
            feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes),
            salt: keccak256(abi.encode("buy", minIn, vm.getBlockTimestamp())),
            lane: 0
        });
    }

    function _sellOrder(uint256 amount, uint256 minOut, uint256 lsAmount) internal view returns (SellOrder memory o) {
        o = SellOrder({
            snUser: USER,
            token: address(nvda),
            amount: amount,
            minOut: minOut,
            keeperFee: 100_000,
            feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes),
            lsId: keccak256("ls-swap-1"),
            lsReceiver: lsReceiver,
            lsAmount: lsAmount,
            lsExpiry: uint64(vm.getBlockTimestamp() + 5 hours),
            lsAll: false,
            salt: keccak256(abi.encode("sell", amount, vm.getBlockTimestamp())),
            lane: 0
        });
    }

    // ───────────────────────────── venue calldata ─────────────────────────────

    function _kyberRoute(address tokenIn, address tokenOut, uint256 amountIn, address receiver)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeWithSelector(KyberCheck.SWAP, _kyberParams(tokenIn, tokenOut, amountIn, receiver));
    }

    function _kyberParams(address tokenIn, address tokenOut, uint256 amountIn, address receiver)
        internal
        pure
        returns (KyberCheck.SwapExecutionParams memory p)
    {
        address[] memory srcReceivers = new address[](1);
        srcReceivers[0] = address(0xE0E0);
        uint256[] memory srcAmounts = new uint256[](1);
        srcAmounts[0] = amountIn;
        p.callTarget = address(0xE0E0);
        p.desc = KyberCheck.SwapDescriptionV2({
            srcToken: tokenIn,
            dstToken: tokenOut,
            srcReceivers: srcReceivers,
            srcAmounts: srcAmounts,
            feeReceivers: new address[](0),
            feeAmounts: new uint256[](0),
            dstReceiver: receiver,
            amount: amountIn,
            minReturnAmount: 1,
            flags: 512,
            permit: ""
        });
    }

    /// Kyber calldata for DELTA_ID: the check sees (tokenIn -> tokenOut, amount `pull`, receiver `to`); the venue pulls
    /// `pull` and pays `pay` to `to`.
    function _genericRoute(address tokenIn, address tokenOut, uint256 pull, uint256 pay, address to)
        internal
        pure
        returns (bytes memory)
    {
        return kyberWrap(tokenIn, tokenOut, pull, to, abi.encodeCall(MockVenue.swap, (tokenIn, tokenOut, pull, pay, to)));
    }

    /// Calldata that passes the box's Kyber check (amountIn to `box`) and then runs `inner` on the venue: a venue that
    /// misbehaves after the check, bounded only by the balance deltas.
    function _hostile(address tokenIn, address tokenOut, uint256 amountIn, address box, bytes memory inner)
        internal
        pure
        returns (bytes memory)
    {
        return kyberWrap(tokenIn, tokenOut, amountIn, box, inner);
    }

    // ───────────────────────────── flows ─────────────────────────────

    /// Layerswap's payout: a plain ERC-20 transfer to the (possibly empty) box address.
    function _fund(address box, uint256 amount) internal {
        usdg.mint(box, amount);
    }

    /// `amountIn` the box will swap for a buy order with this much USDG in it.
    function _amountIn(BuyOrder memory o, uint256 bal) internal pure returns (uint256) {
        // the most the keeper can swap: amountIn + amountIn * feeBps / 1e4 + keeperFee <= bal
        return (bal - o.keeperFee) * 10_000 / (10_000 + o.feeBps);
    }

    function _buy(BuyOrder memory o) internal returns (address box, bytes32 id) {
        box = route.buyBoxOf(o);
        uint256 amountIn = _amountIn(o, usdg.balanceOf(box));
        vm.prank(keeperA);
        (box, id) = route.openAndBuy{value: FEE}(o, KYBER_ID, amountIn, _kyberRoute(address(usdg), address(nvda), amountIn, box));
    }

    /// The S- burn on Starknet arriving: the S- token's message to its Robinhood collateral router, through `process`.
    function _release(bytes32 snToken, address router, address to, uint256 amount) internal {
        mailbox.inbound(SN, snToken, router, abi.encodePacked(bytes32(uint256(uint160(to))), amount));
    }

    /// The last Hyperlane dispatch: (router, recipient on Starknet, amount).
    function _lastWarp() internal view returns (address from, bytes32 to, uint256 amount) {
        MockHypMailbox.Sent memory s = mailbox.lastSent();
        from = s.sender;
        (to, amount) = abi.decode(_slice(s.body, 0, 64), (bytes32, uint256));
    }

    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory r) {
        r = new bytes(len);
        for (uint256 i; i < len; ++i) {
            r[i] = b[start + i];
        }
    }
}
