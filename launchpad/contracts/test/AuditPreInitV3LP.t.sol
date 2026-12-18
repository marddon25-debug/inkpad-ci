// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// Regression for audit finding A-1 (four.meme class): the next launch token's address is
/// `keccak(rlp(pad, nonce))`, so anyone can `createPool` + `initialize` its V3 pool at an
/// arbitrary price BEFORE the token exists. The pre-fix pad adopted that price in
/// `_createInitPool` and seeded the whole 1e27 supply against it, letting a back-runner buy
/// ~99.9% of supply for dust. The fix forces the pool onto the intended opening price (snap
/// on the preferred tier, else a fresh fallback tier) before seeding.
contract AuditPreInitV3LP is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address attacker = address(0xBAD);

    uint160 constant MIN_SQRT = 4295128739 + 1;
    uint160 constant MAX_SQRT = 1461446703485210103287273052203988822378723970342 - 1;
    uint256 constant DL = type(uint256).max;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    function _params(string memory n, string memory s) internal view returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            n, s, "ipfs://x", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK,
            0, 0, address(0), 0, 0, 0, address(0)
        );
    }

    // The price `_createInitPool` intends to open at: DEFAULT_OPEN_MCAP cap-units of raw quote
    // against the whole supply, encoded in token0/token1 order. Mirrors the contract exactly.
    function _target(address token) internal view returns (uint160) {
        uint256 quoteAmt = pad.DEFAULT_OPEN_MCAP() * pad.mcapUnitOf(address(weth));
        uint256 tokenAmt = pad.TOTAL_SUPPLY();
        bool tokenIsToken0 = token < address(weth);
        return pad.snapper().encodeSqrtPrice(
            tokenIsToken0 ? quoteAmt : tokenAmt, tokenIsToken0 ? tokenAmt : quoteAmt
        );
    }

    /// The pad's next CREATE is the launch token (createPool is a CALL from the factory, the
    /// vault is curve-only), so the token address is the pad's current nonce.
    function _predictNextToken() internal view returns (address) {
        return vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
    }

    function _preInitAtFloor(address token) internal {
        vm.startPrank(attacker);
        address pool = factory.createPool(token, address(weth), pad.FEE_TIER());
        // The exact extreme the exploit used: token maximally cheap in quote terms.
        IUniswapV3Pool(pool).initialize(token < address(weth) ? MIN_SQRT : MAX_SQRT);
        vm.stopPrank();
    }

    // ---- the exploit, now defused -------------------------------------------------------

    function test_preinit_floor_cannot_set_the_opening_price() public {
        address predicted = _predictNextToken();
        _preInitAtFloor(predicted);

        vm.prank(creator);
        address token = pad.launch(_params("Noxa", "NOXA"));
        assertEq(token, predicted, "prediction held");

        address pool = pad.poolOf(token);
        (uint160 price,,,,,,) = IUniswapV3Pool(pool).slot0();

        // The kept pool opens at the intended price, not the attacker's floor. On the
        // preferred tier the price is forced exactly to target; a fallback tier is a fresh
        // pool initialized exactly at target. Either way it must equal target and must be
        // nowhere near the floor the attacker set.
        assertEq(price, _target(token), "opening price forced to intended target");
        assertGt(price, MIN_SQRT * 1000, "not sitting at the attacker's floor");

        // And the pool actually holds the launch's liquidity (a real, seeded market).
        assertGt(IERC20(token).balanceOf(pool), pad.TOTAL_SUPPLY() / 2, "supply seeded into the kept pool");
    }

    function test_preinit_then_dust_buy_cannot_sweep_supply() public {
        address predicted = _predictNextToken();
        _preInitAtFloor(predicted);

        vm.prank(creator);
        address token = pad.launch(_params("Noxa", "NOXA"));

        // Back-run with a dust buy, exactly as the exploit did.
        vm.deal(attacker, 1 ether);
        vm.startPrank(attacker);
        weth.deposit{value: 1 ether}();
        weth.approve(address(router), type(uint256).max);
        uint256 got;
        try router.buy(token, 1_000_000 wei, 0, attacker, DL) returns (uint256 out) { got = out; } catch {}
        vm.stopPrank();

        // Pre-fix this single dust buy took ~99.89% of supply. It must now be a rounding
        // speck of the 1e27 supply (well under 1%).
        assertLt(got, pad.TOTAL_SUPPLY() / 100, "dust buy cannot sweep the supply");
    }

    /// Control: an untampered launch still opens at exactly the same target, so the fix's
    /// fast path is behaviour-preserving.
    function test_clean_launch_opens_at_target() public {
        vm.prank(creator);
        address token = pad.launch(_params("Clean", "CLN"));
        address pool = pad.poolOf(token);
        (uint160 price,,,,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(price, _target(token), "clean launch opens at target");
        assertGt(IERC20(token).balanceOf(pool), pad.TOTAL_SUPPLY() / 2, "full supply seeded");
    }
}
