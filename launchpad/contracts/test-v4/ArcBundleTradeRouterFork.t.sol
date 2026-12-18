// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArcBundleTradeRouter} from "../src/arc/ArcBundleTradeRouter.sol";

interface IUsdcPermit {
    function nonces(address) external view returns (uint256);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

// ARC_FORK_RPC=https://arc.gateway.tenderly.co ARC_TOKEN=0x... ARC_VENUE=0x... ARC_FEE_ROUTER=0x... \
//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcBundleTradeRouterForkTest -vv
// Real Arc mainnet state: the live LaunchToken, venue and PadFeeRouter. Skips (loudly) without ARC_FORK_RPC.
contract ArcBundleTradeRouterForkTest is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    ArcBundleTradeRouter router;
    ArcBundleTradeRouter.Route rt;
    uint256[] keys;
    address[] wallets;
    bool on;

    function setUp() public {
        string memory rpc = vm.envOr("ARC_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        on = true;
        router = new ArcBundleTradeRouter(USDC, FEE_WALLET);
        rt = ArcBundleTradeRouter.Route({venue: vm.envAddress("ARC_VENUE"), feeRouter: vm.envAddress("ARC_FEE_ROUTER"), token: vm.envAddress("ARC_TOKEN"), feeBps: 200});
        for (uint256 i; i < 10; ++i) {
            uint256 k = uint256(keccak256(abi.encode("fork-w", i)));
            keys.push(k);
            wallets.push(vm.addr(k));
            vm.deal(wallets[i], 20 ether); // Arc: native USDC (18 dp) == 0x3600 ERC-20 (6 dp)
        }
    }

    function _sig(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    function test_fork_buy_then_sell_ten_wallets() public {
        if (!on) { emit log("SKIPPED: set ARC_FORK_RPC"); return; }
        emit log_named_uint("usdc of wallet0 (6dp)", IERC20(USDC).balanceOf(wallets[0]));
        uint256 n = wallets.length;
        uint256 dl = block.timestamp + 600;
        ArcBundleTradeRouter.Order[] memory os = new ArcBundleTradeRouter.Order[](n);
        ArcBundleTradeRouter.Permit[] memory ps = new ArcBundleTradeRouter.Permit[](n);
        bytes32 PERMIT_TH = keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
        for (uint256 i; i < n; ++i) {
            uint256 amt = 1e6 * (i + 1); // 1..10 USDC
            os[i] = ArcBundleTradeRouter.Order({wallet: wallets[i], amountIn: amt, minOut: 0, deadline: dl,
                sig: _sig(keys[i], router.orderDigest(rt, false, amt, 0, router.nonces(wallets[i]), dl))});
            bytes32 sh = keccak256(abi.encode(PERMIT_TH, wallets[i], address(router), amt, IUsdcPermit(USDC).nonces(wallets[i]), dl));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], keccak256(abi.encodePacked("\x19\x01", IUsdcPermit(USDC).DOMAIN_SEPARATOR(), sh)));
            ps[i] = ArcBundleTradeRouter.Permit({value: amt, deadline: dl, v: v, r: r, s: s});
        }
        uint256 fee0 = IERC20(USDC).balanceOf(FEE_WALLET);
        uint256 g = gasleft();
        uint256 out = router.bundleBuy(rt, os, ps);
        emit log_named_uint("buy gas", g - gasleft());
        emit log_named_uint("tokens bought", out);
        assertGt(out, 0);
        assertEq(IERC20(USDC).balanceOf(FEE_WALLET) - fee0, 1.1e6); // 2% of 55 USDC
        IERC20 tok = IERC20(rt.token);
        for (uint256 i; i < n; ++i) assertGt(tok.balanceOf(wallets[i]), 0);
        assertApproxEqRel(tok.balanceOf(wallets[9]), tok.balanceOf(wallets[0]) * 10, 0.001e18);
        assertEq(tok.balanceOf(address(router)), 0);
        assertEq(IERC20(USDC).balanceOf(address(router)), 0);

        // SELL everything back in ONE tx
        vm.roll(block.number + 2);
        vm.warp(block.timestamp + 2);
        dl = block.timestamp + 600;
        uint256[] memory usdcBefore = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            uint256 bal = tok.balanceOf(wallets[i]);
            vm.prank(wallets[i]);
            tok.approve(address(router), type(uint256).max);
            usdcBefore[i] = IERC20(USDC).balanceOf(wallets[i]);
            os[i] = ArcBundleTradeRouter.Order({wallet: wallets[i], amountIn: bal, minOut: 0, deadline: dl,
                sig: _sig(keys[i], router.orderDigest(rt, true, bal, 0, router.nonces(wallets[i]), dl))});
        }
        g = gasleft();
        uint256 proceeds = router.bundleSell(rt, os);
        emit log_named_uint("sell gas", g - gasleft());
        emit log_named_uint("sell proceeds (6dp)", proceeds);
        assertGt(proceeds, 0);
        for (uint256 i; i < n; ++i) {
            assertEq(tok.balanceOf(wallets[i]), 0);
            assertGt(IERC20(USDC).balanceOf(wallets[i]), usdcBefore[i]);
        }
        assertEq(tok.balanceOf(address(router)), 0);
        assertEq(IERC20(USDC).balanceOf(address(router)), 0);
    }
}
