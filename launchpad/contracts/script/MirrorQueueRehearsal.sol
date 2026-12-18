// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorQueueRouter} from "../src/mirror/MirrorQueueRouter.sol";

interface IV5Router {
    function buyAndLock(address stock, uint256 usdgIn, uint256 usdgForFee, bytes calldata swapStock, bytes calldata swapEth, uint256 minStock, address arcTo, address ref) external returns (uint64);
}

interface IVaultView {
    function deposits() external view returns (uint64);
}

/// Rehearsal harness for script/mirror-queue-rehearsal.mjs: placed by eth_call state override on the LIVE Robinhood
/// Chain node (its stock tokens are Stylus programs forge's EVM can't run), it plays Relay's solver AND the executor
/// (the router under test is built with this address as its executor) and measures each step's gas.
contract MirrorQueueRehearsal {
    struct Out {
        uint256[] enqueueGas;
        uint256 execOneGas;
        uint256 execRestGas;
        uint256 v5Gas;
        uint64 deposits;
        uint256 locked;
        uint256 usdgLeftInRouter;
        uint256 costRepaid;
    }

    receive() external payable {}

    function run(
        MirrorQueueRouter q,
        address stock,
        uint256[] calldata amts,
        bytes[] calldata swaps,
        uint96 cost,
        address v5,
        bytes calldata v5s,
        bytes calldata v5e,
        uint256 v5Fee
    ) external payable returns (Out memory o) {
        IERC20 usdg = q.usdg();
        IVaultView vault = IVaultView(address(q.vault()));
        usdg.approve(address(q), type(uint256).max);
        uint64 d0 = vault.deposits();
        uint256 v0 = IERC20(stock).balanceOf(address(vault));
        uint256 u0 = usdg.balanceOf(address(this));
        o.enqueueGas = new uint256[](amts.length);
        MirrorQueueRouter.Leg[] memory legs = new MirrorQueueRouter.Leg[](amts.length);
        for (uint256 i; i < amts.length; i++) {
            address buyer = address(uint160(0xB0000 + i));
            uint256 g = gasleft();
            uint64 id = q.enqueue(stock, amts[i], 1, 0.3e6, buyer, buyer, address(0), 600, bytes32(i));
            o.enqueueGas[i] = g - gasleft();
            legs[i] = MirrorQueueRouter.Leg(
                MirrorQueueRouter.Buy(id, uint64(block.timestamp + 600), stock, buyer, buyer, address(0), uint96(amts[i]), 1, 0.3e6, bytes32(i)), cost, swaps[i]
            );
        }
        MirrorQueueRouter.Leg[] memory one = new MirrorQueueRouter.Leg[](1);
        one[0] = legs[0];
        uint256 g0 = gasleft();
        q.execute{value: address(this).balance / 4}(one);
        o.execOneGas = g0 - gasleft();
        MirrorQueueRouter.Leg[] memory rest = new MirrorQueueRouter.Leg[](amts.length - 1);
        for (uint256 i = 1; i < amts.length; i++) rest[i - 1] = legs[i];
        g0 = gasleft();
        q.execute{value: address(this).balance / 4}(rest);
        o.execRestGas = g0 - gasleft();
        o.deposits = vault.deposits() - d0;
        o.locked = IERC20(stock).balanceOf(address(vault)) - v0;
        o.usdgLeftInRouter = usdg.balanceOf(address(q));
        uint256 spent;
        for (uint256 i; i < amts.length; i++) spent += amts[i];
        o.costRepaid = usdg.balanceOf(address(this)) + spent - u0;
        if (v5 != address(0)) {
            uint256 amt = amts[0];
            usdg.approve(v5, amt);
            g0 = gasleft();
            IV5Router(v5).buyAndLock(stock, amt, v5Fee, v5s, v5e, 1, address(0xB5), address(0));
            o.v5Gas = g0 - gasleft();
        }
    }
}
