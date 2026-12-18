// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// PAD v3.2 (2026-10-16): v3off() replaces v3() (V3LP refused), fee() proves the on-chain platform fee on
// the chain's REAL v2 router at FEE_BPS, bundle() runs at the app's v3.2 bundle fee (0), powers() on a curve launch.
// REHEARSAL ONLY. Lives in the scratch copy of the tree, never in the repo: it launches tokens.
// pad v3.1 (2026-10-09): curve() also checks the default curve's curveOf and graduation amount,
// and custom() launches a custom curve at exactly the chain's floor through launchCurveAndBuy.
// 2026-10-15: bundle() drives the chain's LaunchBundler through the two fixed bugs at once: a TAXED
// curve launch (1% creator tax) bought by a 3-leg bundle that over-fills the curve.
// 2026-10-15 (later, 200-wallet bundles): bundle() then measures and checks the floored follow-up
// entry points (bundleBuyCurveMin / bundleBuyV3LPMin) and launchAndBuy legs - see _bundleChunks.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

interface IGradLockerS {
    function locker() external view returns (address);
}

interface IV2LockS {
    function lockOf(address token) external view returns (address pair, address beneficiary, uint256 amount, uint64 unlockTime, bool exists, bool withdrawn);
}

interface IVenueLockS {
    function unlockTimeOf(address token) external view returns (uint64);
    function feeRouter() external view returns (address);
}

interface IWrapped {
    function deposit() external payable;
}

interface IV2Pair {
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
}

