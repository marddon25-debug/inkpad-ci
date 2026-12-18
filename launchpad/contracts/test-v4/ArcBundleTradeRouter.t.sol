// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ArcBundleTradeRouter} from "../src/arc/ArcBundleTradeRouter.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcBundleTradeRouterTest
// Pure-mock harness (no PoolManager), real ECDSA order signatures (vm.sign). The mock venue + fee router reproduce the
// live interface: v4Buy pulls the quote from the caller and refunds unused input; v4Sell has the VENUE pull the tokens
// from the caller (who approved the venue) and pays the quote to `to`.

contract TToken {
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public taxBps; // optional transfer tax (burned), to prove amounts are MEASURED

    function setTax(uint256 b) external { taxBps = b; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function burn(address f, uint256 a) external { balanceOf[f] -= a; }

    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _move(msg.sender, to, a); return true; }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        uint256 al = allowance[f][msg.sender];
        require(al >= a, "allowance");
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) private {
        balanceOf[f] -= a;
        balanceOf[to] += a - (a * taxBps) / 10_000;
    }
}

contract TUsdc {
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public permitReverts;

    function setPermitReverts(bool b) external { permitReverts = b; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        uint256 al = allowance[f][msg.sender];
        require(al >= a, "allowance");
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
        return true;
    }

    /// EIP-2612 shape; the signature itself is not checked (unit tests drive the allowance effect).
    function permit(address owner, address spender, uint256 value, uint256, uint8, bytes32, bytes32) external {
        require(!permitReverts, "permit-reverts");
        allowance[owner][spender] = value;
    }
}

/// Venue: 1 USDC (6dp) <-> `rate` tokens (18dp). sellFor only from the fee router; pulls from `payer`.
contract TVenue {
    TUsdc public immutable usdc;
    address public feeRouter;
    uint256 public rate = 1e18;
    uint256 public sellKeepBps; // portion of the tokens a sell does NOT take (a partial fill)

    constructor(TUsdc u) { usdc = u; }
    function setFeeRouter(address r) external { feeRouter = r; }
    function setRate(uint256 r) external { rate = r; }
    function setSellKeep(uint256 b) external { sellKeepBps = b; }

    function buy(address tok, uint256 amountIn, uint256, address to, uint256) external returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), amountIn);
        out = (amountIn * rate) / 1e6;
        TToken(tok).mint(to, out);
    }

    function sell(address tok, uint256 amountIn, uint256, address to, uint256) external returns (uint256) {
        return _sell(tok, msg.sender, amountIn, to);
    }

    function sellFor(address tok, address payer, uint256 amountIn, uint256, address to, uint256) external returns (uint256) {
        require(msg.sender == feeRouter, "not fee router");
        return _sell(tok, payer, amountIn, to);
    }

    function _sell(address tok, address payer, uint256 amountIn, address to) private returns (uint256 out) {
        uint256 take = amountIn - (amountIn * sellKeepBps) / 10_000;
        TToken(tok).transferFrom(payer, address(this), take);
        out = (take * 1e6) / rate;
        usdc.mint(to, out);
    }
}

/// Fee router: 1% app fee each way (kept), refunds `refundBps` of a buy's input.
contract TFeeRouter {
    TUsdc public immutable usdc;
    uint256 public refundBps;

    constructor(TUsdc u) { usdc = u; }
    function setRefund(uint256 b) external { refundBps = b; }

    function v4Buy(address venue, address tok, uint256 amountIn, uint256 minOut, address to, uint256 dl) external returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), amountIn);
        uint256 refund = (amountIn * refundBps) / 10_000;
        uint256 net = ((amountIn - refund) * 99) / 100;
        usdc.approve(venue, net);
        out = TVenue(venue).buy(tok, net, minOut, to, dl);
        if (refund != 0) usdc.transfer(msg.sender, refund);
    }

    function v4Sell(address venue, address tok, uint256 amountIn, uint256, address to, uint256 dl) external returns (uint256 net) {
        uint256 got = TVenue(venue).sellFor(tok, msg.sender, amountIn, 0, address(this), dl);
        net = (got * 99) / 100;
        usdc.transfer(to, net);
    }
}

