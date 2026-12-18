// STARKPad stock route B: EVERY contract interface the browser and the server call, in one module, so a contract
// change (launchpad/docs/STOCK_ROUTE_B_DEPLOY.md lists them) is one edit here. Robinhood Chain side: RhStockRoute,
// its boxes, SStockGuardIsm, the Hyperlane collateral routers, mailbox and merkle tree hook, the Layerswap Depository
// and KyberSwap's MetaAggregationRouterV2. Starknet side: the entrypoint names and Cairo argument layouts.
// Pinned against launchpad/contracts/src/stockroute/** by scripts/stock-route-b.test.mjs (signatures read from source).
import { parseAbi, parseAbiParameters } from "viem";

/** `BuyOrder` / `SellOrder` exactly as lib/Types.sol declares them (field order is the hash). */
export const BUY_ORDER_TUPLE = parseAbiParameters(
  "(bytes32 snUser, address stock, uint256 minIn, uint256 minRate, uint256 keeperFee, uint16 feeBps, uint64 deadline, bytes32 salt, uint8 lane)",
);
export const SELL_ORDER_TUPLE = parseAbiParameters(
  "(bytes32 snUser, address token, uint256 amount, uint256 minOut, uint256 keeperFee, uint16 feeBps, uint64 deadline, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, bool lsAll, bytes32 salt, uint8 lane)",
);
const STRUCTS = [
  "struct BuyOrder { bytes32 snUser; address stock; uint256 minIn; uint256 minRate; uint256 keeperFee; uint16 feeBps; uint64 deadline; bytes32 salt; uint8 lane; }",
  "struct SellOrder { bytes32 snUser; address token; uint256 amount; uint256 minOut; uint256 keeperFee; uint16 feeBps; uint64 deadline; bytes32 lsId; address lsReceiver; uint256 lsAmount; uint64 lsExpiry; bool lsAll; bytes32 salt; uint8 lane; }",
  "struct Venue { address router; address approveTarget; uint8 kind; bool enabled; }",
] as const;

