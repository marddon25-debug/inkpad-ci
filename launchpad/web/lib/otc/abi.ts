// UniOtc (launchpad/contracts/otc/src/UniOtc.sol) - the calls and views the desk uses.
import { parseAbi } from "viem";

const LISTING =
  "(address seller, uint64 expiry, uint8 kind, bool partialOk, address asset, uint256 assetId, uint256 total, uint256 remaining, address payToken, uint256 price, uint256 minFill, bytes32 buyerRoot, uint64 vestStart, uint64 vestCliff, uint64 vestDuration)";
const VEST = "(address token, address beneficiary, uint64 start, uint64 cliff, uint64 duration, uint256 shares, uint256 released)";
const PARAMS =
  "(uint8 kind, address asset, uint256 assetId, uint256 amount, address payToken, uint256 price, uint256 minFill, bool partialOk, uint64 expiry, bytes32 buyerRoot, uint64 vestStart, uint64 vestCliff, uint64 vestDuration)";

const CONDITIONS = "(uint64 startTime, uint64 window, uint256 maxPerBuyer, uint256 maxPerBuyerWindow, uint256 maxPerWindow)";
const CAPS = "(uint64 startTime, uint64 window, uint64 anchor, uint256 maxPerBuyer, uint256 maxPerBuyerWindow, uint256 maxPerWindow)";

export const UNI_OTC_ABI = parseAbi([
  `function list(${PARAMS} p) returns (uint256 id)`,
  "function fill(uint256 id, uint256 amount, uint256 maxPay, uint256 minOut, bytes32[] proof) payable returns (uint256 out, uint256 vestId)",
  "function fillWithReferrer(uint256 id, uint256 amount, uint256 maxPay, uint256 minOut, bytes32[] proof, address referrer) payable returns (uint256 out, uint256 vestId)",
  "event Referred(uint256 indexed id, address indexed referrer, uint256 amount)",
  "function cancel(uint256 id) returns (uint256 out)",
  "function reserveLock(address locker, address lockToken)",
  "function unreserveLock(address locker, address lockToken)",
  "function createVest(address token, uint256 amount, address beneficiary, uint64 start, uint64 cliff, uint64 duration) returns (uint256 vestId)",
  "function release(uint256 vestId) returns (uint256 out)",
  `function listWithConditions(${PARAMS} p, ${CONDITIONS} c) returns (uint256 id)`,
  "function releasePartial(uint256 vestId, uint256 shares) returns (uint256 out)",
  `function getCaps(uint256 id) view returns (${CAPS})`,
  "function buyable(uint256 id, address buyer) view returns (uint256 maxNow, uint256 windowEndsAt)",
  "function boughtBy(uint256 id, address buyer) view returns (uint256)",
  "function soldInWindow(uint256 id, uint256 w) view returns (uint256)",
  "event VestReleased(uint256 indexed vestId, address indexed beneficiary, uint256 shares, uint256 tokensOut)",
  "function transferVest(uint256 vestId, address to)",
  "function claimNative(address to)",
  "function sweepFees()",
  "function listingCount() view returns (uint256)",
  "function vestCount() view returns (uint256)",
  `function getListing(uint256 id) view returns (${LISTING})`,
  `function getListings(uint256 from, uint256 n) view returns (${LISTING}[])`,
  `function getVest(uint256 id) view returns (${VEST})`,
  "function quote(uint256 id, uint256 amount) view returns (uint256 pay, uint256 fee, uint256 tokensOut)",
  "function sharesToTokens(address token, uint256 shares) view returns (uint256)",
  "function tokensToShares(address token, uint256 tokens) view returns (uint256)",
  "function vestStatus(uint256 vestId) view returns (uint256 vestedShares, uint256 releasedShares, uint256 claimableTokens, uint256 remainingTokens)",
  "function vestListed(uint256) view returns (bool)",
  "function nativeOwed(address) view returns (uint256)",
  "function feeBps() view returns (uint256)",
  "function feeRecipient() view returns (address)",
  // custom errors, so a failed simulation reads as a sentence
  "error BadParams()",
  "error NotSeller()",
  "error NotActive()",
  "error Expired()",
  "error NotAllowed()",
  "error BadAmount()",
  "error Slippage()",
  "error BadPayment()",
  "error NotBeneficiary()",
  "error Locked()",
  "error TransferFailed()",
  "error NotStarted()",
  "error CapExceeded()",
]);

export const ERC20_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function owner() view returns (address)",
]);

export const NFT_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function ownerOf(uint256) view returns (address)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function setApprovalForAll(address,bool)",
  "function getApproved(uint256) view returns (address)",
  "function supportsInterface(bytes4) view returns (bool)",
  "function balanceOf(address,uint256) view returns (uint256)",
  "function tokenURI(uint256) view returns (string)",
  "function uri(uint256) view returns (string)",
]);

/** Uniswap v2-style pair (an LP token) and v3/v4 position managers. */
export const LP_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
  "function positions(uint256) view returns (uint96, address, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256, uint256, uint128, uint128)",
]);

export const KIND = { ERC20: 0, ERC721: 1, ERC1155: 2, VEST: 3, LOCK: 4 } as const;
export const KIND_NAME = ["ERC20", "ERC721", "ERC1155", "VEST", "LOCK"] as const;
