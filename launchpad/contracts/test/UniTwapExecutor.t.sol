// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {UniTwapExecutor, ITwapFeeRouter, ITwapPermit2} from "../src/twap/UniTwapExecutor.sol";

/// Permit2's AllowanceTransfer, reduced to what the executor uses: a per (owner, token, spender) allowance.
contract MockPermit2 is ITwapPermit2 {
    mapping(address => mapping(address => mapping(address => uint256))) public allowance;
    function approve(address token, address spender, uint256 amount) external { allowance[msg.sender][token][spender] = amount; }
    function transferFrom(address from, address to, uint160 amount, address token) external {
        uint256 a = allowance[from][token][msg.sender];
        require(a >= amount, "permit2: allowance");
        allowance[from][token][msg.sender] = a - amount;
        IERC20(token).transferFrom(from, to, amount); // the owner approved Permit2 on the token
    }
}

contract MockVenue {
    address public immutable quote;
    constructor(address q) { quote = q; }
    function quoteFor(address) external view returns (address) { return quote; }
    /// like the real venue's sellFor: the VENUE pulls the tokens from the payer (who approved the venue)
    function pull(address token, address from, address to, uint256 amount) external { IERC20(token).transferFrom(from, to, amount); }
}

/// The PadFeeRouter's v4 legs at a settable price (quote raw per 1e18 token raw), with its app fee off the input (buy) or
/// the proceeds (sell) and its min-out check, exactly as the real router enforces them.
contract MockRouter is ITwapFeeRouter {
    MockERC20 public immutable quote;
    MockERC20 public immutable token;
    uint256 public price; // quote per 1e18 token
    uint16 public appFeeBps = 30;
    constructor(MockERC20 q, MockERC20 t, uint256 p) { quote = q; token = t; price = p; }
    function setPrice(uint256 p) external { price = p; }
    function v4Buy(address, address, uint256 amountIn, uint256 minOut, address to, uint256) external returns (uint256 out) {
        quote.transferFrom(msg.sender, address(this), amountIn);
        uint256 net = amountIn - (amountIn * appFeeBps) / 10_000;
        out = (net * 1e18) / price;
        require(out >= minOut, "Slippage");
        token.mint(to, out);
    }
    function v4Sell(address venue, address, uint256 amountIn, uint256 minOut, address to, uint256) external returns (uint256 net) {
        MockVenue(venue).pull(address(token), msg.sender, address(this), amountIn); // the venue pulls from the caller (the executor)
        uint256 gross = (amountIn * price) / 1e18;
        net = gross - (gross * appFeeBps) / 10_000;
        require(net >= minOut, "Slippage");
        quote.mint(to, net);
    }
}

