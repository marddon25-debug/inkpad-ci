// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IFastLaneHub {
    function saltOfRouter(address router) external view returns (bytes32);
}

interface IFastLaneWarp {
    function wrappedToken() external view returns (address);
    function routers(uint32 domain) external view returns (bytes32);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
}

interface IFastLaneMailbox {
    function quoteDispatch(uint32 destination, bytes32 recipient, bytes calldata body) external view returns (uint256);
    function dispatch(uint32 destination, bytes32 recipient, bytes calldata body) external payable returns (bytes32);
}

/// @title UniFastLaneArc - instant, trustless Arc -> Starknet moves of UniPad multi-chain tokens (Arc side)
/// @notice Arc's two Hyperlane validators must both sign a message before Starknet accepts it, and one of them signs
/// 27-45 s after the send (measured 2026-11-03). This lane makes the move feel instant without trusting anyone:
/// ONE call here (1) moves `amount` through the token's own UniWarpHub home route to the Starknet FastLane contract
/// (the copies are minted there) and (2) sends the intent (n, copy, user, amount) to that contract. A fronter that sees
/// this transaction pays the user from its own copies within seconds and is repaid from the delivered copies only if it
/// paid exactly this intent; with no fronter the contract pays the user itself when Hyperlane delivers.
/// @dev Only hub-deployed home routers (ownerless Hyperlane collateral routers, `saltOfRouter != 0`) are accepted, so
/// the Warp transfer is real and the copy is the route's own. No owner, no fee of its own, no upgrade; nothing is held.
contract UniFastLaneArc is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint32 public constant STARKNET = 358974494;

    IFastLaneMailbox public immutable MAILBOX;
    IFastLaneHub public immutable HUB;
    /// The Starknet FastLane contract (web/cairo/fast_lane), as Hyperlane's bytes32 recipient.
    bytes32 public immutable LANE;

    /// Intent counter: unique per intent, the key the Starknet side settles by.
    uint256 public nonce;

    event Sent(uint256 indexed n, address indexed from, address indexed router, bytes32 copy, bytes32 user, uint256 amount, bytes32 warpId, bytes32 intentId);

    error Bad(string why);

    constructor(address mailbox, address hub, bytes32 lane) {
        if (mailbox == address(0) || hub == address(0) || lane == bytes32(0)) revert Bad("config");
        MAILBOX = IFastLaneMailbox(mailbox);
        HUB = IFastLaneHub(hub);
        LANE = lane;
    }

    /// The intent body the Starknet side decodes: five 32-byte words. It names the Arc router, so the Starknet side
    /// pays only intents whose copy really is that router's (a junk route naming another route's copy is refused).
    function intentBody(uint256 n, address router, bytes32 copy, bytes32 user, uint256 amount) public pure returns (bytes memory) {
        return abi.encode(n, bytes32(uint256(uint160(router))), copy, user, amount);
    }

    /// Starknet addresses are felts below 2^251.
    uint256 internal constant FELT_ADDR = 2 ** 251;

    /// What `send` costs in Arc's native USDC: the Warp transfer's and the intent's interchain gas.
    function quote(address router, bytes32 user, uint256 amount) external view returns (uint256 warpFee, uint256 intentFee) {
        warpFee = IFastLaneWarp(router).quoteGasPayment(STARKNET);
        intentFee = MAILBOX.quoteDispatch(STARKNET, LANE, intentBody(nonce + 1, router, IFastLaneWarp(router).routers(STARKNET), user, amount));
    }

    /// Move `amount` of `router`'s token to `user` on Starknet. msg.value pays both fees (see `quote`); the rest is refunded.
    function send(address router, bytes32 user, uint256 amount) external payable nonReentrant returns (uint256 n) {
        if (HUB.saltOfRouter(router) == bytes32(0)) revert Bad("not a UniPad route");
        bytes32 copy = IFastLaneWarp(router).routers(STARKNET);
        if (copy == bytes32(0)) revert Bad("no Starknet copy");
        if (user == bytes32(0) || amount == 0) revert Bad("user/amount");
        // a value Starknet can't take as an address would leave the delivered copies stuck in the lane
        if (uint256(user) >= FELT_ADDR || uint256(copy) >= FELT_ADDR) revert Bad("not a Starknet address");
        // home routers hold the real token (collateral); a synthetic router has no wrappedToken and reverts here
        IERC20 token = IERC20(IFastLaneWarp(router).wrappedToken());
        uint256 b0 = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = token.balanceOf(address(this)) - b0; // the amount that really moves (fee-on-transfer safe)
        token.forceApprove(router, got);

        uint256 warpFee = IFastLaneWarp(router).quoteGasPayment(STARKNET);
        bytes32 warpId = IFastLaneWarp(router).transferRemote{value: warpFee}(STARKNET, LANE, got);
        n = ++nonce;
        bytes memory body = intentBody(n, router, copy, user, got);
        uint256 intentFee = MAILBOX.quoteDispatch(STARKNET, LANE, body);
        if (msg.value < warpFee + intentFee) revert Bad("fee");
        bytes32 intentId = MAILBOX.dispatch{value: intentFee}(STARKNET, LANE, body);
        emit Sent(n, msg.sender, router, copy, user, got, warpId, intentId);

        uint256 rest = msg.value - warpFee - intentFee;
        if (rest > 0) {
            (bool ok,) = msg.sender.call{value: rest}("");
            if (!ok) revert Bad("refund");
        }
    }
}