/** RhStockRoute (factory, registry, rescue receiver). */
export const routeAbi = parseAbi([
  ...STRUCTS,
  "function openAndBuy(BuyOrder o, uint8 venueId, uint256 amountIn, bytes route) payable returns (address box, bytes32 messageId)",
  "function openAndSell(SellOrder o, uint8 venueId, bytes route) payable returns (address box, bytes32 surplusMessageId)",
  "function refundBuy(BuyOrder o) payable returns (bytes32)",
  "function returnSell(SellOrder o) payable returns (bytes32)",
  "function sweepBuy(BuyOrder o, address token) payable returns (bytes32)",
  "function sweepSell(SellOrder o, address token) payable returns (bytes32)",
  "function flushHome(bytes32 snUser, address token) payable returns (bytes32)",
  "function executeRescue(uint8 kind, bytes order, address[] extra)",
  // audit 2026-12-11 M-1: keeper-only, for a sell order that can still fill: its release may use the router's sale reserve
  "function expectRelease(SellOrder o)",
  // audit H1: a home box has no deadline; this public notice is its clock (EXIT_GRACE later anyone may flushHome it)
  "function noteHome(bytes32 snUser, address token)",
  "function buyHash(BuyOrder o) pure returns (bytes32)",
  "function sellHash(SellOrder o) pure returns (bytes32)",
  "function homeSalt(bytes32 snUser) pure returns (bytes32)",
  "function buyBoxOf(BuyOrder o) view returns (address)",
  "function sellBoxOf(SellOrder o) view returns (address)",
  "function homeBoxOf(bytes32 snUser) view returns (address)",
  "function venue(uint8 id) view returns (Venue)",
  "function routeOf(address token) view returns (address)",
  "function keeper(address) view returns (bool)",
  "function keepers() view returns (address[])",
  "function routeCount() view returns (uint256)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function guardian() view returns (address)",
  "function homeNotice(address box, address token) view returns (uint64 since, uint192 amount)",
  // the platform fee now (bps, owner-set, 0..MAX_FEE_BPS): a fill charges min(this, the order's signed feeBps)
  "function feeBps() view returns (uint16)",
  // refund / return / sweep / flush are keeper-only this long after the order can no longer fill, then open to anyone
  "function EXIT_GRACE() view returns (uint64)",
  // a rescue that pays an EVM address becomes executable this long after it lands (a Layerswap one: RESCUE_DELAY)
  "function RESCUE_DELAY_EVM() view returns (uint64)",
  "function rescueOf(address box) view returns (uint8 kind, uint8 action, address payTo, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, uint64 notBefore, bool vetoed)",
  "function rescueSeq(address box) view returns (uint64)",
  // a pending rescue request freezes the box: fills, refunds, returns, sweeps and flushHome revert RescuePending
  "function rescuePending(address box) view returns (bool)",
  "function RESCUE_WINDOW() view returns (uint64)",
  "function LS_DEPOSIT_BOUND() view returns (uint256)",
  "function RESCUE_DELAY() view returns (uint64)",
  "function backing(address token) view returns (uint256)",
  "function USDG() view returns (address)",
  "function LS_DEPOSITORY() view returns (address)",
  "function MAX_FEE_BPS() view returns (uint16)",
  "function MAX_KEEPER_FEE() view returns (uint256)",
  "function BUY_IMPL() view returns (address)",
  "function SELL_IMPL() view returns (address)",
  "function HOME_IMPL() view returns (address)",
  "function ISM() view returns (address)",
  // per-deposit Layerswap cap (a sale's lsAmount above it reverts TooBig) and the lane fill switches (LaneOff)
  "function maxLsDeposit() view returns (uint256)",
  "function laneOn(uint8 lane) view returns (bool)",
  "function buyImplOf(uint8 lane) view returns (address)",
  "function sellImplOf(uint8 lane) view returns (address)",
  "event BoxOpened(bytes32 indexed key, address indexed box, uint8 kind)",
  "event RescueRequested(address indexed box, bytes32 indexed snUser, uint8 kind, uint8 action, address payTo, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, uint64 seq, uint64 notBefore)",
  "event RescueExecuted(address indexed box, uint8 kind, uint8 action, address payTo)",
  "event RescueVetoed(address indexed box)",
  "event FeeSet(uint16 feeBps)",
  "event HomeNoticed(address indexed box, bytes32 indexed snUser, address indexed token, uint256 amount, uint64 openAt)",
]);

/** The boxes (RhBoxBase + RhBuyBox + RhSellBox + RhHomeBox): state and the events the keeper follows. */
export const boxAbi = parseAbi([
  "function state() view returns (uint8)",
  "event Bought(bytes32 indexed orderHash, uint256 amountIn, uint256 got, uint256 sent, uint256 fee, uint256 keeperFee, bytes32 messageId)",
  "event Refunded(bytes32 indexed orderHash, uint256 amount, uint256 keeperFee, bytes32 messageId)",
  "event Sold(bytes32 indexed orderHash, uint256 amountIn, uint256 got, uint256 fee, uint256 keeperFee, uint256 deposited, bytes32 surplusMessageId)",
  "event Returned(bytes32 indexed orderHash, uint256 amount, bytes32 messageId)",
  "event Swept(bytes32 indexed orderHash, address indexed token, uint256 amount, bytes32 messageId)",
  "event Flushed(bytes32 indexed snUser, address indexed token, uint256 amount, bytes32 messageId)",
  "event Rescued(address indexed token, address indexed payTo, uint256 amount)",
  "event RescuedToLayerswap(bytes32 indexed lsId, address receiver, uint256 amount)",
]);
/** Box `state`: 0 open, 1 done (bought / sold), 2 refunded / returned. */
export const BOX_OPEN = 0, BOX_DONE = 1, BOX_UNDONE = 2;

