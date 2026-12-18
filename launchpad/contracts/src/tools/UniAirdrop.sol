// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title UniAirdrop - ownerless Merkle claim pools (UniPad public tools)
/// @notice No owner, no admin, no fees, no pause, no upgrades, no constructor args: deployed through the
///         deterministic CREATE2 deployer so it has the same address on every EVM chain.
/// @dev Leaf = keccak256(bytes.concat(keccak256(abi.encode(index, account, amount)))) - the OpenZeppelin
///      StandardMerkleTree convention for ["uint256","address","uint256"]. Each pool is funded with the balance
///      delta actually received, and its claims can never pay out more than that, so one pool can never spend
///      another pool's tokens. `publish` lets the creator put the full list on-chain as events
///      (20-byte address ++ 16-byte uint128 amount, repeated, in index order) so a page can rebuild the tree
///      from logs starting at `createdBlock`, with no server.
contract UniAirdrop is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Pool {
        address token;
        address creator;
        bytes32 root;
        uint256 total;
        uint256 claimed;
        uint64 end;
        uint64 createdBlock;
        bool reclaimed;
    }

    error ZeroAddress();
    error ZeroAmount();
    error BadEnd();
    error UnknownPool();
    error NotCreator();
    error Ended();
    error NotEnded();
    error AlreadyClaimed();
    error BadProof();
    error PoolExhausted();
    error AlreadyReclaimed();
    error BadChunk();

    event PoolCreated(
        uint256 indexed id, address indexed token, address indexed creator, uint256 total, bytes32 root, uint64 end
    );
    event ListChunk(uint256 indexed id, bytes packed);
    event Claimed(uint256 indexed id, uint256 index, address indexed account, uint256 amount);
    event Reclaimed(uint256 indexed id, address indexed creator, uint256 amount);

    Pool[] private _pools;
    mapping(address => uint256[]) private _byCreator;
    mapping(uint256 => mapping(uint256 => uint256)) private _claimedBits;

    function create(address token, uint256 total, bytes32 root, uint64 end)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (token == address(0)) revert ZeroAddress();
        if (total == 0) revert ZeroAmount();
        if (end <= block.timestamp) revert BadEnd();

        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), total);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();

        id = _pools.length;
        _pools.push(
            Pool({
                token: token,
                creator: msg.sender,
                root: root,
                total: received,
                claimed: 0,
                end: end,
                createdBlock: uint64(block.number),
                reclaimed: false
            })
        );
        _byCreator[msg.sender].push(id);
        emit PoolCreated(id, token, msg.sender, received, root, end);
    }

    function publish(uint256 id, bytes calldata packed) external {
        Pool storage p = _pool(id);
        if (msg.sender != p.creator) revert NotCreator();
        if (packed.length == 0 || packed.length % 36 != 0) revert BadChunk();
        emit ListChunk(id, packed);
    }

    function claim(uint256 id, uint256 index, address account, uint256 amount, bytes32[] calldata proof)
        external
        nonReentrant
    {
        Pool storage p = _pool(id);
        if (block.timestamp >= p.end) revert Ended();
        if (account == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 word = index >> 8;
        uint256 bit = 1 << (index & 0xff);
        uint256 bits = _claimedBits[id][word];
        if (bits & bit != 0) revert AlreadyClaimed();

        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
        if (!MerkleProof.verifyCalldata(proof, p.root, leaf)) revert BadProof();

        uint256 newClaimed = p.claimed + amount;
        if (newClaimed > p.total) revert PoolExhausted();

        _claimedBits[id][word] = bits | bit;
        p.claimed = newClaimed;
        IERC20(p.token).safeTransfer(account, amount);
        emit Claimed(id, index, account, amount);
    }

    function reclaim(uint256 id) external nonReentrant returns (uint256 amount) {
        Pool storage p = _pool(id);
        if (msg.sender != p.creator) revert NotCreator();
        if (block.timestamp < p.end) revert NotEnded();
        if (p.reclaimed) revert AlreadyReclaimed();
        p.reclaimed = true;
        amount = p.total - p.claimed;
        if (amount != 0) IERC20(p.token).safeTransfer(msg.sender, amount);
        emit Reclaimed(id, msg.sender, amount);
    }

    // ------------------------------------------------------------------ views

    function pool(uint256 id) external view returns (Pool memory) {
        return _pool(id);
    }

    function poolCount() external view returns (uint256) {
        return _pools.length;
    }

    function isClaimed(uint256 id, uint256 index) external view returns (bool) {
        return _claimedBits[id][index >> 8] & (1 << (index & 0xff)) != 0;
    }

    function poolsOfCount(address creator) external view returns (uint256) {
        return _byCreator[creator].length;
    }

    function poolsOf(address creator, uint256 start, uint256 n) external view returns (uint256[] memory out) {
        uint256[] storage list = _byCreator[creator];
        uint256 len = list.length;
        if (start >= len) return new uint256[](0);
        uint256 stop = len - start < n ? len : start + n;
        out = new uint256[](stop - start);
        for (uint256 i = start; i < stop; ++i) out[i - start] = list[i];
    }

    function _pool(uint256 id) private view returns (Pool storage) {
        if (id >= _pools.length) revert UnknownPool();
        return _pools[id];
    }
}