contract SmokePad is Script {
    uint256 constant SUPPLY = 1_000_000_000e18;
    bytes32 constant CURVE_CONFIGURED = keccak256("CurveConfigured(address,uint256,uint256)");
    bytes32 constant GRADUATED = keccak256("Graduated(address,address,uint256,uint256,uint64)");

    function _p(address quote, Launchpad.Mode mode) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "Smoke", "SMK", "data:,", mode, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, quote, 0, 0, 0, address(0)
        );
    }

    function _fdv(Launchpad pad, address token) internal view returns (uint256) {
        IUniswapV3Pool pool = IUniswapV3Pool(pad.poolOf(token));
        (uint160 sp,,,,,,) = pool.slot0();
        uint256 px = uint256(sp) * uint256(sp);
        if (pool.token0() == token) return (px / (1 << 96)) * SUPPLY / (1 << 96);
        return SUPPLY * (1 << 96) / (px / (1 << 96));
    }

    /// PAD v3.2: V3LP and the v3 curve venue are refused on this pad, for good.
    function v3off() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        require(pad.v3lpOff(), "v3lpOff is not set on a v3.2 pad");
        require(pad.router() == address(0), "a v3.2 pad wired the v3-only router (tax-exempt on every token)");
        require(pad.graduator() != address(0), "no v2 graduator: curves would leak the sell fee");
        vm.prank(vm.addr(pk));
        try pad.launch(_p(address(0), Launchpad.Mode.V3LP)) {
            revert("a V3LP launch was accepted");
        } catch {}
        vm.prank(vm.addr(pk));
        try pad.launchAt(_p(address(0), Launchpad.Mode.V3LP), 5000, 0, 0, 0, block.timestamp + 600) {
            revert("a V3LP launchAt was accepted");
        } catch {}
        console2.log("SMOKE v3off ok: V3LP refused, router unwired, graduator", pad.graduator());
        console2.log("  platform rate for new launches (bps)", pad.tokenFeeBps());
    }

    /// The venue a graduated curve landed on: a v2 PAIR holding both legs where the pad wired a
    /// graduator, else the launch's v3 pool.
    function _venue(Launchpad pad, address token, bool expectV2) internal view returns (Launchpad.LaunchView memory v) {
        v = pad.getLaunch(token);
        require(v.graduated, "curve did not graduate");
        require(v.gradV2 == expectV2, "graduated onto the wrong venue");
        if (vm.envOr("EXPECT_V4", false)) {
            _checkV4(pad, v.pool, v.unlockTime);
        } else if (expectV2) {
            (uint112 r0, uint112 r1,) = IV2Pair(v.pool).getReserves();
            require(r0 > 0 && r1 > 0, "v2 pair holds nothing");
            address base = address(pad.base());
            console2.log("  v2 pair base reserve", IV2Pair(v.pool).token0() == base ? uint256(r0) : uint256(r1));
        } else {
            require(IUniswapV3Pool(v.pool).liquidity() > 0, "v3 pool holds no liquidity");
        }
        console2.log("  pool", v.pool);
        console2.log("  onto v2", v.gradV2);
    }

    /// OWNER DECISION 2026-10-17: the graduation liquidity is locked 90 days, then the platform's.
    function _check90(Launchpad pad, address token) internal view {
        if (vm.envOr("EXPECT_V4", false)) {
            uint64 u = IVenueLockS(pad.router()).unlockTimeOf(token);
            require(u == block.timestamp + 90 days, "v4 graduation lock is not 90 days");
            console2.log("  v4 lock until", uint256(u));
        } else {
            (address pair, address ben,, uint64 u,,) = IV2LockS(IGradLockerS(pad.graduator()).locker()).lockOf(token);
            require(pair == pad.poolOf(token) && u == block.timestamp + 90 days, "v2 graduation LP lock is not 90 days");
            console2.log("  v2 LP locked 90 days, beneficiary", ben);
            // the pool's token side: 190M (TOTAL - CURVE - 1%), all of the raise against it
            (uint112 r0, uint112 r1,) = IV2Pair(pair).getReserves();
            uint256 rT = IV2Pair(pair).token0() == token ? uint256(r0) : uint256(r1);
            require(rT > 189_999_999e18 && rT <= 190_000_000e18, "pool token side is not 190M");
        }
    }

    /// OWNER DECISION 2026-10-17 #6: the app's PadFeeRouter takes its 0.3% atomically on the curve (buy and
    /// sell); on a v4 chain the venue is bound to it (`sellFor`).
    function feerouter() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        PadFeeRouter fr = PadFeeRouter(vm.envAddress("FEE_ROUTER"));
        address base = address(pad.base());
        address me = vm.addr(pk);
        address rec = pad.feeRecipient();
        require(fr.feeRecipient() == rec && fr.appFeeBps() == 30 && fr.MAX_APP_FEE_BPS() == 100, "fee router config");
        if (vm.envOr("EXPECT_V4", false)) require(IVenueLockS(pad.router()).feeRouter() == address(fr), "venue fee router");
        uint256 unit = pad.GRAD_BASE_TARGET() / 16;
        vm.startBroadcast(pk);
        address token = pad.launch(_p(address(0), Launchpad.Mode.CURVE));
        IWrapped(base).deposit{value: unit}();
        IERC20(base).approve(address(fr), type(uint256).max);
        IERC20(token).approve(address(fr), type(uint256).max);
        vm.stopBroadcast();
        uint16 pf = LaunchTokenFeeS(token).platformFeeBps();
        uint256 r0 = IERC20(base).balanceOf(rec);
        vm.broadcast(pk);
        uint256 out = fr.curveBuy(address(pad), token, unit, 1, me, block.timestamp + 600);
        uint256 app = (unit * 30) / 10000;
        require(IERC20(base).balanceOf(rec) - r0 == app + ((unit - app) * pf) / 10000, "curve buy: app + platform fee");
        require(IERC20(token).balanceOf(address(fr)) == 0, "router kept tokens");
        r0 = IERC20(base).balanceOf(rec);
        uint256 b0 = IERC20(base).balanceOf(me);
        vm.broadcast(pk);
        uint256 net = fr.curveSell(address(pad), token, out, 1, me, block.timestamp + 600);
        uint256 got = IERC20(base).balanceOf(rec) - r0;
        require(IERC20(base).balanceOf(me) - b0 == net && net > 0, "curve sell: net");
        // gross = net + app + platform; app = gross_after_pad * 30 / 10000
        require(got >= ((net + got) * 30) / 10000, "curve sell: no app fee");
        console2.log("SMOKE feerouter ok: app fee on buy", app);
        console2.log("  fee router", address(fr));
    }

    /// v3.2 on a Uniswap-v4 chain: the venue marker is the fee hook (the pool lives in the PoolManager).
    function _checkV4(Launchpad pad, address pool, uint64 unlockTime) internal view {
        (, bytes memory hk) = pad.router().staticcall(abi.encodeWithSignature("hook()"));
        require(pool == abi.decode(hk, (address)), "graduated somewhere other than the hooked v4 pool");
        require(unlockTime == 0, "a v3.2 graduation carries an unlock time");
        console2.log("  v4 hooked pool, marker", pool);
    }

    /// The DEFAULT curve (`launch`), bought to graduation: curveOf must read (2 ether, 8 ether) and
    /// the curve must have collected exactly 8 ether when it graduated.
    function curve() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        bool expectV2 = vm.envOr("EXPECT_V2", false);
        address base = address(pad.base());
        uint256 spend = pad.GRAD_BASE_TARGET() * 2;

        vm.broadcast(pk);
        address token = pad.launch(_p(address(0), Launchpad.Mode.CURVE));
        // OWNER RULE 2026-10-29: 0.5% of supply to the platform, PAID in the launch tx (counted as already sold)
        PlatformSupply ps = PlatformSupply(pad.platformSupply());
        address sr = ps.supplyRecipient();
        uint256 cut = SUPPLY / 200;
        uint256 sr0 = IERC20(token).balanceOf(sr);
        require(ps.platformSupplyOf(token) == 50 && ps.heldOf(token) == 0, "0.5% not stamped / held");
        require(IERC20(token).balanceOf(address(ps)) == 0, "the vault holds tokens");
        require(IERC20(token).balanceOf(address(pad)) == SUPPLY - SUPPLY / 100, "the pad does not hold 99%");
        require(IERC20(token).balanceOf(0x000000000000000000000000000000000000dEaD) == SUPPLY / 100 - cut, "the spare 0.5% not burned at launch");
        require(sr != pad.feeRecipient() && sr0 == cut, "0.5% not paid in the launch tx");
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: spend}();
        IERC20(base).approve(address(pad), spend);
        pad.buy(token, spend, 1, block.timestamp + 600);
        vm.stopBroadcast();
        // (in a rehearsal the deployer is both the supply recipient and the buyer of the whole curve: 800M)
        uint256 bought = sr == vm.addr(pk) ? 800_000_000e18 : 0;
        require(ps.heldOf(token) == 0 && IERC20(address(token)).balanceOf(address(ps)) == 0, "something held");
        require(IERC20(token).balanceOf(sr) == cut + bought, "the curve did not sell exactly 800M past the cut");

        (uint256 vb, uint256 target) = pad.curveOf(token);
        require(vb == 2 ether && target == 8 ether, "default curveOf is not (2 ether, 8 ether)");
        Launchpad.LaunchView memory v = _venue(pad, token, expectV2);
        require(v.realBase == target, "default curve did not graduate at exactly 8 ether");
        _check90(pad, token);
        console2.log("SMOKE platform 0.5% paid at launch ok:", cut);
        console2.log("SMOKE curve graduated ok: token", token);
        console2.log("  curveOf virtualBase", vb);
        console2.log("  graduated at realBase", v.realBase);
    }

    /// A CUSTOM curve at exactly the chain's floor (VB = MIN_CURVE_VIRTUAL_BASE), launched and bought
    /// to graduation in ONE transaction by launchCurveAndBuy. Checks: the floor is the pad's
    /// immutable, one gwei under it and one wei off the gwei grid are refused, CurveConfigured says
    /// (VB, 4VB), curveOf reads (VB, 4VB), and the curve graduated with realBase exactly 4 x VB.
    function custom() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        bool expectV2 = vm.envOr("EXPECT_V2", false);
        uint256 vb = vm.envUint("VB");
        require(pad.MIN_CURVE_VIRTUAL_BASE() == vb, "VB is not the pad's MIN_CURVE_VIRTUAL_BASE");
        address me = vm.addr(pk);
        address base = address(pad.base());

        // Outside the bounds: simulated only (never broadcast), each must revert.
        try pad.launchCurve(_p(address(0), Launchpad.Mode.CURVE), vb - 1 gwei) {
            revert("a virtual base one gwei under the floor was accepted");
        } catch {}
        try pad.launchCurve(_p(address(0), Launchpad.Mode.CURVE), vb + 1) {
            revert("a virtual base off the gwei grid was accepted");
        } catch {}

        // 5 x VB covers the 4 x VB target plus the trade fee; the unused rest is refunded.
        uint256 spend = vb * 5;
        address[] memory rs = new address[](1);
        rs[0] = me;
        uint256[] memory am = new uint256[](1);
        am[0] = spend;
        vm.recordLogs();
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: spend}();
        IERC20(base).approve(address(pad), spend);
        uint256 before = IERC20(base).balanceOf(me);
        address token = pad.launchCurveAndBuy(_p(address(0), Launchpad.Mode.CURVE), vb, rs, am, block.timestamp + 600);
        uint256 spent = before - IERC20(base).balanceOf(me);
        vm.stopBroadcast();

        bool configured;
        bool graduated;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(pad) || logs[i].topics.length < 2) continue;
            if (address(uint160(uint256(logs[i].topics[1]))) != token) continue;
            if (logs[i].topics[0] == CURVE_CONFIGURED) {
                (uint256 evb, uint256 eg) = abi.decode(logs[i].data, (uint256, uint256));
                require(evb == vb && eg == 4 * vb, "CurveConfigured is not (VB, 4 x VB)");
                configured = true;
            }
            if (logs[i].topics[0] == GRADUATED) graduated = true;
        }
        require(configured, "no CurveConfigured event for the custom launch");
        require(graduated, "no Graduated event in the launch transaction");

        (uint256 cvb, uint256 target) = pad.curveOf(token);
        require(cvb == vb && target == 4 * vb, "curveOf is not (VB, 4 x VB)");
        Launchpad.LaunchView memory v = _venue(pad, token, expectV2);
        require(v.realBase == 4 * vb, "custom curve did not graduate at exactly 4 x VB");
        require(IERC20(token).balanceOf(me) > 0, "the buyer holds none of the token");
        console2.log("SMOKE custom curve at the floor graduated ok: token", token);
        console2.log("  floor (virtual base)", vb);
        console2.log("  curveOf gradTarget", target);
        console2.log("  graduated at realBase", v.realBase);
        console2.log("  base spent incl. fee", spent);
    }

    /// The LaunchBundler fixes of 2026-10-15, on this chain's real bundler: a curve launch with a 1%
    /// creator tax, then ONE bundle of three legs (5 + 6 + 4 ether of base) against the default
    /// curve's 8-ether target. Leg 0 buys, leg 1 fills the curve (clamped, graduates it), leg 2
    /// must be skipped. Before the fix the first leg already reverted (it forwarded the gross,
    /// pre-tax output). Checks: every bought leg holds tokens, leg 2 holds none, the curve
    /// graduated, the caller got back the skipped leg + the clamp change + the overpayment in
    /// native, and the bundler holds nothing (token, base, native, allowance).
    function bundle() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        LaunchBundler b = LaunchBundler(payable(vm.envAddress("BUNDLER")));
        require(address(b.pad()) == address(pad), "the bundler is bound to another pad");
        Launchpad.LaunchParams memory p = _p(address(0), Launchpad.Mode.CURVE);
        p.taxBps = 100;
        address[] memory rs = new address[](3);
        uint256[] memory am = new uint256[](3);
        rs[0] = address(0xB1); am[0] = 5 ether;
        rs[1] = address(0xB2); am[1] = 6 ether;
        rs[2] = address(0xB3); am[2] = 4 ether;
        uint256 maxFee = 0; // v3.2: the app adds no bundle fee on our own tokens (the on-chain fee applies)
        uint256 extra = 0.5 ether;

        vm.startBroadcast(pk);
        address token = pad.launch(p);
        vm.recordLogs();
        b.bundleBuyCurve{value: 15 ether + maxFee + extra}(token, rs, am, 0, block.timestamp + 600);
        vm.stopBroadcast();
        // Read the outcome from the bundler's own events, NOT from the caller's native balance:
        // anvil's public account 0 carries an EIP-7702 delegation on several real chains (seen on
        // Ink, 2026-10-15) whose fallback sweeps any native it receives, so a refund to it leaves
        // its balance unchanged on a fork.
        uint256 spent;
        uint256 fee;
        bool skipped;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(b)) continue;
            if (logs[i].topics[0] == keccak256("Bundled(address,address,uint256,uint256,uint256)")) {
                (, spent, fee) = abi.decode(logs[i].data, (uint256, uint256, uint256));
            }
            if (logs[i].topics[0] == keccak256("LegSkipped(address,uint256,address,uint256)") && uint256(logs[i].topics[2]) == 2) {
                skipped = true;
            }
        }

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        require(v.graduated, "the bundle did not graduate the curve");
        require(IERC20(token).balanceOf(rs[0]) > 0 && IERC20(token).balanceOf(rs[1]) > 0, "a bought leg holds nothing");
        require(IERC20(token).balanceOf(rs[2]) == 0, "the leg after graduation bought something");
        require(skipped, "no LegSkipped for leg 2");
        require(spent > 8 ether && spent < 15 ether - 4 ether, "spent is not the curve's fill (the clamp change was kept)");
        require(fee == 0, "the bundle charged a frontend fee on top of the on-chain one");
        require(IERC20(token).balanceOf(address(b)) == 0, "the bundler kept tokens");
        require(IERC20(address(pad.base())).balanceOf(address(b)) == 0, "the bundler kept base");
        require(address(b).balance == 0, "the bundler kept native");
        console2.log("SMOKE bundle (taxed curve, over-filled, leg 3 skipped) ok: token", token);
        console2.log("  base spent (8 ether of curve + its trade fee)", spent);
        console2.log("  bundle fee", fee);
        console2.log("  leg0 tokens", IERC20(token).balanceOf(rs[0]));
        console2.log("  leg1 tokens", IERC20(token).balanceOf(rs[1]));

        _bundleChunks(pk, pad, b);
    }

    /// 2026-10-15 (200-wallet bundles): the bundler's floored follow-up entry points on this chain's
    /// real deploy, sized to MEASURE per-leg gas for web/lib/bundle/evmCapacity.ts. Worst case on
    /// purpose: a 2% creator tax, a 30% launch tax decaying over an hour (the premium leg runs),
    /// and a holders split (RewardsVault share sync on every transfer); every recipient is FRESH
    /// (a cold balance slot). Txs (rehearsal-only/bundle-gas.py reads them from the broadcast):
    ///   launchAndBuy x1 leg, x21 legs | bundleBuyCurveMin x1, x21 (first-day probe on) |
    ///   V3LP launch, bundleBuyV3LPMin x1, x11.
    /// Checks: every recipient holds tokens, a floor above the quote reverts, floor0 reverts, the
    /// bundler holds nothing.
    function _bundleChunks(uint256 pk, Launchpad pad, LaunchBundler b) internal {
        address token = _curveChunks(pk, pad, b);
        _floorRefusals(vm.addr(pk), token, b);
        address base = address(pad.base());
        require(IERC20(token).balanceOf(address(b)) == 0, "the bundler kept tokens");
        require(IERC20(base).balanceOf(address(b)) == 0, "the bundler kept base");
        require(address(b).balance == 0, "the bundler kept native");
        console2.log("SMOKE bundle chunks (launchAndBuy 1/N, bundleBuyCurveMin 1/21; V3LP refused on v3.2) ok: token", token);
    }

    function _worst(Launchpad.Mode mode) internal pure returns (Launchpad.LaunchParams memory p) {
        p = _p(address(0), mode);
        p.taxBps = 200;
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        if (mode == Launchpad.Mode.CURVE) p.holdersBps = 5000;
    }

    function _curveChunks(uint256 pk, Launchpad pad, LaunchBundler b) internal returns (address token) {
        Launchpad.LaunchParams memory p = _worst(Launchpad.Mode.CURVE);
        uint256 leg = 0.001 ether;
        uint256 dl = block.timestamp + 3600;
        vm.startBroadcast(pk);
        IWrapped(address(pad.base())).deposit{value: 22 * leg}();
        IERC20(address(pad.base())).approve(address(pad), 22 * leg);
        (address[] memory r, uint256[] memory a) = _fresh(1, leg, 1);
        // Sei: the worst-case 1-leg launchAndBuy estimates ~9.9M, and forge's 1.3x is over the 12.5M block
        // while a lower multiplier starves the zero-balance bundle chunks (EIP-3529): an explicit limit
        // for these two txs only (deploy.sh LAUNCHGAS; 0 = forge's estimate)
        uint256 lg = vm.envOr("BUNDLE_LAUNCH_GAS", uint256(0));
        if (lg != 0) pad.launchAndBuy{gas: lg}(p, r, a, dl);
        else pad.launchAndBuy(p, r, a, dl);
        // 21 legs, fewer where the smoke's own gas multiplier would push the tx past the block
        // (deploy.sh BUNDLELEGS: Sei's 12.5M block at forge's 1.3x, Flare's 28M at the smoke's 3x)
        uint256 nl = vm.envOr("BUNDLE_LAUNCH_LEGS", uint256(21));
        (r, a) = _fresh(nl, leg, 2);
        token = lg != 0 ? pad.launchAndBuy{gas: lg}(p, r, a, dl) : pad.launchAndBuy(p, r, a, dl);
        (r, a) = _fresh(1, leg, 3);
        b.bundleBuyCurveMin{value: leg}(token, r, a, _ones(1), 0, dl);
        // pad v3.2: Flare's smoke runs at forge 3x, and 21 legs (one more STATICCALL per curve leg in
        // v3.2) estimate past its 28M block at 3x - deploy.sh CHUNKLEGS sizes the chunk per chain
        uint256 cl = vm.envOr("BUNDLE_CHUNK_LEGS", uint256(21));
        (r, a) = _fresh(cl, leg, 4);
        b.bundleBuyCurveMin{value: cl * leg}(token, r, a, _ones(cl), 0, dl);
        vm.stopBroadcast();
        for (uint256 i; i < r.length; i++) require(IERC20(token).balanceOf(r[i]) > 0, "a floored curve leg got nothing");
    }

    /// A floor above what the leg can buy, and a zero floor, are both refused (simulated only).
    function _floorRefusals(address me, address token, LaunchBundler b) internal {
        (address[] memory r, uint256[] memory a) = _fresh(1, 0.001 ether, 5);
        uint256[] memory hi = new uint256[](1);
        hi[0] = 1_000_000_000e18;
        vm.prank(me);
        try b.bundleBuyCurveMin{value: 0.001 ether}(token, r, a, hi, 0, block.timestamp + 600) {
            revert("a floor above the quote was accepted");
        } catch {}
        hi[0] = 0;
        vm.prank(me);
        try b.bundleBuyCurveMin{value: 0.001 ether}(token, r, a, hi, 0, block.timestamp + 600) {
            revert("a zero floor was accepted");
        } catch {}
    }

    function _fresh(uint256 n, uint256 each, uint256 salt) internal view returns (address[] memory r, uint256[] memory m) {
        r = new address[](n);
        m = new uint256[](n);
        for (uint256 i; i < n; i++) {
            r[i] = address(uint160(uint256(keccak256(abi.encode("bundle200", block.chainid, block.number, salt, i)))));
            m[i] = each;
        }
    }

    function _ones(uint256 n) internal pure returns (uint256[] memory o) {
        o = new uint256[](n);
        for (uint256 i; i < n; i++) o[i] = 1;
    }

    /// The platform receiver powers on a v3.2 launch (curve -> v2 pair, LP burned): the owner
    /// reassigns the tax, then hands it to a one-holder community; the holder claims what accrued.
    /// The pair's reserves and LP must not move by the powers.
    function powers() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        IV2R r = IV2R(vm.envAddress("V2_ROUTER"));
        TimelockLocker locker = pad.locker();
        address me = vm.addr(pk);
        address base = address(pad.base());
        require(locker.owner() == me, "the deployer is not the locker owner");
        require(locker.communityImpl() != address(0), "community impl not wired by the deploy");
        Launchpad.LaunchParams memory p = _p(address(0), Launchpad.Mode.CURVE);
        p.taxBps = 200;
        address holder = address(0xC0FFEE);
        uint256 spend = pad.GRAD_BASE_TARGET() * 2;
        vm.startBroadcast(pk);
        address token = pad.launch(p);
        IWrapped(base).deposit{value: spend}();
        IERC20(base).approve(address(pad), spend);
        pad.buy(token, spend, 1, block.timestamp + 600);
        vm.stopBroadcast();
        address pair = _venue(pad, token, true).pool;
        (uint112 a0, uint112 a1,) = IV2Pair(pair).getReserves();
        uint256 lp = IERC20(pair).totalSupply();
        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(holder, uint256(1)))));
        vm.startBroadcast(pk);
        locker.setTaxReceiver(token, address(0xBEEF));
        (address cp,) = locker.setCommunity(token, root, 1, "rehearsal");
        vm.stopBroadcast();
        (uint112 b0, uint112 b1,) = IV2Pair(pair).getReserves();
        require(a0 == b0 && a1 == b1 && IERC20(pair).totalSupply() == lp, "a power moved the pair");
        uint256 amt = spend / 20;
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: amt}();
        IERC20(base).approve(address(r), amt);
        r.swapExactTokensForTokensSupportingFeeOnTransferTokens(amt, 0, _path2(base, token), me, block.timestamp + 600);
        CommunityPool(cp).claim(1, holder, 1, new bytes32[](0));
        vm.stopBroadcast();
        require(IERC20(token).balanceOf(holder) > 0, "the holder claimed nothing");
        require(IERC20(token).balanceOf(address(0xBEEF)) == 0, "a reassigned receiver kept accruing after setCommunity");
        // owner decision 2026-10-17: the graduation LP is LOCKED 90 DAYS to the platform (no longer burned)
        require(IERC20(pair).balanceOf(IGradLockerS(pad.graduator()).locker()) == lp - 1000, "graduation LP is not in the 90-day platform lock");
        console2.log("SMOKE powers (reassign, community, claim; pair + LP untouched) ok: token", token);
        console2.log("  community pool", cp);
        console2.log("  holder claimed token", IERC20(token).balanceOf(holder));
    }

    function _path2(address a, address b) internal pure returns (address[] memory q) {
        q = new address[](2);
        (q[0], q[1]) = (a, b);
    }

    /// PAD v3.2 ON-CHAIN PLATFORM FEE on this chain's real deploy and its REAL v2 router, at FEE_BPS:
    /// curve buy + sell take exactly FEE_BPS in-contract; graduation burns the LP; the v2 router's
    /// ...SupportingFeeOnTransfer buy and 100% sell pay exactly FEE_BPS of the leg to the platform
    /// (creator tax at TAX_BPS on top); a wallet transfer pays nothing; the fee lowers and never rises;
    /// lowering moves no reserve and no LP.
    struct FeeCtx {
        uint256 pk;
        Launchpad pad;
        IV2R r;
        uint16 f;
        uint16 tax;
        address me;
        address base;
        address fr;
        address token;
        address pair;
        uint256 unit;
    }

    function fee() external {
        FeeCtx memory c;
        c.pk = vm.envUint("PRIVATE_KEY");
        c.pad = Launchpad(vm.envAddress("PAD"));
        c.r = IV2R(vm.envAddress("V2_ROUTER"));
        c.f = uint16(vm.envUint("FEE_BPS"));
        c.tax = uint16(vm.envOr("TAX_BPS", uint256(200)));
        c.me = vm.addr(c.pk);
        c.base = address(c.pad.base());
        c.fr = c.pad.feeRecipient();
        c.unit = c.pad.GRAD_BASE_TARGET() / 16; // 0.5 of the base
        _feeCurve(c);
        _feeRouterBuy(c);
        _feeSellAndLower(c);
        console2.log("SMOKE fee ok at bps", c.f);
        console2.log("  token", c.token);
        console2.log("  pair", c.pair);
    }

    function _feeCurve(FeeCtx memory c) internal {
        Launchpad.LaunchParams memory p = _p(address(0), Launchpad.Mode.CURVE);
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = c.tax;
        vm.startBroadcast(c.pk);
        // explicit limit: a refunded SSTORE-to-zero estimates under the 21k floor on some forks
        if (c.pad.tokenFeeBps() != c.f) c.pad.setTokenFeeBps{gas: 100_000}(c.f);
        c.token = c.pad.launch(p);
        IWrapped(c.base).deposit{value: 40 * c.unit}();
        IERC20(c.base).approve(address(c.pad), type(uint256).max);
        IERC20(c.token).approve(address(c.pad), type(uint256).max);
        vm.stopBroadcast();
        require(_tfee(c.token) == c.f, "rate not stamped");
        uint256 p0 = IERC20(c.base).balanceOf(c.fr);
        vm.broadcast(c.pk);
        c.pad.buy(c.token, c.unit, 1, block.timestamp + 600);
        require(IERC20(c.base).balanceOf(c.fr) - p0 == (c.unit * c.f) / 10000, "curve buy fee");
        uint256 half = IERC20(c.token).balanceOf(c.me) / 2;
        p0 = IERC20(c.base).balanceOf(c.fr);
        uint256 m0 = IERC20(c.base).balanceOf(c.me);
        vm.broadcast(c.pk);
        uint256 out = c.pad.sell(c.token, half, 1, block.timestamp + 600);
        uint256 cf = IERC20(c.base).balanceOf(c.fr) - p0;
        // the deployer is also the creator here, so it receives the seller's net AND the creator tax:
        // gross = platform fee + (net + tax)
        uint256 got = IERC20(c.base).balanceOf(c.me) - m0;
        require(got >= out, "curve sell paid out less than it returned");
        require(cf == ((cf + got) * c.f) / 10000, "curve sell fee is not FEE_BPS of the gross");
        console2.log("SMOKE fee curve ok: buy fee", (c.unit * c.f) / 10000);
        console2.log("  curve sell fee", cf);
        vm.broadcast(c.pk);
        c.pad.buy(c.token, 24 * c.unit, 1, block.timestamp + 600); // graduates
        c.pair = _venue(c.pad, c.token, true).pool;
        require(
            IERC20(c.pair).balanceOf(IGradLockerS(c.pad.graduator()).locker()) == IERC20(c.pair).totalSupply() - 1000,
            "LP not in the 90-day platform lock"
        );
    }

    function _feeRouterBuy(FeeCtx memory c) internal {
        address[] memory path = _path2(c.base, c.token);
        uint256 gross = c.r.getAmountsOut(c.unit, path)[1];
        address buyer = address(uint160(uint256(keccak256(abi.encode("v32buyer", block.chainid)))));
        uint256 p0 = IERC20(c.token).balanceOf(c.fr);
        vm.startBroadcast(c.pk);
        IERC20(c.base).approve(address(c.r), type(uint256).max);
        c.r.swapExactTokensForTokensSupportingFeeOnTransferTokens(c.unit, 0, path, buyer, block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(c.token).balanceOf(c.fr) - p0 == (gross * c.f) / 10000, "router buy: platform");
        require(
            IERC20(c.token).balanceOf(buyer) == gross - (gross * c.f) / 10000 - (gross * c.tax) / 10000, "router buy: buyer"
        );
        console2.log("SMOKE fee v2-router buy ok: platform got", (gross * c.f) / 10000);
    }

    function _feeSellAndLower(FeeCtx memory c) internal {
        // wallet transfer, not levied: the deployer (also the creator, so it earns the creator tax)
        // hands half its bag to anvil's PUBLIC account 1, a plain seller that earns nothing back
        uint256 pk1 = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
        address seller = vm.addr(pk1);
        uint256 bal = IERC20(c.token).balanceOf(c.me) / 2;
        uint256 p0 = IERC20(c.token).balanceOf(c.fr);
        uint256 s0 = IERC20(c.token).balanceOf(seller);
        vm.broadcast(c.pk);
        IERC20(c.token).transfer(seller, bal);
        require(IERC20(c.token).balanceOf(seller) - s0 == bal, "a wallet transfer was levied (receiver short)");
        require(IERC20(c.token).balanceOf(c.fr) == p0, "a wallet transfer was levied (platform paid)");
        bal = IERC20(c.token).balanceOf(seller);
        vm.startBroadcast(pk1);
        IERC20(c.token).approve(address(c.r), bal);
        c.r.swapExactTokensForTokensSupportingFeeOnTransferTokens(bal, 0, _path2(c.token, c.base), seller, block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(c.token).balanceOf(seller) == 0, "a 100% sell left a balance");
        require(IERC20(c.token).balanceOf(c.fr) - p0 == (bal * c.f) / 10000, "router sell: platform");
        console2.log("SMOKE fee v2-router 100% sell ok: platform got", (bal * c.f) / 10000);
        (uint112 a0, uint112 a1,) = IV2Pair(c.pair).getReserves();
        uint256 lp = IERC20(c.pair).totalSupply();
        if (c.f > 0) {
            vm.prank(c.me);
            try LaunchTokenLower(c.token).lowerPlatformFee(c.f + 1) { revert("a raise was accepted"); } catch {}
            vm.broadcast(c.pk);
            LaunchTokenLower(c.token).lowerPlatformFee(c.f - 1);
            require(_tfee(c.token) == c.f - 1, "lower did not land");
            vm.prank(c.me);
            try LaunchTokenLower(c.token).lowerPlatformFee(c.f) { revert("raised back after a lower"); } catch {}
        }
        (uint112 b0, uint112 b1,) = IV2Pair(c.pair).getReserves();
        require(a0 == b0 && a1 == b1 && IERC20(c.pair).totalSupply() == lp, "lowering moved the pair");
    }

    function _tfee(address t) internal view returns (uint16) {
        return LaunchTokenLower(t).platformFeeBps();
    }
}

interface IV2R {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
    // token->token only: it is the app's own path, and the one entry point every v2 fork names the
    // same (Mantle's router spells the native ones `...Native...`, measured 2026-10-16)
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256, uint256, address[] calldata, address, uint256) external;
}

interface LaunchTokenLower {
    function lowerPlatformFee(uint16 v) external;
    function platformFeeBps() external view returns (uint16);
}

interface LaunchTokenFeeS {
    function platformFeeBps() external view returns (uint16);
}
