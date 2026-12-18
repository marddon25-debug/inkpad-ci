// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {WETH9} from "../src/WETH9.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Stands up the whole launchpad on a local Anvil chain, seeds a handful
/// of demo tokens (both mechanics, various states) so the app has a populated
/// feed immediately, then writes deployments/local.json for the web app.
///
///   anvil &
///   forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 \
///     --private-key $PK --broadcast
contract DeployLocal is Script {
    Launchpad pad;
    LaunchRouter router;
    WETH9 weth;
    address factory;
    address deployer;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);

        vm.startBroadcast(pk);

        // core infra
        factory = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        weth = new WETH9();
        // 0.1% curve trade fee, no creation fee, creator earns 50% of LP fees. The SAME
        // rate the mainnet scripts default to, on purpose: `LaunchRouter` snapshots it into
        // an `immutable` on the next line, so a local stack on a different rate would price
        // every app quote against a number production never charges.
        // The custom-curve floor: required, no default, exactly as on mainnet (see DeployMainnet).
        pad = new Launchpad(
            factory, address(weth), deployer, 10, 0, 5000, address(new VaultFactory()), vm.envUint("MIN_CURVE_VIRTUAL_BASE")
        );
        router = new LaunchRouter(factory, address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router)); // exempt the router from token tax (V3-safe sells)

        // working capital for demo trades
        weth.deposit{value: 60 ether}();
        weth.approve(address(pad), type(uint256).max);
        weth.approve(address(router), type(uint256).max);

        Launchpad.Mode V3 = Launchpad.Mode.V3LP;
        Launchpad.Mode CURVE = Launchpad.Mode.CURVE;
        Launchpad.Category MEME = Launchpad.Category.MEME;
        Launchpad.Category UTIL = Launchpad.Category.UTILITY;
        Launchpad.LpMode LOCK = Launchpad.LpMode.LOCK;
        Launchpad.LpMode BURN = Launchpad.LpMode.BURN;

        // ---- demo launches (varied category / tax / LP disposition) ----
        address[] memory demo = new address[](6);

        // meme, 0% tax, LP locked
        demo[0] = pad.launch(Launchpad.LaunchParams("Noxa Pepe", "NPEPE", _meta("The frog that never migrates. 0% tax, LP locked."), V3, MEME, 0, LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        // meme, 1% tax, LP burned (fully renounced)
        demo[1] = pad.launch(Launchpad.LaunchParams("Rocket Inu", "RINU", _meta("1% meme tax. LP burned - nobody can ever touch it."), V3, MEME, 100, BURN, 0, 0, address(0), 0, 0, 0, address(0)));

        uint256 dl = block.timestamp + 1 days;
        router.buy(demo[0], 2 ether, 0, deployer, dl);
        router.buy(demo[1], 1 ether, 0, deployer, dl);

        // utility, 5% tax, curve, LP locked
        demo[2] = pad.launch(Launchpad.LaunchParams("Moon Protocol", "MOON", _meta("Utility token, 5% tax funds the treasury. Bonding curve."), CURVE, UTIL, 500, LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        pad.buy(demo[2], 2 ether, 0, dl);

        // meme, 2% tax (cap), curve
        demo[3] = pad.launch(Launchpad.LaunchParams("Degen Cat", "DCAT", _meta("Max 2% meme tax. Almost graduated."), CURVE, MEME, 200, LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        pad.buy(demo[3], 6 ether, 0, dl);

        // utility, 6% tax (cap), curve -> graduates into a locked pool
        demo[4] = pad.launch(Launchpad.LaunchParams("Graph Oracle", "GRAPH", _meta("6% utility tax. Graduated + migrated to a locked pool."), CURVE, UTIL, 600, LOCK, 0, 0, address(0), 0, 0, 0, address(0)));
        pad.buy(demo[4], 10 ether, 0, dl); // graduates

        // fresh meme, 1% tax, LP burned
        demo[5] = pad.launch(Launchpad.LaunchParams("Base Chad", "BCHAD", _meta("Fresh. 1% tax, LP burned. Be the first buyer."), V3, MEME, 100, BURN, 0, 0, address(0), 0, 0, 0, address(0)));

        vm.stopBroadcast();

        _writeJson(demo);
    }

    function _meta(string memory description) internal pure returns (string memory) {
        // inline data-URI metadata so the demo needs no IPFS/off-chain host
        return string.concat('data:application/json;utf8,{"description":"', description, '"}');
    }

    function _writeJson(address[] memory demo) internal {
        string memory j = "{\n";
        j = string.concat(j, '  "chainId": 31337,\n');
        j = string.concat(j, '  "rpcUrl": "http://127.0.0.1:8545",\n');
        j = string.concat(j, '  "feeTier": 10000,\n');
        j = string.concat(j, '  "contracts": {\n');
        j = string.concat(j, '    "factory": "', vm.toString(factory), '",\n');
        j = string.concat(j, '    "weth": "', vm.toString(address(weth)), '",\n');
        j = string.concat(j, '    "launchpad": "', vm.toString(address(pad)), '",\n');
        j = string.concat(j, '    "locker": "', vm.toString(address(pad.locker())), '",\n');
        j = string.concat(j, '    "router": "', vm.toString(address(router)), '"\n');
        j = string.concat(j, "  },\n");
        j = string.concat(j, '  "demoTokens": [\n');
        for (uint256 i = 0; i < demo.length; i++) {
            j = string.concat(j, '    "', vm.toString(demo[i]), i + 1 < demo.length ? '",\n' : '"\n');
        }
        j = string.concat(j, "  ]\n}\n");

        vm.writeFile("deployments/local.json", j);
    }
}
