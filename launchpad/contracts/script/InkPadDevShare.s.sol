// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// INK Launcher, REHEARSAL ONLY (CI on an anvil fork of Ink mainnet; it launches tokens, so it never runs live).
// A new pad beside the live one, with the dev's 30% (owner 2026-12-21: "30% airdrop only for dev", "new contracts, keep
// old tokens on old ones"). The new pad is the one the kit just deployed on the fork; the old pad is the live one, with
// its real tokens.
//   1. both pads' venues take sells from the SAME fee router (the live one);
//   2. a pool launch sent from the dev's wallet keeps 30% of supply there, the platform's cut is paid, the rest is in the
//      pool, and the pool opens at the price anybody else's does;
//   3. with an opening buy in the same transaction the pad reports only the tokens bought, and the wallet holds those
//      plus the 30%;
//   4. another wallet's launch gets what it bought and nothing more;
//   5. the dev's token trades through the fee router: a buyer buys and sells, the dev sells part of the 30%;
//   6. every token already launched on the old pad still buys and sells through that same router;
//   7. the old pad still gives nobody a share.
// The dev's wallet is impersonated on the fork (ci/policy-ink.sh); no key of it exists here.
// Every check is a require: a failure stops the CI run. Every figure is printed.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IWrappedD { function deposit() external payable; }
interface ISupplyD {
    function platformSupplyBps() external view returns (uint16);
    function supplyRecipient() external view returns (address);
}
struct PoolKeyD { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
interface IVenueD {
    function feeRouter() external view returns (address);
    function poolManager() external view returns (address);
    function quoteOf(address) external view returns (address);
    function keyOf(address) external view returns (PoolKeyD memory);
}
interface IFeeRouterD {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}
interface IPoolManagerD { function extsload(bytes32 slot) external view returns (bytes32); }

contract InkPadDevShare is Script {
    address constant DEV = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant SUPPLY = 1_000_000_000e18;
    uint256 constant DEV_PART = 300_000_000e18;
    uint256 constant CAP_UNITS = 4000; // of the pad's WETH unit (0.0005): opens at 2 WETH
    uint256 constant Q96 = 2 ** 96;

    Launchpad pad;
    Launchpad old;
    IFeeRouterD fr;
    address venue;
    address oldVenue;
    address base;
    address trader;
    uint256 cut;

    function _p(string memory sym) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "INK dev share", sym, "data:,", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
        );
    }

    /// The pool's square-root price now, from Uniswap's own pool storage. 0 = the pool is not open.
    function _sqrt(address v, address token) internal view returns (uint256) {
        bytes32 slot = keccak256(abi.encodePacked(keccak256(abi.encode(IVenueD(v).keyOf(token))), bytes32(uint256(6))));
        return uint256(uint160(uint256(IPoolManagerD(IVenueD(v).poolManager()).extsload(slot))));
    }

    /// The same as WETH for the whole supply.
    function _cap(address v, address token) internal view returns (uint256) {
        uint256 sp = _sqrt(v, token);
        require(sp > 0, "the pool is not open");
        return IVenueD(v).keyOf(token).currency0 == token
            ? Math.mulDiv(Math.mulDiv(SUPPLY, sp, Q96), sp, Q96)
            : Math.mulDiv(Math.mulDiv(SUPPLY, Q96, sp), Q96, sp);
    }

    function _bal(address token, address who) internal view returns (uint256) { return IERC20(token).balanceOf(who); }

    /// A pool launch on `on` by `who`, with an opening buy of `spend` WETH in the same transaction.
    function _launch(Launchpad on, address who, string memory sym, uint256 spend) internal returns (address token, uint256 out) {
        vm.startBroadcast(who);
        if (spend > 0) {
            IWrappedD(base).deposit{value: spend}();
            IERC20(base).approve(address(on), spend);
        }
        (token, out) = on.launchAt(_p(sym), CAP_UNITS, 0, spend, spend > 0 ? 1 : 0, block.timestamp + 600);
        vm.stopBroadcast();
    }

    /// Buy `spend` WETH of a token and sell half of what came back, both through the live fee router.
    function _roundTrip(address v, address token, uint256 spend) internal {
        uint256 t0 = _bal(token, trader);
        vm.startBroadcast(trader);
        IWrappedD(base).deposit{value: spend}();
        IERC20(base).approve(address(fr), spend);
        fr.v4Buy(v, token, spend, 1, trader, block.timestamp + 600);
        vm.stopBroadcast();
        uint256 got = _bal(token, trader) - t0;
        require(got > 0, "a buy through the fee router gave no tokens");
        uint256 w0 = _bal(base, trader);
        vm.startBroadcast(trader);
        IERC20(token).approve(v, got);
        fr.v4Sell(v, token, got / 2, 1, trader, block.timestamp + 600);
        vm.stopBroadcast();
        require(_bal(token, trader) == t0 + got - got / 2, "a sell through the fee router did not take the tokens");
        require(_bal(base, trader) > w0, "a sell through the fee router paid nothing");
        console2.log("  bought, then sold half for WETH", got, _bal(base, trader) - w0);
    }

    function _devLaunches() internal {
        // 2. no opening buy: 30% to the dev, the cut, the rest in the pool, at the usual opening price
        (address a, uint256 none) = _launch(pad, DEV, "DEVA", 0);
        require(none == 0, "a launch without a buy reported tokens");
        require(_bal(a, DEV) == DEV_PART, "the dev's wallet does not hold 30%");
        require(_bal(a, ISupplyD(address(pad.platformSupply())).supplyRecipient()) == cut, "the platform's cut is not paid");
        uint256 dust = _bal(a, DEAD);
        require(dust < 1e18, "more than rounding dust was burned");
        require(_bal(a, IVenueD(venue).poolManager()) + dust == SUPPLY - DEV_PART - cut, "the rest of the supply is not in the pool");
        (address c,) = _launch(pad, trader, "ANYA", 0);
        require(_bal(c, trader) == 0 && _bal(c, DEV) == 0, "a launch by another wallet gave somebody a share");
        uint256 capA = _cap(venue, a);
        uint256 capC = _cap(venue, c);
        uint256 want = CAP_UNITS * pad.mcapUnitOf(base);
        console2.log("DEVSHARE opens at (WETH for the supply): dev, anyone, asked", capA, capC, want);
        require(capA * 1000 >= want * 993 && capA * 1000 <= want * 1007, "the dev's pool does not open at the price asked for");
        require(capC * 1000 >= want * 993 && capC * 1000 <= want * 1007, "the other pool does not open at the price asked for");
        console2.log("DEVSHARE launch ok: 30% kept, tokens in the pool", _bal(a, IVenueD(venue).poolManager()) / 1e18);

        // 3. with an opening buy: the pad reports the bought tokens only
        (address b, uint256 out) = _launch(pad, DEV, "DEVB", 0.2 ether);
        require(out > 0 && _bal(b, DEV) == DEV_PART + out, "the wallet does not hold the bought tokens plus 30%");
        // 4. the same launch by another wallet: what it bought, nothing more (it buys more, the pool holds more to sell)
        (address d, uint256 outD) = _launch(pad, trader, "ANYB", 0.2 ether);
        require(outD > 0 && _bal(d, trader) == outD && _bal(d, DEV) == 0, "another wallet's launch does not hold exactly what it bought");
        console2.log("DEVSHARE opening buy of 0.2 WETH (tokens): dev, anyone", out / 1e18, outD / 1e18);
        console2.log("DEVSHARE opening buy ok");

        // 5. the dev's token trades: a buyer in and out, then the dev sells 1% of supply out of his 30%
        _roundTrip(venue, a, 0.3 ether);
        uint256 w0 = _bal(base, DEV);
        vm.startBroadcast(DEV);
        IERC20(a).approve(venue, DEV_PART / 30);
        uint256 net = fr.v4Sell(venue, a, DEV_PART / 30, 1, DEV, block.timestamp + 600);
        vm.stopBroadcast();
        require(net > 0 && _bal(base, DEV) >= w0 + net, "the dev's sell paid nothing");
        require(_bal(a, DEV) == DEV_PART - DEV_PART / 30, "the dev's sell did not take the tokens");
        console2.log("DEVSHARE dev sell ok (WETH)", net);
    }

    function _oldTokens() internal {
        // 6. every token of the live pad that is paired with WETH, as many as there are (at most 12)
        uint256 n;
        for (uint256 i; i < 12; i++) {
            address t;
            try old.allTokens(i) returns (address x) { t = x; } catch { break; }
            if (IVenueD(oldVenue).quoteOf(t) != base || _sqrt(oldVenue, t) == 0) continue;
            console2.log("DEVSHARE old token", t);
            _roundTrip(oldVenue, t, 0.01 ether);
            n++;
        }
        require(n > 0, "no token of the live pad was traded");
        console2.log("DEVSHARE old tokens still trade through the same router:", n);
        // 7. the old pad is as it was
        (address e,) = _launch(old, DEV, "OLDPAD", 0);
        require(_bal(e, DEV) == 0, "the old pad gave the dev a share");
        console2.log("DEVSHARE old pad ok: no share there");
    }

    function run() external {
        require(block.chainid == 57073, "not an Ink fork");
        pad = Launchpad(vm.envAddress("PAD"));
        old = Launchpad(vm.envAddress("OLD_PAD"));
        fr = IFeeRouterD(vm.envAddress("INK_FEE_ROUTER"));
        trader = vm.envAddress("TRADER");
        require(address(pad) != address(old), "the new pad is the old one");
        venue = address(pad.router());
        oldVenue = address(old.router());
        base = address(pad.base());
        cut = (SUPPLY * ISupplyD(address(pad.platformSupply())).platformSupplyBps()) / 10000;
        // 1. one fee router for both
        require(IVenueD(venue).feeRouter() == address(fr), "the new venue is not bound to the live fee router");
        require(IVenueD(oldVenue).feeRouter() == address(fr), "the live venue is not bound to the live fee router");
        console2.log("DEVSHARE one fee router ok", address(fr));
        _devLaunches();
        _oldTokens();
        console2.log("DEVSHARE PASS ink-mainnet");
    }
}
