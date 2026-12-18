// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Min { function balanceOf(address) external view returns (uint256); function approve(address, uint256) external returns (bool); }

/// NEVER DEPLOYED. Its runtime code is placed at a scratch address by an eth_call state override (with a native balance) so
/// the web app can ask, before a buy: can this token be SOLD back to HYPE right now? It buys through `router` with
/// `buyData` (the app's own swap call, recipient = this probe), then sells everything it got with `sellData`, whose amount
/// word at `amountOffset` is overwritten with what the buy delivered. Reverts "buy" / "sell" naming the leg that failed.
contract RoundTripProbe {
    receive() external payable {}

    function run(address router, bytes calldata buyData, address token, bytes calldata sellData, uint256 amountOffset)
        external
        payable
        returns (uint256 bought, uint256 back)
    {
        uint256 b0 = IERC20Min(token).balanceOf(address(this));
        (bool ok,) = router.call{value: msg.value}(buyData);
        require(ok, "buy");
        bought = IERC20Min(token).balanceOf(address(this)) - b0;
        require(bought > 0, "buy");
        IERC20Min(token).approve(router, type(uint256).max);
        bytes memory s = sellData;
        assembly { mstore(add(add(s, 32), amountOffset), bought) }
        uint256 h0 = address(this).balance;
        (ok,) = router.call(s);
        require(ok, "sell");
        back = address(this).balance - h0;
        require(back > 0, "sell");
    }
}
