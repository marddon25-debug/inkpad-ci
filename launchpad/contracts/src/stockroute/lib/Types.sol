// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Shared types of STARKPad stock route B on Robinhood Chain (docs/STOCK_ROUTE_B_DESIGN.md §5.0).

// Starknet's Hyperlane domain.
uint32 constant SN_DOMAIN = 358974494;
// A Starknet address is a felt below 2^251. 0 or anything at/above this bound can never receive a Hyperlane transfer.
uint256 constant FELT_BOUND = 2 ** 251;

uint8 constant VENUE_KYBER = 1; // KyberSwap MetaAggregationRouterV2 `swap`, calldata decoded and checked (§4 step 2)
// Retired (audit round 2 L-3): RhStockRoute.addVenue refuses it and no box runs it. Kept so old ids stay readable.
uint8 constant VENUE_GENERIC = 2;

uint8 constant KIND_BUY = 1;
uint8 constant KIND_SELL = 2;
uint8 constant KIND_HOME = 3;

uint8 constant ACTION_PAY_TO_EVM = 1; // every box balance to an EVM address the user named
uint8 constant ACTION_LAYERSWAP = 2; // USDG into the user's own Layerswap swap

// Box lanes. Lane 0 is the standard (no parked money) box, fixed at deploy. Other lanes (for example a v2 capital-backed
// fast lane) are add-only box implementations the factory deploys later; an order names its lane and its box address
// commits to that lane's code, so a lane added later can never run on a lane-0 box.
uint8 constant LANE_STANDARD = 0;

/// One buy: Starknet USDC -> (Layerswap) -> USDG in the box -> stock -> S-stock on Starknet.
struct BuyOrder {
    bytes32 snUser; // Starknet account; != 0 and < 2^251
    address stock; // Robinhood stock token; must have a route
    uint256 minIn; // USDG (6 dp) the box must hold before it may buy (= Layerswap min_receive)
    uint256 minRate; // floor: got >= amountIn * minRate / 1e18 (stock wei per USDG unit, 1e18-scaled)
    uint256 keeperFee; // USDG to the executing keeper (or the refund caller); <= MAX_KEEPER_FEE
    uint16 feeBps; // the MOST platform fee this order pays (bps of USDG in; <= MAX_FEE_BPS); charged: min(this, the route's feeBps)
    uint64 deadline; // buy while block.timestamp <= deadline; refund only after
    bytes32 salt; // 32 random bytes from the user's browser
    uint8 lane; // box implementation: 0 standard; a lane id registered with RhStockRoute.addLane otherwise
}

/// One sell: S-stock burned on Starknet -> stock released to the box -> USDG -> Layerswap -> Starknet USDC.
struct SellOrder {
    bytes32 snUser;
    address token; // stock token, or USDG for a plain S-USDG cash-out (no swap)
    uint256 amount; // raw units burned on Starknet (1:1 with the token)
    uint256 minOut; // USDG floor from the sale (before fees)
    uint256 keeperFee; // USDG
    uint16 feeBps;
    uint64 deadline; // sale while <= deadline (and <= lsExpiry); returnSell only after either
    // The user's Layerswap swap (Robinhood USDG -> Starknet USDC, use_depository=true), checked by the browser against
    // the swap's own deposit action before signing (docs/STOCK_ROUTE_B_LAYERSWAP.md):
    bytes32 lsId; // swap.metadata.sequence_number (int64) left-padded to 32 bytes = encoded_args[0]; NOT the swap UUID
    address lsReceiver; // encoded_args[2]: a Layerswap solver wallet, must be in the Depository's getWhitelistedAddresses()
    uint256 lsAmount; // encoded_args[3]; net proceeds must cover it; <= RhStockRoute.maxLsDeposit()
    uint64 lsExpiry; // Layerswap swap created_at + 5 h
    bool lsAll; // false: deposit exactly lsAmount; true: deposit all net proceeds (only after probe P5)
    bytes32 salt;
    uint8 lane; // as BuyOrder.lane
}

/// An allowlisted swap venue. Ids are add-only; the guardian (or owner) may disable one.
struct Venue {
    address router;
    address approveTarget;
    uint8 kind;
    bool enabled;
}

/// Box immutables, fixed by RhStockRoute when it deploys the implementations.
struct BoxConfig {
    address usdg;
    address feeRecipient;
    uint16 maxFeeBps;
    uint256 maxKeeperFee;
    address lsDepository;
    uint256 surplusMin;
}

library Felt {
    function ok(bytes32 x) internal pure returns (bool) {
        return x != bytes32(0) && uint256(x) < FELT_BOUND;
    }
}

/// Hyperlane v12.2.0 HypERC20Collateral surface used here (selectors checked against the pinned bytecode).
interface IHypCollateral {
    function initialize(address hook, address ism, address owner) external;
    function enrollRemoteRouter(uint32 domain, bytes32 router) external;
    function setDestinationGas(uint32 domain, uint256 gas) external;
    function renounceOwnership() external;
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function owner() external view returns (address);
    function interchainSecurityModule() external view returns (address);
    function hook() external view returns (address);
    function routers(uint32 domain) external view returns (bytes32);
    function destinationGas(uint32 domain) external view returns (uint256);
    function wrappedToken() external view returns (address);
    function feeRecipient() external view returns (address);
    function mailbox() external view returns (address);
    function totalAssets() external view returns (uint256);
}

interface IHypMailboxLike {
    function defaultIsm() external view returns (address);
    function localDomain() external view returns (uint32);
}

interface IInterchainSecurityModuleLike {
    function moduleType() external view returns (uint8);
    function verify(bytes calldata metadata, bytes calldata message) external returns (bool);
}

/// Layerswap Depository (EVM): `depositERC20(id, token, receiver, amount)`, selector 0xf4371f63. Robinhood Chain:
/// 0xE226E4825CB215aBaFAd98fdd400583eAb6a594f (Sourcify exact match, not a proxy). It reverts unless `receiver` is
/// whitelisted and moves `amount` straight from the caller to `receiver`, holding nothing.
interface ILayerswapDepository {
    function depositERC20(bytes32 id, address token, address receiver, uint256 amount) external;
    function isWhitelisted(address receiver) external view returns (bool);
    function getWhitelistedAddresses() external view returns (address[] memory);
    function paused() external view returns (bool);
}

/// What a box reads from its factory at run time.
interface IRhRouteCaps {
    function maxLsDeposit() external view returns (uint256);
}
