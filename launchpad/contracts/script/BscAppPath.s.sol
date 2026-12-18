// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {IUniswapV2Router02} from "../src/v2/interfaces/IUniswapV2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWBNB {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice STAGE ONLY. Puts a real, graduated, fee-on-transfer launch onto a LOCAL anvil fork
/// of BNB Chain and writes its addresses to `deployments/bsc-fork-apppath.json`, so that
/// `script/prove-app-v2-path.mjs` can then drive the WEB APP'S OWN arithmetic against it.
///
/// Why the proof is split in two. `test/BscGraduation.t.sol` already asserts the same numbers,
/// but it asserts them in Solidity - a re-implementation of `web/lib/client/v2Math.ts` that
/// agrees with the app only as long as somebody keeps the two in step by eye. This half sets
/// up the chain state; the node half imports the app's real module, compiled by the app's own
/// tsc, and signs a real transaction with the minOut that module returns. Nothing between the
/// app's source and PancakeSwap's router is retyped.
///
///   ~/.foundry/bin/anvil --fork-url https://bsc-dataseed.bnbchain.org --port 8557 --silent &
///   ~/.foundry/bin/forge script script/BscAppPath.s.sol --rpc-url http://127.0.0.1:8557 \
///       --broadcast --private-key 0xac09…ff80
///   node script/prove-app-v2-path.mjs
///
/// A LOCAL ANVIL FORK ONLY. It refuses to run anywhere else: `block.chainid == 56` is not a
/// sufficient guard on a fork (that is the point of a fork), so it also demands the RPC be
/// serving anvil's own default funded account. Nothing here may ever touch real BNB.
contract BscAppPath is Script {
    address constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant UNISWAP_V3_FACTORY_BSC = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;
    uint256 constant GRAD_LP_SUPPLY = 200_000_000 ether;
    /// anvil's account #0, funded with 10,000 (fork) BNB and known to everyone. Its presence
    /// with a five-figure balance is the tell that this is a throwaway node.
    address constant ANVIL_0 = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;
    uint16 constant TAX_BPS = 600; // 6%, the UTILITY cap - big enough that the naive quote is unambiguously wrong

    /// anvil #0 and #1, both publicly known throwaway keys.
    ///
    /// TWO accounts, and it is not tidiness. With no fee split a launch's `treasury` IS the
    /// creator, and `LaunchToken`'s constructor marks the treasury `taxExempt` - so a creator
    /// who then sells pays NO tax, the pair is credited the gross, and every number this proof
    /// is about collapses into the naive one. (The first version of this script had the same
    /// account do both and the proof quietly became vacuous: the plain
    /// `swapExactTokensForTokens` did not even revert.) The seller has to be a stranger, which
    /// is also who a real sell comes from.
    uint256 constant CREATOR_PK = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d; // anvil #1
    uint256 constant HOLDER_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80; // anvil #0

    function run() external {
        require(block.chainid == 56, "not a BNB Chain fork");
        require(ANVIL_0.balance > 1000 ether, "this is not a local anvil fork - refusing to broadcast");

        vm.startBroadcast(CREATOR_PK);
        address me = vm.addr(CREATOR_PK);

        Launchpad pad =
            new Launchpad(
                UNISWAP_V3_FACTORY_BSC, WBNB, address(0xFEE), 100, 0, 5000, address(new VaultFactory()),
                vm.envUint("MIN_CURVE_VIRTUAL_BASE") // required, no default - see DeployMainnet
            );
        CurveGraduator grad = new CurveGraduator(address(pad), PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, me);
        pad.setGraduator(address(grad));

        address token = pad.launch(
            Launchpad.LaunchParams(
                "ForkUtil",
                "FORKU",
                "ipfs://fork",
                Launchpad.Mode.CURVE,
                Launchpad.Category.UTILITY,
                TAX_BPS,
                Launchpad.LpMode.LOCK,
                0,
                0,
                address(0),
                0,
                0,
                0,
                address(0)
            )
        );

        // Fill the curve in one buy: that is the buy that graduates it into the real pair.
        IWBNB(WBNB).deposit{value: 20 ether}();
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        pad.buy(token, 10 ether, 0, type(uint256).max);
        require(pad.getLaunch(token).gradV2, "did not graduate onto the v2 venue");
        address pair = pad.getLaunch(token).pool;

        // The buy that graduated it also handed the creator the whole curve, and a position that
        // large is the wrong fixture twice over: a sell of ~800M into a 200M-token pool
        // saturates the curve, so the output barely moves whether the pair is credited the
        // gross or the net, and the very difference this proof is about disappears into price
        // impact. Park it out of the way - a transfer to a non-pair address is not a taxed leg.
        IERC20(token).transfer(0x000000000000000000000000000000000000dEaD, IERC20(token).balanceOf(me));
        vm.stopBroadcast();

        // ── the SELLER: a stranger to the launch, and therefore not tax-exempt ──
        vm.startBroadcast(HOLDER_PK);
        address holder = vm.addr(HOLDER_PK);
        require(!LaunchToken(token).taxExempt(holder), "the seller is tax-exempt - the fixture would prove nothing");
        IWBNB(WBNB).deposit{value: 1 ether}();
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        address[] memory path = new address[](2);
        (path[0], path[1]) = (WBNB, token);
        // A MODEST buy off the pair: the seller ends up holding only tokens that came out of
        // the real venue, in a size a real trader would hold.
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            0.2 ether, 0, path, holder, type(uint256).max
        );
        require(IERC20(token).balanceOf(holder) > 0, "holder ended up with nothing to sell");

        vm.stopBroadcast();

        string memory j = "{\n";
        j = string.concat(j, '  "note": "LOCAL ANVIL FORK ONLY - staged by script/BscAppPath.s.sol",\n');
        j = string.concat(j, '  "chainId": ', vm.toString(block.chainid), ',\n');
        j = string.concat(j, '  "launchpad": "', vm.toString(address(pad)), '",\n');
        j = string.concat(j, '  "graduator": "', vm.toString(address(grad)), '",\n');
        j = string.concat(j, '  "token": "', vm.toString(token), '",\n');
        j = string.concat(j, '  "pair": "', vm.toString(pair), '",\n');
        j = string.concat(j, '  "quote": "', vm.toString(WBNB), '",\n');
        j = string.concat(j, '  "v2Router": "', vm.toString(PANCAKE_V2_ROUTER), '",\n');
        j = string.concat(j, '  "holder": "', vm.toString(vm.addr(HOLDER_PK)), '",\n');
        j = string.concat(j, '  "creator": "', vm.toString(vm.addr(CREATOR_PK)), '",\n');
        j = string.concat(j, '  "taxBps": ', vm.toString(uint256(TAX_BPS)), "\n}\n");
        // Git-ignored on purpose: it names contracts that exist only inside one throwaway
        // anvil, and a file in `deployments/` that looks like a deploy record is exactly the
        // thing somebody copies into `web/lib/generated/` at 2am.
        vm.writeFile("deployments/bsc-fork-apppath.json", j);

        console2.log("staged. token:", token);
        console2.log("pair:", pair);
    }
}
