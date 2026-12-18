// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IMessageTransmitterV2 {
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool);
}

interface ITokenMessengerV2 {
    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external;
}

interface IDoorLauncher {
    function venue() external view returns (address);
}

interface IDoorLaunchInfo {
    struct Launch {
        address creator;
        address pool;
        bytes32 poolId;
        address quote;
        uint64 createdAt;
        uint16 platformBuyBps;
        uint16 platformSellBps;
        uint16 creatorBuyBps;
        uint16 creatorSellBps;
        uint16 allocatedBps;
        uint256 openMarketCapUsdc;
        uint256 initialBuyUsdc;
    }

    function getLaunch(address token) external view returns (Launch memory);
}

interface IDoorVenue {
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface IDoorHub {
    function saltOfRouter(address router) external view returns (bytes32);
}

interface IDoorWarp {
    function wrappedToken() external view returns (address);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
}

/// @title UniDoorArc - buy an Arc UniPad token from ANY chain Circle's CCTP reaches, at the ONE Arc price
/// @notice A multi-chain UniPad token has one market: its pool on Arc. Every other chain is a door into it. A buyer on
/// Base, Solana, Starknet, Ethereum, Arbitrum, OP, Polygon, Avalanche, Monad (any CCTP V2 domain) burns USDC there with
/// CCTP V2 `depositForBurnWithHook`, minting to THIS contract with THIS contract as the only allowed caller, and the
/// order in the hook data. On Arc, anyone (the buyer, or a relayer paid the fee the buyer allowed) calls `buy` with
/// Circle's attestation: the USDC is minted here, spent on the token's Arc pool with the buyer's own minimum out and
/// deadline, and the tokens are delivered - on Arc, or on the buyer's chain through the token's UniWarpHub route
/// (locked on Arc, minted there). So every buy, from any chain, moves the same pool: one price everywhere.
///
/// If the buy cannot fill (price moved past the minimum, deadline passed, venue refuses) the USDC goes back to the
/// buyer through CCTP (or on Arc). Nothing is held between calls; there is no owner, no fee of its own, no upgrade.
/// Trust: Circle's attesters for the USDC leg (as for any CCTP transfer), Hyperlane's validators for the delivery leg.
contract UniDoorArc is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint32 public constant ARC_DOMAIN = 26; // Circle's domain for Arc
    uint8 public constant ORDER_VERSION = 1;
    /// CCTP V2 message layout: header (148 bytes), then the burn message body.
    uint256 internal constant DEST_CALLER = 108;
    uint256 internal constant BODY = 148;
    uint256 internal constant B_MINT_RECIPIENT = 36;
    uint256 internal constant B_AMOUNT = 68;
    uint256 internal constant B_SENDER = 100;
    uint256 internal constant B_FEE_EXECUTED = 164;
    uint256 internal constant B_HOOK = 228;

    IMessageTransmitterV2 public immutable TRANSMITTER;
    ITokenMessengerV2 public immutable MESSENGER;
    IERC20 public immutable USDC;
    IDoorHub public immutable HUB;
    /// The Arc launchers whose venues this door trades through (fixed at deploy; a new launcher = a new door).
    address public immutable LAUNCHER_0;
    address public immutable LAUNCHER_1;
    address public immutable LAUNCHER_2;

    /// The buyer's order, abi-encoded in the CCTP hook data.
    struct Order {
        uint8 version;
        address token; // the UniPad token on Arc
        address launcher; // its launcher (one of LAUNCHER_*), which names the venue
        uint256 minOut; // the least tokens the buyer accepts (the price guard)
        uint64 deadline; // unix seconds; after it the order refunds
        uint32 outDomain; // Hyperlane domain to deliver on (5042 = Arc itself)
        bytes32 outRecipient; // the buyer on that chain
        address homeRouter; // the token's UniWarpHub home router on Arc (ignored when delivering on Arc)
        address arcFallback; // the buyer's Arc address, used when a cross-chain leg cannot be sent
        uint32 refundDomain; // CCTP domain to refund to (26 = Arc)
        bytes32 refundRecipient; // the buyer there
        uint256 relayerFee; // USDC (6 dp) the buyer pays whoever relays the order on Arc
    }

    /// The message being filled (set per call; read only inside it).
    struct Source {
        uint32 domain;
        bytes32 sender;
    }

    Source internal src;

    event Bought(bytes32 indexed messageHash, address indexed token, bytes32 indexed recipient, uint32 outDomain, uint256 usdcIn, uint256 tokensOut);
    event Delivered(bytes32 indexed messageHash, uint32 outDomain, bytes32 recipient, uint256 amount, bytes32 hyperlaneMessageId);
    event Refunded(bytes32 indexed messageHash, uint32 domain, bytes32 recipient, uint256 usdc, string reason);
    event FellBack(bytes32 indexed messageHash, address arcRecipient, address asset, uint256 amount);

    error BadMessage(string why);
    error ReceiveFailed();

