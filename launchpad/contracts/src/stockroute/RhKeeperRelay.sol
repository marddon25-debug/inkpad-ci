// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {RhStockRoute} from "./RhStockRoute.sol";
import {BuyOrder, SellOrder} from "./lib/Types.sol";

interface IHypMailboxProcess {
    function process(bytes calldata metadata, bytes calldata message) external payable;
    function delivered(bytes32 id) external view returns (bool);
}

/// @title RhKeeperRelay: the keeper's own helper on Robinhood Chain (route B v1.1)
/// @notice Registered as a keeper in RhStockRoute. Saves a Robinhood block plus an RPC round trip per sell by doing the
///         S- release (`Mailbox.process` of the Starknet message) and the sale (`openAndSell`) in ONE transaction, and
///         lets the keeper fill a burst of buys in one transaction.
///         It never holds user funds: user value only moves inside RhStockRoute's boxes, under the order's floors. The
///         relay only collects what a keeper collects (keeper fees in USDG, unspent ETH refunds). Operators (hot keys)
///         can only call the fill functions; only the owner (cold key) withdraws.
contract RhKeeperRelay {
    using SafeERC20 for IERC20;

    RhStockRoute public immutable ROUTE;
    IHypMailboxProcess public immutable MAILBOX;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public operator;

    event OperatorSet(address indexed operator, bool on);
    event SellFailed(bytes32 indexed orderHash, bytes reason);
    event BuyFailed(bytes32 indexed orderHash, bytes reason);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error Unauthorized();
    error BadConfig();
    error SendFailed();

    struct Buy {
        BuyOrder o;
        uint8 venueId;
        uint256 amountIn;
        bytes route;
        uint256 value; // Hyperlane fee for this buy's transferRemote (unspent ETH comes back to the relay)
    }

    constructor(RhStockRoute route_, address owner_) {
        if (address(route_).code.length == 0 || owner_ == address(0)) revert BadConfig();
        ROUTE = route_;
        MAILBOX = IHypMailboxProcess(route_.MAILBOX());
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOperator() {
        if (!operator[msg.sender]) revert Unauthorized();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    receive() external payable {}

    // ───────────────────────────── fills ─────────────────────────────

    /// @notice Deliver the S- burn's Hyperlane message (skipped if someone already did) and sell in the same transaction.
    ///         The delivery stands even if the sale fails (slippage, a paused venue): the stock then waits in the sell
    ///         box for a retry or for returnSell after the deadline, exactly as with two transactions.
    /// @param value ETH for the optional surplus S-USDG return (see RhSellBox.sell); 0 skips it.
    function processAndSell(
        bytes calldata metadata,
        bytes calldata message,
        SellOrder calldata o,
        uint8 venueId,
        bytes calldata route,
        uint256 value
    ) external payable onlyOperator returns (bool sold, address box) {
        _expect(o);
        _process(metadata, message);
        try ROUTE.openAndSell{value: value}(o, venueId, route) returns (address b, bytes32) {
            return (true, b);
        } catch (bytes memory why) {
            emit SellFailed(ROUTE.sellHash(o), why);
        }
    }

    /// @notice The same, all or nothing: if the sale fails the delivery is undone with it, so the router's sale reserve
    ///         (SStockGuardIsm) is only ever used by a sale that happened. The keeper's default; `processAndSell` is for
    ///         a release that should land even if the sale has to wait.
    function sellOrRevert(
        bytes calldata metadata,
        bytes calldata message,
        SellOrder calldata o,
        uint8 venueId,
        bytes calldata route,
        uint256 value
    ) external payable onlyOperator returns (address box) {
        _expect(o);
        _process(metadata, message);
        (box,) = ROUTE.openAndSell{value: value}(o, venueId, route);
    }

    /// @notice Only the delivery (for a batch of releases, or a sale the keeper wants to price after the release).
    function process(bytes calldata metadata, bytes calldata message) external onlyOperator {
        _process(metadata, message);
    }

    /// @notice Several buys in one transaction; one failing buy does not stop the others.
    function buyMany(Buy[] calldata buys) external payable onlyOperator returns (uint256 ok) {
        for (uint256 i; i < buys.length; ++i) {
            Buy calldata b = buys[i];
            try ROUTE.openAndBuy{value: b.value}(b.o, b.venueId, b.amountIn, b.route) {
                ++ok;
            } catch (bytes memory why) {
                emit BuyFailed(ROUTE.buyHash(b.o), why);
            }
        }
    }

    // ───────────────────────────── owner ─────────────────────────────

    function setOperator(address op, bool on) external onlyOwner {
        if (op == address(0)) revert BadConfig();
        operator[op] = on;
        emit OperatorSet(op, on);
    }

    /// @notice Keeper earnings out (token = address(0) for ETH).
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert BadConfig();
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert SendFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert Unauthorized();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @dev Announce the order's release to the sale reserve; an order that can no longer fill just uses public room.
    function _expect(SellOrder calldata o) internal {
        try ROUTE.expectRelease(o) {} catch {}
    }

    function _process(bytes calldata metadata, bytes calldata message) internal {
        if (message.length != 0 && !MAILBOX.delivered(keccak256(message))) MAILBOX.process(metadata, message);
    }
}
