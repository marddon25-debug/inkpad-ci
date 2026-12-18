// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IQuorum} from "./MirrorQuorum.sol";
import {RateLimit} from "./RateLimit.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

interface ISellVault {
    function fastSigner() external view returns (address);
    function fastRelease(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes calldata sig) external;
    function landedOf(uint64 nonce) external view returns (address token, address to, uint128 amount);
}

interface IRelayDepository {
    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external;
}

/// @title MirrorSellRouter (home chain, e.g. Robinhood Chain)
/// @notice The instant sell route (owner's call 2026-10-30: "selling instant too"). The seller signs ONE Arc
///         transaction: the hub burns their Uni token and sends its RELEASE (dest = this contract) by CCIP. The
///         fast signer sees the burn final on Arc and signs (a) the vault's fast release of that burn to here and
///         (b) where its USDC goes: `sellFast` releases the real stock, sells it on the pinned aggregator for at
///         least the signed minimum, and deposits exactly that minimum into Relay's depository for the signed
///         request, whose solver pays the seller USDC on Arc within seconds. Past the vault's fast cap the
///         RELEASE lands here ~40 min later and `sellLanded` does the same with that stock. Each burn sells once.
///         What a sale fetches above its minimum stays here as USDG (UniPad's; the owner sweeps it). Stock is
///         never sweepable: stock a sale can't run for is flagged in public and rescuable only after RESCUE_DELAY.
contract MirrorSellRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RateLimit for RateLimit.Bucket;

    IERC20 public immutable usdg;
    address public immutable aggregator; // KyberSwap MetaAggregationRouterV2, pinned
    ISellVault public immutable vault;
    IRelayDepository public immutable depository; // Relay's depository on this chain, pinned
    /// @notice Its own signer quorum, fixed (audit H-3): switching fast releases off never strands a landed sale, and only
    ///         the 2-of-2 quorum (never the owner alone) can pay a stuck sale or a refund anywhere.
    IQuorum public immutable quorum;
    address public owner;
    mapping(uint64 => bool) public sold; // the hub's release nonce => sold
    mapping(bytes32 => bool) public paidRef; // a payout (refund / surplus) is paid once
    mapping(bytes32 => bool) public usedRelayId; // a Relay request pays one sale, never two (audit F4)
    address public immutable guardian; // can only veto a queued payout-limit raise (audit F3)
    /// @notice USDG paid out per window (audit 2026-10-30: a payout id can't be proven on chain, so even a hijacked
    ///         signer moves at most this before the guardian watchdog revokes it). Raising waits 2 days in public.
    RateLimit.Bucket public payoutLimit;
    uint256 public constant RESCUE_DELAY = 7 days;
    mapping(uint64 => uint256) public rescueAt;

    event Sold(uint64 indexed nonce, address indexed token, address indexed payee, uint256 amount, uint256 usdgOut, uint256 minUsdg, bytes32 relayId, bool fast);
    event PayoutLimitSet(uint128 capacity, uint96 ratePerSec, bool applied);
    event Swept(address token, address to, uint256 amount);
    event RescueFlagged(uint64 indexed nonce, uint256 at);
    event Rescued(uint64 indexed nonce, address token, address to, uint256 amount);

    error BadVoucher();
    error AlreadySold();
    error NotLanded();
    error Slippage(uint256 got, uint256 min);
    error SwapFailed();
    error OnlyOwner();
    error NotYet(uint256 at);

    constructor(address usdg_, address aggregator_, address vault_, address depository_, address quorum_, address owner_, address guardian_, uint128 payoutCap) {
        guardian = guardian_;
        if (usdg_ == address(0) || aggregator_ == address(0) || vault_ == address(0) || depository_ == address(0) || quorum_ == address(0) || owner_ == address(0)) revert OnlyOwner();
        quorum = IQuorum(quorum_);
        payoutLimit.configure(payoutCap, uint96(payoutCap / 3600)); // refills in an hour
        emit PayoutLimitSet(payoutCap, uint96(payoutCap / 3600), true);
        usdg = IERC20(usdg_);
        aggregator = aggregator_;
        vault = ISellVault(vault_);
        depository = IRelayDepository(depository_);
        owner = owner_;
    }

    /// @notice What the fast signer signs (EIP-191) for a sale: burn `nonce` of `amount` `token` pays `payee`
    ///         (on Arc, via Relay request `relayId`) at least `minUsdg`.
    ///         `swapHash` is keccak256 of the aggregator calldata: nobody can run the sale through another route.
    function digest(address token, uint256 amount, uint64 nonce, address payee, uint256 minUsdg, bytes32 relayId, bytes32 swapHash, uint64 deadline) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad fast sell v1", block.chainid, address(this), token, amount, nonce, payee, minUsdg, relayId, swapHash, deadline)));
    }

    /// @notice Release burn `nonce`'s stock now (vault voucher `releaseSig`) and sell it to the seller.
    function sellFast(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes calldata releaseSig, bytes calldata swap, uint256 minUsdg, bytes32 relayId, address payee, bytes calldata sig)
        external
        nonReentrant
    {
        _check(token, amount, nonce, payee, minUsdg, relayId, keccak256(swap), deadline, sig);
        uint256 b0 = IERC20(token).balanceOf(address(this));
        vault.fastRelease(token, amount, nonce, deadline, releaseSig);
        if (IERC20(token).balanceOf(address(this)) - b0 < amount) revert SwapFailed();
        _sell(token, amount, nonce, payee, minUsdg, relayId, swap, true);
    }

    /// @notice Sell burn `nonce`'s stock that CCIP released here (no fast release for it).
    function sellLanded(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes calldata swap, uint256 minUsdg, bytes32 relayId, address payee, bytes calldata sig)
        external
        nonReentrant
    {
        _check(token, amount, nonce, payee, minUsdg, relayId, keccak256(swap), deadline, sig);
        _landedHere(nonce, token, amount);
        _sell(token, amount, nonce, payee, minUsdg, relayId, swap, false);
    }

    /// @dev Burn `nonce`'s RELEASE paid exactly this `amount` of `token` to this router.
    function _landedHere(uint64 nonce, address token, uint256 amount) internal view {
        (address t, address to, uint128 a) = vault.landedOf(nonce);
        if (to != address(this) || t != token || a != amount) revert NotLanded();
    }

    function _check(address token, uint256 amount, uint64 nonce, address payee, uint256 minUsdg, bytes32 relayId, bytes32 swapHash, uint64 deadline, bytes calldata sig) internal {
        if (sold[nonce]) revert AlreadySold();
        if (block.timestamp > deadline || payee == address(0) || minUsdg == 0) revert BadVoucher();
        if (usedRelayId[relayId] || !quorum.check(digest(token, amount, nonce, payee, minUsdg, relayId, swapHash, deadline), sig)) revert BadVoucher();
        usedRelayId[relayId] = true;
        sold[nonce] = true;
    }

    function _sell(address token, uint256 amount, uint64 nonce, address payee, uint256 minUsdg, bytes32 relayId, bytes calldata swap, bool fast) internal {
        uint256 u0 = usdg.balanceOf(address(this));
        uint256 t0 = IERC20(token).balanceOf(address(this));
        IERC20(token).forceApprove(aggregator, amount);
        (bool ok,) = aggregator.call(swap);
        if (!ok) revert SwapFailed();
        IERC20(token).forceApprove(aggregator, 0);
        if (t0 - IERC20(token).balanceOf(address(this)) > amount) revert SwapFailed(); // never another sale's stock
        uint256 got = usdg.balanceOf(address(this)) - u0;
        if (got < minUsdg) revert Slippage(got, minUsdg);
        payoutLimit.consume(minUsdg);
        usdg.forceApprove(address(depository), minUsdg);
        depository.depositErc20(address(this), address(usdg), minUsdg, relayId);
        usdg.forceApprove(address(depository), 0);
        emit Sold(nonce, token, payee, amount, got, minUsdg, relayId, fast);
    }

    /// @notice USDG here (sale surpluses, and Relay refunds owed to their sellers) moves only where the 2-of-2 quorum
    ///         signs: a refund to its seller, a surplus to UniPad. Never the owner alone (audit L-4).
    function payoutDigest(address to, uint256 amount, bytes32 ref, uint64 deadline) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad sell payout v1", block.chainid, address(this), to, amount, ref, deadline)));
    }

    function payout(address to, uint256 amount, bytes32 ref, uint64 deadline, bytes calldata sig) external nonReentrant {
        if (block.timestamp > deadline || paidRef[ref] || !quorum.check(payoutDigest(to, amount, ref, deadline), sig)) revert BadVoucher();
        paidRef[ref] = true;
        payoutLimit.consume(amount); // the same hourly bound as sales (audit F2)
        usdg.safeTransfer(to, amount);
        emit Swept(address(usdg), to, amount);
    }

    /// @notice A CCIP-released burn whose sale can't run (signer gone): flag it in public; selling it meanwhile cancels.
    function flagRescue(uint64 nonce) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (sold[nonce]) revert AlreadySold();
        (, address to,) = vault.landedOf(nonce);
        if (to != address(this)) revert NotLanded();
        rescueAt[nonce] = block.timestamp + RESCUE_DELAY;
        emit RescueFlagged(nonce, rescueAt[nonce]);
    }

    function rescueDigest(uint64 nonce, address to) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad sell rescue v1", block.chainid, address(this), nonce, to)));
    }

    function rescue(uint64 nonce, address token, uint256 amount, address to, bytes calldata sig) external nonReentrant {
        if (msg.sender != owner) revert OnlyOwner();
        if (!quorum.check(rescueDigest(nonce, to), sig)) revert BadVoucher();
        _landedHere(nonce, token, amount); // only that burn's own stock
        uint256 at = rescueAt[nonce];
        if (at == 0 || block.timestamp < at) revert NotYet(at);
        if (sold[nonce]) revert AlreadySold();
        sold[nonce] = true;
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(nonce, token, to, amount);
    }

    /// @notice Owner: lowering applies at once, raising waits 2 days in public (RateLimit).
    function setPayoutLimit(uint128 capacity, uint96 ratePerSec) external {
        if (msg.sender != owner) revert OnlyOwner();
        emit PayoutLimitSet(capacity, ratePerSec, payoutLimit.configure(capacity, ratePerSec));
    }

    /// @notice The guardian's veto: tighten to the current limit, which also drops any queued raise.
    function cancelPayoutLimitRaise() external {
        if (msg.sender != guardian) revert OnlyOwner();
        (uint128 c, uint96 r) = (payoutLimit.capacity, payoutLimit.rate);
        payoutLimit.tighten(c, r); // same values: drops the queued raise, changes nothing else
        emit PayoutLimitSet(c, r, true);
    }

    function applyPayoutLimit() external {
        (uint128 c, uint96 r) = payoutLimit.applyPending();
        emit PayoutLimitSet(c, r, true);
    }

    function setOwner(address o) external {
        if (msg.sender != owner || o == address(0)) revert OnlyOwner();
        owner = o;
    }
}
