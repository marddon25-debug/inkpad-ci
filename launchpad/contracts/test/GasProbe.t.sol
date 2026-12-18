// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";

/// Measures what a v3 pool actually costs to create. A launchpad creates ONE POOL PER
/// LAUNCH, so this is the single dominant cost in the product - and the exact line item a
/// Uniswap v4 singleton would replace with a plain storage write.
contract GasProbeTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
    }

    function test_gas_v3_createPool() public {
        address tokenA = address(new WETH9()); // stand-in ERC20 with a fresh address
        uint256 g0 = gasleft();
        address pool = factory.createPool(tokenA, address(weth), 10000);
        uint256 used = g0 - gasleft();
        emit log_named_uint("v3 createPool gas", used);
        assertTrue(pool != address(0));
    }
}