    constructor(address transmitter, address messenger, address usdc, address hub, address[3] memory launchers) {
        if (transmitter == address(0) || messenger == address(0) || usdc == address(0) || hub == address(0) || launchers[0] == address(0)) {
            revert BadMessage("config");
        }
        TRANSMITTER = IMessageTransmitterV2(transmitter);
        MESSENGER = ITokenMessengerV2(messenger);
        USDC = IERC20(usdc);
        HUB = IDoorHub(hub);
        (LAUNCHER_0, LAUNCHER_1, LAUNCHER_2) = (launchers[0], launchers[1], launchers[2]);
    }

    /// Native USDC on Arc pays Hyperlane's interchain gas; the ERC-20 view of the same balance moves with it.
    receive() external payable {}

    function isLauncher(address l) public view returns (bool) {
        return l != address(0) && (l == LAUNCHER_0 || l == LAUNCHER_1 || l == LAUNCHER_2);
    }

    /// Relay a buyer's CCTP transfer and fill its order. Permissionless; the relayer is paid `order.relayerFee`.
    function buy(bytes calldata message, bytes calldata attestation) external nonReentrant returns (uint256 tokensOut) {
        if (message.length < BODY + B_HOOK) revert BadMessage("short");
        bytes32 caller = bytes32(message[DEST_CALLER:DEST_CALLER + 32]);
        if (caller != bytes32(uint256(uint160(address(this)))) && caller != bytes32(0)) revert BadMessage("caller");
        if (bytes32(message[BODY + B_MINT_RECIPIENT:BODY + B_MINT_RECIPIENT + 32]) != bytes32(uint256(uint160(address(this))))) {
            revert BadMessage("recipient");
        }
        uint256 before = USDC.balanceOf(address(this));
        if (!TRANSMITTER.receiveMessage(message, attestation)) revert ReceiveFailed();
        uint256 minted = USDC.balanceOf(address(this)) - before;
        // CCTP mints amount - feeExecuted; trust the balance, but it must match what the message says
        uint256 amount = uint256(bytes32(message[BODY + B_AMOUNT:BODY + B_AMOUNT + 32]));
        uint256 feeExec = uint256(bytes32(message[BODY + B_FEE_EXECUTED:BODY + B_FEE_EXECUTED + 32]));
        if (minted != amount - feeExec) revert BadMessage("mint");
        bytes32 h = keccak256(message);
        src = Source(uint32(bytes4(message[4:8])), bytes32(message[BODY + B_SENDER:BODY + B_SENDER + 32]));

        // From here on the USDC is the buyer's: every path ends in a fill or a refund, never a revert.
        Order memory o;
        bool decoded;
        try this.decodeOrder(message[BODY + B_HOOK:]) returns (Order memory d) {
            o = d;
            decoded = d.version == ORDER_VERSION;
        } catch {}
        if (!decoded) {
            // no readable order: send the USDC back to whoever burned it, on the chain it came from (both are in the
            // attested message: header sourceDomain, body messageSender)
            Order memory back;
            back.refundDomain = src.domain;
            back.refundRecipient = src.sender;
            _refund(h, back, minted, "unreadable order");
            return 0;
        }

        uint256 fee = o.relayerFee < minted ? o.relayerFee : minted;
        if (fee > 0) USDC.safeTransfer(msg.sender, fee);
        uint256 usdcLeft = minted - fee;

        (bool okToTrade, string memory why, uint256 gasWei, address venue) = _check(o);
        if (!okToTrade) {
            _refund(h, o, usdcLeft, why);
            return 0;
        }
        uint256 gasUsdc = gasWei == 0 ? 0 : (gasWei + 1e12 - 1) / 1e12; // native 18 dp -> USDC 6 dp, rounded up
        if (gasUsdc >= usdcLeft) {
            _refund(h, o, usdcLeft, "delivery gas exceeds the order");
            return 0;
        }
        uint256 spend = usdcLeft - gasUsdc;

        uint256 tokBefore = IERC20(o.token).balanceOf(address(this));
        USDC.forceApprove(venue, spend);
        try IDoorVenue(venue).buy(o.token, spend, o.minOut, address(this), o.deadline) returns (uint256) {
            USDC.forceApprove(venue, 0);
        } catch {
            USDC.forceApprove(venue, 0);
            _refund(h, o, USDC.balanceOf(address(this)) - before, "the price moved past your minimum or the venue refused");
            return 0;
        }
        tokensOut = IERC20(o.token).balanceOf(address(this)) - tokBefore;
        // anything the venue did not spend goes back with the buyer's tokens
        uint256 unspent = USDC.balanceOf(address(this)) - before - gasUsdc;
        emit Bought(h, o.token, o.outRecipient, o.outDomain, spend - unspent, tokensOut);
        _deliver(h, o, tokensOut, gasWei);
        if (unspent > 0) _refundQuiet(h, o, unspent);
        // dust from rounding the gas up stays with the buyer too
        uint256 dust = USDC.balanceOf(address(this)) - before;
        if (dust > 0) USDC.safeTransfer(o.arcFallback, dust);
    }

