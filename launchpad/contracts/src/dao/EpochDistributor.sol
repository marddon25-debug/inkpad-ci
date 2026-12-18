// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface IFeeRouterPools {
    function draw(address asset, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external
        returns (uint256);
    function refund(address asset, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external;
}

/// @title EpochDistributor
/// @notice Pays the per-token HOLDER rewards and the AIRDROP pool, one Merkle root per epoch.
///
/// Holder rewards are time-weighted: an epoch's pool for a token is split by how many
/// token-seconds each wallet held during the epoch, so a bot that buys one block before the
/// snapshot earns one block's worth. That weighting needs the full Transfer history, which is
/// why it is computed off-chain (`script/dao-epoch.mjs`, reproducible by anyone from public
/// logs) and settled here by root. The trust that adds is BOUNDED, on-chain:
///
///  • MONEY: a root can only spend what `propose` drew for it - each token's draw capped by
///    that token's own holder pool in FeeRouter, plus the airdrop pool, plus anything the
///    DAO deposited here itself (e.g. platform-token airdrops). `claimed <= total` per epoch.
///  • TIME: a root is not claimable until `challengeWindow` after it is posted. In that
///    window the guardian multisig or the DAO timelock can `veto` it, which returns every
///    drawn unit to the exact pools it came from.
///  • EXPIRY: unclaimed money is recycled to FeeRouter after `claimWindow`, where it is
///    re-split to stakers / treasury / airdrop rather than sitting here forever.
///
/// Leaves are `keccak256(bytes.concat(keccak256(abi.encode(account, amount))))` - the
/// OpenZeppelin StandardMerkleTree layout - with the epoch id bound by the root itself.
contract EpochDistributor is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant MIN_CHALLENGE = 12 hours;
    uint64 public constant MIN_CLAIM_WINDOW = 90 days;

    struct Epoch {
        address asset;
        bytes32 root;
        uint64 claimableAt;
        uint64 expiresAt;
        uint128 total;
        uint128 claimed;
        uint128 fromFees; // drawn from FeeRouter (returned there on veto)
        bool vetoed;
        bool swept;
        bytes32 drawHash; // keccak(tokens, amounts, airdropAmount) for the veto refund
    }

    IFeeRouterPools public immutable feeRouter;
    address public poster;
    address public guardian;
    uint64 public challengeWindow = 24 hours;
    uint64 public claimWindow = 180 days;

    Epoch[] public epochs;
    mapping(uint256 => mapping(address => bool)) public claimed;
    mapping(address => uint256) public escrowed; // asset => promised to live epochs

    event EpochProposed(
        uint256 indexed id, address indexed asset, bytes32 root, uint256 total, uint256 fromFees, uint64 claimableAt, string uri
    );
    event EpochVetoed(uint256 indexed id);
    event EpochSwept(uint256 indexed id, uint256 leftover);
    event Claimed(uint256 indexed id, address indexed account, uint256 amount);
    event RolesSet(address poster, address guardian);
    event WindowsSet(uint64 challengeWindow, uint64 claimWindow);

    error NotPoster();
    error NotVetoer();
    error Underfunded();
    error NotClaimable();
    error AlreadyClaimed();
    error BadProof();
    error OverClaim();
    error BadEpoch();
    error BadWindow();

    constructor(address feeRouter_, address owner_, address poster_, address guardian_) Ownable(owner_) {
        feeRouter = IFeeRouterPools(feeRouter_);
        poster = poster_;
        guardian = guardian_;
    }

    function epochCount() external view returns (uint256) {
        return epochs.length;
    }

    /// Free balance of `asset` here that no live epoch has promised (DAO deposits).
    function unallocated(address asset) public view returns (uint256) {
        uint256 bal = IERC20(asset).balanceOf(address(this));
        uint256 e = escrowed[asset];
        return bal > e ? bal - e : 0;
    }

    /// Post an epoch. Draws `amounts[i]` from each token's holder pool and `airdropAmount`
    /// from the airdrop pool; `total` may exceed that draw only by DAO money already sitting
    /// here unallocated.
    function propose(
        address asset,
        bytes32 root,
        uint256 total,
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256 airdropAmount,
        string calldata uri
    ) external nonReentrant returns (uint256 id) {
        if (msg.sender != poster) revert NotPoster();
        uint256 fromFees;
        if (tokens.length != 0 || airdropAmount != 0) {
            fromFees = feeRouter.draw(asset, tokens, amounts, airdropAmount);
        }
        if (total < fromFees || total > unallocated(asset)) revert Underfunded();
        escrowed[asset] += total;
        id = epochs.length;
        uint64 at = uint64(block.timestamp) + challengeWindow;
        epochs.push(
            Epoch({
                asset: asset,
                root: root,
                claimableAt: at,
                expiresAt: at + claimWindow,
                total: uint128(total),
                claimed: 0,
                fromFees: uint128(fromFees),
                vetoed: false,
                swept: false,
                drawHash: keccak256(abi.encode(tokens, amounts, airdropAmount))
            })
        );
        emit EpochProposed(id, asset, root, total, fromFees, at, uri);
    }

    /// Kill an epoch inside its challenge window. The fee-pool part goes back to the exact
    /// pools it was drawn from (caller passes the same arrays `propose` got); any DAO-funded
    /// part simply becomes unallocated here again.
    function veto(uint256 id, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external
        nonReentrant
    {
        if (msg.sender != guardian && msg.sender != owner()) revert NotVetoer();
        Epoch storage e = epochs[id];
        if (e.vetoed || block.timestamp >= e.claimableAt) revert BadEpoch();
        if (keccak256(abi.encode(tokens, amounts, airdropAmount)) != e.drawHash) revert BadEpoch();
        e.vetoed = true;
        escrowed[e.asset] -= e.total;
        if (e.fromFees != 0) {
            IERC20(e.asset).forceApprove(address(feeRouter), e.fromFees);
            feeRouter.refund(e.asset, tokens, amounts, airdropAmount);
        }
        emit EpochVetoed(id);
    }

    function claim(uint256 id, address account, uint256 amount, bytes32[] calldata proof) public nonReentrant {
        Epoch storage e = epochs[id];
        if (e.vetoed || e.swept || block.timestamp < e.claimableAt || block.timestamp >= e.expiresAt) {
            revert NotClaimable();
        }
        if (claimed[id][account]) revert AlreadyClaimed();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, amount))));
        if (!MerkleProof.verifyCalldata(proof, e.root, leaf)) revert BadProof();
        if (uint256(e.claimed) + amount > e.total) revert OverClaim();
        claimed[id][account] = true;
        e.claimed += uint128(amount);
        escrowed[e.asset] -= amount;
        IERC20(e.asset).safeTransfer(account, amount);
        emit Claimed(id, account, amount);
    }

    function claimMany(
        uint256[] calldata ids,
        address account,
        uint256[] calldata amounts,
        bytes32[][] calldata proofs
    ) external {
        for (uint256 i; i < ids.length; ++i) {
            claim(ids[i], account, amounts[i], proofs[i]);
        }
    }

    /// After expiry, recycle what nobody claimed: fee-funded epochs back to FeeRouter (as
    /// unattributed money, which its next `distribute` re-splits). Permissionless.
    function sweepExpired(uint256 id) external nonReentrant {
        Epoch storage e = epochs[id];
        if (e.vetoed || e.swept || block.timestamp < e.expiresAt) revert BadEpoch();
        e.swept = true;
        uint256 leftover = uint256(e.total) - e.claimed;
        escrowed[e.asset] -= leftover;
        // Fee money goes back to the FeeRouter to be re-split; a DAO-funded epoch (no fee draw,
        // e.g. a platform-token airdrop season) just becomes unallocated here again, still the DAO's.
        if (leftover != 0 && e.fromFees != 0) IERC20(e.asset).safeTransfer(address(feeRouter), leftover);
        emit EpochSwept(id, leftover);
    }

    // ── governance (timelock) ──

    function setRoles(address poster_, address guardian_) external onlyOwner {
        poster = poster_;
        guardian = guardian_;
        emit RolesSet(poster_, guardian_);
    }

    function setWindows(uint64 challenge, uint64 claimFor) external onlyOwner {
        if (challenge < MIN_CHALLENGE || claimFor < MIN_CLAIM_WINDOW) revert BadWindow();
        challengeWindow = challenge;
        claimWindow = claimFor;
        emit WindowsSet(challenge, claimFor);
    }

    /// DAO may withdraw only money no live epoch has promised.
    function withdrawUnallocated(address asset, address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount > unallocated(asset)) revert Underfunded();
        IERC20(asset).safeTransfer(to, amount);
    }
}
