// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IArcSplitHook {
    function redeemEscrow(address currency, address to) external returns (uint256);
}

interface IArcSplitLauncher {
    function locker() external view returns (address);
    function feeRecipient() external view returns (address);
}

/// @title ArcSplitVaultExpiry - ArcSplitVault + a DISCLOSED 90-day claim window (ArcV4LauncherAS launches from
/// 2026-10-24 on; every earlier launch keeps the original ArcSplitVault and its terms).
///
/// THE ONE ADDITION: each holder has a claim clock (`clockOf`), started when they first become an eligible holder and
/// restarted by every claim of theirs (`claim`, or anyone's `claimFor` - which always pays the holder). Once a holder
/// has gone CLAIM_WINDOW (90 days) without a claim, ANYONE may call `sweepExpired(holder)`: the holder's unclaimed
/// dividends go to the launcher's platform fee wallet (`launcher.feeRecipient()`, never the caller) and the clock
/// restarts, so what accrues afterwards gets a fresh 90 days. Nothing else changes: shares, the split, the creator /
/// takeover rules are ArcSplitVault's, line for line.
///
/// Original ArcSplitVault notes follow.
/// ArcSplitVault - the creator-tax splitter of an ArcV4LauncherSplit launch (one EIP-1167 clone per token).
///
/// The launch token's `treasury()` (and `distributor`) is this vault, so ArcFeeHook pays the creator's cut of every
/// swap here: USDC in kind, launch-token cuts escrowed on the hook (pulled by `distribute`). `distribute` splits
/// everything that arrived since the last round:
///   * `holdersBps`   -> holder dividends, RewardsVault-style magnified dividend-per-share over ELIGIBLE balances
///                       (the token reports every balance change through `setBalance`); claimable via `claim`;
///   * `marketingBps` -> the marketing wallet;
///   * the rest       -> the creator (or the platform-set `payee`, TimelockLocker receiver power, as RewardsVault).
/// Same rules as src/RewardsVault.sol: the creator owns the split (`setSplit` / `setMarketing` / `setCreator`, as
/// the old pad allowed), the platform owns the exclusions set at launch, and the holders' slice of a round with no
/// eligible holders (< MIN_ACCRUE_SHARES) goes to the creator. ONE CHANGE: a creator / marketing / payee transfer
/// that fails (Circle-blocklisted USDC recipient) is ESCROWED here (`owedOf`, `redeemOwed`) instead of reverting, so
/// one blocked wallet never freezes the holders' dividends or anyone else's share.
contract ArcSplitVaultExpiry {
    uint256 internal constant MAG = 2 ** 128;
    /// 1M tokens (0.1% of supply): keeps magPerShare bounded for the launch-token bucket.
    uint256 public constant MIN_ACCRUE_SHARES = 1_000_000 ether;
    uint16 internal constant BPS = 10_000;

    address public launcher;
    IERC20 public token;
    IERC20 public quote;
    address public hook;
    address public creator;
    address public marketing;
    address public payee;
    uint16 public holdersBps;
    uint16 public marketingBps;

    mapping(address => bool) public excluded;
    mapping(address => bool) public systemExcluded;
    mapping(address => uint256) public sharesOf;
    uint256 public totalShares;

    /// asset 0 = quote (USDC), 1 = the launch token
    uint256[2] public magPerShare;
    mapping(address => int256)[2] internal corr;
    mapping(address => uint256)[2] internal withdrawn;
    uint256[2] public reserved; // owed to holders, unclaimed
    uint256[2] public owedTotal; // escrowed for blocked creator / marketing / payee
    mapping(address => uint256)[2] internal owed;

    uint256 private _lock;

    /// A creator-armed, disclosed COMMUNITY-TAKEOVER handoff (the governance / abandonment path). APPENDED at the end
    /// of storage so no existing slot shifts (this vault is an EIP-1167 clone target shared with other v2 launchers).
    /// The creator arms a delayed, cancelable move to `successor`; after `executeAfter` ANYONE may finalize it. No
    /// platform/launcher path can arm or execute it - only the current creator can, and the terms are fully on-chain.
    struct Takeover {
        address successor;
        uint64 executeAfter;
        bool moveMarketing;
    }
    Takeover public takeover;
    /// The governance notice period an armed takeover must wait before anyone can finalize it.
    uint64 public constant MIN_TAKEOVER_DELAY = 2 days;

    /// How long a holder's dividends wait for a claim before they may be swept to the platform.
    uint64 public constant CLAIM_WINDOW = 90 days;
    /// When each holder's claim clock last (re)started: first eligible holding, then every claim / sweep. 0 = never held.
    mapping(address => uint64) public clockOf;
    uint64 public constant MAX_TAKEOVER_DELAY = 30 days;

    event Initialized(address indexed token, address creator, address marketing, uint16 holdersBps, uint16 marketingBps);
    event Distributed(uint8 indexed asset, uint256 toHolders, uint256 toMarketing, uint256 toCreator);
    event Claimed(address indexed holder, uint256 quoteAmount, uint256 tokenAmount);
    event Escrowed(address indexed to, uint8 indexed asset, uint256 amount);
    event OwedRedeemed(address indexed to, uint8 indexed asset, uint256 amount);
    event SplitUpdated(uint16 holdersBps, uint16 marketingBps, address marketing);
    event ExclusionSet(address indexed account, bool excluded);
    event PayeeSet(address oldPayee, address newPayee);
    /// TRANSPARENT COMMUNITY TAKEOVER (CTO): the public, holder-visible record of a creator-tax handoff. The creator
    /// recipient (and, when `movedMarketing`, the marketing recipient) moved from `oldCreator` to `newCreator`; `by`
    /// triggered it (the creator for a voluntary move, or anyone finalizing a creator-armed governance handoff);
    /// `reason` is a free-text disclosure. Only the creator's cut of FUTURE swaps moves: never a fee raise, never a
    /// change to the holders'/marketing split bps, never an LP move.
    event CreatorReassigned(
        address indexed oldCreator, address indexed newCreator, address by, bool movedMarketing, string reason
    );
    event TakeoverArmed(address indexed successor, uint64 executeAfter, bool moveMarketing);
    event TakeoverCancelled(address indexed successor);
    /// A holder's unclaimed dividends, idle past the claim window, sent to the platform fee wallet.
    event DividendsExpired(address indexed holder, address indexed to, uint256 quoteAmount, uint256 tokenAmount);

    error Auth();
    error BadSplit();
    error Zero();
    error Reentrant();
    error AlreadyInitialized();
    error BadTakeover();
    error NoTakeover();
    error TakeoverNotReady();
    error NotExpired();

    modifier nonReentrant() {
        if (_lock == 1) revert Reentrant();
        _lock = 1;
        _;
        _lock = 0;
    }

    modifier onlyCreator() {
        if (msg.sender != creator) revert Auth();
        _;
    }

    /// The implementation is never usable itself.
    constructor() {
        launcher = address(1);
    }

    function initialize(
        address token_,
        address quote_,
        address hook_,
        address creator_,
        address marketing_,
        uint16 holdersBps_,
        uint16 marketingBps_,
        address[] calldata exclude
    ) external {
        if (launcher != address(0)) revert AlreadyInitialized();
        if (token_ == address(0) || quote_ == address(0) || creator_ == address(0)) revert Zero();
        if (uint256(holdersBps_) + marketingBps_ > BPS) revert BadSplit();
        launcher = msg.sender;
        token = IERC20(token_);
        quote = IERC20(quote_);
        hook = hook_;
        creator = creator_;
        marketing = marketing_ == address(0) ? creator_ : marketing_;
        holdersBps = holdersBps_;
        marketingBps = marketingBps_;
        excluded[creator_] = true;
        excluded[marketing] = true;
        _sys(address(this));
        _sys(msg.sender);
        _sys(0x000000000000000000000000000000000000dEaD);
        for (uint256 i; i < exclude.length; ++i) {
            _sys(exclude[i]);
        }
        emit Initialized(token_, creator_, marketing, holdersBps_, marketingBps_);
    }

    function _sys(address a) private {
        systemExcluded[a] = true;
        excluded[a] = true;
    }

    // ── shares ────────────────────────────────────────────────────────────────────────

    function setBalance(address a, uint256 newBal) external {
        if (msg.sender != address(token)) revert Auth();
        if (excluded[a]) return;
        _resize(a, newBal);
    }

    /// @notice Launcher-only (the platform), as RewardsVault.setExcluded.
    function setExcluded(address a, bool v) external {
        if (msg.sender != launcher) revert Auth();
        systemExcluded[a] = v;
        if (excluded[a] == v) return;
        excluded[a] = v;
        emit ExclusionSet(a, v);
        _resize(a, v ? 0 : token.balanceOf(a));
    }

    function _resize(address a, uint256 newBal) private {
        uint256 cur = sharesOf[a];
        if (newBal == cur) return;
        if (cur == 0 && clockOf[a] == 0) clockOf[a] = uint64(block.timestamp); // first eligible holding starts the clock
        if (newBal > cur) {
            uint256 d = newBal - cur;
            totalShares += d;
            corr[0][a] -= int256(magPerShare[0] * d);
            corr[1][a] -= int256(magPerShare[1] * d);
        } else {
            uint256 d = cur - newBal;
            totalShares -= d;
            corr[0][a] += int256(magPerShare[0] * d);
            corr[1][a] += int256(magPerShare[1] * d);
        }
        sharesOf[a] = newBal;
    }

    // ── the 90-day claim window ──────────────────────────────────────────────────────

    /// @notice When `holder`'s current unclaimed dividends become sweepable (0 = no clock: never an eligible holder).
    function expiresAt(address holder) public view returns (uint256) {
        uint64 c = clockOf[holder];
        return c == 0 ? 0 : uint256(c) + CLAIM_WINDOW;
    }

    /// @notice Permissionless: once `holder` has gone CLAIM_WINDOW without claiming, send their unclaimed dividends to
    /// the platform fee wallet (never the caller) and restart their clock. Reverts before the window ends.
    function sweepExpired(address holder) external nonReentrant returns (uint256 q, uint256 t) {
        uint256 at = expiresAt(holder);
        if (at == 0 || block.timestamp < at) revert NotExpired();
        _distribute();
        q = withdrawableOf(holder, 0);
        t = withdrawableOf(holder, 1);
        clockOf[holder] = uint64(block.timestamp);
        address to = IArcSplitLauncher(launcher).feeRecipient();
        if (to == address(0)) revert Zero();
        if (q != 0) {
            withdrawn[0][holder] += q;
            reserved[0] -= q;
            _pay(to, 0, quote, q); // a blocked platform wallet is escrowed (owedOf), never a revert
        }
        if (t != 0) {
            withdrawn[1][holder] += t;
            reserved[1] -= t;
            _pay(to, 1, token, t);
        }
        emit DividendsExpired(holder, to, q, t);
    }

    // ── the split ─────────────────────────────────────────────────────────────────────

    function creatorBps() external view returns (uint16) {
        return BPS - holdersBps - marketingBps;
    }

    /// @notice Pull the hook's escrowed cuts and split everything new. Permissionless; never reverts on a
    /// blocked payee (escrowed instead).
    function distribute() external nonReentrant {
        _distribute();
    }

    function _distribute() private {
        address h = hook;
        if (h != address(0)) {
            try IArcSplitHook(h).redeemEscrow(address(quote), address(this)) {} catch {}
            try IArcSplitHook(h).redeemEscrow(address(token), address(this)) {} catch {}
        }
        _split(0, quote);
        _split(1, token);
    }

    function _split(uint8 i, IERC20 asset) private {
        uint256 bal = asset.balanceOf(address(this));
        uint256 held = reserved[i] + owedTotal[i];
        if (bal <= held) return;
        uint256 amt = bal - held;
        uint256 mkt = (amt * marketingBps) / BPS;
        uint256 hol;
        if (totalShares >= MIN_ACCRUE_SHARES) {
            hol = (amt * holdersBps) / BPS;
            if (hol != 0) {
                magPerShare[i] += (hol * MAG) / totalShares;
                reserved[i] += hol;
            }
        }
        uint256 cre = amt - mkt - hol;
        if (mkt != 0) _pay(marketing, i, asset, mkt);
        if (cre != 0) _pay(_creatorTo(), i, asset, cre);
        emit Distributed(i, hol, mkt, cre);
    }

    function _pay(address to, uint8 i, IERC20 asset, uint256 amt) private {
        (bool ok, bytes memory ret) = address(asset).call(abi.encodeCall(IERC20.transfer, (to, amt)));
        if (ok && (ret.length == 0 || abi.decode(ret, (bool)))) return;
        owed[i][to] += amt;
        owedTotal[i] += amt;
        emit Escrowed(to, i, amt);
    }

    /// @notice Pay `to` what was escrowed for it (reverts while it still cannot receive). Permissionless.
    function redeemOwed(address to, uint8 i) external nonReentrant returns (uint256 amt) {
        amt = owed[i][to];
        if (amt == 0) return 0;
        owed[i][to] = 0;
        owedTotal[i] -= amt;
        IERC20 asset = i == 0 ? quote : token;
        if (!asset.transfer(to, amt)) revert Zero();
        emit OwedRedeemed(to, i, amt);
    }

    function owedOf(address who, uint8 i) external view returns (uint256) {
        return owed[i][who];
    }

    // ── holder claims ─────────────────────────────────────────────────────────────────

    function withdrawableOf(address a, uint8 i) public view returns (uint256) {
        int256 acc = int256(magPerShare[i] * sharesOf[a]) + corr[i][a];
        if (acc <= 0) return 0;
        uint256 total = uint256(acc) / MAG;
        uint256 w = withdrawn[i][a];
        return total > w ? total - w : 0;
    }

    /// @notice USDC and launch-token dividends of `a` (excluding what an un-run `distribute` would add).
    function claimableOf(address a) external view returns (uint256 quoteAmt, uint256 tokenAmt) {
        return (withdrawableOf(a, 0), withdrawableOf(a, 1));
    }

    function claim() external nonReentrant returns (uint256, uint256) {
        return _claim(msg.sender);
    }

    /// @notice Claim on `holder`'s behalf; the payout lands on `holder`, never on the caller.
    function claimFor(address holder) external nonReentrant returns (uint256, uint256) {
        return _claim(holder);
    }

    function _claim(address holder) private returns (uint256 q, uint256 t) {
        _distribute();
        if (clockOf[holder] != 0) clockOf[holder] = uint64(block.timestamp); // any claim restarts the 90 days
        q = withdrawableOf(holder, 0);
        t = withdrawableOf(holder, 1);
        if (q != 0) {
            withdrawn[0][holder] += q;
            reserved[0] -= q;
            if (!quote.transfer(holder, q)) revert Zero();
        }
        if (t != 0) {
            withdrawn[1][holder] += t;
            reserved[1] -= t;
            if (!token.transfer(holder, t)) revert Zero();
        }
        if (q != 0 || t != 0) emit Claimed(holder, q, t);
    }

    // ── creator config (as RewardsVault: the creator owns the split) ────────────────────────

    function setSplit(uint16 holdersBps_, uint16 marketingBps_) external onlyCreator {
        if (uint256(holdersBps_) + marketingBps_ > BPS) revert BadSplit();
        holdersBps = holdersBps_;
        marketingBps = marketingBps_;
        emit SplitUpdated(holdersBps_, marketingBps_, marketing);
    }

    function setMarketing(address m) external onlyCreator {
        if (m == address(0)) revert Zero();
        address old = marketing;
        marketing = m;
        _rotateExcluded(old, m);
        emit SplitUpdated(holdersBps, marketingBps, m);
    }

    function setCreator(address c) external onlyCreator {
        if (c == address(0)) revert Zero();
        address old = creator;
        creator = c;
        _rotateExcluded(old, c);
    }

    // ── TRANSPARENT COMMUNITY TAKEOVER (CTO) ────────────────────────────────────────────
    // A DISCLOSED, holder-visible handoff of this launch's creator-tax recipient. It redirects the CREATOR'S cut of
    // future swaps to a new owner and NOTHING else: it never raises a fee (the hook's fixed-at-launch rates and 10%/
    // side cap are untouched), never reassigns the PLATFORM fee or the holders'/marketing split bps, and never moves
    // the pool's locked/burned LP. Every move emits the public CreatorReassigned record - no covert path exists. Two
    // authorizations only: (1) the current creator reassigns now (voluntary), or (2) the current creator ARMS a
    // delayed, cancelable, disclosed handoff that ANYONE may finalize after the notice period (the governance /
    // abandonment path). Neither the platform nor the launcher has any unilateral power here.

    /// @notice VOLUNTARY: the current creator hands the creator-tax recipient (and, when `moveMarketing`, the marketing
    /// recipient) to `newCreator` now, with a public `reason`. Clears any armed takeover.
    function reassignCreator(address newCreator, bool moveMarketing, string calldata reason) external onlyCreator {
        if (newCreator == creator) revert BadTakeover();
        _reassign(newCreator, moveMarketing, msg.sender, reason);
        if (takeover.successor != address(0)) delete takeover;
    }

    /// @notice GOVERNANCE/ABANDONMENT: the current creator ARMS a disclosed handoff to `successor`, finalizable by
    /// ANYONE after `delaySecs` (the public notice period, [2d, 30d]). Re-arming overwrites the pending one.
    function armTakeover(address successor, uint64 delaySecs, bool moveMarketing) external onlyCreator {
        if (successor == address(0) || successor == creator) revert BadTakeover();
        if (delaySecs < MIN_TAKEOVER_DELAY || delaySecs > MAX_TAKEOVER_DELAY) revert BadTakeover();
        uint64 executeAfter = uint64(block.timestamp) + delaySecs;
        takeover = Takeover({successor: successor, executeAfter: executeAfter, moveMarketing: moveMarketing});
        emit TakeoverArmed(successor, executeAfter, moveMarketing);
    }

    /// @notice The current creator cancels a pending armed takeover before it is finalized.
    function cancelTakeover() external onlyCreator {
        address s = takeover.successor;
        if (s == address(0)) revert NoTakeover();
        delete takeover;
        emit TakeoverCancelled(s);
    }

    /// @notice Finalize a creator-armed takeover once its public notice period has elapsed. Permissionless: anyone may
    /// execute the creator's disclosed, delayed handoff - no special power for the platform or launcher.
    function executeTakeover() external {
        Takeover memory t = takeover;
        if (t.successor == address(0)) revert NoTakeover();
        if (block.timestamp < t.executeAfter) revert TakeoverNotReady();
        delete takeover;
        _reassign(t.successor, t.moveMarketing, msg.sender, "community-takeover");
    }

    /// Move the creator recipient (+ optional marketing) and emit the public record. Identical recipient-rotation
    /// rules to setCreator / setMarketing; only the creator's cut of future swaps moves.
    function _reassign(address newCreator, bool moveMarketing, address by, string memory reason) private {
        if (newCreator == address(0)) revert Zero();
        address old = creator;
        creator = newCreator;
        _rotateExcluded(old, newCreator);
        if (moveMarketing) {
            address oldM = marketing;
            marketing = newCreator;
            _rotateExcluded(oldM, newCreator);
            emit SplitUpdated(holdersBps, marketingBps, newCreator);
        }
        emit CreatorReassigned(old, newCreator, by, moveMarketing, reason);
    }

    /// @notice PLATFORM RECEIVER POWER: the pad's TimelockLocker reassigns the creator's slice (0 = creator).
    function setPayee(address p) external {
        if (msg.sender != IArcSplitLauncher(launcher).locker()) revert Auth();
        if (p == address(this)) revert Zero();
        address old = payee;
        payee = p;
        if (p != address(0)) _rotateExcluded(old, p);
        else if (old != address(0)) _rotateExcluded(old, creator);
        emit PayeeSet(old, p);
    }

    function _creatorTo() private view returns (address) {
        address p = payee;
        return p == address(0) ? creator : p;
    }

    function _rotateExcluded(address old, address nu) private {
        if (!excluded[nu]) {
            excluded[nu] = true;
            emit ExclusionSet(nu, true);
            _resize(nu, 0);
        }
        if (old != nu && excluded[old] && !systemExcluded[old] && old != creator && old != marketing && old != payee) {
            excluded[old] = false;
            emit ExclusionSet(old, false);
            _resize(old, token.balanceOf(old));
        }
    }
}
