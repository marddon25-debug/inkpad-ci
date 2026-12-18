// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IQueueVault {
    function deposits() external view returns (uint64);
    function quoteDeposit(address token, uint256 amount, address to) external view returns (uint256);
    function deposit(address token, uint256 amount, address to) external payable returns (bytes32);
}

/// @title MirrorQueueRouter (Robinhood Chain), the v6 instant buy route
/// @notice v5 had Relay's solver run the whole buy (two KyberSwap legs + one CCIP message per buy) inside the bridge's
///         destination call, and Relay charged ~3x the real gas for it. Here the destination call only ENQUEUES: the
///         delivered USDG is pulled in and the buy (buyer, stock, minimum, deadline, most it may pay for execution) is
///         committed as one hash. UniPad's executor then runs it at once: the swap, and ONE vault deposit (one CCIP
///         message) per stock for every buy in the same transaction, so concurrent buys share the CCIP fee. The
///         executor pays the gas and the CCIP fee in ETH and is repaid in USDG, at most what each buyer signed for
///         (`maxCost`), so no USDG->ETH swap runs per buy.
///
///         Trust: there is NO owner. A queued buy's USDG leaves only (a) into its own swap (exactly its amount less
///         its cost, at least its minimum stock out, the stock locked in the vault for the Arc courier) or (b) back to
///         its `refundTo`: by anyone once its deadline passed, or by the executor at any time (it can't fill it).
///         Arc delivery stays 2-of-2: the courier delivers a deposit's legs only on a quorum voucher whose two signers
///         each read this contract's `Executed` events.
contract MirrorQueueRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_TTL = 60;
    uint256 public constant MAX_TTL = 1 hours;
    uint256 public constant MAX_LEGS = 32;

    IERC20 public immutable usdg;
    address public immutable aggregator; // KyberSwap MetaAggregationRouterV2, pinned
    IQueueVault public immutable vault;
    address public immutable courier; // MirrorBatchCourier on Arc: every deposit mints there, it splits it per buyer
    address public immutable executor; // runs queued buys; can never send USDG anywhere but a swap or a refund

    /// @notice A queued buy, committed as keccak256(abi.encode(Buy)) under its id (the Enqueued event carries it all).
    struct Buy {
        uint64 id;
        uint64 deadline;
        address stock;
        address arcTo;
        address refundTo;
        address ref;
        uint96 usdgIn;
        uint96 minStock;
        uint96 maxCost;
        bytes32 tag;
    }

    struct Leg {
        Buy b;
        uint96 cost; // USDG repaid to the executor for gas + this buy's share of the CCIP fee (<= b.maxCost)
        bytes swap; // aggregator calldata: exactly b.usdgIn - cost USDG -> b.stock, recipient this contract
    }

    uint64 public queued; // ids handed out
    mapping(uint64 => bytes32) public pending; // id => its Buy's hash; 0 once executed or refunded

    event Enqueued(
        uint64 indexed id,
        bytes32 indexed tag,
        address indexed arcTo,
        address stock,
        address refundTo,
        address ref,
        uint96 usdgIn,
        uint96 minStock,
        uint96 maxCost,
        uint64 deadline
    );
    event Executed(uint64 indexed id, uint64 indexed depositId, address indexed arcTo, address stock, address ref, uint256 usdgIn, uint256 cost, uint256 stockOut);
    event Locked(uint64 indexed depositId, address indexed stock, uint256 amount, uint256 legs, uint256 ccipFee);
    event Refunded(uint64 indexed id, address indexed to, uint256 amount);

    error BadParams();
    error NotQueued(uint64 id);
    error Expired(uint64 id);
    error NotExpired(uint64 id);
    error OnlyExecutor();
    error Slippage(uint64 id, uint256 got, uint256 min);
    error SwapFailed(uint64 id);
    error LockMismatch();
    error EthFailed();

    constructor(address usdg_, address aggregator_, address vault_, address courier_, address executor_) {
        if (usdg_ == address(0) || aggregator_ == address(0) || vault_ == address(0) || courier_ == address(0) || executor_ == address(0)) revert BadParams();
        usdg = IERC20(usdg_);
        aggregator = aggregator_;
        vault = IQueueVault(vault_);
        courier = courier_;
        executor = executor_;
    }

    function hashOf(Buy memory b) public pure returns (bytes32) {
        return keccak256(abi.encode(b));
    }

    // ------------------------------------------------------------------ enqueue (the bridge's destination call)

    /// @dev Kept under 100k gas (measured ~44k warm, ~99k with the router's balance and the queue slot cold): no listing
    ///      check here (the vault refuses an unlisted stock at execution, and the executor then refunds the buy).
    /// @notice Queue a buy of `stock` for `arcTo` with the caller's USDG: up to `maxIn`, capped at its balance (Relay
    ///         delivers a little more than its guaranteed minimum on EXACT_INPUT; this takes all of it, no sweep call).
    ///         Executed within seconds, or refundable to `refundTo` after `ttl` seconds. `tag` is the app's handle for
    ///         finding this buy (any value).
    function enqueue(address stock, uint256 maxIn, uint96 minStock, uint96 maxCost, address arcTo, address refundTo, address ref, uint32 ttl, bytes32 tag)
        external
        nonReentrant
        returns (uint64 id)
    {
        if (arcTo == address(0) || refundTo == address(0) || minStock == 0 || ttl < MIN_TTL || ttl > MAX_TTL) revert BadParams();
        uint256 bal = usdg.balanceOf(msg.sender);
        uint256 amount = maxIn < bal ? maxIn : bal;
        if (amount <= maxCost || amount > type(uint96).max) revert BadParams();
        uint256 b0 = usdg.balanceOf(address(this));
        usdg.safeTransferFrom(msg.sender, address(this), amount);
        if (usdg.balanceOf(address(this)) - b0 != amount) revert BadParams(); // what arrived is what is committed
        if (ref == arcTo) ref = address(0); // never your own referrer
        id = queued++;
        uint64 deadline = uint64(block.timestamp + ttl);
        pending[id] = hashOf(Buy(id, deadline, stock, arcTo, refundTo, ref, uint96(amount), minStock, maxCost, tag));
        emit Enqueued(id, tag, arcTo, stock, refundTo, ref, uint96(amount), minStock, maxCost, deadline);
    }

    // ------------------------------------------------------------------ execute (the executor)

    /// @notice Run queued buys: each one's swap, then ONE vault deposit per run of consecutive legs of the same stock
    ///         (order the legs by stock), its CCIP fee paid from msg.value. The legs' costs are repaid in USDG and any
    ///         ETH left goes back to the executor. All or nothing (the executor simulates first and drops a leg that
    ///         can't fill).
    function execute(Leg[] calldata legs) external payable nonReentrant {
        if (msg.sender != executor) revert OnlyExecutor();
        uint256 n = legs.length;
        if (n == 0 || n > MAX_LEGS) revert BadParams();
        uint256[] memory outs = new uint256[](n);
        uint256 costs;
        uint256 start;
        for (uint256 i; i < n; i++) {
            Leg calldata l = legs[i];
            _take(l.b, true);
            if (l.cost > l.b.maxCost) revert BadParams();
            costs += l.cost;
            outs[i] = _swap(l.b.id, l.b.usdgIn - l.cost, l.swap, l.b.stock);
            if (outs[i] < l.b.minStock) revert Slippage(l.b.id, outs[i], l.b.minStock);
            if (i + 1 == n || legs[i + 1].b.stock != l.b.stock) {
                _lock(legs, outs, start, i);
                start = i + 1;
            }
        }
        if (costs > 0) usdg.safeTransfer(msg.sender, costs);
        uint256 left = address(this).balance;
        if (left > 0) {
            (bool ok,) = msg.sender.call{value: left}("");
            if (!ok) revert EthFailed();
        }
    }

    function _take(Buy calldata b, bool live) internal {
        if (pending[b.id] == bytes32(0) || pending[b.id] != hashOf(b)) revert NotQueued(b.id);
        if (live && block.timestamp > b.deadline) revert Expired(b.id);
        delete pending[b.id];
    }

    function _swap(uint64 id, uint256 amountIn, bytes calldata data, address out) internal returns (uint256 got) {
        uint256 s0 = IERC20(out).balanceOf(address(this));
        uint256 u0 = usdg.balanceOf(address(this));
        usdg.forceApprove(aggregator, amountIn);
        (bool ok,) = aggregator.call(data);
        if (!ok) revert SwapFailed(id);
        usdg.forceApprove(aggregator, 0);
        // exactly this buy's USDG: never another queued buy's, and none left behind unaccounted
        if (u0 - usdg.balanceOf(address(this)) != amountIn) revert SwapFailed(id);
        got = IERC20(out).balanceOf(address(this)) - s0;
    }

    function _lock(Leg[] calldata legs, uint256[] memory outs, uint256 from, uint256 to) internal {
        address stock = legs[from].b.stock;
        uint256 total;
        for (uint256 i = from; i <= to; i++) total += outs[i];
        uint256 fee = vault.quoteDeposit(stock, total, courier);
        uint256 v0 = IERC20(stock).balanceOf(address(vault));
        uint64 depositId = vault.deposits();
        IERC20(stock).forceApprove(address(vault), total);
        vault.deposit{value: fee}(stock, total, courier);
        // the deposit credited exactly the legs' stock: the courier splits `total` among them, 1:1
        if (IERC20(stock).balanceOf(address(vault)) - v0 != total) revert LockMismatch();
        for (uint256 i = from; i <= to; i++) {
            Buy calldata b = legs[i].b;
            emit Executed(b.id, depositId, b.arcTo, stock, b.ref, b.usdgIn, legs[i].cost, outs[i]);
        }
        emit Locked(depositId, stock, total, to - from + 1, fee);
    }

    // ------------------------------------------------------------------ refund

    /// @notice A queued buy's whole USDG back to its `refundTo`: by anyone after its deadline, by the executor any time.
    function refund(Buy[] calldata bs) external nonReentrant {
        bool early = msg.sender == executor;
        for (uint256 i; i < bs.length; i++) {
            Buy calldata b = bs[i];
            if (!early && block.timestamp <= b.deadline) revert NotExpired(b.id);
            _take(b, false);
            usdg.safeTransfer(b.refundTo, b.usdgIn);
            emit Refunded(b.id, b.refundTo, b.usdgIn);
        }
    }

    receive() external payable {}
}