/** The box errors a keeper send can revert with (RhBoxBase + RhStockRoute + KyberCheck), for readable notes. */
export const routeErrorsAbi = parseAbi([
  "error Done()", "error NotDone()", "error BadOrder()", "error TooEarly()", "error TooLate()", "error Nothing()", "error BadToken()",
  "error BadVenue()", "error SwapFailed()", "error Overspent(uint256 spent, uint256 allowed)", "error Slippage(uint256 got, uint256 floor)",
  "error Short(uint256 have, uint256 need)", "error DepositMismatch(uint256 pulled, uint256 expected)", "error EthRefundFailed()",
  "error NotKeeper()", "error VenueOff()", "error NoRoute()", "error KyberRoute(uint8 code)",
  "error TooBig(uint256 amount, uint256 cap)", "error NoLane()", "error LaneOff()", "error RescuePending()", "error Stale()", "error NotExpired()", "error NoRescue()", "error Vetoed()",
  "error GraceKeeperOnly(uint256 openAt)", "error NoticePending()", "error BadRescue()", "error Unauthorized()",
]);

/** SStockGuardIsm: the per-router release limit (L5: a public bucket plus a reserve for announced sales) and the pause. */
export const guardIsmAbi = parseAbi([
  // the PUBLIC part of a router's hourly capacity, and what is free of it now
  "function available(address router) view returns (uint256)",
  "function bucket(address router) view returns (uint128 capacity, uint128 level, uint64 window, uint64 updated)",
  // the part reserved for sales the keeper announced (RhStockRoute.expectRelease), and the whole (public + reserve)
  "function availableSale(address router) view returns (uint256)",
  "function saleBucket(address router) view returns (uint128 capacity, uint128 level, uint64 window, uint64 updated)",
  "function capacityOf(address router) view returns (uint256)",
  "function saleShareBps(address router) view returns (uint16)",
  // keccak256(abi.encode(router, bytes32(recipient), amount)) => when a keeper announced that release (0 = not
  // announced). Round 2 H-1: it does not expire (was expectedUntil, a deadline); one use
  "function expectedAt(bytes32) view returns (uint64)",
  // the keepers' heartbeat: the last announcement; KEEPERLESS (7 days) after it every release may use the reserve
  "function lastExpect() view returns (uint64)",
  "function reserveOpen() view returns (bool)",
  "function KEEPERLESS() view returns (uint64)",
  "event Expected(address indexed router, address indexed recipient, uint256 amount)",
  // audit round 3 R3-1: announcements made at or before expectFloor are void (guardian/owner voidExpected, after a
  // keeper key is switched off as suspected). An announcement counts only when expectedAt > expectFloor; isExpected
  // answers exactly that. A voided honest sale is announced again by a current keeper.
  "function expectFloor() view returns (uint64)",
  "function isExpected(address router, address recipient, uint256 amount) view returns (bool)",
  "function voidExpected()",
  "event ExpectedVoided(uint64 floor)",
  "function paused() view returns (bool)",
  "function pausedUntil() view returns (uint64)",
]);

/** RhKeeperRelay (route B v1.1, deploy kit step 9b): audit round 3 R3-2, a live sale goes announce + deliver + sell in
 *  one transaction (`sellOrRevert`: all or nothing). Only what route B's keeper calls, plus the reads routeb-go.mjs
 *  checks (ROUTE, owner, operator, OperatorSet). */
export const keeperRelayAbi = parseAbi([
  ...STRUCTS,
  "function sellOrRevert(bytes metadata, bytes message, SellOrder o, uint8 venueId, bytes route, uint256 value) payable returns (address box)",
  "function ROUTE() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function operator(address) view returns (bool)",
  "event OperatorSet(address indexed operator, bool on)",
]);

