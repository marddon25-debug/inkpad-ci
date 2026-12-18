// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title CommunityPool
/// @notice "The community of that token, the holders at that time." One pool per launch, created
/// (as an EIP-1167 clone) by the pad's `TimelockLocker` when the platform owner calls
/// `setCommunity`. From then on the launch's creator rewards (the creator's share of the locked
/// LP's fees) and its creator tax land HERE instead of with the creator, and the holders in an
/// off-chain snapshot taken at that moment claim them pro rata.
///
/// EPOCHS. Each `setCommunity` starts a new epoch with its own merkle root of (holder, weight) and
/// the weights' `total`. An epoch owns exactly what arrived while it was the open one: it starts
/// where the previous epoch ended and ends when the next one starts (or `close`s), so a
/// re-snapshot never moves a wei between epochs, and the old epoch stays claimable for ever.
/// While an epoch is open its holders can claim what has arrived so far, and claim again later.
///
/// TWO ASSETS: the launch token (its creator tax and the token side of the LP fees) and the
/// launch's quote asset (the base or the pairing asset: the curve's sell tax and the other side of
/// the LP fees). Accounting is by balance: received = balance + everything ever paid out.
///
/// WHAT IT CANNOT DO, by construction: hold or move liquidity. It is only ever a fee/tax RECIPIENT;
/// no LP token, position or pool reserve is ever sent here, and nothing here can call a pool.
contract CommunityPool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public hub; // the TimelockLocker that created this pool and alone opens epochs
    IERC20 public token;
    IERC20 public quote;

    uint256 public epoch; // the open (latest) epoch; 0 = never opened
    bool public open; // false after `close` until the next `startEpoch`

    struct Epoch {
        bytes32 root; // merkle root of keccak256(bytes.concat(keccak256(abi.encode(holder, weight))))
        uint256 total; // sum of all weights in the snapshot
        uint64 startedAt;
        bool closed;
    }

    mapping(uint256 => Epoch) public epochs;
    /// received-counter of each asset (0 = token, 1 = quote) where epoch e starts / ends
    mapping(uint256 => uint256[2]) internal _start;
    mapping(uint256 => uint256[2]) internal _end;
    /// what epoch e has paid out per asset (never above what it accrued)
    mapping(uint256 => uint256[2]) internal _paid;
    /// claimed[e][holder][asset]
    mapping(uint256 => mapping(address => uint256[2])) internal _claimed;
    uint256[2] public paidOut; // all epochs, per asset

    event EpochStarted(uint256 indexed epoch, bytes32 root, uint256 total);
    event EpochClosed(uint256 indexed epoch, uint256 accruedToken, uint256 accruedQuote);
    event Claimed(uint256 indexed epoch, address indexed holder, uint256 tokenAmount, uint256 quoteAmount);

    error NotHub();
    error AlreadyInitialized();
    error BadEpoch();
    error BadProof();
    error NothingToClaim();
    error ZeroTotal();

    modifier onlyHub() {
        if (msg.sender != hub) revert NotHub();
        _;
    }

    /// @dev The implementation is never used directly: its constructor burns `initialize`.
    constructor() {
        hub = address(this);
    }

    function initialize(address hub_, address token_, address quote_) external {
        if (hub != address(0)) revert AlreadyInitialized();
        hub = hub_;
        token = IERC20(token_);
        quote = IERC20(quote_);
    }

    function _asset(uint256 i) internal view returns (IERC20) {
        return i == 0 ? token : quote;
    }

    /// @notice Everything this pool has ever received of asset i (0 = token, 1 = quote).
    function received(uint256 i) public view returns (uint256) {
        return _asset(i).balanceOf(address(this)) + paidOut[i];
    }

    /// @notice Open a new epoch (the hub's `setCommunity`). The previous one, if still open, is
    /// closed at this instant: what it accrued is frozen and stays claimable.
    function startEpoch(bytes32 root, uint256 total) external onlyHub returns (uint256 e) {
        if (total == 0) revert ZeroTotal();
        if (open) _close();
        e = ++epoch;
        epochs[e] = Epoch(root, total, uint64(block.timestamp), false);
        // contiguous: the new epoch starts where the last one ended, so a wei that arrived while
        // no epoch was open (between `close` and this call) belongs to this new epoch rather than
        // to nobody.
        if (e > 1) _start[e] = _end[e - 1];
        open = true;
        emit EpochStarted(e, root, total);
    }

    /// @notice Close the open epoch without starting another (the hub moves the receivers away
    /// from the community). Its accrued amount stays claimable.
    function close() external onlyHub {
        if (open) _close();
    }

    function _close() internal {
        uint256 e = epoch;
        _end[e] = [received(0), received(1)];
        epochs[e].closed = true;
        open = false;
        emit EpochClosed(e, _end[e][0] - _start[e][0], _end[e][1] - _start[e][1]);
    }

    /// @notice What epoch e has accrued so far of asset i (frozen once it closed).
    function accrued(uint256 e, uint256 i) public view returns (uint256) {
        if (e == 0 || e > epoch) return 0;
        uint256 endAt = epochs[e].closed ? _end[e][i] : received(i);
        return endAt - _start[e][i];
    }

    function claimedOf(uint256 e, address holder) external view returns (uint256 tokenAmount, uint256 quoteAmount) {
        uint256[2] storage c = _claimed[e][holder];
        return (c[0], c[1]);
    }

    /// @notice What `holder` (with `weight` in epoch e's snapshot) could claim right now.
    function claimable(uint256 e, address holder, uint256 weight) public view returns (uint256 t, uint256 q) {
        if (e == 0 || e > epoch) return (0, 0);
        t = _owed(e, holder, weight, 0);
        q = _owed(e, holder, weight, 1);
    }

    function _owed(uint256 e, address holder, uint256 weight, uint256 i) internal view returns (uint256 owed) {
        uint256 share = (accrued(e, i) * weight) / epochs[e].total;
        uint256 c = _claimed[e][holder][i];
        owed = share > c ? share - c : 0;
        // A snapshot whose weights sum past `total` can never pay an epoch more than it accrued.
        uint256 room = accrued(e, i) - _paid[e][i];
        if (owed > room) owed = room;
    }

    /// @notice Pay `holder` their pro-rata share of everything epoch e has accrued, minus what they
    /// already claimed. Anyone may submit it; the money only ever goes to `holder`.
    function claim(uint256 e, address holder, uint256 weight, bytes32[] calldata proof)
        external
        nonReentrant
        returns (uint256 t, uint256 q)
    {
        if (e == 0 || e > epoch) revert BadEpoch();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(holder, weight))));
        if (!MerkleProof.verifyCalldata(proof, epochs[e].root, leaf)) revert BadProof();
        t = _owed(e, holder, weight, 0);
        q = _owed(e, holder, weight, 1);
        if (t == 0 && q == 0) revert NothingToClaim();
        uint256[2] storage c = _claimed[e][holder];
        if (t > 0) {
            c[0] += t;
            _paid[e][0] += t;
            paidOut[0] += t;
            token.safeTransfer(holder, t);
        }
        if (q > 0) {
            c[1] += q;
            _paid[e][1] += q;
            paidOut[1] += q;
            quote.safeTransfer(holder, q);
        }
        emit Claimed(e, holder, t, q);
    }
}
