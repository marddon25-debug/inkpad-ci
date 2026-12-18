// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// CI only, on a fork: launches one curve token on the pad and makes many small curve buys per transaction, so the
// site's trade list can be tested on a token with thousands of trades. Never deployed to a real chain.
interface IPadSpam {
    struct LaunchParams {
        string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode;
        uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps;
        uint16 marketingBps; address marketing;
    }
    function launch(LaunchParams calldata p) external returns (address);
    function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) external returns (uint256);
}
interface IWethSpam { function deposit() external payable; function approve(address, uint256) external returns (bool); }

contract TradeSpam {
    address public token;
    uint256 public made;
    function start(address pad, address weth, string calldata sym) external payable {
        IWethSpam(weth).deposit{value: msg.value}();
        IWethSpam(weth).approve(pad, type(uint256).max);
        token = IPadSpam(pad).launch(IPadSpam.LaunchParams(sym, sym, "", 1, 0, 0, 0, 0, 0, address(0), 0, 0, 0, address(0)));
    }
    function spam(address pad, uint256 n, uint256 each) external {
        for (uint256 i; i < n; i++) IPadSpam(pad).buy(token, each + made + i, 0, block.timestamp);
        made += n;
    }
}