/** Hyperlane v12.2.0 HypERC20Collateral (the route's quote). */
export const collateralAbi = parseAbi(["function quoteGasPayment(uint32 destination) view returns (uint256)"]);

/** Hyperlane Mailbox + MerkleTreeHook (EVM). */
export const mailboxAbi = parseAbi([
  "event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)",
  "event DispatchId(bytes32 indexed messageId)",
  "event ProcessId(bytes32 indexed messageId)",
  "event InsertedIntoTree(bytes32 messageId, uint32 index)",
  "function delivered(bytes32 messageId) view returns (bool)",
  "function process(bytes metadata, bytes message) payable",
  "function recipientIsm(address recipient) view returns (address)",
]);

/** What a metadata builder reads off an ISM (Hyperlane's IInterchainSecurityModule family). */
export const ismWalkAbi = parseAbi([
  "function moduleType() view returns (uint8)",
  "function route(bytes message) view returns (address)",
  "function modulesAndThreshold(bytes message) view returns (address[] modules, uint8 threshold)",
  "function validatorsAndThreshold(bytes message) view returns (address[] validators, uint8 threshold)",
]);
/** IInterchainSecurityModule.Types */
export const ISM_ROUTING = 1, ISM_AGGREGATION = 2, ISM_MERKLE_ROOT_MULTISIG = 4, ISM_MESSAGE_ID_MULTISIG = 5, ISM_NULL = 6;

export const erc20TransferEvent = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
export const erc20ReadAbi = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);

/** Layerswap Depository (EVM): `depositERC20(id, token, receiver, amount)`, selector 0xf4371f63. */
/** Layerswap's Robinhood Depository (LayerswapDepository.sol, Sourcify exact match, not a proxy): it forwards to a
 *  whitelisted solver in the same call and holds nothing (docs/STOCK_ROUTE_B_LAYERSWAP.md §1-2). */
export const depositoryAbi = parseAbi([
  "function depositERC20(bytes32 id, address token, address receiver, uint256 amount)",
  "function getWhitelistedAddresses() view returns (address[])",
  "function isWhitelisted(address) view returns (bool)",
  "function paused() view returns (bool)",
]);
export const LS_DEPOSIT_SELECTOR = "0xf4371f63";

/** KyberSwap MetaAggregationRouterV2 `swap(SwapExecutionParams)` (lib/KyberCheck.sol). */
export const KYBER_SWAP_SELECTOR = "0xe21fd0e9";
export const kyberSwapParams = parseAbiParameters(
  "(address callTarget, address approveTarget, bytes targetData, (address srcToken, address dstToken, address[] srcReceivers, uint256[] srcAmounts, address[] feeReceivers, uint256[] feeAmounts, address dstReceiver, uint256 amount, uint256 minReturnAmount, uint256 flags, bytes permit) desc, bytes clientData)",
);

/** The rescue message body RhStockRoute.handle decodes. */
/** RhStockRoute.handle's body: abi.decode(body, (uint8, bytes, uint8, address, bytes32, address, uint256, uint64, uint64)). */
export const rescueBodyParams = parseAbiParameters("uint8 kind, bytes order, uint8 action, address payTo, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, uint64 seq");

/** Starknet entrypoints (Cairo). Option<T>: None = [1], Some(x) = [0, x]. */
export const SN_ENTRY = {
  /** HypErc20 (S- token): transfer_remote(destination u32, recipient u256, amount u256, value u256, hook_metadata Option<Bytes>, hook Option<ContractAddress>) */
  transferRemote: "transfer_remote",
  /** Mailbox: dispatch(destination u32, recipient u256, message_body Bytes, fee_amount u256, custom_hook_metadata Option<Bytes>, custom_hook Option<ContractAddress>) */
  dispatch: "dispatch",
  /** Mailbox: process(metadata Bytes, message Message) */
  process: "process",
  /** Mailbox: delivered(message_id u256) -> bool */
  delivered: "delivered",
} as const;
