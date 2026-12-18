// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcV4LauncherAS} from "../src/arc/v2/ArcV4LauncherAS.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// THE "fee in USDC" PROOF the coordinator asked for: UniRouter.swapExactOut against a REAL ArcDynFeeHookAS pool.
// A BUY as exact-OUTPUT (the launch token is the SPECIFIED side) makes USDC the UNSPECIFIED side, so the hook's
// platform+creator fee is taken on the USDC INPUT - it lands in USDC, never in the launch token. The existing
// exact-INPUT buy (PadFeeRouter.v4Buy, USDC specified) is the control: its fee lands in the TOKEN.
//
// No import of src/v4 or lib/v4-core here: the PoolManager, venue, hook and UniRouter are deployed from their
// artifacts and driven through ABI-identical interfaces, exactly as test-v4/ArcV4LauncherAS.t.sol does. UniRouter
// is compiled under the v4 profile (out-v4), like PoolManager, and deployed by its artifact path.
//   FOUNDRY_PROFILE=v4 forge test --match-contract UniRouterFeeCurrencyAS

interface IPMA {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(ArcPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

interface IVenueTA {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function setFeeRouter(address r) external;
}

interface IHookTA {
    function accruedOf(address token, address cur) external view returns (uint128 platform, uint128 creator);
}

// ABI-identical to src/v4/router/UniRouter.sol (structs + swapExactOut). kind 2 == V4.
interface IUniRouter {
    struct Hop {
        uint8 kind;
        address pool;
        address tokenOut;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    struct ExactOut {
        address tokenIn;
        address tokenOut;
        uint256 amountOut;
        uint256 maxIn;
        address to;
        uint256 deadline;
        uint8 flags;
        Hop[] hops;
    }

    function swapExactOut(ExactOut calldata e) external payable returns (uint256 amountIn);
}

contract UniRouterFeeCurrencyASTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant MKT = address(0x3A3A);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant TREASURY = address(0xFEE);
    address internal constant FEE_WALLET = address(0xFEE1);
    uint256 internal constant T0 = 1_790_000_000;

    IPMA internal pm;
    IERC20 internal usdc;
    ArcV4LauncherAS internal launcher;
    IVenueTA internal venue;
    IHookTA internal hook;
    PadFeeRouter internal router;
    IUniRouter internal uni;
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
        pm = IPMA(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this))));
        launcher = new ArcV4LauncherAS(ARC_USDC, TREASURY, 100, 0, address(new ArcSplitVault()));
        venue = IVenueTA(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        vm.etch(HOOK, deployCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS", abi.encode(address(pm), address(venue), TREASURY)).code);
        hook = IHookTA(HOOK);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
        // UniRouter with its OWN fee set to 0, so the only fee in play is the hook's platform+creator cut.
        uni = IUniRouter(deployCode("out-v4/UniRouter.sol/UniRouter.json", abi.encode(address(pm), address(0), FEE_WALLET, uint16(0), address(this), new address[](0))));
        address[2] memory w = [ALICE, BOB];
        for (uint256 i; i < w.length; ++i) deal(ARC_USDC, w[i], 1_000_000e6, true);
        deal(ARC_USDC, CREATOR, 1_000_000e6, true);
    }

    function _launch() internal returns (address token) {
        address[] memory none = new address[](0);
        // creatorBuyBps 5% / creatorSellBps 3% (so a buy accrues a creator fee); the creator-tax split is 100% to the
        // creator (holders/marketing 0); opening mcap 5000 USDC; seed buy 5000 USDC for immediate liquidity. The
        // platform fee is the launcher default (constructor). No opening premium (owner default unset = off).
        ArcV4LauncherAS.LaunchParams memory p =
            ArcV4LauncherAS.LaunchParams("AS", "AS", "ipfs://x", 500, 300, 5_000e6, 0, 10_000, 0, MKT, 0, 0, 0, false, 0);
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 5_000e6 + launcher.creationFeeUsdc());
        (token,) = launcher.launch(p, 5_000e6, 1, block.timestamp + 1 hours, none);
        vm.stopPrank();
    }

    /// UniRouter.swapExactOut BUY: the launch token is the specified (output) side, so the hook fee is taken on the
    /// USDC input. The fee lands in USDC (accruedOf[token][USDC] grows) and NOT in the token (accruedOf[token][token]
    /// stays flat). This is the whole point of routing BUYS exact-output once UniRouter is live on Arc.
    function test_unirouter_exact_out_buy_takes_fee_in_usdc() public needsCancun {
        address token = _launch();
        ArcPoolKey memory key = venue.keyOf(token);

        (uint128 platU0, uint128 creU0) = hook.accruedOf(token, ARC_USDC);
        (uint128 platT0, uint128 creT0) = hook.accruedOf(token, token);

        IUniRouter.Hop[] memory hops = new IUniRouter.Hop[](1);
        hops[0] = IUniRouter.Hop({kind: 2, pool: address(0), tokenOut: token, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks, hookData: ""});
        uint256 amountOut = 1_000_000 ether; // exact tokens to receive
        IUniRouter.ExactOut memory e = IUniRouter.ExactOut({
            tokenIn: ARC_USDC, tokenOut: token, amountOut: amountOut, maxIn: 500_000e6, to: ALICE,
            deadline: block.timestamp + 60, flags: 0, hops: hops
        });

        uint256 tokBefore = IERC20(token).balanceOf(ALICE);
        vm.startPrank(ALICE);
        usdc.approve(address(uni), type(uint256).max);
        uint256 paid = uni.swapExactOut(e);
        vm.stopPrank();

        assertEq(IERC20(token).balanceOf(ALICE) - tokBefore, amountOut, "ALICE got exactly amountOut tokens");
        assertGt(paid, 0, "spent USDC");

        (uint128 platU1, uint128 creU1) = hook.accruedOf(token, ARC_USDC);
        (uint128 platT1, uint128 creT1) = hook.accruedOf(token, token);
        assertGt(platU1, platU0, "platform fee accrued IN USDC");
        assertGt(creU1, creU0, "creator fee accrued IN USDC");
        assertEq(platT1, platT0, "NO platform fee accrued in the token");
        assertEq(creT1, creT0, "NO creator fee accrued in the token");
    }

    /// Control: the existing exact-INPUT buy (USDC specified) takes the fee on the TOKEN output - the exact behaviour
    /// the exact-output rewire replaces. Proves the two paths differ only in the fee CURRENCY, as designed.
    function test_exact_in_buy_takes_fee_in_token_control() public needsCancun {
        address token = _launch();
        (uint128 platT0,) = hook.accruedOf(token, token);
        (uint128 platU0,) = hook.accruedOf(token, ARC_USDC);

        vm.startPrank(BOB);
        usdc.approve(address(router), 10_000e6);
        router.v4Buy(address(venue), token, 10_000e6, 1, BOB, type(uint256).max);
        vm.stopPrank();

        (uint128 platT1,) = hook.accruedOf(token, token);
        (uint128 platU1,) = hook.accruedOf(token, ARC_USDC);
        assertGt(platT1, platT0, "exact-input buy accrues the platform fee IN THE TOKEN");
        assertEq(platU1, platU0, "exact-input buy accrues NOTHING extra in USDC");
    }
}
