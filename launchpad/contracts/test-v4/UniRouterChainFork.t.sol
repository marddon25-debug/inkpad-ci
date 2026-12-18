// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";

interface IERC20C {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IPermit2C {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// The same UniRouter-vs-Universal-Router v4 comparison as UniRouterForkTest, on ANY EVM chain's live pool (native
/// or ERC-20 input), from env. One snapshot per side, every touched account cooled before each run.
///
///   CHAIN_FORK_RPC=https://base-rpc.publicnode.com CF_PM=0x4985... CF_UR=0x6ff5... \
///   CF_C0=0x8335... CF_C1=0xfde4... CF_FEE=6 CF_TS=1 CF_HOOKS=0x0000... CF_ZF1=true CF_AMOUNT=25000000 \
///     FOUNDRY_PROFILE=v4 forge test --match-contract UniRouterChainForkTest -vv
contract UniRouterChainForkTest is Test {
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;

    struct PK { address c0; address c1; uint24 fee; int24 ts; address hooks; }
    struct SingleNew { PK poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; uint256 minHopPriceX36; bytes hookData; }
    struct SingleOld { PK poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; bytes hookData; }

    bool on;
    address pm;
    address ur;
    PK key;
    bool zf1;
    uint256 amt;
    address tin;
    address tout;
    address trader;
    UniRouter r0;
    UniRouter r30;

    function setUp() public {
        string memory rpc = vm.envOr("CHAIN_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        on = true;
        pm = vm.envAddress("CF_PM");
        ur = vm.envAddress("CF_UR");
        key = PK(vm.envAddress("CF_C0"), vm.envAddress("CF_C1"), uint24(vm.envUint("CF_FEE")), int24(int256(vm.envUint("CF_TS"))), vm.envAddress("CF_HOOKS"));
        zf1 = vm.envBool("CF_ZF1");
        amt = vm.envUint("CF_AMOUNT");
        (tin, tout) = zf1 ? (key.c0, key.c1) : (key.c1, key.c0);
        r0 = new UniRouter(IPoolManager(pm), IPermit2Lite(PERMIT2), FEE_WALLET, 0, address(this), new address[](0));
        r30 = new UniRouter(IPoolManager(pm), IPermit2Lite(PERMIT2), FEE_WALLET, 30, address(this), new address[](0));
        trader = makeAddr("trader");
        vm.deal(trader, 1_000 ether);
        if (tin != address(0)) {
            deal(tin, trader, amt * 10);
            vm.startPrank(trader);
            IERC20C(tin).approve(address(r0), type(uint256).max);
            IERC20C(tin).approve(address(r30), type(uint256).max);
            IERC20C(tin).approve(PERMIT2, type(uint256).max);
            IPermit2C(PERMIT2).approve(tin, ur, type(uint160).max, type(uint48).max);
            vm.stopPrank();
        }
        // STEADY STATE on both sides: our router's fee claim in `tin` already exists (any earlier trade made it; a
        // sweep leaves 1 wei), and the fee wallet already holds `tout` for UR's TAKE_PORTION to add to.
        vm.prank(trader);
        _seed();
        if (tout == address(0)) vm.deal(FEE_WALLET, FEE_WALLET.balance + 1);
        else deal(tout, FEE_WALLET, IERC20C(tout).balanceOf(FEE_WALLET) + 1);
    }

    function _seed() internal {
        UniRouter.Hop[] memory hops = new UniRouter.Hop[](1);
        hops[0] = UniRouter.Hop({kind: 2, pool: address(0), tokenOut: tout, fee: key.fee, tickSpacing: key.ts, hooks: key.hooks, hookData: ""});
        UniRouter.Leg[] memory legs = new UniRouter.Leg[](1);
        legs[0] = UniRouter.Leg({amountIn: 0, hops: hops});
        uint256 small = amt / 1000;
        r30.swap{value: tin == address(0) ? small : 0}(UniRouter.Route({tokenIn: tin, tokenOut: tout, amountIn: small, minOut: 0, to: trader, deadline: block.timestamp + 60, flags: 8, legs: legs}));
    }

    function _bal(address t, address who) internal view returns (uint256) {
        return t == address(0) ? who.balance : IERC20C(t).balanceOf(who);
    }

    function _cd(bytes memory d) internal pure returns (uint256 g) {
        for (uint256 i; i < d.length; ++i) g += d[i] == 0 ? 4 : 16;
    }

    function _cool() internal {
        address[10] memory a = [pm, ur, PERMIT2, FEE_WALLET, tin, tout, key.hooks, trader, address(r0), address(r30)];
        for (uint256 i; i < a.length; ++i) if (a[i] != address(0)) vm.cool(a[i]);
    }

    function _urInput(bool newShape, uint256 feeBips) internal view returns (bytes memory) {
        bytes[] memory params = new bytes[](feeBips == 0 ? 3 : 4);
        params[0] = newShape
            ? abi.encode(SingleNew(key, zf1, uint128(amt), 1, 0, ""))
            : abi.encode(SingleOld(key, zf1, uint128(amt), 1, ""));
        params[1] = abi.encode(tin, amt);
        if (feeBips == 0) {
            params[2] = abi.encode(tout, uint256(0));
            return abi.encode(abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x0f)), params);
        }
        params[2] = abi.encode(tout, FEE_WALLET, feeBips);
        params[3] = abi.encode(tout, uint256(0));
        return abi.encode(abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x10), uint8(0x0f)), params);
    }

    function _ur(uint256 feeBips) internal returns (uint256 gasAll, uint256 out) {
        for (uint256 shape; shape < 2; ++shape) {
            uint256 snap = vm.snapshotState();
            bytes[] memory inputs = new bytes[](1);
            inputs[0] = _urInput(shape == 0, feeBips);
            bytes memory cd = abi.encodeWithSignature("execute(bytes,bytes[],uint256)", abi.encodePacked(uint8(0x10)), inputs, block.timestamp + 60);
            uint256 b0 = _bal(tout, trader);
            _cool();
            vm.prank(trader);
            uint256 g = gasleft();
            (bool ok,) = ur.call{value: tin == address(0) ? amt : 0}(cd);
            g -= gasleft();
            out = ok ? _bal(tout, trader) - b0 : 0;
            vm.revertToState(snap);
            if (ok) return (g + _cd(cd), out);
        }
        revert("UR v4 swap failed in both encodings");
    }

    function _ours(UniRouter r) internal returns (uint256 gasAll, uint256 out) {
        UniRouter.Hop[] memory hops = new UniRouter.Hop[](1);
        hops[0] = UniRouter.Hop({kind: 2, pool: address(0), tokenOut: tout, fee: key.fee, tickSpacing: key.ts, hooks: key.hooks, hookData: ""});
        UniRouter.Leg[] memory legs = new UniRouter.Leg[](1);
        legs[0] = UniRouter.Leg({amountIn: 0, hops: hops});
        // our fee is taken from the input: gross it up so the POOL sees exactly UR's input
        uint256 gross = r.feeBps() == 0 ? amt : (amt * 10_000 + 9_969) / 9_970;
        UniRouter.Route memory route = UniRouter.Route({tokenIn: tin, tokenOut: tout, amountIn: gross, minOut: 1, to: trader, deadline: block.timestamp + 60, flags: 8, legs: legs});
        bytes memory cd = abi.encodeCall(UniRouter.swap, (route));
        uint256 snap = vm.snapshotState();
        uint256 b0 = _bal(tout, trader);
        _cool();
        vm.prank(trader);
        uint256 g = gasleft();
        (bool ok, bytes memory res) = address(r).call{value: tin == address(0) ? gross : 0}(cd);
        g -= gasleft();
        if (!ok) {
            assembly {
                revert(add(res, 32), mload(res))
            }
        }
        out = _bal(tout, trader) - b0;
        vm.revertToState(snap);
        gasAll = g + _cd(cd);
    }

    function test_chain_v4_vs_universal_router() public {
        if (!on) { emit log("SKIPPED: set CHAIN_FORK_RPC + CF_*"); return; }
        emit log_named_uint("chain id", block.chainid);
        (uint256 urGas, uint256 urOut) = _ur(0);
        (uint256 g0, uint256 o0) = _ours(r0);
        emit log_named_uint("no fee: UR exec+calldata gas  ", urGas);
        emit log_named_uint("no fee: ours exec+calldata gas", g0);
        assertEq(o0, urOut, "same pool, same input: identical fill");
        assertLt(g0, urGas, "cheaper than Universal Router");

        (uint256 urfGas, uint256 urfOut) = _ur(30);
        (uint256 g1, uint256 o1) = _ours(r30);
        emit log_named_uint("0.30%:  UR exec+calldata gas  ", urfGas);
        emit log_named_uint("0.30%:  ours exec+calldata gas", g1);
        emit log_named_uint("0.30%:  UR out (fee on output)", urfOut);
        emit log_named_uint("0.30%:  ours out (fee on input)", o1);
        assertApproxEqRel(o1, urOut, 1e12, "fee grossed up on the input: the pool trades UR amount, to rounding");
        assertLt(g1, urfGas, "cheaper than UR with the same fee");
    }
}
