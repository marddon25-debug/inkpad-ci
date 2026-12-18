// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/// @dev Arc's USDC (native gas token's ERC-20 face, 6 dp) and the Uni stock tokens.
interface IERC20Box {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @dev The Arc router of a Uni stock's Hyperlane route to Starknet (UniWarpHub collateral router).
interface IWarpBox {
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
}

interface IHubBox {
    function redeem(address token, uint256 amount, address to) external payable returns (bytes32);
}

interface ITokenMessengerBox {
    function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) external;
}

/// @title StarknetStockBox (Arc): one Starknet user's one Uni stock order, with no reserve and no owner
/// @notice Starknet has no Relay route, so a Starknet buyer reaches the Arc instant route through a box:
///         BUY   Starknet: the user's ONE multicall burns USDC with Circle CCTP fast (forwarding on) to this box's
///               address (~40 s; Circle mints it here, nobody needs gas). Arc: `run` sends exactly the Relay deposit
///               the user was quoted (target, calldata hash and value are in the order hash, so whoever calls it can
///               only make the quoted buy). Relay's solver buys the real stock on Robinhood Chain and the courier
///               delivers the Uni stock to this box; `forward` sends all of it over Hyperlane to the user's Starknet
///               address (whoever calls it pays the Hyperlane fee as msg.value; the box's own USDC never does).
///         SELL  Starknet: the user's ONE multicall sends the Uni stock copy over Hyperlane to this box. Arc: `sell`
///               burns it into the instant sell router (payee = this box); Relay pays USDC here; `home` burns it with
///               CCTP back to the user's Starknet address.
///         Refunds: a buy Relay refunds (or one never run by its deadline) goes home with `home`; a sale not sold by
///         its deadline goes back to Starknet with `forward` (and can no longer be sold).
///         Trust: everything is permissionless and every destination is fixed by the order: USDC leaves only to the
///         quoted Relay deposit or by CCTP to `snUser`; Uni stocks leave only over Hyperlane to `snUser` or into the
///         hub's redeem to the sell router (whose payout goes to this box). The one value a caller picks is the
///         CCIP fee it fronts to `sell`, which `home` repays from the proceeds (exactly what the hub kept; a fronter
///         that can't take the repayment forfeits it to the user instead of blocking `home`).
///         Audit 2026-12-09 (test/StarknetStockBoxAudit.t.sol): F1 `forward` no longer spends the box's USDC on the
///         Hyperlane fee; F2 a fronter whose repayment fails can't lock the proceeds; F4 `sell` refunds what the hub
///         didn't keep to the caller; F5 `sell` closes at the deadline.
contract StarknetStockBox {
    // ---- Arc mainnet, fixed in the bytecode (a new deployment of any of these = a new factory)
    address public constant USDC = 0x3600000000000000000000000000000000000000;
    address public constant TOKEN_MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d; // Circle CCTP V2
    address public constant HUB = 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49; // Uni stock hub v6 (Robinhood)
    address public constant SELL_ROUTER = 0xB0e2f613448c893b6D92D18A3fe260069574fD4c; // instant sell router on Robinhood
    address public constant RELAY_A = 0x0729E2a4716d9f7dD17858d5d504426D228697f7; // Relay's Arc contracts
    address public constant RELAY_B = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;
    uint32 public constant CCTP_STARKNET = 25; // Circle domain
    uint32 public constant HYP_STARKNET = 358974494; // Hyperlane domain
    uint32 public constant FAST = 1000; // CCTP fast finality
    uint16 public constant MAX_CCTP_FEE_BPS = 50;
    /// @dev Gas the fronter's repayment gets in `home`: plenty for an EOA or a smart account's receive, too little to
    ///      re-enter and complete any step of this box.
    uint256 public constant REPAY_GAS = 50_000;

    struct Order {
        bytes32 snUser; // the Starknet account everything ends at
        bool buy;
        address stock; // the Uni stock on Arc
        address warp; // its Hyperlane router on Arc (route to Starknet)
        address relayTo; // buy: Relay contract the deposit goes to
        bytes32 relayHash; // buy: keccak256 of the deposit calldata
        uint256 relayValue; // buy: native USDC (18 dp) the deposit carries
        uint64 deadline; // buy: run only until then, home after; sell: forward (send back) after
        uint16 cctpFeeBps; // most Circle may take on the way home (fast)
        bytes32 salt; // makes each order's box unique
    }

    bytes32 public orderHash; // set once by the factory in the clone's creation transaction
    bool public ran;
    address public fronter;
    uint256 public fronted;

    event Ran(bytes32 indexed orderHash, uint256 value);
    event Forwarded(bytes32 indexed orderHash, bytes32 indexed snUser, uint256 amount, bytes32 messageId);
    event Sold(bytes32 indexed orderHash, uint256 amount, uint256 ccipFee);
    event Home(bytes32 indexed orderHash, bytes32 indexed snUser, uint256 amount, uint256 repaid);

    error BadOrder();
    error Done();
    error TooEarly();
    error TooLate();
    error Nothing();
    error CallFailed();
    error Fee();

    /// @notice The factory sets the order right after cloning (same transaction). The implementation itself is
    ///         locked with a nonzero hash no order can match.
    function init(bytes32 h) external {
        if (orderHash != bytes32(0) || h == bytes32(0)) revert Done();
        orderHash = h;
    }

    constructor() {
        orderHash = bytes32(uint256(1));
    }

    receive() external payable {}

    modifier checked(Order calldata o) {
        if (keccak256(abi.encode(o)) != orderHash) revert BadOrder();
        _;
    }

    /// @notice Make the quoted Relay deposit (a buy). Once, before the deadline, with the exact quoted calldata.
    function run(Order calldata o, bytes calldata data) external checked(o) {
        if (!o.buy || (o.relayTo != RELAY_A && o.relayTo != RELAY_B) || keccak256(data) != o.relayHash) revert BadOrder();
        if (ran) revert Done();
        if (block.timestamp > o.deadline) revert TooLate();
        ran = true;
        (bool ok,) = o.relayTo.call{value: o.relayValue}(data);
        if (!ok) revert CallFailed();
        emit Ran(orderHash, o.relayValue);
    }

    /// @notice Send every Uni stock here to the user on Starknet. A buy: any time. A sale: only after its deadline
    ///         (it didn't sell: back to the user). The caller pays the Hyperlane fee as msg.value (at least
    ///         `quoteGasPayment`; the rest comes back): the box's own USDC is never spent on it (audit F1: a stranger
    ///         donating 1 wei of stock could otherwise drain a refund or the proceeds into gas payments).
    function forward(Order calldata o) external payable checked(o) {
        if (!o.buy && block.timestamp <= o.deadline) revert TooEarly();
        uint256 bal = IERC20Box(o.stock).balanceOf(address(this));
        if (bal == 0) revert Nothing();
        uint256 fee = IWarpBox(o.warp).quoteGasPayment(HYP_STARKNET);
        if (msg.value < fee) revert Fee();
        uint256 own = address(this).balance - msg.value;
        // collateral routers pull the token: allow exactly this transfer
        IERC20Box(o.stock).approve(o.warp, bal);
        bytes32 id = IWarpBox(o.warp).transferRemote{value: fee}(HYP_STARKNET, o.snUser, bal);
        emit Forwarded(orderHash, o.snUser, bal, id);
        _refund(own);
    }

    /// @notice Burn every Uni stock here into the instant sell router (a sale), once, until its deadline (after it
    ///         the copy can only go back: audit F5). The caller fronts the CCIP fee as msg.value; the hub refunds what
    ///         it didn't need to this box, which passes it straight back (audit F4), and `home` repays what it kept.
    function sell(Order calldata o) external payable checked(o) {
        if (o.buy) revert BadOrder();
        if (block.timestamp > o.deadline) revert TooLate();
        if (fronter != address(0)) revert Done();
        uint256 bal = IERC20Box(o.stock).balanceOf(address(this));
        if (bal == 0) revert Nothing();
        uint256 own = address(this).balance - msg.value;
        IERC20Box(o.stock).approve(HUB, bal);
        IHubBox(HUB).redeem{value: msg.value}(o.stock, bal, SELL_ROUTER);
        uint256 back = address(this).balance - own; // the hub refunds the excess to its caller, this box
        if (back > msg.value) back = msg.value;
        fronter = msg.sender;
        fronted = msg.value - back;
        emit Sold(orderHash, bal, msg.value - back);
        _refund(own);
    }

    /// @notice Burn this box's USDC with CCTP fast to the user's Starknet address (a sale's proceeds, a refunded or
    ///         never-run buy). A buy only after its deadline (its USDC is the deposit, then the Hyperlane fee).
    function home(Order calldata o) external checked(o) {
        if (o.buy && block.timestamp <= o.deadline) revert TooEarly();
        if (o.cctpFeeBps > MAX_CCTP_FEE_BPS) revert BadOrder();
        // the CCIP fee the seller's caller fronted (native, 18 dp), repaid first, never more than is here. With
        // REPAY_GAS and no revert (audit F2): a fronter that refuses it, burns the gas or re-enters forfeits it, and
        // it goes home with the rest. (Less here than fronted: the repayment takes it all and `amount` is 0 below.)
        uint256 repay = fronted < address(this).balance ? fronted : address(this).balance;
        if (repay > 0) {
            fronted = 0;
            address to = fronter;
            uint256 g = REPAY_GAS;
            bool ok;
            assembly ("memory-safe") {
                ok := call(g, to, repay, 0, 0, 0, 0)
            }
            if (!ok) repay = 0;
        }
        uint256 amount = IERC20Box(USDC).balanceOf(address(this));
        uint256 maxFee = (amount * o.cctpFeeBps + 9_999) / 10_000;
        if (amount == 0 || maxFee >= amount) revert Nothing();
        IERC20Box(USDC).approve(TOKEN_MESSENGER, amount);
        ITokenMessengerBox(TOKEN_MESSENGER).depositForBurn(amount, CCTP_STARKNET, o.snUser, USDC, bytes32(0), maxFee, FAST);
        emit Home(orderHash, o.snUser, amount, repay);
    }

    /// @dev Pays the caller back whatever of its msg.value this box still holds above `own` (its balance before the
    ///      call). Last, after every effect.
    function _refund(uint256 own) private {
        uint256 b = address(this).balance;
        if (b > own) {
            (bool ok,) = msg.sender.call{value: b - own}("");
            if (!ok) revert CallFailed();
        }
    }
}

/// @title StarknetStockBoxFactory (Arc): opens an order's box, an EIP-1167 clone at its CREATE2 address
/// @notice Ownerless. salt = the order hash, so the address is known before anything is sent (the user's Starknet
///         burn targets it) and a box can only ever hold its own order. ~60k gas per box instead of a full deploy.
contract StarknetStockBoxFactory {
    address public immutable implementation;

    event Opened(bytes32 indexed orderHash, address box);

    constructor() {
        implementation = address(new StarknetStockBox());
    }

    function hashOf(StarknetStockBox.Order calldata o) public pure returns (bytes32) {
        return keccak256(abi.encode(o));
    }

    function boxOf(StarknetStockBox.Order calldata o) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, hashOf(o));
    }

    /// @notice The order's box, opened if it isn't yet. Anyone.
    function open(StarknetStockBox.Order calldata o) external returns (address box) {
        bytes32 h = hashOf(o);
        box = Clones.predictDeterministicAddress(implementation, h);
        if (box.code.length == 0) {
            Clones.cloneDeterministic(implementation, h);
            StarknetStockBox(payable(box)).init(h);
            emit Opened(h, box);
        }
    }
}
