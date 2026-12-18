// STARKPad stock route B, Robinhood Chain side: the PURE pieces shared by the CLI (contracts/script/stockroute/
// routeb-go.mjs) and the owner's web deploy console (/owner/stocks-deploy). Constants are the ones of
// contracts/script/StockRouteBDeploy.s.sol; every transaction built here was compared byte for byte with the forge
// broadcasts of the 2026-12-11 fork rehearsal (web/scripts/stock-deploy-console.test.mjs). No network, no key.
//
// checkRelay and buildConfig moved here verbatim from routeb-go.mjs (2026-12-11); routeb-go re-exports them.
import { getAddress, encodeDeployData, encodeFunctionData, parseAbi } from "viem";

// ── Robinhood Chain mainnet (StockRouteBDeploy.s.sol) ──
export const CHAIN_ID = 4663;
export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const MAILBOX = "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7";
export const KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
export const LS_DEPOSITORY = "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f";
export const COLLATERAL_CODE_HASH = "0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e";
export const SPY = "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C";
export const MAX_FEE_BPS = 100;
export const FEE_BPS_DEFAULT = 50;
export const MAX_KEEPER_FEE = 1_000_000n;
export const RESCUE_DELAY = 7_200n;
export const RESCUE_DELAY_EVM_DEFAULT = 43_200n;
export const EXIT_GRACE_DEFAULT = 86_400n;
export const SALE_SHARE_BPS_DEFAULT = 8_000;
export const MAX_PAUSE = 259_200n;
export const LOOSEN_DELAY = 172_800n;
export const WINDOW = 3_600n;
/** The web check's ceilings for a route's capacity (D6). Not on chain: registerRouter/queueLoosen take any uint128.
 *  Raised 2026-12-13 for the owner's $250K/h cap: USDG 250,000 (6 dp); stocks 10,000 shares (SPY at $250K is ~352). */
export const USDG_CAPACITY = 250_000_000_000n; // 250_000e6
export const STOCK_CAP_CEILING = 10_000n * 10n ** 18n;
export const GAS_TO_STARKNET = 64_000n;
export const SURPLUS_MIN = 500_000n;
export const MAX_LS_DEPOSIT_DEFAULT = 1_000_000_000n; // 1_000e6
export const VENUE_KYBER = 1;
export const SN_DOMAIN = 358974494;
export const EIP3860_LIMIT = 49_152;
/** The keeper's float the owner sends at step 7 (`cast send $KEEPER --value 0.01ether`). */
export const KEEPER_FLOAT_WEI = 10_000_000_000_000_000n;
/** Owner decision 2026-12-11: $1,000 per hour per route on day 1 (`routes --usd 1000`). */
/** Each Day 1 route's hourly release cap in dollars (owner 2026-12-13: "High cap: $250K per hour"). The owner or
 *  guardian lowers it instantly with SStockGuardIsm.tighten; raising it takes queueLoosen + LOOSEN_DELAY (2 days). */
export const DAY1_USD = 250_000;
/** Day 1 routes, in the order the sheet sends them. */
export const DAY1 = ["USDG", "SPY"];

/** RhStockRoute.Config exactly as StockRouteBDeploy._deploy (and routeb-go estimate-route) builds it. Optional knobs
 *  take the script's env defaults (MAX_LS_DEPOSIT, EXIT_GRACE, RESCUE_DELAY_EVM, ROUTEB_FEE_BPS). */
export function routeConfig({ owner, guardian, pauser, feeRecipient, maxLsDeposit, exitGrace, rescueDelayEvm, feeBps }) {
  return {
    usdg: USDG, mailbox: MAILBOX, feeRecipient: getAddress(feeRecipient), maxFeeBps: MAX_FEE_BPS, maxKeeperFee: MAX_KEEPER_FEE,
    lsDepository: LS_DEPOSITORY, collateralCodeHash: COLLATERAL_CODE_HASH,
    rescueDelay: RESCUE_DELAY, gasToStarknet: GAS_TO_STARKNET, surplusMin: SURPLUS_MIN, owner: getAddress(owner), guardian: getAddress(guardian), pauser: getAddress(pauser),
    maxPause: MAX_PAUSE, loosenDelay: LOOSEN_DELAY, maxLsDeposit: BigInt(maxLsDeposit ?? MAX_LS_DEPOSIT_DEFAULT), exitGrace: BigInt(exitGrace ?? EXIT_GRACE_DEFAULT),
    rescueDelayEvm: BigInt(rescueDelayEvm ?? RESCUE_DELAY_EVM_DEFAULT), feeBps: Number(feeBps ?? FEE_BPS_DEFAULT),
  };
}

