// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Client} from "./ccip/Client.sol";
import {IRouterClient} from "./ccip/IRouterClient.sol";
import {IAny2EVMMessageReceiver} from "./ccip/IAny2EVMMessageReceiver.sol";

import {RateLimit} from "./RateLimit.sol";
import {IQuorum} from "./MirrorQuorum.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
/// @dev Robinhood Stock Tokens expose their dividend/split multiplier this way (1e18 = 1.0).
interface IUiMultiplier {
    function uiMultiplier() external view returns (uint256);
}

/// @title MirrorVaultEvm
/// @notice The reserve for UniPad mirrors of tokens on an EVM chain with no direct CCIP lane to Arc
///         (Robinhood Chain: its stock tokens). A deposit locks the token here and sends MINT to the
///         MirrorRelay on Base, which forwards it to MirrorHubEvm on Arc. A RELEASE comes back the
///         same way and pays the named address from this vault.
///
///         Trust: nothing leaves except on a RELEASE that the CCIP router delivers from the relay
///         (source chain + sender checked), or a FAST RELEASE (v3, the owner's call 2026-10-30: "selling
///         instant too"): the fast signer has seen the burn on Arc final and vouches for it, so the stock
///         goes to the sell router at once; that burn's RELEASE confirms it ~40 min later and moves nothing.
///         What fast releases have out unconfirmed is capped per token (raising a cap waits FAST_DELAY), so
///         a stolen signer key moves at most that. The router and the relay are fixed (relay one-shot), and
///         the vault has NO withdraw. The owner can list tokens, set a minimum, and pause deposits.
///
/// Messages (shared with MirrorHubEvm; the relay forwards them byte for byte):
///   MINT     abi.encode(uint8 1, bytes32 token, address to, uint256 amount, uint64 depositId)
///   RELEASE  abi.encode(uint8 2, bytes32 token, address to, uint256 amount, uint64 nonce)
///   MULTIPLIER abi.encode(uint8 3, bytes32 token, uint256 multiplierE18, uint256 0, uint64 0, uint64 blockNumber)
contract MirrorVaultEvm is IAny2EVMMessageReceiver, IERC165, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RateLimit for RateLimit.Bucket;

    uint8 internal constant KIND_MINT = 1;
    uint8 internal constant KIND_RELEASE = 2;
    uint8 internal constant KIND_MULTIPLIER = 3;

    IRouterClient public immutable router;
    /// @notice CCIP selector of the relay's chain (Base).
    uint64 public immutable relaySelector;

    address public owner;
    address public pendingOwner;
    /// @notice Can tighten a release limit and pause releases at once (a multisig), never loosen.
    address public guardian;
    /// @notice While set, every RELEASE fails and stays re-executable in CCIP until it clears.
    bool public releasesPaused;
    /// @notice MirrorRelay on Base: the only accepted RELEASE sender and the MINT receiver.
    address public relay;
    /// @notice Gas the relay gets to forward a MINT on Base (its ccipReceive sends the next hop).
    uint32 public relayGasLimit = 400_000;
    bool public depositsPaused;
    uint64 public deposits;

    struct TokenCfg {
        bool listed;
        bool enabled;
        /// No deposit below this (raw units): each one costs the relay a forward fee.
        uint256 minAmount;
    }

    mapping(address => TokenCfg) public tokenCfg;
    /// @notice The last multiplier sent per token: a sync of an unchanged value is refused, since the
    ///         relay pays its second hop and repeats would only drain that float.
    mapping(address => uint256) public lastSyncedMultiplier;
    /// @notice Per-token release limit (raw units): even a forged RELEASE moves at most this bucket.
    ///         Unset releases nothing. Tightening is instant; loosening waits 2 days in public.
    mapping(address => RateLimit.Bucket) public releaseLimit;

    // ---- fast release (v3)
    uint256 public constant FAST_DELAY = 2 days;
    address public fastSigner; // a MirrorQuorum (2+ distinct signers per voucher); 0 = off
    bool public fastSignerSet; // the first quorum applies at once; any later one waits FAST_DELAY
    address public pendingFastSigner;
    uint256 public pendingFastSignerAt;
    bool public fastToSet; // the first sell router applies at once; any later one waits FAST_DELAY
    mapping(address => bool) public everDeposited; // a token's first cap applies at once only before any deposit
    bool public anyDeposit; // the first sell router applies at once only before ANY deposit (audit M-1)
    address public pendingGuardian;
    uint256 public pendingGuardianAt;
    mapping(address => uint64) public multiplierSeq; // strictly increasing per token: the hub's asOf
    address public fastTo; // the sell router: the only address a fast release pays
    struct Fast {
        address token;
        address to;
        uint128 amount;
        bool confirmed;
    }
    mapping(uint64 => Fast) public fastOf; // the hub's release nonce => its fast release
    mapping(uint64 => bool) public ccipReleased; // that nonce's RELEASE arrived (a voucher for it is refused)
    struct Landed {
        address token;
        address to;
        uint128 amount;
    }
    mapping(uint64 => Landed) public landedOf; // what each RELEASE paid, to whom (the sell router sells only its own)
    address public pendingFastTo;
    uint256 public pendingFastToAt;
    mapping(address => uint256) public fastCap; // most a token's unconfirmed fast releases may total
    mapping(address => uint256) public fastOutstanding;
    mapping(address => uint256) public pendingFastCap;
    mapping(address => uint256) public pendingFastCapAt;
    mapping(address => bool) public fastCapSet; // a token's first cap applies at once before any deposit of it

    event TokenListed(address indexed token, uint256 minAmount);
    event TokenEnabled(address indexed token, bool enabled);
    event Deposited(address indexed token, address indexed from, address indexed to, uint256 amount, uint64 depositId, bytes32 messageId);
    event MultiplierSent(address indexed token, uint256 multiplier, bytes32 messageId);
    event Released(address indexed token, address indexed to, uint256 amount, uint64 nonce, bytes32 messageId);
    event RelayWired(address relay);
    event DepositsPaused(bool paused);
    event OwnershipTransferred(address indexed from, address indexed to);
    event ReleasesPaused(bool paused);
    event GuardianSet(address guardian);
    event ReleaseLimitSet(address indexed token, uint128 capacity, uint96 ratePerSec, bool applied);
    event FastReleased(address indexed token, address indexed to, uint256 amount, uint64 nonce);
    event FastConfirmed(uint64 indexed nonce);
    event FastMismatch(uint64 indexed nonce);
    event FastSet(address signer, address to);
    event FastCapSet(address indexed token, uint256 cap, bool applied);

    error OnlyRouter();
    error OnlyOwner();
    error BadSource();
    error BadMessage();
    error NotListed();
    error Disabled();
    error Paused();
    error BelowMinimum(uint256 min);
    error NothingArrived();
    error InsufficientFee(uint256 needed);
    error AlreadyWired();
    error NotWired();
    error RefundFailed();
    error ZeroAddress();
    error Unchanged();
    error FastOff();
    error FastUsed();
    error BadVoucher();
    error FastCapReached(uint256 room);
    error NotYet(uint256 at);

    constructor(address router_, uint64 relaySelector_, address owner_) {
        router = IRouterClient(router_);
        relaySelector = relaySelector_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyOwner();
        _;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IAny2EVMMessageReceiver).interfaceId || id == type(IERC165).interfaceId;
    }

    // ------------------------------------------------------------------ deposit (lock + MINT)

    function _mintMessage(address token, address to, uint256 amount, uint64 id) internal view returns (Client.EVM2AnyMessage memory) {
        return Client.EVM2AnyMessage({
            receiver: abi.encode(relay),
            data: abi.encode(KIND_MINT, bytes32(uint256(uint160(token))), to, amount, id),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: relayGasLimit, allowOutOfOrderExecution: true}))
        });
    }

    /// @notice The CCIP fee (native) for a deposit of `amount`, to send as msg.value.
    function quoteDeposit(address token, uint256 amount, address to) external view returns (uint256) {
        return router.getFee(relaySelector, _mintMessage(token, to, amount, deposits));
    }

    /// @notice Lock `amount` of a listed token and mint its mirror to `to` on Arc (two CCIP hops,
    ///         via Base). Pay the first hop's fee as msg.value; any excess is refunded. The relay pays
    ///         the second hop.
    function deposit(address token, uint256 amount, address to) external payable nonReentrant returns (bytes32 messageId) {
        if (relay == address(0)) revert NotWired();
        if (depositsPaused) revert Paused();
        TokenCfg memory c = tokenCfg[token];
        if (!c.listed) revert NotListed();
        if (!c.enabled) revert Disabled();
        if (to == address(0)) revert ZeroAddress();
        // Credit what actually arrived (a fee-on-transfer token delivers less than `amount`).
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 arrived = IERC20(token).balanceOf(address(this)) - before;
        if (arrived == 0) revert NothingArrived();
        if (arrived < c.minAmount) revert BelowMinimum(c.minAmount);
        uint64 id = deposits++;
        everDeposited[token] = true;
        anyDeposit = true;
        Client.EVM2AnyMessage memory m = _mintMessage(token, to, arrived, id);
        uint256 fee = router.getFee(relaySelector, m);
        if (msg.value < fee) revert InsufficientFee(fee);
        messageId = router.ccipSend{value: fee}(relaySelector, m);
        emit Deposited(token, msg.sender, to, arrived, id, messageId);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            if (!ok) revert RefundFailed();
        }
    }

    // ------------------------------------------------------------------ multiplier sync

    function _multiplierMessage(address token) internal view returns (Client.EVM2AnyMessage memory) {
        uint256 mult = IUiMultiplier(token).uiMultiplier();
        return Client.EVM2AnyMessage({
            receiver: abi.encode(relay),
            // asOf = a per-token sequence: strictly increasing even within one block number (on Robinhood Chain,
            // an Arbitrum chain, block.number is the parent chain's and repeats), so a sync is never read as stale
            data: abi.encode(KIND_MULTIPLIER, bytes32(uint256(uint160(token))), mult, uint256(0), uint64(0), multiplierSeq[token] + 1),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: relayGasLimit, allowOutOfOrderExecution: true}))
        });
    }

    function quoteSyncMultiplier(address token) external view returns (uint256) {
        return router.getFee(relaySelector, _multiplierMessage(token));
    }

    /// @notice Anyone may push the real token's current dividend/split multiplier to its mirror on Arc
    ///         (paying the CCIP fee). The value is read from the token itself, never supplied.
    function syncMultiplier(address token) external payable nonReentrant returns (bytes32 messageId) {
        if (relay == address(0)) revert NotWired();
        if (depositsPaused) revert Paused(); // a paused vault sends nothing
        if (!tokenCfg[token].listed) revert NotListed();
        uint256 current = IUiMultiplier(token).uiMultiplier();
        if (current == 0 || current == lastSyncedMultiplier[token]) revert Unchanged();
        lastSyncedMultiplier[token] = current;
        Client.EVM2AnyMessage memory m = _multiplierMessage(token);
        multiplierSeq[token]++;
        uint256 fee = router.getFee(relaySelector, m);
        if (msg.value < fee) revert InsufficientFee(fee);
        messageId = router.ccipSend{value: fee}(relaySelector, m);
        emit MultiplierSent(token, IUiMultiplier(token).uiMultiplier(), messageId);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            if (!ok) revert RefundFailed();
        }
    }

    // ------------------------------------------------------------------ release

    /// @dev A revert leaves the CCIP message failed and manually re-executable (e.g. once the
    ///      token unpauses, or the recipient is no longer blocked by the issuer).
    function ccipReceive(Client.Any2EVMMessage calldata m) external override nonReentrant {
        if (msg.sender != address(router)) revert OnlyRouter();
        if (relay == address(0) || m.sourceChainSelector != relaySelector || m.sender.length != 32 || abi.decode(m.sender, (address)) != relay) {
            revert BadSource();
        }
        if (m.data.length != 160) revert BadMessage();
        (uint8 kind, bytes32 tok, address to, uint256 amount, uint64 nonce) = abi.decode(m.data, (uint8, bytes32, address, uint256, uint64));
        if (kind != KIND_RELEASE || to == address(0) || amount == 0 || uint256(tok) >> 160 != 0) revert BadMessage();
        address token = address(uint160(uint256(tok)));
        if (ccipReleased[nonce]) revert BadMessage(); // a re-delivered RELEASE never pays twice
        ccipReleased[nonce] = true;
        Fast storage f = fastOf[nonce];
        if (f.amount != 0 && !f.confirmed && f.token == token && f.amount == amount && to == f.to) {
            // already paid by a fast release: this burn's RELEASE confirms it and moves nothing
            f.confirmed = true;
            fastOutstanding[token] -= amount;
            emit FastConfirmed(nonce);
            return;
        }
        // a fast release that doesn't match this burn (the signer vouched for something else) stays unconfirmed,
        // counted against its cap for good; the real RELEASE is paid as normal, never blocked
        if (f.amount != 0) emit FastMismatch(nonce);
        if (!tokenCfg[token].listed) revert NotListed();
        if (releasesPaused) revert Paused();
        landedOf[nonce] = Landed(token, to, uint128(amount));
        releaseLimit[token].consume(amount);
        IERC20(token).safeTransfer(to, amount);
        emit Released(token, to, amount, nonce, m.messageId);
    }

    // ------------------------------------------------------------------ fast release (v3)

    /// @notice What the fast signer signs (EIP-191): the hub's release `nonce` burned `amount` of `token`'s mirror
    ///         on Arc to be released to `fastTo` here.
    function fastDigest(address token, uint256 amount, uint64 nonce, uint64 deadline) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad fast release v1", block.chainid, address(this), token, fastTo, amount, nonce, deadline)));
    }

    /// @notice Release a burn's stock now, on the fast signer's voucher, to the sell router (which calls it).
    function fastRelease(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes calldata sig) external nonReentrant {
        if (fastSigner == address(0) || msg.sender != fastTo) revert FastOff();
        if (!tokenCfg[token].listed) revert NotListed();
        if (releasesPaused) revert Paused();
        if (amount == 0 || amount > type(uint128).max) revert BadMessage();
        if (block.timestamp > deadline) revert BadVoucher();
        if (fastOf[nonce].amount != 0 || ccipReleased[nonce]) revert FastUsed();
        if (!IQuorum(fastSigner).check(fastDigest(token, amount, nonce, deadline), sig)) revert BadVoucher();
        uint256 out = fastOutstanding[token] + amount;
        if (out > fastCap[token]) revert FastCapReached(fastCap[token] > fastOutstanding[token] ? fastCap[token] - fastOutstanding[token] : 0);
        fastOutstanding[token] = out;
        fastOf[nonce] = Fast(token, msg.sender, uint128(amount), false);
        releaseLimit[token].consume(amount);
        IERC20(token).safeTransfer(msg.sender, amount);
        emit FastReleased(token, msg.sender, amount, nonce);
    }

    /// @notice The fast signer (owner; the guardian can only switch it off with 0) and the sell router: the first
    ///         router is set at once, a change waits FAST_DELAY in public (applyFastTo).
    function setFast(address signer, address to) external {
        if (signer == address(0)) {
            // off: at once, for the guardian too; cancels anything queued
            if (msg.sender != owner && msg.sender != guardian) revert OnlyOwner();
            fastSigner = address(0);
            pendingFastSignerAt = 0;
            pendingFastToAt = 0;
            emit FastSet(address(0), fastTo);
            return;
        }
        if (msg.sender != owner) revert OnlyOwner();
        if (!fastSignerSet) {
            fastSignerSet = true;
            fastSigner = signer;
        } else if (signer != fastSigner) {
            pendingFastSigner = signer;
            pendingFastSignerAt = block.timestamp + FAST_DELAY;
        }
        if (to != fastTo && to != address(0)) {
            if (!fastToSet && !anyDeposit) {
                fastToSet = true;
                fastTo = to;
            } else {
                pendingFastTo = to;
                pendingFastToAt = block.timestamp + FAST_DELAY;
            }
        }
        emit FastSet(fastSigner, fastTo);
    }

    function applyFastTo() external {
        if (pendingFastToAt == 0 || block.timestamp < pendingFastToAt) revert NotYet(pendingFastToAt);
        fastTo = pendingFastTo;
        pendingFastToAt = 0;
        emit FastSet(fastSigner, fastTo);
    }

    function applyFastSigner() external {
        if (pendingFastSignerAt == 0 || block.timestamp < pendingFastSignerAt) revert NotYet(pendingFastSignerAt);
        fastSigner = pendingFastSigner;
        pendingFastSignerAt = 0;
        emit FastSet(fastSigner, fastTo);
    }

    /// @notice A token's cap on unconfirmed fast releases: lowering applies at once (owner or guardian), raising
    ///         waits FAST_DELAY in public (applyFastCap), so a stolen owner key can't raise it and drain at once.
    function setFastCap(address token, uint256 cap) external onlyGuardian {
        // a token's first cap applies at once only while the vault holds none of it (nothing to drain)
        if (!fastCapSet[token] && msg.sender == owner && !everDeposited[token]) {
            fastCapSet[token] = true;
            fastCap[token] = cap;
            emit FastCapSet(token, cap, true);
            return;
        }
        if (cap <= fastCap[token]) {
            fastCapSet[token] = true;
            fastCap[token] = cap;
            pendingFastCapAt[token] = 0;
            emit FastCapSet(token, cap, true);
            return;
        }
        if (msg.sender != owner) revert OnlyOwner();
        fastCapSet[token] = true;
        pendingFastCap[token] = cap;
        pendingFastCapAt[token] = block.timestamp + FAST_DELAY;
        emit FastCapSet(token, cap, false);
    }

    function applyFastCap(address token) external {
        uint256 at = pendingFastCapAt[token];
        if (at == 0 || block.timestamp < at) revert NotYet(at);
        fastCap[token] = pendingFastCap[token];
        pendingFastCapAt[token] = 0;
        emit FastCapSet(token, fastCap[token], true);
    }

    // ------------------------------------------------------------------ admin (no withdraw)

    /// @notice One-shot: the relay can never change, so no key the owner holds can release.
    function wireRelay(address relay_) external onlyOwner {
        if (relay != address(0)) revert AlreadyWired();
        if (relay_ == address(0)) revert ZeroAddress();
        relay = relay_;
        emit RelayWired(relay_);
    }

    function listToken(address token, uint256 minAmount) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        tokenCfg[token] = TokenCfg(true, true, minAmount);
        emit TokenListed(token, minAmount);
    }

    /// @notice List many tokens, each with its release limit, in one transaction (see listToken /
    ///         setReleaseLimit; a first limit applies at once, a loosening of an existing one queues).
    function listTokens(address[] calldata tokens, uint256[] calldata minAmounts, uint128[] calldata caps, uint96[] calldata rates) external onlyOwner {
        if (tokens.length != minAmounts.length || tokens.length != caps.length || tokens.length != rates.length) revert BadMessage();
        for (uint256 i; i < tokens.length; i++) {
            if (tokens[i] == address(0)) revert ZeroAddress();
            tokenCfg[tokens[i]] = TokenCfg(true, true, minAmounts[i]);
            emit TokenListed(tokens[i], minAmounts[i]);
            bool applied = releaseLimit[tokens[i]].configure(caps[i], rates[i]);
            emit ReleaseLimitSet(tokens[i], caps[i], rates[i], applied);
        }
    }

    /// @notice Stops DEPOSITS of a token; releases of it always continue.
    function setTokenEnabled(address token, bool enabled) external onlyOwner {
        if (!tokenCfg[token].listed) revert NotListed();
        tokenCfg[token].enabled = enabled;
        emit TokenEnabled(token, enabled);
    }

    function setReleaseLimit(address token, uint128 capacity, uint96 ratePerSec) external onlyOwner {
        if (!tokenCfg[token].listed) revert NotListed();
        bool applied = releaseLimit[token].configure(capacity, ratePerSec);
        emit ReleaseLimitSet(token, capacity, ratePerSec, applied);
    }

    function tightenReleaseLimit(address token, uint128 capacity, uint96 ratePerSec) external onlyGuardian {
        releaseLimit[token].tighten(capacity, ratePerSec);
        emit ReleaseLimitSet(token, capacity, ratePerSec, true);
    }

    function applyReleaseLimit(address token) external {
        (uint128 c, uint96 r) = releaseLimit[token].applyPending();
        emit ReleaseLimitSet(token, c, r, true);
    }

    function releaseLimitAvailable(address token) external view returns (uint256) {
        return releaseLimit[token].available();
    }

    function setReleasesPaused(bool p) external onlyGuardian {
        if (!p && msg.sender != guardian) revert OnlyOwner(); // unpausing: the guardian only (audit F2)
        releasesPaused = p;
        emit ReleasesPaused(p);
    }

    /// @notice The first guardian applies at once; replacing one waits FAST_DELAY and the CURRENT guardian can veto it
    ///         (audit H-1: a stolen owner key can't make itself guardian and then widen unopposed).
    function setGuardian(address g) external onlyOwner {
        if (guardian == address(0)) {
            guardian = g;
            emit GuardianSet(g);
            return;
        }
        pendingGuardian = g;
        pendingGuardianAt = block.timestamp + FAST_DELAY;
    }

    function applyGuardian() external {
        if (pendingGuardianAt == 0 || block.timestamp < pendingGuardianAt) revert NotYet(pendingGuardianAt);
        pendingGuardianAt = 0;
        guardian = pendingGuardian;
        emit GuardianSet(guardian);
    }

    /// @notice The guardian's veto: cancel what the owner queued (a new guardian, quorum, sell router, `token`'s cap).
    function cancelQueued(address token) external {
        if (msg.sender != guardian) revert OnlyOwner();
        pendingGuardianAt = 0;
        pendingFastSignerAt = 0;
        pendingFastToAt = 0;
        pendingFastCapAt[token] = 0;
    }

    function setDepositsPaused(bool p) external onlyOwner {
        depositsPaused = p;
        emit DepositsPaused(p);
    }

    function setRelayGasLimit(uint32 g) external onlyOwner {
        relayGasLimit = g;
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
