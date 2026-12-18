// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// Minimal Uniswap-v3-style NonfungiblePositionManager surface used by `collectFees`.
interface INonfungiblePositionManager {
    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function collect(CollectParams calldata params) external payable returns (uint256 amount0, uint256 amount1);
}

/// @title UniLocker - ownerless token / LP / position-NFT locker (UniPad public tools)
/// @notice No owner, no admin, no fees, no pause, no upgrades, no constructor args: deployed through the
///         deterministic CREATE2 deployer so it has the same address on every EVM chain.
/// @dev ERC-20 locks vest linearly from `start` to `end` (`start == end` = cliff released in full at `end`).
///      The recorded amount is the balance delta actually received, so fee-on-transfer tokens are safe.
///      Rebasing tokens whose balance shrinks are NOT supported (the pooled balance could fall short).
///      Index lists (`locksOf`, `locksOfAsset`) are append-only: a lock appears under its creator, its first
///      beneficiary and every later beneficiary; always check `lockInfo(id).beneficiary` for the current one.
contract UniLocker is ReentrancyGuard, IERC721Receiver {
    using SafeERC20 for IERC20;

    uint8 public constant KIND_TOKEN = 0;
    uint8 public constant KIND_NFT = 1;

    struct Lock {
        address asset;
        uint64 start;
        uint64 end;
        uint8 kind;
        address beneficiary;
        address creator;
        uint256 amount;
        uint256 withdrawn;
        uint256 tokenId;
    }

    struct LockInfo {
        uint8 kind;
        address asset;
        address beneficiary;
        address creator;
        uint256 amount;
        uint256 withdrawn;
        uint256 tokenId;
        uint64 start;
        uint64 end;
        uint256 claimableNow;
    }

    error ZeroAddress();
    error ZeroAmount();
    error BadSchedule();
    error UnknownLock();
    error NotBeneficiary();
    error NotNftLock();
    error NothingToWithdraw();
    error StillLocked();
    error NotLater();
    error UnexpectedNft();

    event LockCreated(
        uint256 indexed id,
        uint8 kind,
        address indexed asset,
        address indexed beneficiary,
        address creator,
        uint256 amount,
        uint256 tokenId,
        uint64 start,
        uint64 end
    );
    event Withdrawn(uint256 indexed id, address indexed beneficiary, uint256 amount);
    event Extended(uint256 indexed id, uint64 oldEnd, uint64 newEnd);
    event Transferred(uint256 indexed id, address indexed from, address indexed to);
    event FeesCollected(uint256 indexed id, address indexed beneficiary, uint256 amount0, uint256 amount1);

    Lock[] private _locks;
    mapping(address => uint256[]) private _byUser;
    mapping(address => uint256[]) private _byAsset;

    // Set only for the duration of `lockNft`'s safeTransferFrom (no TSTORE on berlin).
    address private _pendingNft;
    uint256 private _pendingTokenId;

    // ------------------------------------------------------------------ create

    function lockToken(address token, uint256 amount, address beneficiary, uint64 start, uint64 end)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (token == address(0) || beneficiary == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (end <= block.timestamp || start > end) revert BadSchedule();

        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();

        id = _record(KIND_TOKEN, token, beneficiary, received, 0, start, end);
    }

    function lockNft(address nft, uint256 tokenId, address beneficiary, uint64 end)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (nft == address(0) || beneficiary == address(0)) revert ZeroAddress();
        if (end <= block.timestamp) revert BadSchedule();

        _pendingNft = nft;
        _pendingTokenId = tokenId;
        IERC721(nft).safeTransferFrom(msg.sender, address(this), tokenId);
        // onERC721Received clears the pending slot; if it is still set the hook never ran.
        if (_pendingNft != address(0)) revert UnexpectedNft();
        if (IERC721(nft).ownerOf(tokenId) != address(this)) revert UnexpectedNft();

        uint64 start = uint64(block.timestamp);
        id = _record(KIND_NFT, nft, beneficiary, 1, tokenId, start, end);
    }

    /// Only accepts the transfer `lockNft` itself initiated; any other NFT sent here is refused.
    function onERC721Received(address operator, address, uint256 tokenId, bytes calldata)
        external
        override
        returns (bytes4)
    {
        if (operator != address(this) || msg.sender != _pendingNft || tokenId != _pendingTokenId) {
            revert UnexpectedNft();
        }
        _pendingNft = address(0);
        _pendingTokenId = 0;
        return IERC721Receiver.onERC721Received.selector;
    }

    // ------------------------------------------------------------------ manage

    function withdraw(uint256 lockId) external nonReentrant returns (uint256 paid) {
        Lock storage l = _beneficiaryLock(lockId);
        if (l.kind == KIND_TOKEN) {
            paid = _claimable(l);
            if (paid == 0) revert NothingToWithdraw();
            l.withdrawn += paid;
            IERC20(l.asset).safeTransfer(msg.sender, paid);
        } else {
            if (l.withdrawn != 0) revert NothingToWithdraw();
            if (block.timestamp < l.end) revert StillLocked();
            l.withdrawn = 1;
            paid = 1;
            IERC721(l.asset).safeTransferFrom(address(this), msg.sender, l.tokenId);
        }
        emit Withdrawn(lockId, msg.sender, paid);
    }

    function extend(uint256 lockId, uint64 newEnd) external nonReentrant {
        Lock storage l = _beneficiaryLock(lockId);
        if (l.withdrawn >= l.amount) revert NothingToWithdraw();
        uint64 oldEnd = l.end;
        if (newEnd <= oldEnd) revert NotLater();
        l.end = newEnd;
        emit Extended(lockId, oldEnd, newEnd);
    }

    function transferLock(uint256 lockId, address newBeneficiary) external nonReentrant {
        if (newBeneficiary == address(0)) revert ZeroAddress();
        Lock storage l = _beneficiaryLock(lockId);
        l.beneficiary = newBeneficiary;
        _byUser[newBeneficiary].push(lockId);
        emit Transferred(lockId, msg.sender, newBeneficiary);
    }

    function collectFees(uint256 lockId) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        Lock storage l = _beneficiaryLock(lockId);
        if (l.kind != KIND_NFT) revert NotNftLock();
        if (l.withdrawn != 0) revert NothingToWithdraw();
        (amount0, amount1) = INonfungiblePositionManager(l.asset).collect(
            INonfungiblePositionManager.CollectParams({
                tokenId: l.tokenId,
                recipient: msg.sender,
                amount0Max: type(uint128).max,
                amount1Max: type(uint128).max
            })
        );
        emit FeesCollected(lockId, msg.sender, amount0, amount1);
    }

    // ------------------------------------------------------------------ views

    function lockCount() external view returns (uint256) {
        return _locks.length;
    }

    function lockInfo(uint256 id) external view returns (LockInfo memory info) {
        if (id >= _locks.length) revert UnknownLock();
        Lock storage l = _locks[id];
        info = LockInfo({
            kind: l.kind,
            asset: l.asset,
            beneficiary: l.beneficiary,
            creator: l.creator,
            amount: l.amount,
            withdrawn: l.withdrawn,
            tokenId: l.tokenId,
            start: l.start,
            end: l.end,
            claimableNow: _claimable(l)
        });
    }

    function claimable(uint256 id) external view returns (uint256) {
        if (id >= _locks.length) revert UnknownLock();
        return _claimable(_locks[id]);
    }

    function locksOfCount(address who) external view returns (uint256) {
        return _byUser[who].length;
    }

    function locksOfAssetCount(address asset) external view returns (uint256) {
        return _byAsset[asset].length;
    }

    function locksOf(address who, uint256 start, uint256 n) external view returns (uint256[] memory) {
        return _page(_byUser[who], start, n);
    }

    function locksOfAsset(address asset, uint256 start, uint256 n) external view returns (uint256[] memory) {
        return _page(_byAsset[asset], start, n);
    }

    // ------------------------------------------------------------------ internal

    function _record(
        uint8 kind,
        address asset,
        address beneficiary,
        uint256 amount,
        uint256 tokenId,
        uint64 start,
        uint64 end
    ) private returns (uint256 id) {
        id = _locks.length;
        _locks.push(
            Lock({
                asset: asset,
                start: start,
                end: end,
                kind: kind,
                beneficiary: beneficiary,
                creator: msg.sender,
                amount: amount,
                withdrawn: 0,
                tokenId: tokenId
            })
        );
        _byUser[beneficiary].push(id);
        if (msg.sender != beneficiary) _byUser[msg.sender].push(id);
        _byAsset[asset].push(id);
        emit LockCreated(id, kind, asset, beneficiary, msg.sender, amount, tokenId, start, end);
    }

    function _beneficiaryLock(uint256 id) private view returns (Lock storage l) {
        if (id >= _locks.length) revert UnknownLock();
        l = _locks[id];
        if (msg.sender != l.beneficiary) revert NotBeneficiary();
    }

    function _vested(Lock storage l) private view returns (uint256) {
        uint256 t = block.timestamp;
        if (t >= l.end) return l.amount;
        if (t < l.start) return 0;
        // start <= t < end, so end > start here.
        return (l.amount * (t - l.start)) / (l.end - l.start);
    }

    function _claimable(Lock storage l) private view returns (uint256) {
        if (l.kind == KIND_NFT) {
            return (l.withdrawn == 0 && block.timestamp >= l.end) ? 1 : 0;
        }
        uint256 v = _vested(l);
        return v > l.withdrawn ? v - l.withdrawn : 0;
    }

    function _page(uint256[] storage list, uint256 start, uint256 n) private view returns (uint256[] memory out) {
        uint256 len = list.length;
        if (start >= len) return new uint256[](0);
        uint256 stop = len - start < n ? len : start + n;
        out = new uint256[](stop - start);
        for (uint256 i = start; i < stop; ++i) out[i - start] = list[i];
    }
}