/** The route's creation data (creation code ++ abi.encode(config)): what forge broadcasts at step 2. */
export const routeInitcode = (artifact, config) => encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: [config] });
/** RhKeeperRelay's creation data: `new RhKeeperRelay(route, msg.sender)` (StockRouteBDeploy.relay). */
export const relayInitcode = (artifact, route, relayOwner) => encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: [getAddress(route), getAddress(relayOwner)] });

const WRITE = parseAbi([
  "function deployRoute(address token, bytes32 snToken, bytes code, address hook, uint128 capacity, uint64 window) returns (address)",
  "function setSaleShare(address router, uint16 bps)",
  "function setKeeper(address keeper, bool on)",
  "function addVenue(uint8 id, (address router, address approveTarget, uint8 kind, bool enabled) v)",
  "function setOperator(address operator, bool on)",
]);
/** addRoute's first transaction (to the route): deployRoute(token, snToken, code, hook 0 = D2, cap, 3600). */
export const deployRouteData = (token, snToken, collateralCode, cap, hook = "0x0000000000000000000000000000000000000000") =>
  encodeFunctionData({ abi: WRITE, functionName: "deployRoute", args: [getAddress(token), snTokenBytes32(snToken), collateralCode, getAddress(hook), BigInt(cap), WINDOW] });
/** addRoute's second transaction (to the guard): setSaleShare(predicted router, 8000) (decision 17). */
export const saleShareData = (router, bps = SALE_SHARE_BPS_DEFAULT) => encodeFunctionData({ abi: WRITE, functionName: "setSaleShare", args: [getAddress(router), bps] });
export const setKeeperData = (who, on = true) => encodeFunctionData({ abi: WRITE, functionName: "setKeeper", args: [getAddress(who), on] });
/** wire's second transaction: Kyber as venue 1 (checked calldata), the ONLY venue (audit L-4). */
export const addVenueKyberData = () => encodeFunctionData({ abi: WRITE, functionName: "addVenue", args: [1, { router: KYBER, approveTarget: KYBER, kind: VENUE_KYBER, enabled: true }] });
export const setOperatorData = (op, on = true) => encodeFunctionData({ abi: WRITE, functionName: "setOperator", args: [getAddress(op), on] });
/** A Starknet S- address as the bytes32 the route takes (what routeb-go `routes` prints). */
export const snTokenBytes32 = (a) => `0x${BigInt(a).toString(16).padStart(64, "0")}`;

/** The capacity `routes` computes: raw units per hour worth `usd`. USDG is exact; a stock is Kyber's amountOut for
 *  $100 (USDG -> token, 100000000 raw) scaled to `usd`, rounded DOWN to 0.0001 share, never above 100 shares. */
export function capacityFromAmountOut(ticker, amountOut, usd) {
  if (ticker === "USDG") return BigInt(usd) * 10n ** 6n;
  if (!/^\d+$/.test(String(amountOut ?? ""))) throw new Error("no Kyber price");
  const step = 10n ** 14n;
  const raw = ((BigInt(amountOut) * BigInt(usd)) / 100n / step) * step;
  return raw > STOCK_CAP_CEILING ? STOCK_CAP_CEILING : raw;
}
/** Kyber's read-only quote URL `routes` uses for a token's capacity ($100 of USDG in). */
export const kyberQuoteUrl = (token) => `https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${USDG}&tokenOut=${token}&amountIn=100000000&excludeRFQSources=true`;
/** The comment line `routes` prints above each command. */
export const capacityLabel = (ticker, cap, usd) => `# ${ticker}: ${ticker === "USDG" ? `${usd} USDG` : `${Number(BigInt(cap) / 10n ** 14n) / 1e4} shares`} per hour`;
/** The exact `forge script ... addRoute` command `routes` prints for one plan item (rh-wave1.sh / rh-wave2.sh). */
export const routeCommand = (route, it, cap) =>
  `forge script script/StockRouteBDeploy.s.sol --sig "addRoute(address,address,bytes32,uint128)" \\\n  ${route} ${it.token} ${snTokenBytes32(it.address)} ${cap} \\\n  --rpc-url $RH_RPC --account routeb-owner --sender $OWNER --broadcast --skip-simulation`;

/** Audit round 3 R3-2 / R3-6: the keeper relay as the web config names it, checked on chain. `x` = reads:
 *  { code(a), relayRoute(), isKeeper(a), isOperator(a), operatorLog(): [{ op, on }] in order, owner(), guardian(),
 *  pauser() }. Returns { keeperRelay, keeperRelayOperator } or throws with the reason. */
