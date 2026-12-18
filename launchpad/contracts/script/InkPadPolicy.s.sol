// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// INK Launcher, REHEARSAL ONLY (CI on an anvil fork of Ink mainnet; it launches tokens, so it never runs live).
// The owner's policy, as pad v3.2 with the Uniswap v4 venue (kit pad-v3.2-2026-10-16) enforces it on Ink:
//   1. every launch hands the platform its share of the supply (PlatformSupply.platformSupplyBps of 1e9);
//   2. a curve trade pays the pad's trade fee to the fee recipient;
//   3. a curve graduates onto the pad's own Uniswap v4 pool: POOL FEE 0 (owner, 2026-12-18: "a pool with zero
//      fees, all fees come from the contract"), the pad's PadFeeHook on it, liquidity held by the venue;
//   4. that liquidity is locked 90 days and nobody, the pad admin included, can take it out before;
//   5. a buy on the graduated pool through the venue fills.
// The exact fee split on the v4 pool (0 / 1% / 6%, buy and sell) is the kit's own fee4 smoke, run before this.
// Every check is a require: a failure stops the CI run.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWrapped { function deposit() external payable; }
interface IPlatformSupply {
    function platformSupplyBps() external view returns (uint16);
    function supplyRecipient() external view returns (address);
    function heldOf(address) external view returns (uint256);
    function platformSupplyOf(address) external view returns (uint16);
    function stamped(address) external view returns (bool);
    function release(address) external returns (uint256);
}
struct PoolKeyV { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
interface IVenue {
    function pad() external view returns (address);
    function hook() external view returns (address);
    function LP_FEE() external view returns (uint24);
    function LOCK_DURATION() external view returns (uint64);
    function quoteOf(address) external view returns (address);
    function keyOf(address) external view returns (PoolKeyV memory);
    function unlockTimeOf(address) external view returns (uint64);
    function positionOf(address) external view returns (int24, int24, uint128 liquidity, uint64 unlockTime, bool released);
    function unlockLiquidity(address) external returns (uint256, uint256);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

contract InkPadPolicy is Script {
    uint256 constant SUPPLY = 1_000_000_000e18;

    function _p() internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "InkPad Policy", "INKPOL", "data:,", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
        );
    }

    function _pool(Launchpad pad, address token, address base, address feeR, uint256 pk) internal {
        // 3. buy to graduation: the pad's own v4 pool, pool fee 0, the pad's hook, liquidity in the venue
        uint256 spend = pad.GRAD_BASE_TARGET() * 2;
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: spend}();
        IERC20(base).approve(address(pad), spend);
        pad.buy(token, spend, 1, block.timestamp + 600);
        vm.stopBroadcast();
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        IVenue venue = IVenue(address(pad.graduator()));
        require(v.graduated, "curve did not graduate");
        require(address(pad.router()) == address(venue) && venue.pad() == address(pad), "the venue is not the pad's router and graduator");
        require(v.pool == venue.hook(), "the launch's pool is not the pad's fee hook");
        require(venue.quoteOf(token) == base, "the pool's pair coin is not the pad's base");
        PoolKeyV memory k = venue.keyOf(token);
        require(k.fee == 0 && venue.LP_FEE() == 0, "the pool fee is not zero");
        require(k.hooks == venue.hook(), "the pool does not carry the pad's fee hook");
        require((k.currency0 == token && k.currency1 == base) || (k.currency0 == base && k.currency1 == token), "pool pair");
        console2.log("POLICY zero-fee pool ok: pool fee", uint256(k.fee));
        console2.log("  hook", k.hooks);

