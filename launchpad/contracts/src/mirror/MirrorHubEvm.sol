// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Client} from "./ccip/Client.sol";
import {MirrorHubBase} from "./MirrorHubBase.sol";
import {RateLimit} from "./RateLimit.sol";

/// @title MirrorHubEvm
/// @notice Arc hub for mirrors whose reserve is a MirrorVaultEvm on an EVM chain with no direct CCIP
///         lane to Arc (Robinhood Chain), reached through a MirrorRelay (on Base). The relay is the
///         remote sender; it forwards byte for byte and is itself wired once to this hub and the vault.
///
///   RELEASE (Arc -> relay -> vault)  abi.encode(uint8 2, bytes32 token, address to, uint256 amount, uint64 nonce)
contract MirrorHubEvm is MirrorHubBase {
    using RateLimit for RateLimit.Bucket;

    /// @notice MirrorRelay on Base (the RELEASE receiver; the only accepted sender).
    address public relay;
    /// @notice Gas the relay gets on Base to forward a release (its ccipReceive sends the next hop).
    uint32 public relayGasLimit = 400_000;

    event RelayWired(address relay);

    constructor(address router_, uint64 relaySelector_, address owner_, address guardian_)
        MirrorHubBase(router_, relaySelector_, owner_, guardian_)
    {}

    function _releaseMessage(address token, uint256 amount, bytes32 dest, uint64 nonce)
        internal
        view
        override
        returns (Client.EVM2AnyMessage memory)
    {
        bytes32 under = MirrorTokenView(token).underlying();
        return Client.EVM2AnyMessage({
            receiver: abi.encode(relay),
            data: abi.encode(KIND_RELEASE, under, address(uint160(uint256(dest))), amount, nonce),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: relayGasLimit, allowOutOfOrderExecution: true}))
        });
    }

    function _checkRelease(address, uint256, bytes32 dest) internal pure override {
        if (uint256(dest) >> 160 != 0) revert BadMessage(); // an EVM address, left-padded
    }

    /// @notice Burn and release the real token on its home chain to `to`.
    function redeem(address token, uint256 amount, address to) external payable returns (bytes32) {
        return _redeem(token, amount, bytes32(uint256(uint160(to))));
    }

    function quoteRedeemTo(address token, uint256 amount, address to) external view returns (uint256) {
        return quoteRedeem(token, amount, bytes32(uint256(uint160(to))));
    }

    /// @notice Deploy and list the mirror of one token held by the vault on the home chain.
    function listStock(string calldata name_, string calldata symbol_, uint8 decimals_, address underlyingToken)
        external
        onlyOwner
        returns (address token)
    {
        token = _list(name_, symbol_, decimals_, bytes32(uint256(uint160(underlyingToken))));
    }

    /// @notice List many in one transaction, each with its mint limit (RateLimit; the first setting
    ///         applies at once) and minimum redeem: what an owner wallet with no call batching needs
    ///         to list a whole catalog in a few prompts. Mirror addresses follow the hub's CREATE
    ///         nonce in this order, so a planned listing is predictable before it is sent.
    struct Listing {
        string name;
        string symbol;
        uint8 decimals;
        address underlying;
        uint128 mintCap;
        uint96 mintRatePerSec;
        uint256 minRedeem;
    }

    function listStocks(Listing[] calldata ls) external onlyOwner returns (address[] memory tokens) {
        tokens = new address[](ls.length);
        for (uint256 i; i < ls.length; i++) {
            Listing calldata l = ls[i];
            address token = _list(l.name, l.symbol, l.decimals, bytes32(uint256(uint160(l.underlying))));
            bool applied = mintLimit[token].configure(l.mintCap, l.mintRatePerSec);
            emit MintLimitSet(token, l.mintCap, l.mintRatePerSec, applied);
            if (l.minRedeem > 10 ** l.decimals) revert BelowMinimum(l.minRedeem); // at most one whole token (audit F3)
            minRedeem[token] = l.minRedeem;
            tokens[i] = token;
        }
    }

    /// @notice One-shot: the relay is the only sender, for good.
    function wireRelay(address relay_) external onlyOwner {
        if (relay_ == address(0)) revert BadMessage();
        _wireSender(bytes32(uint256(uint160(relay_))));
        relay = relay_;
        emit RelayWired(relay_);
    }

    function setRelayGasLimit(uint32 g) external onlyOwner {
        relayGasLimit = g;
    }
}

interface MirrorTokenView {
    function underlying() external view returns (bytes32);
}
