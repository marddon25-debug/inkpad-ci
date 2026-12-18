// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IWNative { function deposit() external payable; function approve(address, uint256) external returns (bool); }
interface IBuyVenue { function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256); }

/// NEVER DEPLOYED. Its runtime code is placed at a scratch address by an eth_call state override (with a native balance)
/// so the web app can quote a one-transaction bundle on a v4 venue (Elysium has no v4 quoter): it wraps the total and
/// buys each leg IN ORDER, exactly as LaunchBundler.bundleBuyV3LPMin does, and returns what every leg bought.
contract VenueBuyProbe {
    function probe(address venue, address wnative, address token, uint256[] calldata amounts) external payable returns (uint256[] memory outs) {
        uint256 total;
        for (uint256 i; i < amounts.length; i++) total += amounts[i];
        IWNative(wnative).deposit{value: total}();
        IWNative(wnative).approve(venue, total);
        outs = new uint256[](amounts.length);
        for (uint256 i; i < amounts.length; i++) outs[i] = IBuyVenue(venue).buy(token, amounts[i], 0, address(this), block.timestamp + 600);
    }
}
