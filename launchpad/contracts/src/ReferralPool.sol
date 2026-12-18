// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * ReferralPool — the platform's self-service referral payout pool.
 *
 * The whole platform fee goes to the owner wallet; the owner funds THIS pool with USDC and
 * publishes a Merkle `root` of each referrer's CUMULATIVE earned amount. Referrers then withdraw
 * their own share themselves (paying their own gas), with no manual payout from the owner.
 *
 *   • The leaf is keccak256(bytes.concat(keccak256(abi.encode(referrer, cumulative)))) — the
 *     OpenZeppelin "double-hashed leaf" standard, which the off-chain tree (lib/referralMerkle.ts)
 *     builds the exact same way, so a proof the server hands a referrer verifies here unchanged.
 *   • `cumulative` is the referrer's TOTAL ever earned (not a per-batch delta). The contract tracks
 *     `claimed[referrer]`, so a claim pays only `cumulative - claimed` and the same leaf can be
 *     re-claimed as the published total grows. Re-publishing a bigger root tops people up; it can
 *     never make anyone claim twice.
 *   • A claim is refused below `minClaim` (the $10 floor the UI promises) so dust claims can't cost
 *     more gas than they are worth.
 *
 * TRUST MODEL: the pool is the OWNER's money. The owner chooses what each referrer is owed by
 * publishing the root (reviewable off-chain first) and funds the pool to cover it; nobody can pull
 * more than their leaf authorises, and the owner can recover any unused balance at any time. The
 * contract never mints, never takes a fee, and holds only what the owner deposits.
 */
contract ReferralPool is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// The payout token (Arc USDC, 6 decimals, 0x3600…0000 — set at deploy, immutable).
    IERC20 public immutable token;

    /// Merkle root of the referrers' cumulative entitlements. 0 = nothing claimable yet.
    bytes32 public root;
    /// When `root` was last set (for the UI to show how fresh the published totals are).
    uint256 public rootUpdatedAt;
    /// Smallest claimable delta, in token units (10e6 = 10 USDC). The UI's "$10 minimum".
    uint256 public minClaim;

    /// Cumulative amount each referrer has already withdrawn.
    mapping(address => uint256) public claimed;

    event RootUpdated(bytes32 indexed root, uint256 at);
    event MinClaimUpdated(uint256 minClaim);
    event Funded(address indexed from, uint256 amount);
    event Claimed(address indexed referrer, uint256 amount, uint256 cumulative);
    event OwnerWithdrew(address indexed to, uint256 amount);

    error ZeroAddress();
    error InvalidProof();
    error NothingOwed();
    error BelowMinimum(uint256 owed, uint256 minClaim);

    constructor(IERC20 token_, address owner_, uint256 minClaim_) Ownable(owner_) {
        if (address(token_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        token = token_;
        minClaim = minClaim_;
        emit MinClaimUpdated(minClaim_);
    }

    // ── owner: publish totals, tune the floor, fund, recover ──────────────────────────────────

    /// Publish the referrers' cumulative entitlements. Reviewed off-chain before being set here;
    /// lowering it below someone's `claimed` simply makes their next claim revert (never refunds).
    function setRoot(bytes32 root_) external onlyOwner {
        root = root_;
        rootUpdatedAt = block.timestamp;
        emit RootUpdated(root_, block.timestamp);
    }

    function setMinClaim(uint256 minClaim_) external onlyOwner {
        minClaim = minClaim_;
        emit MinClaimUpdated(minClaim_);
    }

    /// Top the pool up. Anyone may fund it (it is the owner's to recover), paid in `token`.
    function fund(uint256 amount) external nonReentrant {
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// Recover pool funds — the balance is the owner's; referrers are owed only what the owner
    /// published and funded. Reverts if the pool holds less than `amount`.
    function ownerWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        token.safeTransfer(to, amount);
        emit OwnerWithdrew(to, amount);
    }

    // ── referrer: withdraw your share ─────────────────────────────────────────────────────────

    /// Withdraw everything owed to `msg.sender` not yet claimed. `cumulative` is the referrer's
    /// total-ever-earned as published in the current root; `proof` is its Merkle proof. Pays
    /// `cumulative - claimed[msg.sender]`, refusing anything below `minClaim`.
    function claim(uint256 cumulative, bytes32[] calldata proof) external nonReentrant {
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, cumulative))));
        if (!MerkleProof.verify(proof, root, leaf)) revert InvalidProof();

        uint256 already = claimed[msg.sender];
        if (cumulative <= already) revert NothingOwed();
        uint256 owed = cumulative - already;
        if (owed < minClaim) revert BelowMinimum(owed, minClaim);

        claimed[msg.sender] = cumulative; // effects before interaction (CEI) + nonReentrant
        token.safeTransfer(msg.sender, owed);
        emit Claimed(msg.sender, owed, cumulative);
    }

    /// What `referrer` could withdraw right now against a published `cumulative` (view helper for
    /// the UI; does not check the proof — the real claim does). 0 if below the minimum or nothing owed.
    function claimable(address referrer, uint256 cumulative) external view returns (uint256) {
        uint256 already = claimed[referrer];
        if (cumulative <= already) return 0;
        uint256 owed = cumulative - already;
        return owed < minClaim ? 0 : owed;
    }
}
