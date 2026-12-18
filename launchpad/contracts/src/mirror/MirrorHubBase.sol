// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Client} from "./ccip/Client.sol";
import {IRouterClient} from "./ccip/IRouterClient.sol";
import {IAny2EVMMessageReceiver} from "./ccip/IAny2EVMMessageReceiver.sol";
import {MirrorToken, IMirrorControls} from "./MirrorToken.sol";
import {RateLimit} from "./RateLimit.sol";
import {IQuorum} from "./MirrorQuorum.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title MirrorHubBase
/// @notice What every UniPad mirror hub on Arc shares, whatever the home chain of the reserve:
///         minting on a CCIP-attested vault deposit, syncing the real token's UI multiplier,
///         burning on redemption, listing, and the issuer-mirroring controls.
///
///         Trust: a MINT or a MULTIPLIER is accepted only from ONE remote sender on ONE source chain,
///         wired once and never changed. The owner (a multisig) lists mirrors and can't mint; the
///         guardian (a multisig) pauses a stock when its issuer pauses the underlying and freezes an
///         address the issuer has blocked. Supply never exceeds what the vault locked.
///
///         Defense in depth: every mint also spends a per-mirror rate limit (RateLimit). A mirror with
///         no limit set mints nothing, so even a forged MINT (a compromised lane) is capped at the
///         bucket; loosening a limit waits 2 days in public, tightening is instant (guardian too).
///
///         FAST MINT (v2, the owner's call 2026-10-29: "instant, capped"): a vault deposit is final on
///         its home chain in seconds but reaches Arc by CCIP only after that chain's finality (~40 min
///         on a relayed route). `fastMint` mints at once on a voucher from `fastSigner` (a UniPad
///         service that checked the deposit on the home chain); the CCIP MINT for the same depositId
///         then CONFIRMS it instead of minting again. Trust is bounded: a mirror's UNCONFIRMED fast
///         supply can never exceed its `fastCap` (a stolen signer key can mint at most that, ever, until
///         the CCIP messages that never come leave it saturated), redemptions never take the vault below
///         what CCIP confirmed (supply - unconfirmed), a depositId mints once either way, and the
///         guardian can switch fast minting off at once.
///
/// Inbound messages (the vault encodes; a relay, if any, forwards byte for byte):
///   MINT        abi.encode(uint8 1, bytes32 underlying, address to, uint256 amount, uint64 depositId)
///   MULTIPLIER  abi.encode(uint8 3, bytes32 underlying, uint256 multiplierE18, uint256 nextE18, uint64 nextAt, uint64 asOf)
abstract contract MirrorHubBase is IAny2EVMMessageReceiver, IERC165, IMirrorControls {
    using RateLimit for RateLimit.Bucket;
    uint8 internal constant KIND_MINT = 1;
    uint8 internal constant KIND_RELEASE = 2;
    uint8 internal constant KIND_MULTIPLIER = 3;

    IRouterClient public immutable router;
    /// @notice CCIP selector of the chain the messages come from (Solana, or Base for a relayed chain).
    uint64 public immutable remoteSelector;

    address public owner;
    address public pendingOwner;
    address public guardian;
    /// @notice The only accepted sender of MINT/MULTIPLIER, as CCIP reports it (32 bytes).
    bytes32 public remoteSender;

    mapping(address => bool) public listed;
    mapping(address => bool) public stockPaused;
    mapping(bytes32 => address) public mirrorOf; // underlying => mirror token
    address[] public mirrors;
    mapping(address => bool) public frozen;
    /// @notice Smallest redeem per mirror (raw units): each one costs a CCIP hop, and on a relayed
    ///         route the relay pays the second, so dust redeems would only burn its float.
    mapping(address => uint256) public minRedeem;
    uint64 public releaseNonce;
    /// @notice Per-mirror mint limit (raw units). Read with `mintLimitAvailable`.
    mapping(address => RateLimit.Bucket) public mintLimit;

    // ---- fast mint (v2)
    struct Fast {
        address token;
        address to;
        uint128 amount;
        uint64 at;
        bool confirmed;
    }
    address public fastSigner; // a MirrorQuorum (2+ distinct signers per voucher); 0 = fast minting off
    mapping(address => uint256) public fastCap; // most UNCONFIRMED fast supply per mirror (raw units)
    mapping(address => uint256) public fastOutstanding; // fast-minted, not yet confirmed by CCIP
    /// @notice The instant sell router on the home chain (set once): the ONLY destination an amount CCIP hasn't confirmed
    ///         yet may be redeemed to (owner 2026-10-30: "sells must be instant", no 40-min wait after a buy). What lands
    ///         there moves only on the 2-of-2 quorum's signed sale, under its hourly payout limit and the guardian's watch,
    ///         so a stolen quorum's fake supply (bounded by fastCap) still can't be walked out freely. 0 = off.
    address public sellRouter;
    bool public sellRouterOff;
    mapping(uint64 => Fast) public fastOf; // depositId => its fast mint
    mapping(uint64 => bool) public landed; // depositId => its CCIP MINT arrived
    struct Minted_ {
        address token;
        address to;
        uint128 amount;
    }
    mapping(uint64 => Minted_) public mintedOf; // what each CCIP MINT minted, to whom (courier deliveries bind to it)
    uint16 public constant MAX_FAST_FEE_BPS = 100;
    uint16 public fastFeeBps;
    uint16 public constant FAST_REF_SHARE_BPS = 2_000; // 20% of the fee to the depositor's referrer // the price of instant: a share of a fast mint, in the (backed) mirror itself
    address public fastFeeTo;
    // v3 (audit 2026-10-30): anything that widens fast minting waits FAST_DELAY in public; narrowing is instant
    uint256 public constant FAST_DELAY = 2 days;
    bool public fastSignerSet; // the first quorum applies at once (nothing could be minted fast before it)
    address public pendingFastSigner;
    uint256 public pendingFastSignerAt;
    mapping(address => uint256) public pendingFastCap;
    mapping(address => uint256) public pendingFastCapAt;
    mapping(address => bool) public fastCapSet; // a mirror's FIRST cap only applies at once (audit L-1)
    // the guardian (a key separate from the owner) can only narrow, and can veto what the owner queues (audit H-1)
    address public pendingGuardian;
    uint256 public pendingGuardianAt;
    uint16 public pendingFastFeeBps;
    address public pendingFastFeeTo;
    uint256 public pendingFastFeeAt;

    event StockListed(address indexed token, bytes32 indexed underlying, string symbol);
    event Minted(address indexed token, address indexed to, uint256 amount, uint64 depositId, bytes32 messageId);
    event MultiplierSynced(address indexed token, uint256 multiplier, uint256 next, uint64 nextAt, uint64 asOf, bool applied);
    event Redeemed(address indexed token, address indexed from, bytes32 dest, uint256 amount, uint64 nonce, bytes32 messageId);
    event Paused(address indexed token, bool paused);
    event Frozen(address indexed account, bool frozen);
    event GuardianSet(address guardian);
    event OwnershipTransferred(address indexed from, address indexed to);
    event MintLimitSet(address indexed token, uint128 capacity, uint96 ratePerSec, bool applied);
    event FastMinted(address indexed token, address indexed to, uint256 amount, uint64 indexed depositId);
    event FastConfirmed(address indexed token, uint64 indexed depositId, bool matched);
    event FastSignerSet(address signer);
    event FastCapSet(address indexed token, uint256 cap);
    event FastFeeSet(uint16 bps, address to);

    error OnlyRouter();
    error OnlyOwner();
    error OnlyGuardian();
    error BadSource();
    error BadMessage();
    error NotListed();
    error StockPaused();
    error AccountFrozen(address account);
    error ZeroAmount();
    error AmountTooLarge();
    error InsufficientFee(uint256 needed);
    error AlreadyListed();
    error AlreadyWired();
    error RefundFailed();
    error BelowMinimum(uint256 min);
    error FastOff();
    error FastUsed();
    error FastCapReached(uint256 room);
    error BadVoucher();
    error Unconfirmed(uint256 redeemable);
    error RouterSet();
    error NotYetFast(uint256 at);

    constructor(address router_, uint64 remoteSelector_, address owner_, address guardian_) {
        router = IRouterClient(router_);
        remoteSelector = remoteSelector_;
        owner = owner_;
        guardian = guardian_;
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        _;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IAny2EVMMessageReceiver).interfaceId || id == type(IERC165).interfaceId;
    }

    // ------------------------------------------------------------------ inbound

    /// @dev A revert leaves the CCIP message failed and manually re-executable, so a mint that
    ///      arrives while its stock is paused (or to a frozen address) lands once that clears.
    function ccipReceive(Client.Any2EVMMessage calldata m) external override {
        if (msg.sender != address(router)) revert OnlyRouter();
        if (remoteSender == bytes32(0) || m.sourceChainSelector != remoteSelector || m.sender.length != 32 || bytes32(m.sender) != remoteSender) {
            revert BadSource();
        }
        if (m.data.length < 32) revert BadMessage();
        uint256 kind = uint256(bytes32(m.data[:32]));
        if (kind == KIND_MINT) {
            if (m.data.length != 160) revert BadMessage();
            (, bytes32 under, address to, uint256 amount, uint64 depositId) = abi.decode(m.data, (uint8, bytes32, address, uint256, uint64));
            if (to == address(0)) revert BadMessage();
            address token = mirrorOf[under];
            if (token == address(0)) revert NotListed();
            if (stockPaused[token]) revert StockPaused();
            if (landed[depositId]) revert FastUsed(); // a re-delivered MINT never mints twice
            landed[depositId] = true; // from here a voucher for this deposit is refused (no double mint)
            Fast storage f = fastOf[depositId];
            if (f.amount != 0) {
                // already minted fast: this is its proof. A voucher that doesn't match the real deposit
                // stays unconfirmed (counted against fastCap and redemptions) and the real one mints.
                bool matched = f.token == token && f.to == to && f.amount == amount;
                if (matched && !f.confirmed) {
                    f.confirmed = true;
                    fastOutstanding[token] -= amount;
                    emit FastConfirmed(token, depositId, true);
                    emit Minted(token, to, amount, depositId, m.messageId);
                    return;
                }
                emit FastConfirmed(token, depositId, false);
            }
            if (frozen[to]) revert AccountFrozen(to);
            mintLimit[token].consume(amount);
            mintedOf[depositId] = Minted_(token, to, uint128(amount));
            MirrorToken(token).mint(to, amount);
            emit Minted(token, to, amount, depositId, m.messageId);
        } else if (kind == KIND_MULTIPLIER) {
            if (m.data.length != 192) revert BadMessage();
            (, bytes32 under, uint256 mult, uint256 next, uint64 nextAt, uint64 asOf) =
                abi.decode(m.data, (uint8, bytes32, uint256, uint256, uint64, uint64));
            address token = mirrorOf[under];
            if (token == address(0)) revert NotListed();
            bool applied = MirrorToken(token).setUiMultiplier(mult, next, nextAt, asOf);
            emit MultiplierSynced(token, mult, next, nextAt, asOf, applied);
        } else {
            revert BadMessage();
        }
    }

    // ------------------------------------------------------------------ fast mint

    /// @notice The voucher digest `fastSigner` signs (EIP-191), bound to this chain and hub.
    function fastDigest(address token, address to, uint256 amount, uint64 depositId, uint64 deadline) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("UniPad fast mint v1", block.chainid, address(this), token, to, amount, depositId, deadline))
        );
    }

    /// @notice Mint a vault deposit now, on the fast signer's voucher; its CCIP MINT confirms it later.
    ///         Only `to` may submit it: instant delivery costs a fee, so it's theirs to choose (nobody
    ///         else can charge it to them, or name a referrer for their deposit).
    function fastMint(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig) external {
        _fastMint(token, to, amount, depositId, deadline, sig, address(0));
    }

    /// @notice `fastMint`, crediting the depositor's referrer with FAST_REF_SHARE_BPS of the fee (never `to`).
    function fastMintWithRef(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig, address ref) external {
        _fastMint(token, to, amount, depositId, deadline, sig, ref);
    }

    function _fastMint(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig, address ref) internal {
        if (fastSigner == address(0)) revert FastOff();
        if (msg.sender != to) revert BadVoucher();
        if (!listed[token]) revert NotListed();
        if (stockPaused[token]) revert StockPaused();
        if (frozen[to]) revert AccountFrozen(to);
        if (to == address(0) || amount == 0 || amount > type(uint128).max) revert ZeroAmount();
        if (block.timestamp > deadline) revert BadVoucher();
        if (landed[depositId] || fastOf[depositId].amount != 0) revert FastUsed();
        if (!IQuorum(fastSigner).check(fastDigest(token, to, amount, depositId, deadline), sig)) revert BadVoucher();
        uint256 out = fastOutstanding[token] + amount;
        if (out > fastCap[token]) revert FastCapReached(fastCap[token] > fastOutstanding[token] ? fastCap[token] - fastOutstanding[token] : 0);
        fastOutstanding[token] = out;
        fastOf[depositId] = Fast(token, to, uint128(amount), uint64(block.timestamp), false);
        mintLimit[token].consume(amount);
        // the whole deposit is minted (so CCIP confirms it 1:1): the fee share to fastFeeTo, the rest to `to`
        uint256 fee = fastFeeTo == address(0) ? 0 : (amount * fastFeeBps) / 10_000;
        uint256 cut = ref == address(0) || ref == to || frozen[ref] ? 0 : (fee * FAST_REF_SHARE_BPS) / 10_000;
        if (cut > 0) MirrorToken(token).mint(ref, cut);
        if (fee > cut) MirrorToken(token).mint(fastFeeTo, fee - cut);
        MirrorToken(token).mint(to, amount - fee);
        emit FastMinted(token, to, amount, depositId);
    }

    /// @notice Set the voucher quorum (owner): the first applies at once, any later one waits FAST_DELAY in public
    ///         (applyFastSigner), so a stolen owner key can't swap in its own signer. Off (`address(0)`) is instant,
    ///         for the guardian too, and cancels a queued change.
    function setFastSigner(address s) external {
        if (s == address(0)) {
            if (msg.sender != guardian && msg.sender != owner) revert OnlyOwner();
            fastSigner = address(0);
            pendingFastSignerAt = 0;
            emit FastSignerSet(s);
            return;
        }
        if (msg.sender != owner) revert OnlyOwner();
        if (!fastSignerSet) {
            fastSignerSet = true;
            fastSigner = s;
            emit FastSignerSet(s);
            return;
        }
        pendingFastSigner = s;
        pendingFastSignerAt = block.timestamp + FAST_DELAY;
    }

    function applyFastSigner() external {
        uint256 at = pendingFastSignerAt;
        if (at == 0 || block.timestamp < at) revert NotYetFast(at);
        pendingFastSignerAt = 0;
        fastSigner = pendingFastSigner;
        emit FastSignerSet(fastSigner);
    }

    /// @notice The fee for instant delivery (owner), at most 1%, paid in the mirror out of the deposit.
    ///         The first setting and any LOWERING to the same recipient apply at once; a raise or a new recipient waits
    ///         FAST_DELAY and the guardian can veto it (audit F1: a stolen owner key can't skim deliveries).
    function setFastFee(uint16 bps, address to) external onlyOwner {
        if (bps > MAX_FAST_FEE_BPS || (bps > 0 && to == address(0))) revert BadVoucher();
        if (fastFeeTo == address(0) || (to == fastFeeTo && bps <= fastFeeBps)) {
            fastFeeBps = bps;
            fastFeeTo = to;
            emit FastFeeSet(bps, to);
            return;
        }
        pendingFastFeeBps = bps;
        pendingFastFeeTo = to;
        pendingFastFeeAt = block.timestamp + FAST_DELAY;
    }

    function applyFastFee() external {
        if (pendingFastFeeAt == 0 || block.timestamp < pendingFastFeeAt) revert NotYetFast(pendingFastFeeAt);
        pendingFastFeeAt = 0;
        fastFeeBps = pendingFastFeeBps;
        fastFeeTo = pendingFastFeeTo;
        emit FastFeeSet(fastFeeBps, fastFeeTo);
    }

    /// @notice A mirror's cap on unconfirmed fast supply. Lowering is instant (owner or guardian). Raising applies at
    ///         once only while the mirror has no supply at all (its first setting); otherwise it waits FAST_DELAY in
    ///         public (applyFastCap), so a stolen owner key can't widen what fast mints may put out.
    function setFastCap(address token, uint256 cap) external {
        if (!listed[token]) revert NotListed();
        if (cap <= fastCap[token]) {
            if (msg.sender != owner && msg.sender != guardian) revert OnlyOwner();
            fastCapSet[token] = true;
            fastCap[token] = cap;
            pendingFastCapAt[token] = 0;
            emit FastCapSet(token, cap);
            return;
        }
        if (msg.sender != owner) revert OnlyOwner();
        if (!fastCapSet[token] && MirrorToken(token).totalSupply() == 0 && fastOutstanding[token] == 0) {
            fastCapSet[token] = true;
            fastCap[token] = cap;
            emit FastCapSet(token, cap);
            return;
        }
        fastCapSet[token] = true;
        pendingFastCap[token] = cap;
        pendingFastCapAt[token] = block.timestamp + FAST_DELAY;
    }

    function applyFastCap(address token) external {
        uint256 at = pendingFastCapAt[token];
        if (at == 0 || block.timestamp < at) revert NotYetFast(at);
        pendingFastCapAt[token] = 0;
        fastCap[token] = pendingFastCap[token];
        emit FastCapSet(token, fastCap[token]);
    }

    /// @notice What can be redeemed now: supply that CCIP has confirmed (the vault holds exactly that).
    function redeemable(address token) public view returns (uint256) {
        uint256 s = MirrorToken(token).totalSupply();
        uint256 o = fastOutstanding[token];
        return s > o ? s - o : 0;
    }

    // ------------------------------------------------------------------ outbound (redeem)

    /// @dev The RELEASE message for this hub's home chain.
    function _releaseMessage(address token, uint256 amount, bytes32 dest, uint64 nonce) internal view virtual returns (Client.EVM2AnyMessage memory);

    /// @dev Home-chain limits on a release (e.g. Solana amounts are u64).
    function _checkRelease(address token, uint256 amount, bytes32 dest) internal view virtual;

    /// @notice The CCIP fee (native) for a redemption, to send as msg.value.
    function quoteRedeem(address token, uint256 amount, bytes32 dest) public view returns (uint256) {
        return router.getFee(remoteSelector, _releaseMessage(token, amount, dest, releaseNonce));
    }

    /// @notice Burn `amount` of a mirror and release the same raw amount of the real token on its home
    ///         chain to `dest` (a Solana token account, or an EVM address left-padded). Pay the CCIP fee
    ///         as msg.value; any excess is refunded.
    function _redeem(address token, uint256 amount, bytes32 dest) internal returns (bytes32 messageId) {
        if (!listed[token]) revert NotListed();
        if (stockPaused[token]) revert StockPaused();
        if (frozen[msg.sender]) revert AccountFrozen(msg.sender);
        if (amount == 0 || dest == bytes32(0)) revert ZeroAmount();
        if (amount < minRedeem[token]) revert BelowMinimum(minRedeem[token]);
        // never release more than CCIP confirmed: an unconfirmed fast mint can't unlock real stock
        if (amount > redeemable(token) && (sellRouter == address(0) || dest != bytes32(uint256(uint160(sellRouter))))) revert Unconfirmed(redeemable(token));
        _checkRelease(token, amount, dest);
        uint64 nonce = releaseNonce++;
        Client.EVM2AnyMessage memory m = _releaseMessage(token, amount, dest, nonce);
        uint256 fee = router.getFee(remoteSelector, m);
        if (msg.value < fee) revert InsufficientFee(fee);
        MirrorToken(token).burn(msg.sender, amount);
        messageId = router.ccipSend{value: fee}(remoteSelector, m);
        emit Redeemed(token, msg.sender, dest, amount, nonce, messageId);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            if (!ok) revert RefundFailed();
        }
    }

    // ------------------------------------------------------------------ controls

    /// @inheritdoc IMirrorControls
    function transfersAllowed(address token, address from, address to) external view returns (bool) {
        if (stockPaused[token]) return false;
        if (from != address(0) && frozen[from]) return false;
        if (to != address(0) && frozen[to]) return false;
        return true;
    }

    /// @notice Owner sets the sell router once; the guardian (or owner) can switch it off for good at once.
    function setSellRouter(address r) external {
        if (r == address(0) ? msg.sender != guardian && msg.sender != owner : msg.sender != owner || sellRouter != address(0) || sellRouterOff) revert RouterSet();
        if (r == address(0)) sellRouterOff = true;
        sellRouter = r;
    }

    function setPaused(address token, bool p) external onlyGuardian {
        if (!listed[token]) revert NotListed();
        if (!p && msg.sender != guardian) revert OnlyGuardian(); // pausing: owner or guardian; unpausing: the guardian (audit F2)
        stockPaused[token] = p;
        emit Paused(token, p);
    }

    function setFrozen(address account, bool f) external {
        if (msg.sender != guardian) revert OnlyGuardian(); // the guardian only, never the owner (audit L-3)
        frozen[account] = f;
        emit Frozen(account, f);
    }

    // ------------------------------------------------------------------ admin

    function _list(string calldata name_, string calldata symbol_, uint8 decimals_, bytes32 underlying) internal returns (address token) {
        if (mirrorOf[underlying] != address(0)) revert AlreadyListed();
        token = address(new MirrorToken(name_, symbol_, decimals_, underlying, address(this)));
        listed[token] = true;
        mirrorOf[underlying] = token;
        mirrors.push(token);
        emit StockListed(token, underlying, symbol_);
    }

    function setMinRedeem(address token, uint256 min) external onlyOwner {
        if (!listed[token]) revert NotListed();
        if (min > 10 ** MirrorToken(token).decimals()) revert BelowMinimum(min); // at most one whole token (audit L-3)
        minRedeem[token] = min;
    }

    /// @notice Set a mirror's mint limit: `capacity` at once, refilling `ratePerSec`. The first setting
    ///         and any tightening apply now; a loosening applies after 2 days via `applyMintLimit`.
    function setMintLimit(address token, uint128 capacity, uint96 ratePerSec) external onlyOwner {
        if (!listed[token]) revert NotListed();
        bool applied = mintLimit[token].configure(capacity, ratePerSec);
        emit MintLimitSet(token, capacity, ratePerSec, applied);
    }

    /// @notice Tighten only, at once (guardian or owner); cancels any queued loosening.
    function tightenMintLimit(address token, uint128 capacity, uint96 ratePerSec) external onlyGuardian {
        mintLimit[token].tighten(capacity, ratePerSec);
        emit MintLimitSet(token, capacity, ratePerSec, true);
    }

    /// @notice Anyone may apply a queued loosening once its delay has passed.
    function applyMintLimit(address token) external {
        (uint128 c, uint96 r) = mintLimit[token].applyPending();
        emit MintLimitSet(token, c, r, true);
    }

    function mintLimitAvailable(address token) external view returns (uint256) {
        return mintLimit[token].available();
    }

    function mirrorCount() external view returns (uint256) {
        return mirrors.length;
    }

    function _wireSender(bytes32 sender) internal {
        if (remoteSender != bytes32(0)) revert AlreadyWired();
        if (sender == bytes32(0)) revert BadMessage();
        remoteSender = sender;
    }

    /// @notice The first guardian applies at once; replacing one waits FAST_DELAY and the CURRENT guardian can veto it.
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
        if (pendingGuardianAt == 0 || block.timestamp < pendingGuardianAt) revert NotYetFast(pendingGuardianAt);
        pendingGuardianAt = 0;
        guardian = pendingGuardian;
        emit GuardianSet(guardian);
    }

    /// @notice The guardian's veto: cancel whatever the owner queued (a new guardian, signer, or `token`'s cap raise).
    function cancelQueued(address token) external {
        if (msg.sender != guardian) revert OnlyGuardian();
        pendingGuardianAt = 0;
        pendingFastSignerAt = 0;
        pendingFastFeeAt = 0;
        pendingFastCapAt[token] = 0;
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
