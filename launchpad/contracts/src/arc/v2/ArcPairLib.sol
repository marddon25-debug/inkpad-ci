// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "../../libraries/TickMath.sol";

interface IPairLibOracle {
    function priceOf(address token) external view returns (uint256 price, uint256 updatedAt, bool fresh);
}

/// @title ArcPairLib - linked helper for ArcV4LauncherPair, holding bytecode OUT of the launcher (EIP-170).
///  * `encodeSqrtPrice` is the venue's price encoder: the launcher's `snapper()` returns THIS library's address and
///    PadV4Venue CALLs it directly (a library's pure function is callable by CALL; it reads and writes no state).
///    Byte-for-byte the ArcV4LauncherAS encoder.
///  * `quoteAmount` converts a USD amount (6 dp) into raw quote units at the MirrorOracle price, refusing a stale /
///    frozen / unset / future-dated price. DELEGATECALLed from the launcher (view).
library ArcPairLib {
    uint256 internal constant TOTAL_SUPPLY = 1_000_000_000 ether;

    error BadMcap();
    error StaleOracle();

    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) external pure returns (uint160) {
        if (reserve0 == 0 || reserve1 == 0) revert BadMcap();
        uint256 sqrtX96;
        if (reserve0 <= (type(uint256).max >> 64) && reserve1 <= (reserve0 << 64)) {
            sqrtX96 = Math.sqrt(Math.mulDiv(reserve1, 1 << 192, reserve0));
        } else {
            sqrtX96 = (Math.sqrt(reserve1) * (1 << 96)) / Math.sqrt(reserve0);
        }
        if (sqrtX96 > type(uint160).max) revert BadMcap();
        if (reserve1 == TOTAL_SUPPLY && reserve0 != TOTAL_SUPPLY) {
            int24 t = TickMath.getTickAtSqrtRatio(uint160(sqrtX96));
            if (TickMath.getSqrtRatioAtTick(t) != sqrtX96) return TickMath.getSqrtRatioAtTick(t + 1);
        }
        return uint160(sqrtX96);
    }

    /// usd6 / 1e6 USD  /  (price / 1e8 USD per whole token)  *  10^dec raw per whole token.
    function quoteAmount(address oracle, uint32 maxAge, uint8 dec, address quote, uint256 usd6)
        external
        view
        returns (uint256 amount)
    {
        (uint256 price, uint256 updatedAt, bool fresh) = IPairLibOracle(oracle).priceOf(quote);
        if (!fresh || price == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) {
            revert StaleOracle();
        }
        amount = Math.mulDiv(usd6 * 100, 10 ** dec, price);
        if (amount == 0) revert BadMcap();
    }
}
