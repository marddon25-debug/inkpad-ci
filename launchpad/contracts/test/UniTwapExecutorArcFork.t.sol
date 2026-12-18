// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniTwapExecutor, ITwapFeeRouter, ITwapPermit2} from "../src/twap/UniTwapExecutor.sol";

interface IPermit2Approve {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// UniTwapExecutor on an Arc MAINNET fork: the REAL PadFeeRouter, the REAL v4 venue and UNIPAD, the canonical Permit2.
/// A throwaway maker signs one order and grants a Permit2 allowance; a keeper runs every slice in its window. Arc's USDC
/// (0x3600) moves native balance through a precompile a fork does not have, so test/fixtures/arc-usdc-shim.hex stands in
/// at 0x3600 (ERC-20 bookkeeping; each holder starts at its forked native balance / 1e12), as in web/scripts/arc-bundle-fork.
///   ARC_FORK_RPC=https://arc-rpc.publicnode.com FOUNDRY_OUT=out-twap FOUNDRY_CACHE_PATH=cache-twap \
///     forge test --match-path test/UniTwapExecutorArcFork.t.sol -vv
/// Without ARC_FORK_RPC it skips.
contract UniTwapExecutorArcForkTest is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant ROUTER = 0x3eC3D0b5d30611F8BDB918c4c15A9F978C8360e1; // the venue's feeRouter()
    address constant VENUE = 0xC62ba16611827602679933aCeFFd491599a5669c;
    address constant UNIPAD = 0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C;
    UniTwapExecutor ex;
    uint256 makerKey = 0x7A3B;
    address maker;
    address keeper = address(0xBEEF);

    function setUp() public {
        string memory rpc = vm.envOr("ARC_FORK_RPC", string(""));
        vm.skip(bytes(rpc).length == 0);
        vm.createSelectFork(rpc);
        vm.etch(USDC, vm.parseBytes(vm.readFile("test/fixtures/arc-usdc-shim.hex")));
        assertGt(PERMIT2.code.length, 0, "Permit2 on Arc");
        ex = new UniTwapExecutor(ITwapFeeRouter(ROUTER), ITwapPermit2(PERMIT2));
        maker = vm.addr(makerKey);
        vm.deal(maker, 100e18); // 100 USDC through the shim (its native-balance start), plus gas
        vm.startPrank(maker);
        IERC20(USDC).approve(PERMIT2, type(uint256).max);
        IERC20(UNIPAD).approve(PERMIT2, type(uint256).max);
        IPermit2Approve(PERMIT2).approve(USDC, address(ex), type(uint160).max, uint48(block.timestamp + 30 days));
        IPermit2Approve(PERMIT2).approve(UNIPAD, address(ex), type(uint160).max, uint48(block.timestamp + 30 days));
        vm.stopPrank();
    }

    function order(bool sell, uint256 total, uint256 limit) internal view returns (UniTwapExecutor.TwapOrder memory) {
        return UniTwapExecutor.TwapOrder({
            maker: maker, token: UNIPAD, quote: USDC, venue: VENUE, sell: sell, totalIn: total,
            slices: 3, interval: 600, start: uint64(block.timestamp), deadline: uint64(block.timestamp + 3_600),
            limitPrice: limit, keeperFeeBps: 10, nonce: sell ? 2 : 1
        });
    }