        // 4. locked 90 days; nobody can take the liquidity before
        (,, uint128 liq, uint64 unlockTime, bool released) = venue.positionOf(token);
        require(liq > 0 && !released, "the venue holds no liquidity for the launch");
        require(unlockTime == venue.unlockTimeOf(token) && venue.LOCK_DURATION() == 90 days, "lock duration");
        require(unlockTime >= block.timestamp + 90 days - 300, "liquidity lock is shorter than 90 days");
        address[3] memory who = [pad.admin(), feeR, vm.addr(pk)];
        for (uint256 i; i < 3; i++) {
            vm.prank(who[i]);
            try venue.unlockLiquidity(token) { revert("liquidity left the pool before the lock ended"); } catch {}
        }
        console2.log("POLICY liquidity lock ok: unlock in days", (uint256(unlockTime) - block.timestamp) / 1 days);

        // 5. a buy on the graduated pool fills
        uint256 t0 = IERC20(token).balanceOf(vm.addr(pk));
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: 0.01 ether}();
        IERC20(base).approve(address(venue), 0.01 ether);
        venue.buy(token, 0.01 ether, 1, vm.addr(pk), block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(token).balanceOf(vm.addr(pk)) > t0, "a buy on the graduated pool gave no tokens");
        console2.log("POLICY pool buy ok");
    }

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        require(block.chainid == 57073, "not an Ink fork");
        address base = address(pad.base());
        IPlatformSupply ps = IPlatformSupply(address(pad.platformSupply()));
        require(address(ps).code.length > 0, "no PlatformSupply on the pad");
        uint16 bps = ps.platformSupplyBps();
        require(bps > 0 && bps <= 100, "platform supply share is not in (0, 1%]");
        require(bps == vm.envUint("WANT_SUPPLY_BPS"), "platformSupplyBps is not INKPAD_PLATFORM_SUPPLY_BPS (ci/inkpad.env)");
        uint256 cut = (SUPPLY * bps) / 10000;
        address feeR = pad.feeRecipient();
        uint256 feeBps = pad.tradeFeeBps();
        console2.log("platformSupplyBps", bps);
        console2.log("tradeFeeBps", feeBps);
        console2.log("feeRecipient", feeR);

        // 1. a curve launch hands over the platform's share (held by PlatformSupply until graduation, or sent)
        address rcpt = ps.supplyRecipient();
        vm.startBroadcast(pk);
        address token = pad.launch(_p());
        vm.stopBroadcast();
        require(ps.stamped(token) && ps.platformSupplyOf(token) == bps, "launch was not stamped with the platform share");
        uint256 held = ps.heldOf(token);
        uint256 sent = IERC20(token).balanceOf(rcpt);
        require(held + sent == cut, "platform share is not platformSupplyBps of the supply");
        require(IERC20(token).balanceOf(address(ps)) >= held, "PlatformSupply does not hold what it reports");
        console2.log("POLICY supply share ok: token", token);
        console2.log("  held", held);
        console2.log("  sent", sent);

        // 2. a curve buy pays the trade fee to the fee recipient (in the base, WETH)
        uint256 small = 0.01 ether;
        uint256 before = IERC20(base).balanceOf(feeR);
        vm.startBroadcast(pk);
        IWrapped(base).deposit{value: small}();
        IERC20(base).approve(address(pad), small);
        pad.buy(token, small, 1, block.timestamp + 600);
        vm.stopBroadcast();
        uint256 got = IERC20(base).balanceOf(feeR) - before;
        uint256 want = (small * feeBps) / 10000;
        console2.log("  fee to recipient", got);
        console2.log("  fee expected    ", want);
        require(feeBps == 0 || got > 0, "a curve buy paid the fee recipient nothing");
        require(got <= want + 1, "the fee recipient got more than the trade fee");
        console2.log("POLICY trade fee ok");

        _pool(pad, token, base, feeR, pk);

        // 6. a held share, if any, is released to the supply recipient after graduation (permissionless)
        if (held > 0) {
            uint256 r0 = IERC20(token).balanceOf(rcpt);
            vm.startBroadcast(pk);
            ps.release(token);
            vm.stopBroadcast();
            require(IERC20(token).balanceOf(rcpt) - r0 == held, "release did not pay the held share");
        }
        console2.log("POLICY PASS ink-mainnet");
    }
}
