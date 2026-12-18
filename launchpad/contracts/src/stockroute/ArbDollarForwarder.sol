// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// Stock route B, the fast dollar leg through Arbitrum (docs/STOCK_ROUTE_B_GO.md, "Speed-up via Arbitrum").
///
///   BUY   Starknet USDC --CCTP V2 fast, hook data--> this contract --Across--> Robinhood USDG, paid to the order's box
///   SALE  Robinhood USDG --Across, message--> this contract --CCTP V2 fast--> Starknet USDC, paid to the seller
///
/// No owner, no admin, no keys, nothing upgradeable. Funds are never held between transactions: every inbound leg is
/// forwarded in the same transaction it arrives in. Anyone may relay; the destination of every dollar is fixed by data
/// the user signed on the source chain (Circle attests the hook data as part of the burn; Across delivers the message
/// as the depositor wrote it), never by the caller.
///
/// Failure paths (a dollar is never stranded here):
///  - BUY hook expired / out of Across's window / Across refuses the deposit: the USDC goes to the order's pocket and
///    straight back to the user's Starknet address over CCTP (standard transfer, no fee).
///  - BUY Across deposit never filled: Across refunds the depositor, which IS the order's pocket (a CREATE2 address
///    fixed per CCTP nonce). `flush` (anyone) deploys the pocket if needed and burns its whole balance to the user's
///    Starknet address. A filled order's pocket stays empty.
///  - SALE: this contract only accepts a fill from the SpokePool in USDC with a well-formed message; anything else
///    reverts, so no relayer fills it and Across refunds the depositor on Robinhood.
contract ArbDollarForwarder {
    using SafeERC20 for IERC20;

    uint32 public constant STARKNET_DOMAIN = 25;
    uint256 public constant ROBINHOOD_CHAIN_ID = 4663;
    /// hook data: (bytes32 box on Robinhood, uint256 minOut USDG, uint256 fillDeadline, bytes32 refundTo on Starknet)
    uint256 internal constant HOOK_LEN = 128;
    /// CCTP V2 message layout (header 148 bytes, then the burn body)
    uint256 internal constant H_SOURCE = 4;
    uint256 internal constant H_NONCE = 12;
    uint256 internal constant H_BODY = 148;
    uint256 internal constant B_MINT_RECIPIENT = 36;
    uint256 internal constant B_AMOUNT = 68;
    uint256 internal constant B_MESSAGE_SENDER = 100;
    uint256 internal constant B_FEE_EXECUTED = 164;
    uint256 internal constant B_HOOK = 228;
    /// the most a sale may pay Circle for the fast transfer (1.4 bps measured 2026-12-12)
    uint256 public constant MAX_FAST_FEE_BPS = 10;
    /// a buy must leave Across at least this long to fill, and may not ask beyond Across's own buffer
    uint32 public constant MIN_FILL_WINDOW = 60;

    IERC20 public immutable USDC;
    address public immutable USDG_ON_ROBINHOOD;
    IMessageTransmitterV2 public immutable TRANSMITTER;
    ITokenMessengerV2 public immutable MESSENGER;
    IAcrossSpokePool public immutable SPOKE;

    event BuyForwarded(bytes32 indexed nonce, address indexed box, uint256 amount, uint256 minOut, uint32 fillDeadline, address pocket);
    event BuyReturned(bytes32 indexed nonce, bytes32 indexed refundTo, uint256 amount, string why);
    event SaleForwarded(bytes32 indexed snUser, uint256 amount, uint256 maxFee);
    event PocketFlushed(address indexed pocket, bytes32 indexed refundTo, uint256 amount);

    error BadMessage();
    error NotSpoke();
    error BadSale();

    constructor(IERC20 usdc, address usdgOnRobinhood, IMessageTransmitterV2 transmitter, ITokenMessengerV2 messenger, IAcrossSpokePool spoke) {
        if (address(usdc).code.length == 0 || address(transmitter).code.length == 0 || address(messenger).code.length == 0
            || address(spoke).code.length == 0 || usdgOnRobinhood == address(0)) revert BadMessage();
        USDC = usdc;
        USDG_ON_ROBINHOOD = usdgOnRobinhood;
        TRANSMITTER = transmitter;
        MESSENGER = messenger;
        SPOKE = spoke;
    }

    // ───────────────────────────── BUY: Starknet -> Robinhood ─────────────────────────────

    /// Receive one CCTP burn whose mintRecipient AND destinationCaller are this contract, and forward it to Across in
    /// the same transaction. Anyone may call; CCTP rejects a reused nonce, so each burn is forwarded once.
    function relay(bytes calldata message, bytes calldata attestation) external {
        // Only this contract can submit a message whose destinationCaller is this contract, so relay must never revert
        // on a message Circle accepts: a revert here would leave that burn unclaimable forever. Every malformed hook
        // therefore pays back to the Starknet sender instead of reverting.
        if (message.length < H_BODY + B_HOOK) revert BadMessage(); // not a CCTP V2 burn; Circle would refuse it too
        if (uint32(bytes4(message[H_SOURCE:H_SOURCE + 4])) != STARKNET_DOMAIN) revert BadMessage();
        bytes calldata body = message[H_BODY:];
        bytes32 nonce = bytes32(message[H_NONCE:H_NONCE + 32]);

        uint256 before = USDC.balanceOf(address(this));
        if (!TRANSMITTER.receiveMessage(message, attestation)) revert BadMessage();
        // a burn naming us as caller but someone else as recipient: Circle has now paid that recipient; nothing to forward
        if (address(uint160(uint256(bytes32(body[B_MINT_RECIPIENT:B_MINT_RECIPIENT + 32])))) != address(this)) return;
        uint256 got = USDC.balanceOf(address(this)) - before;
        if (got == 0) return;

        // the Starknet account that signed the burn: the refund address when the hook cannot be read
        bytes32 refundTo = bytes32(body[B_MESSAGE_SENDER:B_MESSAGE_SENDER + 32]);
        bytes32 box32;
        uint256 minOut;
        uint256 deadline;
        string memory why;
        if (body.length != B_HOOK + HOOK_LEN) {
            why = "unreadable hook";
        } else {
            bytes32 hookRefund;
            (box32, minOut, deadline, hookRefund) = abi.decode(body[B_HOOK:], (bytes32, uint256, uint256, bytes32));
            if (hookRefund != bytes32(0)) refundTo = hookRefund;
            if (uint256(box32) >> 160 != 0 || box32 == bytes32(0)) why = "bad box";
            else if (minOut == 0 || minOut > got) why = "bad minimum";
            else if (deadline < block.timestamp + MIN_FILL_WINDOW || deadline > block.timestamp + SPOKE.fillDeadlineBuffer()) why = "deadline outside Across's window";
        }

        address pocket = pocketOf(refundTo, nonce);
        if (bytes(why).length == 0) {
            address box = address(uint160(uint256(box32)));
            USDC.forceApprove(address(SPOKE), got);
            try SPOKE.depositV3(pocket, box, address(USDC), USDG_ON_ROBINHOOD, got, minOut, ROBINHOOD_CHAIN_ID, address(0),
                uint32(block.timestamp), uint32(deadline), 0, "") {
                USDC.forceApprove(address(SPOKE), 0);
                emit BuyForwarded(nonce, box, got, minOut, uint32(deadline), pocket);
                return;
            } catch {
                USDC.forceApprove(address(SPOKE), 0);
                why = "Across refused the deposit";
            }
        }
        USDC.safeTransfer(pocket, got);
        _flush(refundTo, nonce);
        emit BuyReturned(nonce, refundTo, got, why);
    }

    /// Send whatever a buy's pocket holds (an Across refund of an unfilled deposit) back to the user's Starknet address.
    function flush(bytes32 refundTo, bytes32 nonce) external returns (uint256) {
        return _flush(refundTo, nonce);
    }

    function pocketOf(bytes32 refundTo, bytes32 nonce) public view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(refundTo, nonce), keccak256(_pocketCode(refundTo))));
        return address(uint160(uint256(h)));
    }

    function _flush(bytes32 refundTo, bytes32 nonce) internal returns (uint256 amount) {
        address p = pocketOf(refundTo, nonce);
        if (p.code.length == 0) {
            bytes memory code = _pocketCode(refundTo);
            bytes32 salt = _salt(refundTo, nonce);
            address made;
            assembly ("memory-safe") { made := create2(0, add(code, 0x20), mload(code), salt) }
            if (made != p) revert BadMessage();
        }
        amount = ReturnPocket(p).flush();
        if (amount != 0) emit PocketFlushed(p, refundTo, amount);
    }

    function _salt(bytes32 refundTo, bytes32 nonce) internal pure returns (bytes32) {
        return keccak256(abi.encode(refundTo, nonce));
    }

    function _pocketCode(bytes32 refundTo) internal view returns (bytes memory) {
        return abi.encodePacked(type(ReturnPocket).creationCode, abi.encode(USDC, MESSENGER, refundTo));
    }

    // ───────────────────────────── SALE: Robinhood -> Starknet ─────────────────────────────

    /// Across calls this after paying `amount` of `tokenSent` to this contract. message = (bytes32 snUser, uint256 maxFee).
    function handleV3AcrossMessage(address tokenSent, uint256 amount, address, bytes calldata message) external {
        if (msg.sender != address(SPOKE)) revert NotSpoke();
        if (tokenSent != address(USDC) || message.length != 64 || amount == 0) revert BadSale();
        (bytes32 snUser, uint256 maxFee) = abi.decode(message, (bytes32, uint256));
        if (snUser == bytes32(0) || maxFee * 10_000 > amount * MAX_FAST_FEE_BPS) revert BadSale();
        USDC.forceApprove(address(MESSENGER), amount);
        // fast (threshold 1000); if Circle's fee is above maxFee the transfer settles as standard, never for more
        MESSENGER.depositForBurn(amount, STARKNET_DOMAIN, snUser, address(USDC), bytes32(0), maxFee, 1000);
        emit SaleForwarded(snUser, amount, maxFee);
    }
}

