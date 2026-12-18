// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title ArcAllocationVault
/// @notice Holds the LOCKED part of the supply a creator kept aside at launch (team, treasury,
/// airdrop, marketing) and releases it to each beneficiary on the schedule published in the
/// launch transaction. It also keeps the public record of EVERY allocation of a launch,
/// unlocked ones included, so the token page and holder analysis read one source.
///
/// ── WHAT NOBODY CAN DO HERE ─────────────────────────────────────────────────────────
/// There is no owner, no admin, no rescue, no sweep, no beneficiary change and no schedule
/// change. A grant is written once, by the launcher, inside the launch transaction, and from
/// then on the only state change is `claim`, which only the beneficiary can call and which only
/// pays the beneficiary what the schedule has released. The platform owner's receiver powers
/// (TimelockLocker) do not reach this contract: they move LP-fee and tax receivers, never supply.
///
/// ── WHY THE BALANCE CANNOT BE SHORT ─────────────────────────────────────────────────
/// Each launch is its own ERC-20, so one token's grants can only ever be paid from that token's
/// balance here. `register` checks the balance already covers every unclaimed grant of the
/// token (the launcher transfers first, registers second), and `claim` never pays more than
/// `vested - claimed`. A transfer from this vault to a wallet is not a venue leg, so the
/// token levies nothing on it; the amount sent is the amount received.
contract ArcAllocationVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// NONE = delivered to the wallet in the launch transaction (recorded here for disclosure).
    /// CLIFF = all of it at `start`. LINEAR = nothing before `start`, then linearly until
    /// `start + duration`.
    enum Lock {
        NONE,
        CLIFF,
        LINEAR
    }

    struct Grant {
        address beneficiary;
        Lock lock;
        uint16 bps; // share of the token's total supply, as published
        uint64 start; // CLIFF: the unlock instant. LINEAR: when vesting begins. NONE: launch time
        uint64 duration; // LINEAR only
        uint128 amount;
        uint128 claimed;
    }

    address public immutable launcher;

    mapping(address => Grant[]) internal _grants;
    /// Locked, not yet claimed, per token. What this vault owes on that token right now.
    mapping(address => uint256) public outstanding;

    error NotLauncher();
    error AlreadyRegistered();
    error Underfunded();
    error NotBeneficiary();
    error NothingToClaim();
    error BadGrant();

    event AllocationGranted(
        address indexed token,
        uint256 indexed index,
        address indexed beneficiary,
        uint256 amount,
        uint16 bps,
        Lock lock,
        uint64 start,
        uint64 duration
    );
    event AllocationClaimed(address indexed token, uint256 indexed index, address indexed beneficiary, uint256 amount);

    constructor(address launcher_) {
        if (launcher_ == address(0)) revert BadGrant();
        launcher = launcher_;
    }

    /// @notice Record a launch's allocations. Launcher-only, once per token, after the launcher
    /// has delivered the unlocked ones and transferred the locked ones here.
    function register(address token, Grant[] calldata grants) external {
        if (msg.sender != launcher) revert NotLauncher();
        if (_grants[token].length != 0) revert AlreadyRegistered();
        uint256 locked;
        for (uint256 i; i < grants.length; ++i) {
            Grant calldata g = grants[i];
            if (g.beneficiary == address(0) || g.amount == 0) revert BadGrant();
            if (g.lock == Lock.NONE) {
                if (g.claimed != g.amount || g.duration != 0) revert BadGrant();
            } else {
                if (g.claimed != 0) revert BadGrant();
                if ((g.lock == Lock.LINEAR) != (g.duration != 0)) revert BadGrant();
                locked += g.amount;
            }
            _grants[token].push(g);
            emit AllocationGranted(token, i, g.beneficiary, g.amount, g.bps, g.lock, g.start, g.duration);
        }
        uint256 owed = outstanding[token] + locked;
        if (IERC20(token).balanceOf(address(this)) < owed) revert Underfunded();
        outstanding[token] = owed;
    }

    /// @notice Released so far under the schedule (claimed or not).
    function vested(address token, uint256 index) public view returns (uint256) {
        return _vested(_grants[token][index], block.timestamp);
    }

    /// @notice Released and not yet claimed.
    function claimable(address token, uint256 index) public view returns (uint256) {
        Grant storage g = _grants[token][index];
        return _vested(g, block.timestamp) - g.claimed;
    }

    function _vested(Grant storage g, uint256 t) internal view returns (uint256) {
        if (g.lock == Lock.NONE) return g.amount;
        if (t < g.start) return 0;
        if (g.lock == Lock.CLIFF) return g.amount;
        uint256 elapsed = t - g.start;
        if (elapsed >= g.duration) return g.amount;
        return (uint256(g.amount) * elapsed) / g.duration;
    }

    /// @notice Pay the caller what grant `index` of `token` has released. Beneficiary only, and
    /// only to the beneficiary.
    function claim(address token, uint256 index) external nonReentrant returns (uint256 paid) {
        Grant storage g = _grants[token][index];
        if (msg.sender != g.beneficiary) revert NotBeneficiary();
        paid = _vested(g, block.timestamp) - g.claimed;
        if (paid == 0) revert NothingToClaim();
        g.claimed += uint128(paid);
        outstanding[token] -= paid;
        IERC20(token).safeTransfer(g.beneficiary, paid);
        emit AllocationClaimed(token, index, g.beneficiary, paid);
    }

    /// @notice Every allocation of a launch, in launch order, as published.
    function grantsOf(address token) external view returns (Grant[] memory) {
        return _grants[token];
    }

    function grantCount(address token) external view returns (uint256) {
        return _grants[token].length;
    }

    /// @notice `grantsOf` plus what each grant has released at this block, for display.
    function statusOf(address token) external view returns (Grant[] memory grants, uint256[] memory vestedNow) {
        grants = _grants[token];
        vestedNow = new uint256[](grants.length);
        for (uint256 i; i < grants.length; ++i) {
            vestedNow[i] = _vested(_grants[token][i], block.timestamp);
        }
    }
}
