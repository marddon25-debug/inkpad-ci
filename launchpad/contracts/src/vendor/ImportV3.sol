// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity =0.7.6;

// Forces Foundry to compile the Uniswap v3-core factory (and its embedded pool
// creation code) into an artifact so our 0.8.x code/tests can deploy it
// cross-version via `deployCode("UniswapV3Factory.sol:UniswapV3Factory")`.
// A bare `import` with no contract gets tree-shaken, so we subclass it.
import "@uniswap/v3-core/contracts/UniswapV3Factory.sol";

contract V3FactoryDeployer is UniswapV3Factory {}
