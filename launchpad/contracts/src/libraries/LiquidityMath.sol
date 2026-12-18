// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title LiquidityMath
/// @notice Converts token amounts <-> Uniswap v3 liquidity `L` for a tick range.
/// Mirrors Uniswap's LiquidityAmounts library (which lives in v3-periphery, so we
/// reimplement it here in 0.8 using OZ full-precision mulDiv). We use the
/// single-sided variants to seed a pool with ONLY the launch token (Noxa model),
/// and getLiquidityForAmounts for the two-sided pool created at curve graduation.
library LiquidityMath {
    uint256 internal constant Q96 = 0x1000000000000000000000000; // 2**96

    function toUint128(uint256 x) private pure returns (uint128 y) {
        require((y = uint128(x)) == x, "LM: overflow");
    }

    /// @dev L that a given amount0 provides across [sqrtA, sqrtB].
    function getLiquidityForAmount0(uint160 sqrtA, uint160 sqrtB, uint256 amount0)
        internal
        pure
        returns (uint128 liquidity)
    {
        if (sqrtA > sqrtB) (sqrtA, sqrtB) = (sqrtB, sqrtA);
        uint256 intermediate = Math.mulDiv(sqrtA, sqrtB, Q96);
        return toUint128(Math.mulDiv(amount0, intermediate, sqrtB - sqrtA));
    }

    /// @dev L that a given amount1 provides across [sqrtA, sqrtB].
    function getLiquidityForAmount1(uint160 sqrtA, uint160 sqrtB, uint256 amount1)
        internal
        pure
        returns (uint128 liquidity)
    {
        if (sqrtA > sqrtB) (sqrtA, sqrtB) = (sqrtB, sqrtA);
        return toUint128(Math.mulDiv(amount1, Q96, sqrtB - sqrtA));
    }

    /// @dev L for a position given both amounts and the current price. Used for
    /// the two-sided full-range pool minted when a bonding curve graduates.
    function getLiquidityForAmounts(
        uint160 sqrtCurrent,
        uint160 sqrtA,
        uint160 sqrtB,
        uint256 amount0,
        uint256 amount1
    ) internal pure returns (uint128 liquidity) {
        if (sqrtA > sqrtB) (sqrtA, sqrtB) = (sqrtB, sqrtA);

        if (sqrtCurrent <= sqrtA) {
            liquidity = getLiquidityForAmount0(sqrtA, sqrtB, amount0);
        } else if (sqrtCurrent < sqrtB) {
            uint128 l0 = getLiquidityForAmount0(sqrtCurrent, sqrtB, amount0);
            uint128 l1 = getLiquidityForAmount1(sqrtA, sqrtCurrent, amount1);
            liquidity = l0 < l1 ? l0 : l1;
        } else {
            liquidity = getLiquidityForAmount1(sqrtA, sqrtB, amount1);
        }
    }
}
