// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// INK Launcher, REHEARSAL ONLY (CI on an anvil fork of Ink mainnet; it launches tokens, so it never runs live).
// Buyback and burn against the REAL pad, vault and zero-fee v4 pool:
//   1. the creator names the burner's address as the launch's marketing wallet BEFORE the token exists;
//   2. after launch one `create` puts the burner there (the vault already pays it);
//   3. trades on the graduated pool bring creator tax in; `run` buys the token back on the pool and burns it, burns
//      the tokens it was paid directly, and forwards the rest to the marketing wallet, in the shares set;
//   4. a stranger cannot run it, and the platform keeper only when the creator switched auto on, once a day.
// Every check is a require: a failure stops the CI run. Every figure is printed.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PadBurner, PadBurnerFactory, IBurnPad} from "../src/inkpad/PadBurner.sol";

interface IWrappedB { function deposit() external payable; }
interface IVenueB {
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}
interface IVaultB { function marketing() external view returns (address); function redeemClaims(address) external; }
interface IPm { function poolManager() external view returns (address); }

contract InkPadBurn is Script {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 constant BURN = 6000; // 60% of the marketing share is bought back and burned, 40% goes to the wallet

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        require(block.chainid == 57073, "not an Ink fork");
        address me = vm.addr(pk);
        address mkt = vm.addr(0xA11CE6);
        address base = address(pad.base());
        IVenueB venue = IVenueB(address(pad.graduator()));

        vm.startBroadcast(pk);
        PadBurnerFactory factory = new PadBurnerFactory(IBurnPad(address(pad)));
        vm.stopBroadcast();
        bytes32 salt = keccak256("inkpad-ci-burn");
        address predicted = factory.predict(me, salt);

        // 1. launch with the not-yet-deployed burner as the marketing wallet: 2% tax, all of it to "marketing"
        vm.startBroadcast(pk);
        address token = pad.launch(Launchpad.LaunchParams(
            "InkPad Burn", "INKBRN", "data:,", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 10000, predicted
        ));
        IWrappedB(base).deposit{value: pad.GRAD_BASE_TARGET() * 2 + 1 ether}();
        IERC20(base).approve(address(pad), type(uint256).max);
        IERC20(base).approve(address(venue), type(uint256).max);
        pad.buy(token, pad.GRAD_BASE_TARGET() * 2, 1, block.timestamp + 600); // graduates
        vm.stopBroadcast();
        require(pad.getLaunch(token).graduated, "did not graduate");
        address vault = pad.vaultOf(token);
        require(IVaultB(vault).marketing() == predicted, "the vault does not pay the predicted burner address");
        require(predicted.code.length == 0, "the burner address is already taken");

        // 2. the burner lands on the address
        vm.startBroadcast(pk);
        PadBurner b = PadBurner(factory.create(token, salt, mkt, BURN, false));
        vm.stopBroadcast();
        require(address(b) == predicted && factory.burnerOf(token) == predicted, "create did not land on the predicted address");
        console2.log("BURN burner ok", predicted);

        // 3. a buy and a sell on the pool, then run
        vm.startBroadcast(pk);
        venue.buy(token, 0.2 ether, 1, me, block.timestamp + 600);
        IERC20(token).approve(address(venue), type(uint256).max);
        venue.sell(token, IERC20(token).balanceOf(me) / 5, 1, me, block.timestamp + 600);
        try IVaultB(vault).redeemClaims(IPm(address(venue)).poolManager()) {} catch {}
        vm.stopBroadcast();
        _run(pk, b, token, base, mkt);

        // 4. who may run it
        vm.prank(vm.addr(0x57A));
        try b.run(0) { revert("a stranger ran the buyback"); } catch {}
        vm.prank(pad.admin() == me ? vm.addr(0x57B) : pad.admin());
        try b.run(0) { revert("auto is off, yet someone other than the creator ran it"); } catch {}
        console2.log("BURN access ok");
        console2.log("BURN PASS ink-mainnet");
    }

    function _run(uint256 pk, PadBurner b, address token, address base, address mkt) internal {
        uint256 dead0 = IERC20(token).balanceOf(DEAD);
        uint256 supply0 = IERC20(token).totalSupply();
        vm.startBroadcast(pk);
        (uint256 burned, uint256 spent) = b.run(1);
        vm.stopBroadcast();
        console2.log("  tokens burned", burned);
        console2.log("  pair coin spent on the buyback", spent);
        console2.log("  marketing got pair coin", IERC20(base).balanceOf(mkt));
        console2.log("  marketing got token", IERC20(token).balanceOf(mkt));
        require(spent > 0, "no pair coin was spent on a buyback");
        require(burned > 0 && IERC20(token).balanceOf(DEAD) - dead0 == burned, "the burn address did not receive what was reported");
        require(IERC20(token).totalSupply() == supply0, "supply changed: the burn is a transfer to the burn address");
        // 40% of the pair coin that reached the burner went to the wallet: spent is 60% of it (nothing refunded here)
        require(IERC20(base).balanceOf(mkt) * BURN / (10000 - BURN) >= spent - 1 && IERC20(base).balanceOf(mkt) * BURN / (10000 - BURN) <= spent + BURN, "marketing's pair-coin share is not 40%");
        require(IERC20(base).balanceOf(address(b)) == 0 && IERC20(token).balanceOf(address(b)) == 0, "the burner kept a balance");
        require(b.burnedTotal() == burned && b.quoteSpentTotal() == spent, "totals");
        console2.log("BURN run ok");
    }
}