export async function checkRelay(route, relay, op, x) {
  if (!relay && !op) return { keeperRelay: null, keeperRelayOperator: null };
  if (!relay || !op) throw new Error("--relay and --operator go together");
  const R = getAddress(relay), O = getAddress(op);
  if (!(await x.code(R))) throw new Error(`the relay ${R} has no code`);
  if (getAddress(await x.relayRoute()) !== getAddress(route)) throw new Error(`the relay ${R} is for another route`);
  if (!(await x.isKeeper(R))) throw new Error(`the relay ${R} is not a keeper of the route (owner: setKeeper(relay, true))`);
  if (!(await x.isOperator(O))) throw new Error(`${O} is not an operator of the relay`);
  const live = new Set();
  for (const e of await x.operatorLog()) { const a = getAddress(e.op); if (e.on) live.add(a); else live.delete(a); }
  const extra = [...live].filter((a) => a !== O);
  if (extra.length) throw new Error(`the relay has other operators: ${extra.join(", ")} (only the keeper key may be one)`);
  const [owner, guardian, pauser] = (await Promise.all([x.owner(), x.guardian(), x.pauser()])).map((a) => getAddress(a));
  if ([owner, guardian, pauser].includes(O)) throw new Error(`the operator ${O} is the owner, the guardian or the pauser`);
  // rehearsal 2026-12-11 open issue 2: the relay's owner is its own cold key (routeb-relay-owner). Not the keeper: a
  // leaked keeper that owns the relay re-adds itself as operator after RA-A1 step 1. Not the route owner, guardian or
  // pauser (one key holding two roles), not any keeper of the route, and no ownership hand-over staged.
  const [ro, rp, ks] = await Promise.all([x.relayOwner(), x.relayPendingOwner(), x.keepers()]);
  const RO = getAddress(ro);
  if (BigInt(RO) === 0n) throw new Error("the relay's owner is the zero address");
  if (RO === O) throw new Error(`the relay's owner ${RO} is the keeper (its operator): a leaked keeper could re-add itself after RA-A1 step 1`);
  if (RO === owner) throw new Error(`the relay's owner ${RO} is the route owner: deploy the relay from routeb-relay-owner`);
  if (RO === guardian || RO === pauser) throw new Error(`the relay's owner ${RO} is the guardian or the pauser`);
  if (ks.map((a) => getAddress(a)).includes(RO)) throw new Error(`the relay's owner ${RO} is a keeper of the route`);
  if (BigInt(rp) !== 0n) throw new Error(`the relay has a pending owner ${getAddress(rp)}: no hand-over may be staged`);
  return { keeperRelay: R, keeperRelayOperator: O };
}

/** The config from on-chain reads: `r` = { buyImpl, sellImpl, homeImpl, ism, feeBps, routeOf(token), sExists(address),
 *  snRouter(sToken) }. snRouter = the Robinhood router the S- token itself enrolled for domain 4663 (audit round 2 L-8:
 *  a stock is listed only when both ends point at each other, as sn-verify-routeb.mjs checks).
 *  feeBps is the route's own feeBps() (the platform fee, owner-set, 0..100): the site reads it from the chain for every
 *  order, and this number is only what it shows before that first read. Venues: KyberSwap only (venue id 1). */
export async function buildConfig(p, r, old) {
  const tokens = p.items.filter((it) => it.ticker);
  const feeBps = Number(await r.feeBps());
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 100) throw new Error(`the route's feeBps() is ${feeBps}: outside 0..100`);
  const out = { ...old, route: getAddress(p.route), buyImpl: await r.buyImpl(), sellImpl: await r.sellImpl(), homeImpl: await r.homeImpl(), ism: await r.ism(), feeBps, venues: { kyber: 1 }, zeroFeeHook: null, usdg: { router: null, sToken: null }, stocks: {} };
  if (await r.sExists(p.zeroFeeHook)) out.zeroFeeHook = p.zeroFeeHook;
  const skipped = [];
  for (const it of tokens) {
    const router = await r.routeOf(it.token);
    const live = BigInt(router) !== 0n && (await r.sExists(it.address));
    if (live && router.toLowerCase() !== it.router.toLowerCase()) throw new Error(`${it.ticker}: the route's router ${router} is not the planned ${it.router}`);
    if (live && BigInt(await r.snRouter(it.address)) !== BigInt(router)) throw new Error(`${it.ticker}: the S- token ${it.address} did not enroll the route's router ${router} for Robinhood (4663)`);
    if (!live) { skipped.push(it.ticker); continue; }
    if (it.ticker === "USDG") out.usdg = { router: getAddress(router), sToken: it.address };
    else out.stocks[it.ticker] = { token: getAddress(it.token), router: getAddress(router), sToken: it.address, name: it.what.split(" / ")[0], symbol: `S-${it.ticker}`, decimals: 18 };
  }
  out.keeperRelay = null; out.keeperRelayOperator = null;
  if (r.relay) Object.assign(out, await r.relay());
  return { config: out, skipped };
}