    /// External so `buy` can try it (a malformed hook must not strand the USDC mid-call).
    function decodeOrder(bytes calldata hook) external pure returns (Order memory) {
        return abi.decode(hook, (Order));
    }

    function _check(Order memory o) internal view returns (bool, string memory, uint256 gasWei, address venue) {
        if (o.arcFallback == address(0)) return (false, "no Arc fallback address", 0, address(0));
        if (block.timestamp > o.deadline) return (false, "the order expired before it reached Arc", 0, address(0));
        if (!isLauncher(o.launcher)) return (false, "not a UniPad launcher", 0, address(0));
        try IDoorLaunchInfo(o.launcher).getLaunch(o.token) returns (IDoorLaunchInfo.Launch memory l) {
            if (l.creator == address(0)) return (false, "not a token of this launcher", 0, address(0));
        } catch {
            return (false, "not a token of this launcher", 0, address(0));
        }
        venue = IDoorLauncher(o.launcher).venue();
        if (venue == address(0)) return (false, "launcher has no venue", 0, address(0));
        if (o.outDomain != 5042) {
            if (HUB.saltOfRouter(o.homeRouter) == bytes32(0)) return (false, "not a UniWarpHub route", 0, address(0));
            try IDoorWarp(o.homeRouter).wrappedToken() returns (address w) {
                if (w != o.token) return (false, "route is for another token", 0, address(0));
            } catch {
                return (false, "route is not a home router", 0, address(0));
            }
            try IDoorWarp(o.homeRouter).quoteGasPayment(o.outDomain) returns (uint256 q) {
                gasWei = q + q / 10; // 10% headroom, as the app pays
            } catch {
                return (false, "the route does not reach that chain", 0, address(0));
            }
        } else if (o.outRecipient >> 160 != 0 || o.outRecipient == bytes32(0)) {
            return (false, "bad Arc recipient", 0, address(0));
        }
        return (true, "", gasWei, venue);
    }

    function _deliver(bytes32 h, Order memory o, uint256 amount, uint256 gasWei) internal {
        if (o.outDomain == 5042) {
            IERC20(o.token).safeTransfer(address(uint160(uint256(o.outRecipient))), amount);
            emit Delivered(h, 5042, o.outRecipient, amount, bytes32(0));
            return;
        }
        IERC20(o.token).forceApprove(o.homeRouter, amount);
        try IDoorWarp(o.homeRouter).transferRemote{value: gasWei}(o.outDomain, o.outRecipient, amount) returns (bytes32 id) {
            emit Delivered(h, o.outDomain, o.outRecipient, amount, id);
        } catch {
            // e.g. the launch's max-wallet window still caps the home router: the tokens wait on Arc for the buyer
            IERC20(o.token).forceApprove(o.homeRouter, 0);
            IERC20(o.token).safeTransfer(o.arcFallback, amount);
            emit FellBack(h, o.arcFallback, o.token, amount);
        }
    }

    function _refund(bytes32 h, Order memory o, uint256 usdc, string memory why) internal {
        if (usdc == 0) return;
        if (o.refundDomain == ARC_DOMAIN || o.refundRecipient == bytes32(0)) {
            // on Arc: to the refund address when it is an Arc address, else the buyer's Arc fallback
            address to = o.refundDomain == ARC_DOMAIN && o.refundRecipient >> 160 == 0 && o.refundRecipient != bytes32(0)
                ? address(uint160(uint256(o.refundRecipient)))
                : o.arcFallback;
            if (to == address(0)) {
                _refundToSource(h, usdc, why);
                return;
            }
            USDC.safeTransfer(to, usdc);
            emit Refunded(h, ARC_DOMAIN, bytes32(uint256(uint160(to))), usdc, why);
            return;
        }
        USDC.forceApprove(address(MESSENGER), usdc);
        // standard finality (no fee); the buyer (or the bridge page) completes the mint on their chain
        try MESSENGER.depositForBurn(usdc, o.refundDomain, o.refundRecipient, address(USDC), bytes32(0), 0, 2000) {
            emit Refunded(h, o.refundDomain, o.refundRecipient, usdc, why);
        } catch {
            USDC.forceApprove(address(MESSENGER), 0);
            if (o.arcFallback == address(0)) {
                _refundToSource(h, usdc, why);
                return;
            }
            USDC.safeTransfer(o.arcFallback, usdc);
            emit FellBack(h, o.arcFallback, address(USDC), usdc);
        }
    }

    /// The burner, on the chain the USDC came from: a lane CCTP just used, so the burn back is accepted.
    function _refundToSource(bytes32 h, uint256 usdc, string memory why) internal {
        if (src.sender == bytes32(0)) revert BadMessage("no refund address");
        USDC.forceApprove(address(MESSENGER), usdc);
        MESSENGER.depositForBurn(usdc, src.domain, src.sender, address(USDC), bytes32(0), 0, 2000);
        emit Refunded(h, src.domain, src.sender, usdc, why);
    }

    function _refundQuiet(bytes32 h, Order memory o, uint256 usdc) internal {
        _refund(h, o, usdc, "unspent");
    }
}