    function sign(UniTwapExecutor.TwapOrder memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerKey, ex.hashOrder(o));
        return abi.encodePacked(r, s, v);
    }

    // prices are quote raw units per 1e36 token raw units (the contract's PRICE_ONE)
    function test_fork_buy_then_sell_twap_on_the_real_route() public {
        // BUY 3 USDC in 3 slices, limit 1 USDC per whole token (UNIPAD trades near 1e-6 USDC)
        UniTwapExecutor.TwapOrder memory b = order(false, 3e6, 1e6 * 1e18);
        bytes memory bsig = sign(b);
        uint256 u0 = IERC20(USDC).balanceOf(maker);
        for (uint32 i = 0; i < 3; i++) {
            vm.warp(b.start + uint256(i) * b.interval + 1);
            vm.prank(keeper);
            ex.executeSlice(b, bsig, i);
        }
        uint256 held = IERC20(UNIPAD).balanceOf(maker);
        assertGt(held, 0, "the maker holds the tokens");
        assertEq(u0 - IERC20(USDC).balanceOf(maker), 3e6, "exactly the total left the maker");
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0, "the executor holds nothing");
        assertEq(IERC20(UNIPAD).balanceOf(address(ex)), 0);
        assertGt(IERC20(USDC).balanceOf(keeper), 0, "keeper fee paid");
        uint256 paid = (3e6 * ex.PRICE_ONE()) / held; // the effective price, every fee included
        emit log_named_uint("UNIPAD bought (wei)", held);
        emit log_named_uint("effective buy price (USDC raw per 1e36)", paid);

        // a sell limit ABOVE what was paid cannot be met after a round trip's fees: refused, nothing moves
        UniTwapExecutor.TwapOrder memory hi = order(true, held, paid * 101 / 100);
        bytes memory hisig = sign(hi);
        vm.warp(hi.start + 1);
        vm.expectRevert();
        ex.executeSlice(hi, hisig, 0);
        assertEq(IERC20(UNIPAD).balanceOf(maker), held);

        // SELL it all back in 3 slices, limit 15% under the buy price (a measured UNIPAD round trip costs ~10.5%: pool
        // fees + the router's app fee both ways + the keeper fee)
        uint256 floorPx = paid * 85 / 100;
        UniTwapExecutor.TwapOrder memory s = order(true, held, floorPx);
        s.nonce = 3;
        bytes memory ssig = sign(s);
        uint256 u1 = IERC20(USDC).balanceOf(maker);
        for (uint32 i = 0; i < 3; i++) {
            vm.warp(s.start + uint256(i) * s.interval + 1);
            vm.prank(keeper);
            ex.executeSlice(s, ssig, i);
        }
        uint256 back = IERC20(USDC).balanceOf(maker) - u1;
        assertEq(IERC20(UNIPAD).balanceOf(maker), 0, "every slice sold");
        assertGe(back * ex.PRICE_ONE() / held, floorPx, "the maker got at least the limit, net of every fee");
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0);
        assertEq(IERC20(UNIPAD).balanceOf(address(ex)), 0);
        emit log_named_uint("USDC back from the sell (6 dp)", back);
    }

    function test_fork_limit_refuses_a_price_worse_than_signed() public {
        // a buy limit of 1e-9 USDC per token, far under the market: the real router's own min-out refuses; nothing moves
        UniTwapExecutor.TwapOrder memory b = order(false, 3e6, 1e15);
        bytes memory bsig = sign(b);
        uint256 u0 = IERC20(USDC).balanceOf(maker);
        vm.expectRevert();
        ex.executeSlice(b, bsig, 0);
        assertEq(IERC20(USDC).balanceOf(maker), u0);
    }

    function test_fork_cancel_and_windows() public {
        UniTwapExecutor.TwapOrder memory b = order(false, 3e6, 1e6 * 1e18);
        bytes memory bsig = sign(b);
        vm.expectRevert(UniTwapExecutor.WrongSlice.selector); // slice 1 before slice 0
        ex.executeSlice(b, bsig, 1);
        ex.executeSlice(b, bsig, 0);
        vm.expectRevert(UniTwapExecutor.TooEarly.selector); // slice 1 before its window
        ex.executeSlice(b, bsig, 1);
        vm.prank(maker);
        ex.cancel(b);
        vm.warp(b.start + b.interval + 1);
        vm.expectRevert(UniTwapExecutor.OrderCancelledOrVoid.selector);
        ex.executeSlice(b, bsig, 1);
    }
}