/// One per buy (CREATE2, salt = refund address + CCTP nonce). Holds nothing except an Across refund for that buy, and
/// can only send it to the buyer's Starknet address. No owner; `flush` is open to anyone.
contract ReturnPocket {
    using SafeERC20 for IERC20;

    IERC20 public immutable USDC;
    ITokenMessengerV2 public immutable MESSENGER;
    bytes32 public immutable REFUND_TO;

    constructor(IERC20 usdc, ITokenMessengerV2 messenger, bytes32 refundTo) {
        USDC = usdc;
        MESSENGER = messenger;
        REFUND_TO = refundTo;
    }

    function flush() external returns (uint256 bal) {
        bal = USDC.balanceOf(address(this));
        if (bal == 0) return 0;
        USDC.forceApprove(address(MESSENGER), bal);
        // standard transfer (threshold 2000): no fee, ~15-19 min from Arbitrum; a refund need not be fast
        MESSENGER.depositForBurn(bal, 25, REFUND_TO, address(USDC), bytes32(0), 0, 2000);
    }
}

interface IMessageTransmitterV2 {
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool);
}

interface ITokenMessengerV2 {
    function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken,
        bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) external;
}

interface IAcrossSpokePool {
    function fillDeadlineBuffer() external view returns (uint32);
    function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount,
        uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline,
        uint32 exclusivityDeadline, bytes calldata message) external payable;
}
