// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

/// Testnet stand-ins around the REAL src/arc/ArcDynFeeHook.sol, so the oracle-hook testnet rehearsal's home pool on
/// Arc Testnet charges fees with the production fee hook's own code (UniPad's Arc venue/launcher aren't on Arc
/// Testnet). Used only by script/oracle-hook-testnet.mjs.

/// A 6-dp quote (USDC-like) or an 18-dp token, all minted to the deployer.
contract TestnetToken is ERC20 {
    uint8 internal immutable dec;

    constructor(string memory sym, uint8 d, uint256 supply) ERC20(sym, sym) {
        dec = d;
        _mint(msg.sender, supply);
    }

    function decimals() public view override returns (uint8) {
        return dec;
    }
}

/// The launch token: what ArcDynFeeHook reads from it (the creator treasury, the platform's share of the creator cut).
contract TestnetLaunchToken is TestnetToken {
    address public immutable treasury;
    uint16 public constant platformShareBps = 0;

    constructor(address treasury_) TestnetToken("UNIT", 18, 1e30) {
        treasury = treasury_;
    }
}

interface IDynFeeHookAdmin {
    function register(PoolKey calldata key, address token) external;
    function registerFees(address token, uint16 platformBuyBps, uint16 platformSellBps, uint16 creatorBuyBps, uint16 creatorSellBps) external;
}

/// The venue (and its pad): registers the pool and its fees on the fee hook, then creates the pool, as UniPad's venue does.
contract TestnetVenue {
    address public immutable owner = msg.sender;

    function pad() external view returns (address) {
        return address(this);
    }

    function open(IPoolManager pm, IDynFeeHookAdmin hook, PoolKey calldata key, address token, uint160 sqrtPriceX96, uint16[4] calldata bps) external {
        require(msg.sender == owner, "owner");
        hook.register(key, token);
        hook.registerFees(token, bps[0], bps[1], bps[2], bps[3]);
        pm.initialize(key, sqrtPriceX96);
    }
}
