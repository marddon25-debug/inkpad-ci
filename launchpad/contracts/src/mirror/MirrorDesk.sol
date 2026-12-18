// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {RateLimit} from "./RateLimit.sol";

interface IMirrorPrice {
    function priceOf(address token) external view returns (uint256 price, uint256 updatedAt, bool fresh);
}

interface IDecimals {
    function decimals() external view returns (uint8);
}

interface IMirrorHubView {
    function listed(address token) external view returns (bool);
}

interface IMirrorTokenHub {
    function hub() external view returns (address);
}

/// @title MirrorDesk
/// @notice Instant USDC <-> stock-mirror swaps on Arc. The operator keeps an inventory of mirrors
///         and USDC here and signs a short-lived quote; the user's fill swaps both sides in ONE
///         transaction, so neither party ever holds the other's funds in flight. The operator
///         rebalances its inventory off-path through the vault (buy the real token where the
///         liquidity is, lock it, mint on Arc; or redeem and sell).
///
///         The app fee (bps of the USDC leg) goes to `feeRecipient` in the same transaction.
///         A user must self-attest once (the stock issuers' non-US-person rule) before trading a
///         mirror here, unless the operator has marked that mirror `open` (a stablecoin or a crypto
///         asset with no holder restriction). Every mirror starts restricted: forgetting to set the
///         flag can only ever ask for an attestation that wasn't needed, never skip one that was.
///
///         A leaked quote key can't drain it: every fill must price within `bandBps` of the on-chain
///         MirrorOracle (fresh, not frozen; no feed = no trade), and the USDC value traded per mirror
///         and across the desk spends rate limits (`tokenLimit`, `deskLimit`). The worst a stolen key
///         can do is trade at the edge of the band, up to the limits, until the owner rotates it.
contract MirrorDesk is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RateLimit for RateLimit.Bucket;

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address user,address token,bool buy,uint256 mirrorAmount,uint256 usdcAmount,uint16 feeBps,uint256 expiry,uint256 nonce)"
    );
    uint16 public constant MAX_FEE_BPS = 100;
    uint16 public constant MAX_BAND_BPS = 1000;

    struct Quote {
        address user;
        address token;
        bool buy; // true: user pays USDC and receives the mirror
        uint256 mirrorAmount;
        uint256 usdcAmount; // before the app fee
        uint16 feeBps; // the fee the user saw: a fill at any other live rate reverts
        uint256 expiry;
        uint256 nonce;
    }

    IERC20 public immutable usdc;
    /// @notice Hubs whose mirrors this desk trades (one per reserve chain: Solana, Robinhood via Base).
    mapping(address => bool) public hubs;

    address public owner;
    address public pendingOwner;
    address public quoteSigner;
    address public feeRecipient;
    uint16 public feeBps;
    bool public halted;

    mapping(address => bool) public attested;
    /// @notice Mirrors anyone may trade without attesting (no issuer holder restriction).
    mapping(address => bool) public open;
    mapping(bytes32 => bool) public filled;

    IMirrorPrice public oracle;
    /// @notice Most a fill's price may differ from the oracle's (bps of the oracle value).
    uint16 public bandBps = 300;
    /// @notice USDC traded (both sides) per mirror, and across the whole desk. Unset = no trading.
    mapping(address => RateLimit.Bucket) public tokenLimit;
    RateLimit.Bucket public deskLimit;

    event Attested(address indexed user);
    event Filled(address indexed user, address indexed token, bool buy, uint256 mirrorAmount, uint256 usdcAmount, uint256 fee, bytes32 quoteHash);
    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event ConfigSet(address quoteSigner, address feeRecipient, uint16 feeBps);
    event Halted(bool halted);
    event OpenSet(address indexed token, bool open);
    event HubSet(address indexed hub, bool enabled);
    event OwnershipTransferred(address indexed from, address indexed to);
    event OracleSet(address oracle, uint16 bandBps);
    event TokenLimitSet(address indexed token, uint128 capacity, uint96 ratePerSec, bool applied);
    event DeskLimitSet(uint128 capacity, uint96 ratePerSec, bool applied);

    error OnlyOwner();
    error NotAttested();
    error Expired();
    error WrongUser();
    error AlreadyFilled();
    error BadSignature();
    error NotListed();
    error DeskHalted();
    error FeeTooHigh();
    error ZeroAmount();
    error FeeChanged();
    error NoPrice();
    error OffPrice(uint256 usdcAmount, uint256 fairUsdc);
    error BadBand();

    constructor(
        address usdc_,
        address[] memory hubs_,
        address owner_,
        address quoteSigner_,
        address feeRecipient_,
        uint16 feeBps_,
        address oracle_
    ) EIP712("UniPad Mirror Desk", "1") {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        oracle = IMirrorPrice(oracle_);
        emit OracleSet(oracle_, bandBps);
        usdc = IERC20(usdc_);
        for (uint256 i; i < hubs_.length; i++) {
            hubs[hubs_[i]] = true;
            emit HubSet(hubs_[i], true);
        }
        owner = owner_;
        quoteSigner = quoteSigner_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit ConfigSet(quoteSigner_, feeRecipient_, feeBps_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    /// @notice Confirm you are not a US person (and not otherwise barred by the stock issuers).
    function attest() external {
        attested[msg.sender] = true;
        emit Attested(msg.sender);
    }

    function quoteHash(Quote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(QUOTE_TYPEHASH, q.user, q.token, q.buy, q.mirrorAmount, q.usdcAmount, q.feeBps, q.expiry, q.nonce))
        );
    }

    function feeOf(uint256 usdcAmount) public view returns (uint256) {
        return (usdcAmount * feeBps) / 10_000;
    }

    /// @notice Fill a signed quote. Buy: pulls usdcAmount + fee from the caller (approve first) and
    ///         sends the mirror. Sell: pulls the mirror and sends usdcAmount - fee.
    function fill(Quote calldata q, bytes calldata sig) external nonReentrant {
        if (halted) revert DeskHalted();
        if (!open[q.token] && !attested[msg.sender]) revert NotAttested();
        if (q.user != msg.sender) revert WrongUser();
        if (block.timestamp > q.expiry) revert Expired();
        if (q.mirrorAmount == 0 || q.usdcAmount == 0) revert ZeroAmount();
        if (q.feeBps != feeBps) revert FeeChanged();
        address hub = IMirrorTokenHub(q.token).hub();
        if (!hubs[hub] || !IMirrorHubView(hub).listed(q.token)) revert NotListed();
        bytes32 h = quoteHash(q);
        if (filled[h]) revert AlreadyFilled();
        if (ECDSA.recover(h, sig) != quoteSigner) revert BadSignature();
        filled[h] = true;
        _checkPrice(q.token, q.mirrorAmount, q.usdcAmount);
        tokenLimit[q.token].consume(q.usdcAmount);
        deskLimit.consume(q.usdcAmount);

        uint256 fee = feeOf(q.usdcAmount);
        if (q.buy) {
            usdc.safeTransferFrom(msg.sender, address(this), q.usdcAmount);
            if (fee > 0) usdc.safeTransferFrom(msg.sender, feeRecipient, fee);
            IERC20(q.token).safeTransfer(msg.sender, q.mirrorAmount);
        } else {
            IERC20(q.token).safeTransferFrom(msg.sender, address(this), q.mirrorAmount);
            usdc.safeTransfer(msg.sender, q.usdcAmount - fee);
            if (fee > 0) usdc.safeTransfer(feeRecipient, fee);
        }
        emit Filled(msg.sender, q.token, q.buy, q.mirrorAmount, q.usdcAmount, fee, h);
    }

    /// @notice The USDC (6 dp) the oracle says `mirrorAmount` is worth, and whether it's usable.
    function fairUsdc(address token, uint256 mirrorAmount) public view returns (uint256 usdcAmount, bool fresh) {
        if (address(oracle) == address(0)) return (0, false);
        (uint256 p,, bool f) = oracle.priceOf(token);
        // amount / 10^dec whole tokens x p / 1e8 USD x 1e6 = amount x p / 10^(dec + 2)
        uint8 dec = IDecimals(token).decimals();
        usdcAmount = (mirrorAmount * p) / 10 ** (uint256(dec) + 2);
        fresh = f;
    }

    function _checkPrice(address token, uint256 mirrorAmount, uint256 usdcAmount) internal view {
        (uint256 fair, bool fresh) = fairUsdc(token, mirrorAmount);
        if (!fresh || fair == 0) revert NoPrice();
        uint256 d = usdcAmount > fair ? usdcAmount - fair : fair - usdcAmount;
        if (d * 10_000 > fair * bandBps) revert OffPrice(usdcAmount, fair);
    }

    // ------------------------------------------------------------------ limits

    function setOracle(address oracle_, uint16 bandBps_) external onlyOwner {
        if (bandBps_ == 0 || bandBps_ > MAX_BAND_BPS) revert BadBand();
        oracle = IMirrorPrice(oracle_);
        bandBps = bandBps_;
        emit OracleSet(oracle_, bandBps_);
    }

    /// @notice USDC (6 dp) a mirror may trade: `capacity` at once, refilling `ratePerSec`. Tightening
    ///         is instant; loosening applies after 2 days (`applyTokenLimit`).
    function setTokenLimit(address[] calldata tokens, uint128 capacity, uint96 ratePerSec) external onlyOwner {
        for (uint256 i; i < tokens.length; i++) {
            bool applied = tokenLimit[tokens[i]].configure(capacity, ratePerSec);
            emit TokenLimitSet(tokens[i], capacity, ratePerSec, applied);
        }
    }

    function applyTokenLimit(address token) external {
        (uint128 c, uint96 r) = tokenLimit[token].applyPending();
        emit TokenLimitSet(token, c, r, true);
    }

    function setDeskLimit(uint128 capacity, uint96 ratePerSec) external onlyOwner {
        bool applied = deskLimit.configure(capacity, ratePerSec);
        emit DeskLimitSet(capacity, ratePerSec, applied);
    }

    function applyDeskLimit() external {
        (uint128 c, uint96 r) = deskLimit.applyPending();
        emit DeskLimitSet(c, r, true);
    }

    /// @notice USDC that can trade now: the smaller of the mirror's and the desk's buckets.
    function tradable(address token) external view returns (uint256) {
        uint256 a = tokenLimit[token].available();
        uint256 b = deskLimit.available();
        return a < b ? a : b;
    }

    // ------------------------------------------------------------------ operator inventory

    function deposit(address token, uint256 amount) external {
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(token, amount);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    function setConfig(address quoteSigner_, address feeRecipient_, uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        quoteSigner = quoteSigner_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        emit ConfigSet(quoteSigner_, feeRecipient_, feeBps_);
    }

    function setOpen(address[] calldata tokens, bool o) external onlyOwner {
        for (uint256 i; i < tokens.length; i++) {
            open[tokens[i]] = o;
            emit OpenSet(tokens[i], o);
        }
    }

    function setHub(address hub, bool enabled) external onlyOwner {
        hubs[hub] = enabled;
        emit HubSet(hub, enabled);
    }

    function setHalted(bool h) external onlyOwner {
        halted = h;
        emit Halted(h);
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
