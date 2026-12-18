// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice The canary, rehearsed against the ALREADY-DEPLOYED Arc pad on a fork of real Arc.
///
/// This is not a duplicate of ArcMainnetFork.t.sol. That suite deploys a fresh pad inside the
/// test and proves the DESIGN. This one binds to the live mainnet addresses and proves the
/// THING THAT IS ACTUALLY OUT THERE - the bytecode strangers will trade against - still lets
/// the first buyer out.
///
/// The one substitution: Arc's USDC proxy delegates into native precompiles at 0x1800...0000
/// and ...0001, whose on-chain "code" is the single byte 0xef. That is not an EVM opcode, so
/// any fork that replays it dies with OpcodeNotFound. The real node handles those natively.
/// So USDC is etched with a plain 6-decimal mock, exactly as ArcMainnetFork.t.sol does. What
/// that means honestly: this proves the PAD, the ROUTER and the REAL Uniswap v3 factory, and
/// it cannot prove Arc's USDC itself. Only mainnet can, which is what the canary is for.
contract ArcCanaryLive is Test {
    Launchpad constant PAD = Launchpad(0x7d8089cb104325656f28D40aEa8CF309866Bf167);
    LaunchRouter constant ROUTER = LaunchRouter(0x47C00317Cc8ca7358223215497165Dca7F0E44D4);
    address constant USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;

    address creator = address(0xC12A);
    address buyer = address(0xB01A);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042 && address(PAD).code.length > 0;
    }

    function test_livePad_firstBuyerCanExit() public {
        if (!onArc) {
            console2.log("skipped: not forked onto Arc with the live pad");
            return;
        }
        // bind-checks against the real deployment
        assertEq(address(PAD.base()), USDC, "live pad base");
        assertEq(address(PAD.router()), address(ROUTER), "live pad router");
        assertFalse(PAD.BASE_IS_18(), "live pad must be the 6-dp V3LP-only build");
        assertEq(PAD.tradeFeeBps(), 10, "live pad platform fee");

        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(USDC, address(impl).code);

        vm.prank(creator);
        address token = PAD.launch(
            Launchpad.LaunchParams(
                "Pad Canary", "CANARY", "ipfs://pad-canary",
                Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                100, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        assertTrue(token != address(0), "launch produced no token");

        uint256 spend = 5e6; // the same 5 USDC the mainnet canary will spend
        MockERC20(USDC).mint(buyer, spend);

        vm.startPrank(buyer);
        IERC20(USDC).approve(address(ROUTER), type(uint256).max);
        uint256 bought = ROUTER.buy(token, spend, 0, buyer, DL);
        vm.stopPrank();
        assertGt(bought, 0, "first buy on the fresh pool filled nothing");

        vm.startPrank(buyer);
        IERC20(token).approve(address(ROUTER), type(uint256).max);
        uint256 back = ROUTER.sell(token, bought, 0, buyer, DL);
        vm.stopPrank();

        assertEq(IERC20(token).balanceOf(buyer), 0, "position did not fully leave the wallet");
        assertGt(back, 0, "THE FIRST BUYER COULD NOT EXIT the live pad");

        uint256 bps = (back * 10000) / spend;
        console2.log("LIVE Arc pad - spend (6dp)   ", spend);
        console2.log("LIVE Arc pad - returned (6dp)", back);
        console2.log("LIVE Arc pad - bps returned  ", bps);
        assertGt(bps, 8500, "first buyer recovered less than 85% on the live pad");
        assertLt(bps, 10000, "round trip profited with no price move");
    }
}
