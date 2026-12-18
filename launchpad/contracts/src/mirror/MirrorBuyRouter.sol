// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IBuyVault {
    function deposits() external view returns (uint64);
    function quoteDeposit(address token, uint256 amount, address to) external view returns (uint256);
    function deposit(address token, uint256 amount, address to) external payable returns (bytes32);
}

/// @title MirrorBuyRouter (home chain, e.g. Robinhood Chain)
/// @notice The on-demand buy route (owner's call 2026-10-30: "USDC on Arc -> USDC on Robinhood -> TSLA on
///         Robinhood -> UniTSLA on Arc, one signature"). The buyer signs ONE deposit on Arc to a bridge
///         relayer (Relay) whose solver delivers USDG here within seconds and calls `buyAndLock` in the same
///         transaction: the USDG buys the real stock on the pinned aggregator, a little buys the CCIP fee in
///         ETH, and the stock is locked in the UniPad vault for the Arc courier, recording who it is for.
///         The courier fast-mints the Uni token on Arc and hands it to them. It holds nothing between calls
///         (leftover ETH from CCIP refunds aside), and every amount is measured, never trusted from calldata.
contract MirrorBuyRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdg;
    address public immutable aggregator; // KyberSwap MetaAggregationRouterV2, pinned
    IBuyVault public immutable vault;
    address public immutable courier; // MirrorCourier on Arc: the vault mints there, it delivers to the buyer
    address public owner;

    event Routed(uint64 indexed depositId, address indexed stock, address indexed arcTo, uint256 usdgIn, uint256 stockOut, address ref);
    event Swept(address token, address to, uint256 amount);

    error Slippage(uint256 got, uint256 min);
    error SwapFailed();
    error BadParams();
    error OnlyOwner();

    constructor(address usdg_, address aggregator_, address vault_, address courier_, address owner_) {
        if (usdg_ == address(0) || aggregator_ == address(0) || vault_ == address(0) || courier_ == address(0) || owner_ == address(0)) revert BadParams();
        usdg = IERC20(usdg_);
        aggregator = aggregator_;
        vault = IBuyVault(vault_);
        courier = courier_;
        owner = owner_;
    }

    /// @notice Pull `usdgIn` USDG from the caller, buy `stock` with all but `usdgForFee` of it (`swapStock`,
    ///         aggregator calldata with this contract as recipient), buy the CCIP fee in ETH with
    ///         `usdgForFee` (`swapEth`), and lock the stock for `arcTo`. Reverts (the bridge then refunds the
    ///         buyer on Arc) if fewer than `minStock` arrive.
    function buyAndLock(address stock, uint256 usdgIn, uint256 usdgForFee, bytes calldata swapStock, bytes calldata swapEth, uint256 minStock, address arcTo, address ref)
        external
        nonReentrant
        returns (uint64 depositId)
    {
        if (arcTo == address(0) || usdgForFee == 0 || usdgForFee >= usdgIn || minStock == 0) revert BadParams();
        if (ref == arcTo) ref = address(0); // never your own referrer
        usdg.safeTransferFrom(msg.sender, address(this), usdgIn);
        uint256 got = _swap(usdgIn - usdgForFee, swapStock, stock);
        if (got < minStock) revert Slippage(got, minStock);
        // every buy pays its own CCIP fee: the ETH it buys must cover it (never another buy's leftovers)
        uint256 fee = vault.quoteDeposit(stock, got, courier);
        uint256 eth0 = address(this).balance;
        usdg.forceApprove(aggregator, usdgForFee);
        (bool ok,) = aggregator.call(swapEth);
        if (!ok || address(this).balance < eth0 + fee) revert SwapFailed();
        usdg.forceApprove(aggregator, 0);
        IERC20(stock).forceApprove(address(vault), got);
        depositId = vault.deposits();
        vault.deposit{value: fee}(stock, got, courier);
        emit Routed(depositId, stock, arcTo, usdgIn, got, ref);
    }

    function _swap(uint256 amountIn, bytes calldata data, address out) internal returns (uint256 got) {
        uint256 b0 = IERC20(out).balanceOf(address(this));
        uint256 u0 = usdg.balanceOf(address(this));
        usdg.forceApprove(aggregator, amountIn);
        (bool ok,) = aggregator.call(data);
        if (!ok) revert SwapFailed();
        usdg.forceApprove(aggregator, 0);
        if (u0 - usdg.balanceOf(address(this)) > amountIn) revert SwapFailed(); // never more than this buy's USDG
        got = IERC20(out).balanceOf(address(this)) - b0;
    }

    /// @notice What calls leave behind (ETH from CCIP fee refunds, rounding dust): the owner sweeps it.
    function sweep(address token, address to) external {
        if (msg.sender != owner) revert OnlyOwner();
        uint256 a;
        if (token == address(0)) {
            a = address(this).balance;
            (bool ok,) = to.call{value: a}("");
            if (!ok) revert SwapFailed();
        } else {
            a = IERC20(token).balanceOf(address(this));
            IERC20(token).safeTransfer(to, a);
        }
        emit Swept(token, to, a);
    }

    function setOwner(address o) external {
        if (msg.sender != owner || o == address(0)) revert OnlyOwner();
        owner = o;
    }

    receive() external payable {}
}