contract UniTwapExecutorTest is Test {
    MockERC20 usdc;
    MockERC20 tok;
    MockPermit2 p2;
    MockVenue venue;
    MockRouter router;
    UniTwapExecutor ex;
    uint256 makerKey = 0xA11CE;
    address maker;
    address keeper = address(0xBEEF);
    uint256 constant PX = 2e6; // 2 USDC (6 dp) per whole token

    function setUp() public {
        usdc = new MockERC20("USDC", "USDC", 6, 0);
        tok = new MockERC20("TOK", "TOK", 18, 0);
        p2 = new MockPermit2();
        venue = new MockVenue(address(usdc));
        router = new MockRouter(usdc, tok, PX);
        ex = new UniTwapExecutor(ITwapFeeRouter(address(router)), ITwapPermit2(address(p2)));
        maker = vm.addr(makerKey);
        usdc.mint(maker, 1_000e6);
        tok.mint(maker, 1_000e18);
        vm.startPrank(maker);
        usdc.approve(address(p2), type(uint256).max);
        tok.approve(address(p2), type(uint256).max);
        p2.approve(address(usdc), address(ex), type(uint160).max);
        p2.approve(address(tok), address(ex), type(uint160).max);
        vm.stopPrank();
        vm.warp(1_000_000);
    }

    function order(bool sell, uint256 total, uint256 limit) internal view returns (UniTwapExecutor.TwapOrder memory o) {
        o = UniTwapExecutor.TwapOrder({
            maker: maker, token: address(tok), quote: address(usdc), venue: address(venue), sell: sell, totalIn: total,
            slices: 3, interval: 600, start: uint64(block.timestamp), deadline: uint64(block.timestamp + 3_600),
            limitPrice: limit * 1e18, keeperFeeBps: 10, nonce: 1 // limits below read per WHOLE token; the contract scale is 1e36
        });
    }

    function sign(UniTwapExecutor.TwapOrder memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerKey, ex.hashOrder(o));
        return abi.encodePacked(r, s, v);
    }

    function test_buy_three_slices_in_their_windows_tokens_straight_to_maker() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 100e6, 2.2e6); // buy at most 2.2 USDC per token
        bytes memory sig = sign(o);
        uint256 t0 = tok.balanceOf(maker);
        for (uint32 i = 0; i < 3; i++) {
            vm.warp(o.start + uint256(i) * o.interval + 1);
            vm.prank(keeper);
            ex.executeSlice(o, sig, i);
        }
        assertEq(ex.filled(ex.hashOrder(o)), 3);
        assertEq(usdc.balanceOf(maker), 900e6, "exactly the total left the maker");
        assertGt(tok.balanceOf(maker) - t0, 0);
        assertEq(usdc.balanceOf(address(ex)), 0, "nothing held between slices");
        assertEq(tok.balanceOf(address(ex)), 0);
        uint256 s0 = 33_333_333;
        uint256 s2 = 33_333_334;
        assertEq(usdc.balanceOf(keeper), (s0 * 10) / 10_000 * 2 + (s2 * 10) / 10_000, "keeper fee per slice");
    }

    function test_sell_slices_proceeds_to_maker_minus_keeper_fee() public {
        UniTwapExecutor.TwapOrder memory o = order(true, 30e18, 1.8e6); // sell at least 1.8 USDC per token
        bytes memory sig = sign(o);
        uint256 u0 = usdc.balanceOf(maker);
        for (uint32 i = 0; i < 3; i++) {
            vm.warp(o.start + uint256(i) * o.interval);
            vm.prank(keeper);
            ex.executeSlice(o, sig, i);
        }
        assertEq(tok.balanceOf(maker), 970e18);
        // 30 tokens * 2 USDC, less the router's 0.3% and the keeper's 0.1%
        assertApproxEqAbs(usdc.balanceOf(maker) - u0, 60e6 - 180_000 - 59_820, 3);
        assertEq(usdc.balanceOf(address(ex)), 0);
        assertEq(tok.balanceOf(address(ex)), 0);
    }

    function test_price_limit_enforced_after_all_fees() public {
        // buy limit exactly at the pool price: the router's 0.3% and the keeper's 0.1% make the effective price worse
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, PX);
        bytes memory sig = sign(o);
        vm.expectRevert(bytes("Slippage"));
        ex.executeSlice(o, sig, 0);
        // the pool moves against a sell limit: refused
        UniTwapExecutor.TwapOrder memory s = order(true, 3e18, 2e6);
        bytes memory ssig = sign(s);
        router.setPrice(1.9e6);
        vm.expectRevert(bytes("Slippage"));
        ex.executeSlice(s, ssig, 0);
    }

    function test_slices_in_order_once_each_and_never_early() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        bytes memory sig = sign(o);
        vm.expectRevert(UniTwapExecutor.WrongSlice.selector);
        ex.executeSlice(o, sig, 1); // not the next one
        ex.executeSlice(o, sig, 0);
        vm.expectRevert(UniTwapExecutor.WrongSlice.selector);
        ex.executeSlice(o, sig, 0); // twice
        vm.expectRevert(UniTwapExecutor.TooEarly.selector);
        ex.executeSlice(o, sig, 1); // before its time
    }

    function test_no_bunching_a_missed_slice_is_skipped_never_run_late() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        bytes memory sig = sign(o);
        vm.warp(o.start + 2 * uint256(o.interval) - 1); // slice 0's window [start, start+600) has passed; slice 1's is open
        vm.expectRevert(UniTwapExecutor.Missed.selector);
        ex.executeSlice(o, sig, 0);
        uint256 u0 = usdc.balanceOf(maker);
        ex.skipMissed(o, 0); // records the miss, moves nothing
        assertEq(usdc.balanceOf(maker), u0);
        ex.executeSlice(o, sig, 1); // slice 1 runs in its own window
        vm.expectRevert(UniTwapExecutor.NotMissed.selector);
        ex.skipMissed(o, 2); // its window is still ahead
    }

    function test_bad_signature_cancel_and_nonce_void() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, ex.hashOrder(o));
        vm.expectRevert(UniTwapExecutor.BadSignature.selector);
        ex.executeSlice(o, abi.encodePacked(r, s, v), 0);
        bytes memory sig = sign(o);
        vm.expectRevert(UniTwapExecutor.NotMaker.selector);
        ex.cancel(o);
        vm.prank(maker);
        ex.cancel(o);
        vm.expectRevert(UniTwapExecutor.OrderCancelledOrVoid.selector);
        ex.executeSlice(o, sig, 0);
        UniTwapExecutor.TwapOrder memory o2 = order(false, 30e6, 3e6);
        o2.nonce = 5;
        bytes memory sig2 = sign(o2);
        vm.prank(maker);
        ex.invalidateNonces(6);
        vm.expectRevert(UniTwapExecutor.OrderCancelledOrVoid.selector);
        ex.executeSlice(o2, sig2, 0);
    }

    function test_order_terms_are_signed_a_keeper_cannot_change_them() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        bytes memory sig = sign(o);
        o.totalIn = 300e6; // a bigger slice
        vm.expectRevert(UniTwapExecutor.BadSignature.selector);
        ex.executeSlice(o, sig, 0);
        o.totalIn = 30e6;
        o.keeperFeeBps = 50; // a bigger keeper fee
        vm.expectRevert(UniTwapExecutor.BadSignature.selector);
        ex.executeSlice(o, sig, 0);
        o.keeperFeeBps = 51; // above the hard cap, even if signed
        bytes memory sig51 = sign(o);
        vm.expectRevert(UniTwapExecutor.BadOrder.selector);
        ex.executeSlice(o, sig51, 0);
    }

    function test_window_is_half_open_no_two_slices_share_a_second() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        bytes memory sig = sign(o);
        vm.warp(o.start + o.interval); // slice 0's end == slice 1's start
        vm.expectRevert(UniTwapExecutor.Missed.selector);
        ex.executeSlice(o, sig, 0);
        ex.skipMissed(o, 0);
        ex.executeSlice(o, sig, 1);
        vm.expectRevert(UniTwapExecutor.TooEarly.selector);
        ex.executeSlice(o, sig, 2);
    }

    function test_expired_and_wrong_quote() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 30e6, 3e6);
        o.deadline = uint64(block.timestamp + 100);
        bytes memory sig = sign(o);
        vm.warp(block.timestamp + 101);
        vm.expectRevert(UniTwapExecutor.Expired.selector);
        ex.executeSlice(o, sig, 0);
        UniTwapExecutor.TwapOrder memory w = order(false, 30e6, 3e6);
        w.quote = address(0xD00D); // the venue's quote is USDC
        bytes memory wsig = sign(w);
        vm.expectRevert(UniTwapExecutor.WrongQuote.selector);
        ex.executeSlice(w, wsig, 0);
    }

    function test_total_is_exact_with_a_remainder() public {
        UniTwapExecutor.TwapOrder memory o = order(false, 100e6 + 2, 3e6);
        assertEq(ex.sliceAmount(o, 0) + ex.sliceAmount(o, 1) + ex.sliceAmount(o, 2), 100e6 + 2);
    }

    function test_allowance_can_only_be_used_slice_by_slice() public {
        // even with an unlimited Permit2 allowance, one call moves exactly one slice
        UniTwapExecutor.TwapOrder memory o = order(false, 300e6, 3e6);
        bytes memory sig = sign(o);
        uint256 u0 = usdc.balanceOf(maker);
        ex.executeSlice(o, sig, 0);
        assertEq(u0 - usdc.balanceOf(maker), 100e6);
    }

    /// The web's EIP-712 hash (lib/twapExecutor.ts twapOrderHash) is pinned to this vector in scripts/twap-onchain.test.mjs.
    function test_hash_vector_matches_the_web() public {
        vm.chainId(5042);
        address at = address(0x7777777777777777777777777777777777777777);
        deployCodeTo("UniTwapExecutor.sol:UniTwapExecutor", abi.encode(address(0x3eC3D0b5d30611F8BDB918c4c15A9F978C8360e1), address(0x000000000022D473030F116dDEE9F6B43aC78BA3)), at);
        UniTwapExecutor.TwapOrder memory o = UniTwapExecutor.TwapOrder({
            maker: address(0x1111111111111111111111111111111111111111), token: address(0x2222222222222222222222222222222222222222),
            quote: address(0x3600000000000000000000000000000000000000), venue: address(0x4444444444444444444444444444444444444444),
            sell: true, totalIn: 123456789, slices: 7, interval: 600, start: 1_800_000_000, deadline: 1_800_004_200,
            limitPrice: 1055165979034682557, keeperFeeBps: 10, nonce: 1_800_000_000_000_123
        });
        emit log_named_bytes32("vector", UniTwapExecutor(at).hashOrder(o));
    }
}
