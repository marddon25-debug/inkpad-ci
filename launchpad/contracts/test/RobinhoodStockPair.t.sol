// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";

interface IUniV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}

/// @notice A minimal 18-dp ERC20 standing in for a tokenized stock (AAPL/SPY are real 18-dp
/// ERC20s on Robinhood; the only reason a Robinhood FORK can't run the real launch is Foundry
/// failing to load the stock's code from Robinhood's limited RPC - "NotActivated" - not a logic
/// bug). Proves a V3LP launch against a NON-BASE 18-dp quote works, on Monad's real Uniswap v3.
contract MockStock {
    function decimals() external pure returns (uint8) { return 18; }
    function symbol() external pure returns (string memory) { return "STONK"; }
    function name() external pure returns (string memory) { return "Mock Stock"; }
    function totalSupply() external pure returns (uint256) { return 0; }
    function balanceOf(address) external pure returns (uint256) { return 0; }
    function allowance(address, address) external pure returns (uint256) { return 0; }
    function approve(address, uint256) external pure returns (bool) { return true; }
    function transfer(address, uint256) external pure returns (bool) { return true; }
    function transferFrom(address, address, uint256) external pure returns (bool) { return true; }
}

/// Run: forge test --fork-url https://rpc.monad.xyz --match-contract RobinhoodStockPair -vv
contract RobinhoodStockPairTest is Test {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67; // same addr on Monad + Robinhood
    address constant MONAD_V3_FACTORY = 0x204FAca1764B154221e35c0d20aBb3c525710498;

    function test_v3lp_against_nonbase_stock_quote() public {
        if (block.chainid != 143) return; // Monad fork
        Launchpad pad = Launchpad(PAD);

        MockStock stock = new MockStock();
        vm.prank(pad.admin());
        pad.setQuote(address(stock), true);
        assertTrue(pad.quoteAllowed(address(stock)), "stock allow-listed");

        vm.prank(address(0xBEEF));
        address token = pad.launch(
            Launchpad.LaunchParams(
                "Stock Paired", "STKV", "ipfs://x",
                Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK,
                0, 0, address(stock), 0, 0, 0, address(0)
            )
        );
        assertTrue(token != address(0), "token launched");
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertEq(v.quote, address(stock), "quote is the stock");

        address pool = IUniV3Factory(MONAD_V3_FACTORY).getPool(token, address(stock), 3000);
        assertTrue(pool != address(0) && pool.code.length > 0, "token/stock v3 pool created");
        console2.log("token/stock pool", pool);
    }
}
