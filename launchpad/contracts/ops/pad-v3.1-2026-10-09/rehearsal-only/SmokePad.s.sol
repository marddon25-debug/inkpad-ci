// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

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

    /// launchAt at CAP_UNITS against QUOTE (0 = base) with no buy; the pool must open at exactly
    /// CAP_UNITS * mcapUnitOf(quote). Then the same with an opening buy of BUY_IN.
    function v3() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        address quote = vm.envOr("QUOTE", address(0));
        uint256 units = vm.envUint("CAP_UNITS");
        uint256 buyIn = vm.envOr("BUY_IN", uint256(0));
        address q = quote == address(0) ? address(pad.base()) : quote;
        uint256 want = units * pad.mcapUnitOf(q);

        vm.startBroadcast(pk);
        (address t1,) = pad.launchAt(_p(quote, Launchpad.Mode.V3LP), units, 0, 0, 0, block.timestamp + 600);
        vm.stopBroadcast();
        uint256 got = _fdv(pad, t1);
        uint256 diff = got > want ? got - want : want - got;
        require(diff * 1000 <= want, "opening FDV off by more than 0.1%");
        console2.log("SMOKE v3 open ok: token", t1);
        console2.log("  want FDV raw", want);
        console2.log("  got  FDV raw", got);

        if (buyIn > 0) {
            vm.startBroadcast(pk);
            if (quote == address(0)) IWrapped(q).deposit{value: buyIn}();
            IERC20(q).approve(address(pad), buyIn);
            (address t2, uint256 out) = pad.launchAt(_p(quote, Launchpad.Mode.V3LP), units, 0, buyIn, 1, block.timestamp + 600);
            vm.stopBroadcast();
            require(out > 0, "opening buy bought nothing");
            require(IERC20(t2).balanceOf(vm.addr(pk)) >= out, "creator does not hold the bought tokens");
            console2.log("SMOKE v3 open+buy ok: token", t2);
            console2.log("  tokens bought", out);
        }
    }

    /// The venue a graduated curve landed on: a v2 PAIR holding both legs where the pad wired a
    /// graduator, else the launch's v3 pool.
    function _venue(Launchpad pad, address token, bool expectV2) internal view returns (Launchpad.LaunchView memory v) {
        v = pad.getLaunch(token);
        require(v.graduated, "curve did not graduate");
        require(v.gradV2 == expectV2, "graduated onto the wrong venue");
        if (expectV2) {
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

    /// The DEFAULT curve (`launch`), bought to graduation: curveOf must read (2 ether, 8 ether) and
    /// the curve must have collected exactly 8 ether when it graduated.
    function curve() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        bool expectV2 = vm.envOr("EXPECT_V2", false);
        address base = address(pad.base());
        uint256 spend = pad.GRAD_BASE_TARGET() * 2;

        vm.startBroadcast(pk);
        address token = pad.launch(_p(address(0), Launchpad.Mode.CURVE));
        IWrapped(base).deposit{value: spend}();
        IERC20(base).approve(address(pad), spend);
        pad.buy(token, spend, 1, block.timestamp + 600);
        vm.stopBroadcast();

        (uint256 vb, uint256 target) = pad.curveOf(token);
        require(vb == 2 ether && target == 8 ether, "default curveOf is not (2 ether, 8 ether)");
        Launchpad.LaunchView memory v = _venue(pad, token, expectV2);
        require(v.realBase == target, "default curve did not graduate at exactly 8 ether");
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
        uint256 maxFee = (15 ether * 100) / 10000;
        uint256 extra = 0.5 ether;

        vm.startBroadcast(pk);
        address token = pad.launch(p);
        vm.recordLogs();
        b.bundleBuyCurve{value: 15 ether + maxFee + extra}(token, rs, am, 100, block.timestamp + 600);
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
        require(fee == (spent * 100) / 10000, "the fee is not 1% of what was spent");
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
        address t3 = _v3Chunks(pk, pad, b);
        address base = address(pad.base());
        require(IERC20(token).balanceOf(address(b)) == 0 && IERC20(t3).balanceOf(address(b)) == 0, "the bundler kept tokens");
        require(IERC20(base).balanceOf(address(b)) == 0, "the bundler kept base");
        require(address(b).balance == 0, "the bundler kept native");
        console2.log("SMOKE bundle chunks (launchAndBuy 1/N, bundleBuyCurveMin 1/21, bundleBuyV3LPMin 1/11) ok: token", token);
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
        pad.launchAndBuy(p, r, a, dl);
        // 21 legs, fewer where the smoke's own gas multiplier would push the tx past the block
        // (deploy.sh BUNDLELEGS: Sei's 12.5M block at forge's 1.3x, Flare's 28M at the smoke's 3x)
        uint256 nl = vm.envOr("BUNDLE_LAUNCH_LEGS", uint256(21));
        (r, a) = _fresh(nl, leg, 2);
        token = pad.launchAndBuy(p, r, a, dl);
        (r, a) = _fresh(1, leg, 3);
        b.bundleBuyCurveMin{value: leg}(token, r, a, _ones(1), 0, dl);
        (r, a) = _fresh(21, leg, 4);
        b.bundleBuyCurveMin{value: 21 * leg + (21 * leg * 100) / 10000}(token, r, a, _ones(21), 100, dl);
        vm.stopBroadcast();
        for (uint256 i; i < 21; i++) require(IERC20(token).balanceOf(r[i]) > 0, "a floored curve leg got nothing");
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

    function _v3Chunks(uint256 pk, Launchpad pad, LaunchBundler b) internal returns (address t3) {
        Launchpad.LaunchParams memory q = _worst(Launchpad.Mode.V3LP);
        uint256 leg = 0.001 ether;
        uint256 dl = block.timestamp + 3600;
        vm.startBroadcast(pk);
        t3 = pad.launch(q);
        (address[] memory r, uint256[] memory a) = _fresh(1, leg, 6);
        b.bundleBuyV3LPMin{value: leg}(t3, r, a, _ones(1), 0, dl);
        (r, a) = _fresh(11, leg, 7);
        b.bundleBuyV3LPMin{value: 11 * leg}(t3, r, a, _ones(11), 0, dl);
        vm.stopBroadcast();
        for (uint256 i; i < 11; i++) require(IERC20(t3).balanceOf(r[i]) > 0, "a floored V3LP leg got nothing");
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

    /// The platform receiver powers of 2026-10-15 on this chain's real deploy: a 2%-taxed V3LP
    /// launch traded once, then the owner (the deployer here, as live) reassigns the creator
    /// rewards, the tax, and hands both to a one-holder community; the holder claims what accrued.
    /// The locked position, the pool's liquidity, price and reserves, and the principal beneficiary
    /// must be byte-for-byte what they were before the first power was used.
    function powers() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        TimelockLocker locker = pad.locker();
        LaunchRouter router = LaunchRouter(pad.router());
        address me = vm.addr(pk);
        address base = address(pad.base());
        require(locker.owner() == me, "the deployer is not the locker owner");
        require(locker.communityImpl() != address(0), "community impl not wired by the deploy");
        Launchpad.LaunchParams memory p = _p(address(0), Launchpad.Mode.V3LP);
        p.taxBps = 200;
        address holder = address(0xC0FFEE);

        vm.startBroadcast(pk);
        (address token,) = pad.launchAt(p, 5000, 0, 0, 0, block.timestamp + 600);
        uint256 amt = pad.mcapUnitOf(base) * 50; // ~1% of the opening cap
        IWrapped(base).deposit{value: amt}();
        IERC20(base).approve(address(router), amt);
        uint256 got = router.buy(token, amt, 0, me, block.timestamp + 600);
        IERC20(token).approve(address(router), got);
        router.sell(token, got / 2, 0, me, block.timestamp + 600);
        vm.stopBroadcast();

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        IUniswapV3Pool pool = IUniswapV3Pool(L.pool);
        bytes32 posKey = keccak256(abi.encodePacked(address(locker), L.tickLower, L.tickUpper));
        (uint128 posLiq,,,,) = pool.positions(posKey);
        (uint160 sp,,,,,,) = pool.slot0();
        uint256[4] memory before =
            [uint256(posLiq), uint256(pool.liquidity()), IERC20(token).balanceOf(L.pool), IERC20(base).balanceOf(L.pool)];
        (, address benef,,,,) = locker.lockInfo(token);

        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(holder, uint256(1)))));
        vm.startBroadcast(pk);
        locker.setCreatorReceiver(token, address(0xBEEF));
        locker.setTaxReceiver(token, address(0xBEEF));
        (address cp,) = locker.setCommunity(token, root, 1, "rehearsal");
        vm.stopBroadcast();

        // THE HARD LINE: the three powers moved no liquidity, no reserve, no price, no beneficiary
        {
            (uint128 posLiq2,,,,) = pool.positions(posKey);
            (uint160 sp2,,,,,,) = pool.slot0();
            require(posLiq2 == before[0], "the locked position's liquidity moved");
            require(pool.liquidity() == before[1], "the pool's liquidity moved");
            require(IERC20(token).balanceOf(L.pool) == before[2], "the pool's token reserve moved");
            require(IERC20(base).balanceOf(L.pool) == before[3], "the pool's base reserve moved");
            require(sp2 == sp, "the pool's price moved");
            (, address benef2,,,,) = locker.lockInfo(token);
            require(benef2 == benef, "the principal beneficiary moved");
        }

        // more trading so the community accrues (tax on the buy, LP fees on both legs), then claim
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: amt}();
        IERC20(base).approve(address(router), amt);
        got = router.buy(token, amt, 0, me, block.timestamp + 600);
        IERC20(token).approve(address(router), got);
        router.sell(token, got / 2, 0, me, block.timestamp + 600);
        locker.collectFees(token);
        CommunityPool(cp).claim(1, holder, 1, new bytes32[](0));
        vm.stopBroadcast();

        require(IERC20(token).balanceOf(holder) > 0 && IERC20(base).balanceOf(holder) > 0, "the holder claimed nothing");
        require(IERC20(token).balanceOf(address(0xBEEF)) == 0, "a reassigned receiver kept accruing after setCommunity");
        (uint128 posLiq3,,,,) = pool.positions(posKey);
        require(posLiq3 == before[0], "the locked position's liquidity moved after fee collection");
        console2.log("SMOKE powers (reassign, community, claim; LP untouched) ok: token", token);
        console2.log("  community pool", cp);
        console2.log("  holder claimed token", IERC20(token).balanceOf(holder));
        console2.log("  holder claimed base", IERC20(base).balanceOf(holder));
    }
}
