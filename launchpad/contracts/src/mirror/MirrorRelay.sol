// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Client} from "./ccip/Client.sol";
import {IRouterClient} from "./ccip/IRouterClient.sol";
import {IAny2EVMMessageReceiver} from "./ccip/IAny2EVMMessageReceiver.sol";

/// @title MirrorRelay
/// @notice The middle hop for UniPad mirrors of a chain with no direct CCIP lane to Arc
///         (Robinhood Chain <-> Base <-> Arc). It holds no tokens and decides nothing: a message from
///         the vault is forwarded to the hub byte for byte, and one from the hub to the vault. It
///         pays the forward's CCIP fee from a native float the operator keeps topped up; if the float
///         is short, the inbound message fails and CCIP keeps it re-executable until it isn't.
///
///         Both ends are wired once and never change, so the relay can't be pointed anywhere else.
///         The owner can only set the forward gas and withdraw the float (the operator funds it; it
///         holds nothing of users').
contract MirrorRelay is IAny2EVMMessageReceiver, IERC165 {
    IRouterClient public immutable router;
    /// @notice The vault's chain (Robinhood) and the hub's chain (Arc).
    uint64 public immutable vaultSelector;
    uint64 public immutable hubSelector;

    address public owner;
    address public pendingOwner;
    address public vault;
    address public hub;
    /// @notice Gas for executing a forwarded message at its destination.
    uint32 public hubGasLimit = 250_000;
    uint32 public vaultGasLimit = 250_000;

    event Forwarded(bytes32 indexed inbound, bytes32 indexed outbound, uint64 toSelector, uint256 fee);
    event Wired(address vault, address hub);
    event OwnershipTransferred(address indexed from, address indexed to);

    error OnlyRouter();
    error OnlyOwner();
    error BadSource();
    error AlreadyWired();
    error ZeroAddress();
    error FloatTooLow(uint256 needed, uint256 have);
    error WithdrawFailed();

    constructor(address router_, uint64 vaultSelector_, uint64 hubSelector_, address owner_) {
        router = IRouterClient(router_);
        vaultSelector = vaultSelector_;
        hubSelector = hubSelector_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    receive() external payable {}

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IAny2EVMMessageReceiver).interfaceId || id == type(IERC165).interfaceId;
    }

    function _forward(uint64 dest, address to, uint32 gas, bytes memory data) internal view returns (Client.EVM2AnyMessage memory) {
        return Client.EVM2AnyMessage({
            receiver: abi.encode(to),
            data: data,
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: gas, allowOutOfOrderExecution: true}))
        });
    }

    /// @notice What forwarding a message of this size costs the float right now, each way.
    function quoteForward(bytes calldata data) external view returns (uint256 toHub, uint256 toVault) {
        toHub = router.getFee(hubSelector, _forward(hubSelector, hub, hubGasLimit, data));
        toVault = router.getFee(vaultSelector, _forward(vaultSelector, vault, vaultGasLimit, data));
    }

    function ccipReceive(Client.Any2EVMMessage calldata m) external override {
        if (msg.sender != address(router)) revert OnlyRouter();
        if (vault == address(0) || m.sender.length != 32) revert BadSource();
        address from = abi.decode(m.sender, (address));
        uint64 dest;
        address to;
        uint32 gas;
        if (m.sourceChainSelector == vaultSelector && from == vault) {
            (dest, to, gas) = (hubSelector, hub, hubGasLimit);
        } else if (m.sourceChainSelector == hubSelector && from == hub) {
            (dest, to, gas) = (vaultSelector, vault, vaultGasLimit);
        } else {
            revert BadSource();
        }
        Client.EVM2AnyMessage memory out = _forward(dest, to, gas, m.data);
        uint256 fee = router.getFee(dest, out);
        if (address(this).balance < fee) revert FloatTooLow(fee, address(this).balance);
        bytes32 id = router.ccipSend{value: fee}(dest, out);
        emit Forwarded(m.messageId, id, dest, fee);
    }

    /// @notice One-shot: both ends fixed for good.
    function wire(address vault_, address hub_) external onlyOwner {
        if (vault != address(0)) revert AlreadyWired();
        if (vault_ == address(0) || hub_ == address(0)) revert ZeroAddress();
        vault = vault_;
        hub = hub_;
        emit Wired(vault_, hub_);
    }

    function setGasLimits(uint32 toHub, uint32 toVault) external onlyOwner {
        hubGasLimit = toHub;
        vaultGasLimit = toVault;
    }

    function withdrawFloat(address payable to, uint256 amount) external onlyOwner {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert WithdrawFailed();
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }
}
