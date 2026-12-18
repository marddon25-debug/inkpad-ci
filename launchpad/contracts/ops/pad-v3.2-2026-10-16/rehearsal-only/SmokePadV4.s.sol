// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// REHEARSAL ONLY (copied into script/ of the scratch tree; it LAUNCHES TOKENS). Pad v3.2 on a
// Uniswap-v4 chain: the PadV4Venue is the pad's router + graduator and every pool carries PadFeeHook.
// Run with FOUNDRY_PROFILE=execnew (the PoolManager needs a cancun EVM to simulate).
// No import of src/v4 or lib/v4-core (cancun units) - interfaces only, see test/PadV32V4Fork.t.sol.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";

interface IWrappedV4 {
    function deposit() external payable;
}

interface IVenueS {
    function hook() external view returns (address);
    function pad() external view returns (address);
    function poolManager() external view returns (address);
    function quoteOf(address token) external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface IHookS {
    function flagsOk() external view returns (bool);
    function venue() external view returns (address);
    function platform() external view returns (address);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function redeemEscrow(address currency, address to) external returns (uint256);
}

interface ITokenS {
    function lowerPlatformFee(uint16 v) external;
    function platformFeeBps() external view returns (uint16);
    function treasury() external view returns (address);
}

contract SmokePadV4 is Script {
    uint256 constant PK1 = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d; // anvil #1, public

    function _p(Launchpad.Mode mode, uint16 tax) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "SmokeV4";
        p.symbol = "SV4";
        p.metadataURI = "data:,";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = tax;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    function _ctx() internal view returns (uint256 pk, Launchpad pad, IVenueS v, IHookS h) {
        pk = vm.envUint("PRIVATE_KEY");
        pad = Launchpad(vm.envAddress("PAD"));
        v = IVenueS(pad.router());
        h = IHookS(v.hook());
    }

    function _esc(IHookS h, address who, address cur) internal view returns (uint256) {
        return h.escrowedOf(who, uint256(uint160(cur)));
    }

    function _take(IHookS h, address fr, address cur) internal view returns (uint256) {
        return IERC20(cur).balanceOf(fr) + _esc(h, fr, cur);
    }

    /// The wiring: v3lpOff, the venue is both router and graduator, the hook is the venue's and pays
    /// the pad's fee recipient, and its address carries exactly its permission flags.
    function v4venue() external view {
        (, Launchpad pad, IVenueS v, IHookS h) = _ctx();
        require(pad.v3lpOff(), "v3lpOff not set");
        require(pad.graduator() == address(v), "graduator is not the venue");
        require(v.pad() == address(pad), "venue names another pad");
        require(h.flagsOk(), "hook flags");
        require(h.venue() == address(v), "hook names another venue");
        require(h.platform() == pad.feeRecipient(), "hook pays someone other than the fee recipient");
        console2.log("SMOKE v4venue ok: venue", address(v));
        console2.log("  hook", address(h));
        console2.log("  poolManager", v.poolManager());
    }

    struct F4 {
        uint256 pk;
        Launchpad pad;
        IVenueS v;
        IHookS h;
        uint16 f;
        uint16 tax;
        address me;
        address base;
        address fr;
        address token;
        uint256 unit;
    }

    /// FEE_BPS / TAX_BPS on the curve (in-contract) and on the hooked v4 pool (venue buy, 100% venue sell
    /// from a plain seller), wallet transfer unlevied, lower-only.
    function fee4() external {
        F4 memory c;
        (c.pk, c.pad, c.v, c.h) = _ctx();
        c.f = uint16(vm.envUint("FEE_BPS"));
        c.tax = uint16(vm.envOr("TAX_BPS", uint256(200)));
        c.me = vm.addr(c.pk);
        c.base = address(c.pad.base());
        c.fr = c.pad.feeRecipient();
        c.unit = c.pad.GRAD_BASE_TARGET() / 16;
        _f4Curve(c);
        _f4Buy(c);
        _f4Sell(c);
        if (c.f > 0) {
            vm.prank(c.me);
            try ITokenS(c.token).lowerPlatformFee(c.f + 1) { revert("a raise was accepted"); } catch {}
            vm.broadcast(c.pk);
            ITokenS(c.token).lowerPlatformFee{gas: 100_000}(c.f - 1);
            require(ITokenS(c.token).platformFeeBps() == c.f - 1, "lower did not land");
        }
        console2.log("SMOKE fee4 ok at bps", c.f);
        console2.log("  token", c.token);
    }

    function _f4Curve(F4 memory c) internal {
        vm.startBroadcast(c.pk);
        if (c.pad.tokenFeeBps() != c.f) c.pad.setTokenFeeBps{gas: 100_000}(c.f);
        c.token = c.pad.launch(_p(Launchpad.Mode.CURVE, c.tax));
        IWrappedV4(c.base).deposit{value: 40 * c.unit}();
        IERC20(c.base).approve(address(c.pad), type(uint256).max);
        IERC20(c.base).approve(address(c.v), type(uint256).max);
        vm.stopBroadcast();
        uint256 p0 = IERC20(c.base).balanceOf(c.fr);
        vm.broadcast(c.pk);
        c.pad.buy(c.token, c.unit, 1, block.timestamp + 600);
        require(IERC20(c.base).balanceOf(c.fr) - p0 == (c.unit * c.f) / 10000, "curve buy fee");
        vm.broadcast(c.pk);
        c.pad.buy(c.token, 24 * c.unit, 1, block.timestamp + 600); // graduates
        Launchpad.LaunchView memory lv = c.pad.getLaunch(c.token);
        require(lv.graduated && lv.gradV2 && lv.pool == address(c.h), "did not graduate onto the hooked v4 pool");
        require(lv.unlockTime == 0, "a v3.2 graduation carries an unlock time");
        require(IERC20(c.token).balanceOf(address(c.v)) == 0, "the venue kept tokens");
    }

    function _f4Buy(F4 memory c) internal {
        uint256 p0 = _take(c.h, c.fr, c.token);
        uint256 c0 = _esc(c.h, c.me, c.token); // the deployer is the creator here
        vm.broadcast(c.pk);
        uint256 out = c.v.buy(c.token, c.unit, 1, c.me, block.timestamp + 600);
        uint256 pt = _take(c.h, c.fr, c.token) - p0;
        uint256 ct = _esc(c.h, c.me, c.token) - c0;
        uint256 g = out + pt + ct;
        require(pt == (g * c.f) / 10000, "v4 buy: platform");
        require(ct == (g * c.tax) / 10000, "v4 buy: creator");
        console2.log("SMOKE fee4 v4 buy ok: platform got", pt);
    }

    function _f4Sell(F4 memory c) internal {
        address seller = vm.addr(PK1);
        uint256 bal = IERC20(c.token).balanceOf(c.me) / 2;
        uint256 p0 = _take(c.h, c.fr, c.token);
        vm.broadcast(c.pk);
        IERC20(c.token).transfer(seller, bal);
        require(IERC20(c.token).balanceOf(seller) == bal && _take(c.h, c.fr, c.token) == p0, "a wallet transfer was levied");
        p0 = _take(c.h, c.fr, c.base);
        uint256 c0 = _take(c.h, c.me, c.base); // the deployer is the creator: its WETH moves only by the cut
        uint256 w0 = IERC20(c.base).balanceOf(seller);
        vm.startBroadcast(PK1);
        IERC20(c.token).approve(address(c.v), bal);
        uint256 q = c.v.sell(c.token, bal, 1, seller, block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(c.token).balanceOf(seller) == 0, "a 100% sell left a balance");
        require(IERC20(c.base).balanceOf(seller) - w0 == q, "the seller was paid something else");
        uint256 pt = _take(c.h, c.fr, c.base) - p0;
        uint256 ct = _take(c.h, c.me, c.base) - c0;
        uint256 g = q + pt + ct;
        require(pt == (g * c.f) / 10000, "v4 sell: platform");
        require(ct == (g * c.tax) / 10000, "v4 sell: creator");
        console2.log("SMOKE fee4 v4 100% sell ok: platform got", pt);
    }

    /// A DIRECT launch (the pad's V3LP entry points) opens a hooked v4 pool through the venue, with
    /// the atomic opening buy, then a floored bundle chunk through the LaunchBundler's V3LP path.
    function direct4() external {
        (uint256 pk, Launchpad pad, IVenueS v, IHookS h) = _ctx();
        LaunchBundler b = LaunchBundler(payable(vm.envAddress("BUNDLER")));
        address base = address(pad.base());
        uint256 buyIn = pad.GRAD_BASE_TARGET() / 800; // 0.01 of the base
        address me = vm.addr(pk);
        PlatformSupply ps = PlatformSupply(pad.platformSupply());
        vm.startBroadcast(pk);
        IWrappedV4(base).deposit{value: buyIn}();
        IERC20(base).approve(address(pad), buyIn);
        (address token, uint256 got) = pad.launchAt(_p(Launchpad.Mode.V3LP, 200), 5000, 0, buyIn, 1, block.timestamp + 600);
        vm.stopBroadcast();
        require(got > 0 && IERC20(token).balanceOf(me) >= got, "opening buy bought nothing");
        // OWNER DECISION 2026-10-17: a DIRECT launch pays the platform its 1% at once; the pool got the rest
        address sr = ps.supplyRecipient();
        require(ps.platformSupplyOf(token) == 50 && ps.heldOf(token) == 0, "direct launch: stamp/hold");
        require(IERC20(token).balanceOf(sr) == 1_000_000_000e18 / 200 + (sr == me ? got : 0), "direct launch: 0.5% not paid");
        require(IERC20(token).balanceOf(address(pad)) == 0, "the pad kept tokens");
        console2.log("  direct launch platform 0.5% paid to", sr);
        require(pad.getLaunch(token).pool == address(h), "direct launch is not on the hooked pool");
        require(_esc(h, pad.feeRecipient(), token) > 0 || pad.tokenFeeBps() == 0, "opening buy paid no platform fee");
        address[] memory r = new address[](3);
        uint256[] memory a = new uint256[](3);
        uint256[] memory m = new uint256[](3);
        for (uint256 i; i < 3; i++) {
            r[i] = address(uint160(uint256(keccak256(abi.encode("v4direct", block.chainid, i)))));
            a[i] = buyIn;
            m[i] = 1;
        }
        vm.broadcast(pk);
        b.bundleBuyV3LPMin{value: 3 * buyIn}(token, r, a, m, 0, block.timestamp + 600);
        for (uint256 i; i < 3; i++) require(IERC20(token).balanceOf(r[i]) > 0, "a bundle leg got nothing");
        console2.log("SMOKE direct4 ok (v4 direct launch + opening buy + 3-leg bundle): token", token);
        console2.log("  opening buy tokens", got);
    }

    /// Takeover powers on the v4 path: reassign the tax stream, then a one-holder community; the holder
    /// claims. Nothing in the pool moves (the venue owns the position and has no exit).
    function powers4() external {
        (uint256 pk, Launchpad pad, IVenueS v, IHookS h) = _ctx();
        TimelockLocker locker = pad.locker();
        address me = vm.addr(pk);
        address base = address(pad.base());
        require(locker.owner() == me, "the deployer is not the locker owner");
        uint256 unit = pad.GRAD_BASE_TARGET() / 16;
        vm.startBroadcast(pk);
        address token = pad.launch(_p(Launchpad.Mode.CURVE, 200));
        IWrappedV4(base).deposit{value: 30 * unit}();
        IERC20(base).approve(address(pad), type(uint256).max);
        IERC20(base).approve(address(v), type(uint256).max);
        pad.buy(token, 24 * unit, 1, block.timestamp + 600);
        address holder = address(0xC0FFEE);
        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(holder, uint256(1)))));
        locker.setTaxReceiver(token, address(0xBEEF));
        (address cp,) = locker.setCommunity(token, root, 1, "rehearsal-v4");
        v.buy(token, unit, 1, me, block.timestamp + 600);
        vm.stopBroadcast();
        require(ITokenS(token).treasury() == cp, "the tax stream is not on the community");
        require(_esc(h, cp, token) > 0, "the community accrued nothing");
        vm.startBroadcast(pk);
        h.redeemEscrow(token, cp);
        CommunityPool(cp).claim(1, holder, 1, new bytes32[](0));
        vm.stopBroadcast();
        require(IERC20(token).balanceOf(holder) > 0, "the holder claimed nothing");
        require(IERC20(token).balanceOf(address(v)) == 0, "the venue holds tokens");
        console2.log("SMOKE powers4 (reassign, community, claim; v4 position untouched) ok: token", token);
    }
}
