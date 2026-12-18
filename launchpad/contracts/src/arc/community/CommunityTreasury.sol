// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// The two words of ArcV4LauncherAS / ArcV4LauncherDyn `getLaunch` this contract reads. `Launch` is a STATIC struct, so
/// it is returned inline and decoding its first five words is exact (the trailing seven are ignored).
interface ICTLauncher {
    function getLaunch(address token)
        external
        view
        returns (address creator, address pool, bytes32 poolId, address quote, uint64 createdAt);
    function venue() external view returns (address);
    function vaultOf(address token) external view returns (address);
}

interface ICTVenue {
    function feeRouter() external view returns (address);
}

interface ICTFeeRouter {
    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
}

interface ICTDividendVault {
    function claimFor(address holder) external returns (uint256, uint256);
}

interface ICTFactory {
    function onBind(address token) external;
}

/// @title CommunityTreasury - an OPT-IN, per-launch, holder-governed home for a creator's bundle allocation.
///
/// Instead of putting the bundle in creator-derived burner EOAs (whose keys live in the creator's browser and so can
/// never be restricted), the creator sends that allocation HERE. The tokens (and any USDC they earn or are sold for)
/// can only leave through a proposal that token HOLDERS pass:
///
///   propose -> votingDelay -> vote (votingPeriod) -> timelock -> execute (within executionWindow) -> else expired
///
/// Every proposal fixes its kind, amount, payee and (for a sale) a USDC floor up front; execution is permissionless and
/// pays ONLY that payee. There is no owner, no admin, no guardian, no upgrade path and no rescue function: the creator's
/// only special powers are to propose (not vote), cancel their own proposal, bind the launch once, and append to the
/// public disclosure.
///
/// ── VOTING: VOTE-ESCROW WITH TIMESTAMP CHECKPOINTS ──────────────────────────────────────
/// LaunchToken has no ERC20Votes checkpoints, so voting power comes from tokens LOCKED in this contract. Each lock /
/// unlock writes a timestamp checkpoint; a proposal's weight is read at its `snapshot` (= creation + votingDelay) and
/// votes may only be cast strictly AFTER the snapshot, so the value read is final.
///  - flash loans: a lock and unlock in one transaction share one timestamp, so the checkpoint nets to zero; and a
///    lock cannot be withdrawn for `votingDelay + votingPeriod` after it was last topped up anyway.
///  - borrowed votes (multi-block loans): the borrower must keep the tokens locked through a whole vote cycle, i.e.
///    carry the real price exposure; the timelock lets everyone else exit or counter-vote before execution.
///  - double voting: moving tokens after the snapshot adds no weight anywhere (the receiver's snapshot is fixed).
///  - the creator's own wallets: the creator and every declared insider (the creator's bundle/burner wallets) are
///    barred from locking, and the treasury's own balance never votes. Undeclared wallets cannot be detected on-chain;
///    the UI shows the declared list and the disclosure next to every vote.
///  - quorum: FOR votes must reach `quorumBps` of total supply AND exceed AGAINST.
///  - spend cap: one proposal can move at most `maxSpendBps` of the treasury's own tokens.
///
/// ── DIVIDENDS ──────────────────────────────────────────────────────────────────────────
/// The launch's ArcSplitVault pays holder dividends on this contract's whole balance (own + locked). `harvest()` claims
/// them and splits each claim pro-rata between the treasury (spendable by vote only) and the lockers (claimable), so
/// locking never costs a holder their dividends. Every lock / unlock / claim / execution harvests first.
contract CommunityTreasury is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Checkpoints for Checkpoints.Trace208;

    enum Kind {
        SellTokens, // sell `amount` tokens for >= `minUsdcOut` USDC, proceeds to `payee`
        SendTokens, // transfer `amount` tokens to `payee`
        SendUsdc // transfer `amount` USDC to `payee`
    }

    enum State {
        Pending,
        Active,
        Defeated,
        Queued,
        Executable,
        Executed,
        Canceled,
        Expired
    }

    struct Config {
        uint32 votingDelay;
        uint32 votingPeriod;
        uint32 timelock;
        uint32 executionWindow;
        uint16 quorumBps; // of total supply, FOR votes
        uint16 proposalThresholdBps; // of total supply, locked, to propose (the creator is always allowed)
        uint16 maxSpendBps; // of the treasury's own tokens, per proposal
    }

    struct Disclosure {
        string creatorName; // e.g. initials or a name
        string creatorRole;
        string bundleNote; // what the bundle is for
        string uri; // optional longer statement (ipfs/https)
    }

    struct Proposal {
        Kind kind;
        bool executed;
        bool canceled;
        address proposer;
        address payee;
        uint48 snapshot;
        uint48 voteEnd;
        uint48 eta;
        uint48 expiresAt;
        uint256 amount;
        uint256 minUsdcOut;
        uint256 quorumVotes;
        uint256 forVotes;
        uint256 againstVotes;
        bytes32 descriptionHash;
    }

    uint256 internal constant BPS = 10_000;
    uint256 internal constant MAG = 1e36;
    uint256 public constant MAX_INSIDERS = 200;
    uint256 internal constant MAX_TEXT = 280;
    uint256 internal constant MAX_URI = 512;

    uint32 public constant MIN_VOTING_DELAY = 1 hours;
    uint32 public constant MAX_VOTING_DELAY = 7 days;
    uint32 public constant MIN_VOTING_PERIOD = 1 days;
    uint32 public constant MAX_VOTING_PERIOD = 14 days;
    uint32 public constant MIN_TIMELOCK = 1 days;
    uint32 public constant MAX_TIMELOCK = 14 days;
    uint32 public constant MIN_EXECUTION_WINDOW = 1 days;
    uint32 public constant MAX_EXECUTION_WINDOW = 30 days;
    uint16 public constant MIN_QUORUM_BPS = 100; // 1%
    uint16 public constant MAX_QUORUM_BPS = 2_000; // 20%
    uint16 public constant MAX_PROPOSAL_THRESHOLD_BPS = 500; // 5%
    uint16 public constant MIN_MAX_SPEND_BPS = 500; // 5%

    bool private initialized;
    address public factory;
    address public launcher;
    address public creator;
    IERC20 public usdc;
    IERC20 public token; // 0 until bound
    address public venue;
    address public feeRouter;
    address public dividendVault;
    uint64 public createdAt;
    Config internal cfg;

    Disclosure internal disclosure_;
    bytes32 public disclosureHash;
    mapping(address => bool) public isInsider;
    address[] internal insiders;

    // ── escrow ──
    mapping(address => uint256) public lockedOf;
    mapping(address => uint64) public unlockableAt;
    mapping(address => Checkpoints.Trace208) internal lockCkpt;
    uint256 public totalLocked;

    // ── locker dividends (0 = USDC, 1 = token) ──
    uint256[2] public accPerLock;
    uint256[2] public reserved;
    mapping(address => uint256[2]) internal debt;
    mapping(address => uint256[2]) internal owed;

    Proposal[] internal proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    error Auth();
    error AlreadyInitialized();
    error BadConfig();
    error BadDisclosure();
    error BadInsider();
    error NotBound();
    error AlreadyBound();
    error BadLaunch();
    error NoVotingRights();
    error Locked();
    error BadAmount();
    error BadPayee();
    error BelowThreshold();
    error OverSpendCap();
    error WrongState();
    error AlreadyVoted();
    error NoWeight();
    error Slippage();
    error NoSellRoute();

    event Initialized(address indexed creator, address indexed launcher, Config config, address[] insiders);
    event DisclosureSet(
        address indexed creator,
        bytes32 indexed hash,
        string creatorName,
        string creatorRole,
        string bundleNote,
        string uri,
        bool amended
    );
    event InsiderAdded(address indexed wallet);
    event Bound(address indexed token, address venue, address feeRouter, address dividendVault);
    event Deposited(address indexed from, address indexed asset, uint256 amount);
    event LockChanged(address indexed holder, uint256 newLocked, uint64 unlockableAt, bool increased);
    event Harvested(uint256 usdcIn, uint256 tokenIn, uint256 usdcToLockers, uint256 tokenToLockers);
    event RewardsClaimed(address indexed holder, uint256 usdcAmt, uint256 tokenAmt);
    event ProposalCreated(
        uint256 indexed id,
        address indexed proposer,
        Kind kind,
        address indexed payee,
        uint256 amount,
        uint256 minUsdcOut,
        uint48 snapshot,
        uint48 voteEnd,
        uint48 eta,
        uint48 expiresAt,
        string description
    );
    event VoteCast(uint256 indexed id, address indexed voter, bool support, uint256 weight);
    event ProposalCanceled(uint256 indexed id, address indexed by);
    event ProposalExecuted(
        uint256 indexed id, Kind kind, address indexed payee, uint256 tokensOut, uint256 usdcToPayee
    );

    constructor() {
        initialized = true; // the implementation itself can never be initialised; clones start fresh
    }

    // ── setup ──────────────────────────────────────────────────────────────────────────

    /// @notice Called once by the factory in the clone's creation transaction. `token_` may be 0 (bind after a
    /// `launchAndBundle` that disperses to this address), else it is bound now under the same launch check.
    function initialize(
        address creator_,
        address launcher_,
        address usdc_,
        address token_,
        Config calldata c,
        Disclosure calldata d,
        address[] calldata insiders_
    ) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        if (creator_ == address(0) || launcher_ == address(0) || usdc_ == address(0)) revert BadConfig();
        _checkConfig(c);
        if (insiders_.length > MAX_INSIDERS) revert BadInsider();
        factory = msg.sender;
        creator = creator_;
        launcher = launcher_;
        usdc = IERC20(usdc_);
        createdAt = uint64(block.timestamp);
        cfg = c;
        isInsider[creator_] = true;
        insiders.push(creator_);
        for (uint256 i; i < insiders_.length; ++i) {
            address a = insiders_[i];
            if (a == address(0) || a == address(this)) revert BadInsider();
            if (isInsider[a]) continue;
            isInsider[a] = true;
            insiders.push(a);
        }
        emit Initialized(creator_, launcher_, c, insiders);
        _setDisclosure(d, false);
        if (token_ != address(0)) _bind(token_);
    }

    /// @notice Bind the launch this treasury governs. Creator-only, once; the token must be a launch of `launcher`
    /// whose recorded creator is this treasury's creator, launched no earlier than this treasury was created.
    function bind(address token_) external {
        if (msg.sender != creator) revert Auth();
        _bind(token_);
    }

    /// @notice Declare more insider wallets (e.g. bundle wallets added later). Append-only: never removable.
    function addInsiders(address[] calldata more) external {
        if (msg.sender != creator) revert Auth();
        if (insiders.length + more.length > MAX_INSIDERS + 1) revert BadInsider();
        for (uint256 i; i < more.length; ++i) {
            address a = more[i];
            if (a == address(0) || a == address(this)) revert BadInsider();
            if (isInsider[a]) continue;
            if (lockedOf[a] != 0) revert BadInsider(); // cannot retro-bar a live lock; disclose it instead
            isInsider[a] = true;
            insiders.push(a);
            emit InsiderAdded(a);
        }
    }

    /// @notice Replace the displayed disclosure. Append-only in the log: every version stays in `DisclosureSet` events.
    function amendDisclosure(Disclosure calldata d) external {
        if (msg.sender != creator) revert Auth();
        _setDisclosure(d, true);
    }

    /// @notice Explicit, event-logged funding (plain ERC-20 transfers in also count as treasury funds).
    function deposit(address asset, uint256 amount) external nonReentrant {
        if (address(token) == address(0)) revert NotBound();
        if (asset != address(token) && asset != address(usdc)) revert BadAmount();
        if (amount == 0) revert BadAmount();
        uint256 b0 = IERC20(asset).balanceOf(address(this));
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, asset, IERC20(asset).balanceOf(address(this)) - b0);
    }

    // ── escrow ─────────────────────────────────────────────────────────────────────────

    function lock(uint256 amount) external nonReentrant {
        if (address(token) == address(0)) revert NotBound();
        if (isInsider[msg.sender]) revert NoVotingRights();
        if (amount == 0) revert BadAmount();
        _harvest();
        _settle(msg.sender);
        uint256 b0 = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = token.balanceOf(address(this)) - b0;
        uint256 nl = lockedOf[msg.sender] + got;
        lockedOf[msg.sender] = nl;
        totalLocked += got;
        lockCkpt[msg.sender].push(uint48(block.timestamp), SafeCast.toUint208(nl));
        uint64 until = uint64(block.timestamp) + cfg.votingDelay + cfg.votingPeriod;
        unlockableAt[msg.sender] = until;
        _resetDebt(msg.sender);
        emit LockChanged(msg.sender, nl, until, true);
    }

    function unlock(uint256 amount) external nonReentrant {
        if (block.timestamp < unlockableAt[msg.sender]) revert Locked();
        uint256 cur = lockedOf[msg.sender];
        if (amount == 0 || amount > cur) revert BadAmount();
        _harvest();
        _settle(msg.sender);
        uint256 nl = cur - amount;
        lockedOf[msg.sender] = nl;
        totalLocked -= amount;
        lockCkpt[msg.sender].push(uint48(block.timestamp), SafeCast.toUint208(nl));
        _resetDebt(msg.sender);
        token.safeTransfer(msg.sender, amount);
        emit LockChanged(msg.sender, nl, unlockableAt[msg.sender], false);
    }

    /// @notice Pull this contract's holder dividends from the launch's split vault and split them between the
    /// treasury and the lockers. Permissionless; never reverts on a missing / failing vault.
    function harvest() external nonReentrant {
        _harvest();
    }

    function claimRewards() external nonReentrant returns (uint256 q, uint256 t) {
        _harvest();
        _settle(msg.sender);
        _resetDebt(msg.sender);
        q = owed[msg.sender][0];
        t = owed[msg.sender][1];
        owed[msg.sender][0] = 0;
        owed[msg.sender][1] = 0;
        reserved[0] -= q;
        reserved[1] -= t;
        if (q != 0) usdc.safeTransfer(msg.sender, q);
        if (t != 0) token.safeTransfer(msg.sender, t);
        emit RewardsClaimed(msg.sender, q, t);
    }

    // ── governance ─────────────────────────────────────────────────────────────────────

    function propose(Kind kind, uint256 amount, uint256 minUsdcOut, address payee, string calldata description)
        external
        returns (uint256 id)
    {
        if (address(token) == address(0)) revert NotBound();
        if (amount == 0) revert BadAmount();
        if (payee == address(0) || payee == address(this) || payee == address(token)) revert BadPayee();
        if (kind == Kind.SellTokens && minUsdcOut == 0) revert Slippage(); // a sale must carry a price floor
        if (kind != Kind.SellTokens && minUsdcOut != 0) revert BadAmount();
        if (msg.sender != creator && lockedOf[msg.sender] < _threshold()) revert BelowThreshold();
        if (kind == Kind.SendUsdc) {
            if (amount > ownedUsdc()) revert BadAmount();
        } else if (amount > _spendCap()) {
            revert OverSpendCap();
        }
        Config memory c = cfg;
        uint48 snap = uint48(block.timestamp) + c.votingDelay;
        uint48 end = snap + c.votingPeriod;
        uint48 eta = end + c.timelock;
        uint48 exp = eta + c.executionWindow;
        id = proposals.length;
        proposals.push(
            Proposal({
                kind: kind,
                executed: false,
                canceled: false,
                proposer: msg.sender,
                payee: payee,
                snapshot: snap,
                voteEnd: end,
                eta: eta,
                expiresAt: exp,
                amount: amount,
                minUsdcOut: minUsdcOut,
                quorumVotes: (token.totalSupply() * c.quorumBps) / BPS,
                forVotes: 0,
                againstVotes: 0,
                descriptionHash: keccak256(bytes(description))
            })
        );
        emit ProposalCreated(id, msg.sender, kind, payee, amount, minUsdcOut, snap, end, eta, exp, description);
    }

    function castVote(uint256 id, bool support) external returns (uint256 weight) {
        if (state(id) != State.Active) revert WrongState();
        if (hasVoted[id][msg.sender]) revert AlreadyVoted();
        Proposal storage p = proposals[id];
        weight = lockCkpt[msg.sender].upperLookupRecent(p.snapshot);
        if (weight == 0) revert NoWeight();
        hasVoted[id][msg.sender] = true;
        if (support) p.forVotes += weight;
        else p.againstVotes += weight;
        emit VoteCast(id, msg.sender, support, weight);
    }

    /// @notice The proposer may cancel any time before execution; anyone may cancel a non-creator proposal whose
    /// proposer has since dropped below the proposal threshold (propose-then-unlock spam).
    function cancel(uint256 id) external {
        State s = state(id);
        if (s == State.Executed || s == State.Canceled || s == State.Expired || s == State.Defeated) revert WrongState();
        Proposal storage p = proposals[id];
        if (msg.sender != p.proposer) {
            if (p.proposer == creator || lockedOf[p.proposer] >= _threshold()) revert Auth();
        }
        p.canceled = true;
        emit ProposalCanceled(id, msg.sender);
    }

    /// @notice Permissionless. Pays only the proposal's fixed payee.
    function execute(uint256 id) external nonReentrant {
        _execute(id, 0);
    }

    /// @notice As `execute`, with a TIGHTER sale floor than the proposal's (never a looser one): lets an honest executor
    /// price a sale at the live quote instead of the voted minimum, so a sandwich cannot push it down to that minimum.
    function executeAtLeast(uint256 id, uint256 minUsdcOut) external nonReentrant {
        _execute(id, minUsdcOut);
    }

    function _execute(uint256 id, uint256 tighterMin) private {
        if (state(id) != State.Executable) revert WrongState();
        Proposal storage p = proposals[id];
        p.executed = true;
        _harvest();
        uint256 amount = p.amount;
        address payee = p.payee;
        uint256 tokensOut;
        uint256 usdcOut;
        if (p.kind == Kind.SendUsdc) {
            if (amount > ownedUsdc()) revert BadAmount();
            usdcOut = amount;
            usdc.safeTransfer(payee, amount);
        } else {
            if (amount > _spendCap()) revert OverSpendCap();
            if (p.kind == Kind.SendTokens) {
                tokensOut = amount;
                token.safeTransfer(payee, amount);
            } else {
                uint256 floor = p.minUsdcOut > tighterMin ? p.minUsdcOut : tighterMin;
                (tokensOut, usdcOut) = _sell(amount, floor);
                usdc.safeTransfer(payee, usdcOut);
            }
        }
        emit ProposalExecuted(id, p.kind, payee, tokensOut, usdcOut);
    }

    // ── views ──────────────────────────────────────────────────────────────────────────

    function state(uint256 id) public view returns (State) {
        Proposal storage p = proposals[id];
        if (p.executed) return State.Executed;
        if (p.canceled) return State.Canceled;
        uint256 nowTs = block.timestamp;
        if (nowTs <= p.snapshot) return State.Pending;
        if (nowTs <= p.voteEnd) return State.Active;
        if (p.forVotes <= p.againstVotes || p.forVotes < p.quorumVotes) return State.Defeated;
        if (nowTs < p.eta) return State.Queued;
        if (nowTs <= p.expiresAt) return State.Executable;
        return State.Expired;
    }

    function getProposal(uint256 id) external view returns (Proposal memory) {
        return proposals[id];
    }

    function proposalCount() external view returns (uint256) {
        return proposals.length;
    }

    function config() external view returns (Config memory) {
        return cfg;
    }

    function disclosure() external view returns (Disclosure memory) {
        return disclosure_;
    }

    function insiderList() external view returns (address[] memory) {
        return insiders;
    }

    /// Voting weight of `who` at timestamp `ts` (the value a proposal with that snapshot reads).
    function votesAt(address who, uint48 ts) external view returns (uint256) {
        return lockCkpt[who].upperLookupRecent(ts);
    }

    /// The treasury's own tokens: balance minus holders' locks and their unclaimed token dividends.
    function ownedTokens() public view returns (uint256) {
        if (address(token) == address(0)) return 0;
        return token.balanceOf(address(this)) - totalLocked - reserved[1];
    }

    function ownedUsdc() public view returns (uint256) {
        return usdc.balanceOf(address(this)) - reserved[0];
    }

    /// Claimable locker dividends of `who` (as of the last harvest).
    function rewardsOf(address who) external view returns (uint256 q, uint256 t) {
        uint256 l = lockedOf[who];
        q = owed[who][0] + (l * accPerLock[0]) / MAG - debt[who][0];
        t = owed[who][1] + (l * accPerLock[1]) / MAG - debt[who][1];
    }

    function proposalThreshold() external view returns (uint256) {
        return address(token) == address(0) ? 0 : _threshold();
    }

    // ── internals ──────────────────────────────────────────────────────────────────────

    function _checkConfig(Config calldata c) private pure {
        if (c.votingDelay < MIN_VOTING_DELAY || c.votingDelay > MAX_VOTING_DELAY) revert BadConfig();
        if (c.votingPeriod < MIN_VOTING_PERIOD || c.votingPeriod > MAX_VOTING_PERIOD) revert BadConfig();
        if (c.timelock < MIN_TIMELOCK || c.timelock > MAX_TIMELOCK) revert BadConfig();
        if (c.executionWindow < MIN_EXECUTION_WINDOW || c.executionWindow > MAX_EXECUTION_WINDOW) revert BadConfig();
        if (c.quorumBps < MIN_QUORUM_BPS || c.quorumBps > MAX_QUORUM_BPS) revert BadConfig();
        if (c.proposalThresholdBps > MAX_PROPOSAL_THRESHOLD_BPS) revert BadConfig();
        if (c.maxSpendBps < MIN_MAX_SPEND_BPS || c.maxSpendBps > BPS) revert BadConfig();
    }

    function _setDisclosure(Disclosure calldata d, bool amended) private {
        if (
            bytes(d.creatorName).length > MAX_TEXT || bytes(d.creatorRole).length > MAX_TEXT
                || bytes(d.bundleNote).length > MAX_TEXT || bytes(d.uri).length > MAX_URI
        ) revert BadDisclosure();
        disclosure_ = d;
        bytes32 h = keccak256(abi.encode(d.creatorName, d.creatorRole, d.bundleNote, d.uri));
        disclosureHash = h;
        emit DisclosureSet(creator, h, d.creatorName, d.creatorRole, d.bundleNote, d.uri, amended);
    }

    function _bind(address token_) private {
        if (address(token) != address(0)) revert AlreadyBound();
        if (token_ == address(0)) revert BadLaunch();
        ICTLauncher l = ICTLauncher(launcher);
        (address lc,,,, uint64 at) = l.getLaunch(token_);
        if (lc != creator || at < createdAt) revert BadLaunch();
        address v = l.venue();
        address fr = v == address(0) ? address(0) : ICTVenue(v).feeRouter();
        address dv;
        try l.vaultOf(token_) returns (address x) {
            dv = x;
        } catch {}
        token = IERC20(token_);
        venue = v;
        feeRouter = fr;
        dividendVault = dv;
        ICTFactory(factory).onBind(token_);
        emit Bound(token_, v, fr, dv);
    }

    function _threshold() private view returns (uint256) {
        return (token.totalSupply() * cfg.proposalThresholdBps) / BPS;
    }

    function _spendCap() private view returns (uint256) {
        return (ownedTokens() * cfg.maxSpendBps) / BPS;
    }

    function _sell(uint256 amount, uint256 minOut) private returns (uint256 tokensOut, uint256 got) {
        address fr = feeRouter;
        address v = venue;
        if (fr == address(0) || v == address(0)) revert NoSellRoute();
        uint256 t0 = token.balanceOf(address(this));
        uint256 q0 = usdc.balanceOf(address(this));
        token.forceApprove(v, amount); // the venue pulls from the seller (this) on v4Sell
        ICTFeeRouter(fr).v4Sell(v, address(token), amount, minOut, address(this), block.timestamp);
        token.forceApprove(v, 0);
        tokensOut = t0 - token.balanceOf(address(this)); // MEASURED, never the router's word
        got = usdc.balanceOf(address(this)) - q0;
        if (tokensOut > amount) revert BadAmount();
        if (got < minOut) revert Slippage();
    }

    function _harvest() private {
        address dv = dividendVault;
        if (dv == address(0)) return;
        uint256 basis = token.balanceOf(address(this)) - reserved[1]; // own + locked, before the claim
        uint256 q0 = usdc.balanceOf(address(this));
        uint256 t0 = token.balanceOf(address(this));
        try ICTDividendVault(dv).claimFor(address(this)) {} catch {
            return;
        }
        uint256 q = usdc.balanceOf(address(this)) - q0;
        uint256 t = token.balanceOf(address(this)) - t0;
        if (q == 0 && t == 0) return;
        uint256 lq;
        uint256 lt;
        uint256 tl = totalLocked;
        if (tl != 0 && basis != 0) {
            lq = (q * tl) / basis;
            lt = (t * tl) / basis;
            accPerLock[0] += (lq * MAG) / tl;
            accPerLock[1] += (lt * MAG) / tl;
            reserved[0] += lq;
            reserved[1] += lt;
        }
        emit Harvested(q, t, lq, lt);
    }

    function _settle(address who) private {
        uint256 l = lockedOf[who];
        if (l == 0) return;
        owed[who][0] += (l * accPerLock[0]) / MAG - debt[who][0];
        owed[who][1] += (l * accPerLock[1]) / MAG - debt[who][1];
    }

    function _resetDebt(address who) private {
        uint256 l = lockedOf[who];
        debt[who][0] = (l * accPerLock[0]) / MAG;
        debt[who][1] = (l * accPerLock[1]) / MAG;
    }
}