contract ArcBundleTradeRouterTest is Test {
    address internal constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    TUsdc internal usdc;
    TToken internal token;
    TVenue internal venue;
    TFeeRouter internal fr;
    ArcBundleTradeRouter internal router;
    uint256[] internal keys;
    address[] internal wallets;

    function setUp() public {
        usdc = new TUsdc();
        token = new TToken();
        venue = new TVenue(usdc);
        fr = new TFeeRouter(usdc);
        venue.setFeeRouter(address(fr));
        router = new ArcBundleTradeRouter(address(usdc), FEE_WALLET);
        for (uint256 i; i < 50; ++i) {
            uint256 k = uint256(keccak256(abi.encode("w", i)));
            keys.push(k);
            wallets.push(vm.addr(k));
        }
    }

    function _route(uint16 feeBps, bool viaRouter) internal view returns (ArcBundleTradeRouter.Route memory) {
        return ArcBundleTradeRouter.Route({venue: address(venue), feeRouter: viaRouter ? address(fr) : address(0), token: address(token), feeBps: feeBps});
    }

    function _order(ArcBundleTradeRouter.Route memory rt, uint256 i, bool sell, uint256 amt, uint256 minOut)
        internal
        view
        returns (ArcBundleTradeRouter.Order memory o)
    {
        uint256 dl = block.timestamp + 600;
        bytes32 d = router.orderDigest(rt, sell, amt, minOut, router.nonces(wallets[i]), dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], d);
        o = ArcBundleTradeRouter.Order({wallet: wallets[i], amountIn: amt, minOut: minOut, deadline: dl, sig: abi.encodePacked(r, s, v)});
    }

    function _sellOrders(ArcBundleTradeRouter.Route memory rt, uint256 n, uint256 each) internal returns (ArcBundleTradeRouter.Order[] memory os) {
        os = new ArcBundleTradeRouter.Order[](n);
        for (uint256 i; i < n; ++i) {
            token.mint(wallets[i], each);
            vm.prank(wallets[i]);
            token.approve(address(router), type(uint256).max);
            os[i] = _order(rt, i, true, each, 0);
        }
    }

    function _buyOrders(ArcBundleTradeRouter.Route memory rt, uint256 n, uint256 each)
        internal
        returns (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps)
    {
        os = new ArcBundleTradeRouter.Order[](n);
        ps = new ArcBundleTradeRouter.Permit[](n);
        for (uint256 i; i < n; ++i) {
            usdc.mint(wallets[i], each);
            os[i] = _order(rt, i, false, each, 0);
            ps[i] = ArcBundleTradeRouter.Permit({value: each, deadline: block.timestamp + 600, v: 27, r: bytes32(0), s: bytes32(0)});
        }
    }

    // ── sells ──

    function test_sell_oneSwap_proRata_fee() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 10, 100e18);
        uint256 out = router.bundleSell(rt, os);
        // 1000 tokens -> 1000 USDC at the venue, 1% app fee -> 990, 2% bundle fee -> 19.8 to the fee wallet
        assertEq(out, 990e6);
        assertEq(usdc.balanceOf(FEE_WALLET), 19.8e6);
        for (uint256 i; i < 10; ++i) {
            assertEq(token.balanceOf(wallets[i]), 0);
            assertEq(usdc.balanceOf(wallets[i]), 97.02e6);
            assertEq(router.nonces(wallets[i]), 1);
        }
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(token.balanceOf(address(router)), 0);
    }

    function test_sell_fifty_wallets_direct_venue() public {
        ArcBundleTradeRouter.Route memory rt = _route(1000, false);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 50, 7e18 + 3);
        uint256 g = gasleft();
        router.bundleSell(rt, os);
        emit log_named_uint("gas, 50-wallet sell", g - gasleft());
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function test_sell_unequal_amounts_and_tax_measured() public {
        token.setTax(100); // 1% burned on every transfer
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = new ArcBundleTradeRouter.Order[](3);
        uint256[3] memory amt = [uint256(10e18), 30e18, 60e18];
        for (uint256 i; i < 3; ++i) {
            token.mint(wallets[i], amt[i]);
            vm.prank(wallets[i]);
            token.approve(address(router), type(uint256).max);
            os[i] = _order(rt, i, true, amt[i], 0);
        }
        router.bundleSell(rt, os);
        uint256 a = usdc.balanceOf(wallets[0]);
        uint256 c = usdc.balanceOf(wallets[2]);
        assertApproxEqAbs(c, a * 6, 6);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function test_sell_minOut_enforced() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 2, 100e18);
        os[1] = _order(rt, 1, true, 100e18, 98e6); // wants more than the 97.02 it gets
        vm.expectRevert(ArcBundleTradeRouter.Slippage.selector);
        router.bundleSell(rt, os);
    }

    function test_sell_partialFill_reverts() public {
        venue.setSellKeep(100);
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 2, 100e18);
        vm.expectRevert(ArcBundleTradeRouter.Leftover.selector);
        router.bundleSell(rt, os);
    }

    // ── authorization ──

    function test_approvalAlone_cannotForceASale() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 1, 100e18);
        os[0].sig = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), uint8(27)); // not the wallet's signature
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleSell(rt, os);
    }

    function test_otherWalletsKey_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 2, 100e18);
        os[0].sig = os[1].sig; // wallet 1 signing for wallet 0
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleSell(rt, os);
    }

    function test_changedParam_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 1, 100e18);
        os[0].minOut = 0;
        os[0].amountIn = 100e18;
        rt.feeBps = 300; // submitter tries a different fee than signed
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleSell(rt, os);
        rt = _route(200, false); // or a different venue path than signed
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleSell(rt, os);
    }

    function test_replay_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 1, 50e18);
        token.mint(wallets[0], 50e18);
        router.bundleSell(rt, os);
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleSell(rt, os);
    }

    function test_expired_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 1, 50e18);
        vm.warp(block.timestamp + 601);
        vm.expectRevert(ArcBundleTradeRouter.Expired.selector);
        router.bundleSell(rt, os);
    }

    function test_feeFloor_enforced() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true); // 2% is too low for 11 wallets
        ArcBundleTradeRouter.Order[] memory os = _sellOrders(rt, 11, 1e18);
        vm.expectRevert(ArcBundleTradeRouter.BadFee.selector);
        router.bundleSell(rt, os);
        rt = _route(2_001, true);
        vm.expectRevert(ArcBundleTradeRouter.BadFee.selector);
        router.bundleSell(rt, os);
    }

    function test_tooMany_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(1200, true);
        ArcBundleTradeRouter.Order[] memory os = new ArcBundleTradeRouter.Order[](51);
        vm.expectRevert(ArcBundleTradeRouter.BadBundle.selector);
        router.bundleSell(rt, os);
    }

    // ── buys ──

    function test_buy_oneSwap_proRata_fee() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 10, 10e6);
        uint256 out = router.bundleBuy(rt, os, ps);
        // 100 USDC in, 2 USDC bundle fee, 98 to the fee router, 1% app fee -> 97.02 USDC buys 97.02 tokens
        assertEq(usdc.balanceOf(FEE_WALLET), 2e6);
        assertEq(out, 97.02e18);
        for (uint256 i; i < 10; ++i) {
            assertEq(token.balanceOf(wallets[i]), 9.702e18);
            assertEq(usdc.balanceOf(wallets[i]), 0);
        }
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(token.balanceOf(address(router)), 0);
    }

    function test_buy_refund_returned_proRata() public {
        fr.setRefund(1000); // the pool absorbs only 90%
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 3, 10e6);
        router.bundleBuy(rt, os, ps);
        uint256 back;
        for (uint256 i; i < 3; ++i) back += usdc.balanceOf(wallets[i]);
        assertEq(back, 2.94e6); // 10% of the 29.4 spent came back, split across the wallets
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function test_buy_fifty_wallets_direct_venue() public {
        ArcBundleTradeRouter.Route memory rt = _route(1000, false);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 50, 1e6 + 7);
        uint256 g = gasleft();
        router.bundleBuy(rt, os, ps);
        emit log_named_uint("gas, 50-wallet buy", g - gasleft());
        assertEq(token.balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function test_buy_frontRunPermit_tolerated_whenAllowanceStands() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 1, 10e6);
        vm.prank(wallets[0]);
        usdc.approve(address(router), 10e6);
        usdc.setPermitReverts(true);
        router.bundleBuy(rt, os, ps);
        assertGt(token.balanceOf(wallets[0]), 0);
    }

    function test_buy_permitFails_noAllowance_reverts() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 1, 10e6);
        usdc.setPermitReverts(true);
        vm.expectRevert(ArcBundleTradeRouter.PermitFailed.selector);
        router.bundleBuy(rt, os, ps);
    }

    function test_buy_minOut_enforced() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 2, 10e6);
        os[0] = _order(rt, 0, false, 10e6, 10e18);
        vm.expectRevert(ArcBundleTradeRouter.Slippage.selector);
        router.bundleBuy(rt, os, ps);
    }

    function test_buy_signedAsSell_rejected() public {
        ArcBundleTradeRouter.Route memory rt = _route(200, true);
        (ArcBundleTradeRouter.Order[] memory os, ArcBundleTradeRouter.Permit[] memory ps) = _buyOrders(rt, 1, 10e6);
        os[0] = _order(rt, 0, true, 10e6, 0); // a SELL order cannot be spent as a buy
        vm.expectRevert(ArcBundleTradeRouter.BadSignature.selector);
        router.bundleBuy(rt, os, ps);
    }
}
