// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Client} from "../ccip/Client.sol";
import {MirrorHubBaseV2} from "./MirrorHubBaseV2.sol";
import {MirrorTokenV2} from "./MirrorTokenV2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {RateLimit} from "../RateLimit.sol";

/// @notice The v1 hub (MirrorHubEvm v5), kept alive only as the redemption path for v1 locked here.
interface ILegacyHub {
    function listed(address token) external view returns (bool);
    function redeem(address token, uint256 amount, address to) external payable returns (bytes32);
    function quoteRedeemTo(address token, uint256 amount, address to) external view returns (uint256);
}

/// @title MirrorHubEvmV2 (hub v6)
/// @notice Arc hub for Uni stocks whose reserve is a MirrorVaultEvm on Robinhood Chain, reached through a MirrorRelay
///         on Base (the relay is the only accepted sender, wired once). It mints MirrorTokenV2: no transfer hook, no
///         freeze, no privileged burn. It also converts v1 Uni stocks 1:1 (v1 locked here, v2 minted; `unconvert`
///         is the way back and `redeemLegacy` redeems converted supply through the v1 hub in one call).
///
///   RELEASE (Arc -> relay -> vault)  abi.encode(uint8 2, bytes32 token, address to, uint256 amount, uint64 nonce)
contract MirrorHubEvmV2 is MirrorHubBaseV2 {
    using SafeERC20 for IERC20;
    using RateLimit for RateLimit.Bucket;

    /// @notice MirrorRelay on Base (the RELEASE receiver; the only accepted sender).
    address public relay;
    /// @notice Gas the relay gets on Base to forward a release (its ccipReceive sends the next hop).
    uint32 public relayGasLimit = 400_000;

    event RelayWired(address relay);

    /// @notice The v1 hub; zero for a hub with no v1 predecessor.
    ILegacyHub public immutable legacyHub;
    /// @notice v2 mirror => its v1 mirror (set once per stock).
    mapping(address => address) public legacyOf;

    event LegacySet(address indexed v2, address indexed v1);
    event Converted(address indexed v2, address indexed account, uint256 amount);
    event Unconverted(address indexed v2, address indexed account, uint256 amount);
    event LegacyRedeemed(address indexed v2, address indexed account, address to, uint256 amount, bytes32 messageId);

    error NoLegacy();
    error LegacyMismatch();

    constructor(address router_, uint64 relaySelector_, address owner_, address guardian_, address legacyHub_, address tokenDeployer_)
        MirrorHubBaseV2(router_, relaySelector_, owner_, guardian_, tokenDeployer_)
    {
        legacyHub = ILegacyHub(legacyHub_);
    }

    // ------------------------------------------------------------------ v1 -> v2 (1:1)

    /// @notice Pair a v2 mirror with its v1 predecessor (owner, once per stock): same underlying, listed on the v1 hub.
    function setLegacy(address v2, address v1) external onlyOwner {
        _setLegacy(v2, v1);
    }

    /// @notice `setLegacy` for many stocks in one transaction (same checks per pair).
    function setLegacyBatch(address[] calldata v2s, address[] calldata v1s) external onlyOwner {
        if (v2s.length != v1s.length) revert LegacyMismatch();
        for (uint256 i; i < v2s.length; i++) _setLegacy(v2s[i], v1s[i]);
    }

    function _setLegacy(address v2, address v1) internal {
        if (!listed[v2] || legacyOf[v2] != address(0) || address(legacyHub) == address(0) || !legacyHub.listed(v1)) revert NoLegacy();
        if (MirrorTokenView(v1).underlying() != MirrorTokenV2(v2).underlying()) revert LegacyMismatch();
        if (MirrorTokenV2(v2).decimals() != MirrorTokenV2(v1).decimals()) revert LegacyMismatch();
        legacyOf[v2] = v1;
        emit LegacySet(v2, v1);
    }

    /// @notice Lock `amount` v1 here and receive exactly `amount` v2. Needs a v1 allowance to this hub.
    function convert(address v2, uint256 amount) external {
        _convert(v2, amount);
    }

    /// @notice `convert` with an EIP-2612 permit on the v1 token (v1 has permit), in one transaction.
    function convertWithPermit(address v2, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        address v1 = legacyOf[v2];
        if (v1 == address(0)) revert NoLegacy();
        try IERC20Permit(v1).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        _convert(v2, amount);
    }

    function _convert(address v2, uint256 amount) internal {
        address v1 = legacyOf[v2];
        if (v1 == address(0)) revert NoLegacy();
        if (stockPaused(v2)) revert StockPaused();
        if (amount == 0) revert ZeroAmount();
        uint256 b0 = IERC20(v1).balanceOf(address(this));
        IERC20(v1).safeTransferFrom(msg.sender, address(this), amount);
        if (IERC20(v1).balanceOf(address(this)) - b0 != amount) revert LegacyMismatch();
        legacyBacked[v2] += amount;
        MirrorTokenV2(v2).mint(msg.sender, amount);
        emit Converted(v2, msg.sender, amount);
    }

    /// @notice The way back, always open: burn your v2 (allowance) and take the same v1 out.
    function unconvert(address v2, uint256 amount) external {
        address v1 = legacyOf[v2];
        if (v1 == address(0)) revert NoLegacy();
        if (amount == 0 || amount > legacyBacked[v2]) revert AmountTooLarge();
        legacyBacked[v2] -= amount;
        MirrorTokenV2(v2).burnFrom(msg.sender, amount);
        IERC20(v1).safeTransfer(msg.sender, amount);
        emit Unconverted(v2, msg.sender, amount);
    }

    /// @notice Redeem converted supply to the real stock in one call: burn v2 (allowance), redeem the locked v1
    ///         through the v1 hub to `to` on the home chain. Send its CCIP fee (`quoteRedeemLegacy`) as msg.value.
    function redeemLegacy(address v2, uint256 amount, address to) external payable returns (bytes32 id) {
        address v1 = legacyOf[v2];
        if (v1 == address(0)) revert NoLegacy();
        if (amount == 0 || amount > legacyBacked[v2]) revert AmountTooLarge();
        legacyBacked[v2] -= amount;
        MirrorTokenV2(v2).burnFrom(msg.sender, amount);
        uint256 fee = legacyHub.quoteRedeemTo(v1, amount, to);
        if (msg.value < fee) revert InsufficientFee(fee);
        id = legacyHub.redeem{value: fee}(v1, amount, to);
        emit LegacyRedeemed(v2, msg.sender, to, amount, id);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            if (!ok) revert RefundFailed();
        }
    }

    function quoteRedeemLegacy(address v2, uint256 amount, address to) external view returns (uint256) {
        return legacyHub.quoteRedeemTo(legacyOf[v2], amount, to);
    }

    /// @notice `redeem` with an EIP-2612 permit for the burn allowance, in one transaction (a front-run permit
    ///         is tolerated: the allowance is then already there).
    function redeemWithPermit(address token, uint256 amount, address to, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        payable
        returns (bytes32)
    {
        try IERC20Permit(token).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        return _redeem(token, amount, bytes32(uint256(uint160(to))));
    }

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
