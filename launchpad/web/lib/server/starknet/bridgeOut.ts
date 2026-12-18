import "server-only";
import { hexFelt, sameAddress, snAddress, u256, type SnCall } from "../../starknet/encode";
import { bridgeOutPairs, bridgeQuote, bridgeRoutes, createBridge, rawTo6, type BridgePair } from "./bridge";
import { feeConfig } from "./fees";
import { bridgeFeeBps, bridgeFeeLine, bridgeFeeOf, starknetRecipientOk } from "../../starknet/bridgeFee";
import { rankInto, withDeadline } from "../../starknet/bridgeRank";
import { quoteUsd } from "./prices";
import { starknetTokens } from "./router";
import { planSwap } from "./swap";
import { AccountNotDeployedError, SIM_SENTENCES, simulateCalls } from "./sim";
import { cctpOutCalls, cctpOutDest, cctpOutFees, cctpOutSplit, solanaRecipient, solanaUsdcAccountExists, SN_USDC, type CctpOutDest } from "./cctpOut";
import type { TransferMode } from "../../cctp";
import { tokenMeta } from "./tokens";
import { evmRpcs, outFallbackHint } from "../../starknet/bridgeFallback";
import { swapListings, type SwapListing } from "./bridge";
import { outCoinsAll, defaultsFor, resolveOutCoin } from "./bridgeCoins";
import { srcQuote, SOLANA_LIFI_ID, type Provider } from "./srcswap";
import { decimalToRaw, rawToDecimal, routerAddress, secondSignNote, type Coin } from "../../starknet/bridgeCoins";
import { swapFirstProblem, swapLegProblem } from "../../starknet/bridgeSwapFirst";
import { lsDry, lsDryAlt, lsDryMessage, stableInstead } from "../../starknet/bridgeErrors";
import { altTargets, probeAlts, type BridgeAlt } from "../../starknet/bridgeAlts";
import { starkpadRouter } from "../../starknet/aggregator";
import { EKUBO } from "../../starknet/constants";

/**
 * Out of Starknet: ANY Starknet token to ~60 chains, in ONE signature. When the token isn't one
 * Layerswap moves, the same Starknet multicall first swaps it into one that is, on the swap
 * planner's best route (AVNU, or Ekubo directly / multihop: a STARKPad launch or a ZEC-paired meme
 * AVNU doesn't index), to the user's own account with a minimum the chain enforces, then deposits
 * exactly that minimum to Layerswap:
 *
 *   [STARKPad 1% fee transfer] + [swap, no second fee (min = M)] + [transfer M to Layerswap, watch]
 *
 * If the swap fills below M the whole transaction reverts, so nothing is ever half-done.
 */
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** Per-provider deadline: one stalled provider never holds the quote (the others still rank). */
const PROVIDER_MS = 10_000;
const CHAINED_MS = 16_000;

let warnedFee = false;
/** STARKPad's 1% on the amount bridged, in the Starknet transaction the user signs. OFF (and logged) when the
 *  Starknet fee recipient is unset or malformed: never sent to a bad address. */
function outFee(raw: bigint): { bps: number; raw: bigint; to: string } {
  const c = feeConfig();
  const ok = starknetRecipientOk(c.starknet);
  if (!ok && c.bps > 0 && !warnedFee) {
    warnedFee = true;
    console.error("[starknet] bridge fee: STARKPAD_FEE_RECIPIENT is not a valid Starknet address - no fee charged");
  }
  const bps = bridgeFeeBps(c.bps, ok);
  return { bps, raw: bridgeFeeOf(raw, bps), to: ok ? c.starknet : "" };
}

/** The swap leg: `net` of the token into the bridged one, to the user, STARKPad's fee already
 *  taken. A quote (no wallet balance needed) or, for the transaction, the planner's dry run. */
async function swapLeg(p: Awaited<ReturnType<typeof parse>>, to: BridgePair["src"], net: bigint, quoteOnly: boolean) {
  try {
    return await planSwap({ taker: p.starknet, sell: p.token, buy: snAddress(to.contract!), amount: rawToDec(net, p.meta.decimals), quoteOnly }, { noFee: true });
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (/no route/.test(m)) throw bad(`no Starknet market from ${p.meta.symbol} to ${to.symbol} right now`, 503);
    throw e;
  }
}

/** The address format each kind of network takes (Layerswap re-checks on its side). */
export function destAddressOk(type: string, a: string): boolean {
  if (!a || a.length > 120) return false;
  if (type === "evm") return /^0x[0-9a-fA-F]{40}$/.test(a);
  if (type === "solana") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
  if (type === "tron") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  if (type === "bitcoin") return /^(bc1[0-9a-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a);
  if (type === "ton") return /^[A-Za-z0-9_-]{48}$/.test(a) || /^-?\d:[0-9a-fA-F]{64}$/.test(a);
  return /^[A-Za-z0-9:_-]{20,120}$/.test(a);
}

/** Every network Starknet can send to, with the tokens that arrive there (logos included). */
export async function outNetworks() {
  const [routes, list] = await Promise.all([bridgeRoutes(), swapListings("out", "USDC").catch(() => [] as SwapListing[])]);
  const out = await Promise.all(
    routes.out.map(async (n) => {
      const { listing, all } = await outCoinsAll(n.name);
      const native = listing?.native || list.find((x) => x.network === n.name)?.native || "";
      const { tokens, more } = defaultsFor(all, native);
      // EVM chains and Solana also take any coin their swap routers know (search; chained through the chain's USDC).
      const searchable = n.type === "solana" || (n.type === "evm" && Number(n.chainId) > 0);
      return { name: n.name, display: n.display, type: n.type, chainId: n.chainId, logo: n.logo, native, refuel: !!listing?.refuel, more, searchable, tokens };
    }),
  );
  return out.filter((n) => n.tokens.length);
}

export interface OutRequest { token: unknown; amount: unknown; network: unknown; destToken: unknown; destAddress: unknown; starknetAddress: unknown }
/** The chained route's second leg (a swap on the destination chain, signed there after the first leg lands). */
export interface OutSecond { provider: Provider; chainId: number; type: "evm" | "solana"; fromToken: string; fromSymbol: string; fromDecimals: number; fromRaw: string; toToken: string; toSymbol: string; toDecimals: number; chain: string; native: string; rpcs: string[]; explorerTx: string }
export interface OutFeeLine { label: string; usd: number; kind: "fee" | "gas" | "swap" | "convert"; note?: string }
/** `viaKey` is what createOut takes back as `via`: the bridged token for Layerswap, "cctp-fast" / "cctp-standard" for Circle.
 *  `tags`: "Recommended" (the fastest within max($0.50, 0.2%) of the best price), "Cheapest", "Fastest". */
export interface OutRoute { breakdown: OutFeeLine[]; id: string; viaKey: string; tags: string[]; provider: string; via: string; swap: { sellSymbol: string; buySymbol: string; out: string } | null; bridgeToken: string; bridgeAmount: number; receive: number; receiveSymbol: string; seconds: number; inputUsd: number; outputUsd: number; feeUsd: number; platformFee: string | null;
  /** The least that arrives (the provider's own minimum); `signatures` 2 = a chained route, `second` its destination swap. */
  minReceive?: number; signatures?: 1 | 2; note?: string; second?: OutSecond; refuel?: boolean }

async function parse(r: OutRequest) {
  const starknet = snAddress(r.starknetAddress);
  if (!starknet) throw bad("connect your Starknet wallet");
  const token = snAddress(r.token);
  if (!token) throw bad("pick a Starknet token");
  const amountStr = String(r.amount ?? "").trim().replace(/^\./, "0.").replace(/\.$/, "");
  if (!/^\d{1,15}(\.\d{1,18})?$/.test(amountStr) || !(Number(amountStr) > 0)) throw bad("enter an amount");
  const network = String(r.network ?? "");
  const routes = await bridgeRoutes();
  const net = routes.out.find((n) => n.name === network);
  if (!net) throw bad("pick where to send it");
  const destToken = String(r.destToken ?? "").trim().slice(0, 64);
  const destAddress = String(r.destAddress ?? "").trim();
  const list = await starknetTokens().catch(() => []);
  const meta = list.find((t) => t.address === token) ?? (await tokenMeta(token));
  const raw = toRaw(amountStr, meta.decimals);
  return { starknet, token, meta, amountStr, raw, net, destToken, destAddress };
}

/** Candidate pairs for (network, destination token): the token itself first, then the majors. */
async function candidates(token: string, network: string, destToken: string): Promise<BridgePair[]> {
  const pairs = (await bridgeOutPairs()).filter((p) => p.network === network && p.dest.symbol === destToken && p.src.contract);
  if (!pairs.some((p) => p.src.symbol === "USDC")) {
    // Layerswap's swap listing: Starknet USDC in, the coin out (it swaps and delivers, one signature). A candidate
    // next to the plain pairs too (USDC -> ETH on Base beats swapping to ETH on Starknet first).
    const listed = (await swapListings("out", "USDC").catch(() => [] as SwapListing[])).find((n) => n.network === network)?.tokens.find((t) => t.symbol === destToken);
    const usdc = (await bridgeRoutes()).starknet.find((t) => t.symbol === "USDC");
    if (listed && usdc?.contract) pairs.push({ network, src: usdc, dest: listed });
  }
  if (!pairs.length) throw bad(`${destToken} can't be sent there from Starknet - pick another token to receive`);
  const direct = pairs.find((p) => sameAddress(p.src.contract!, token));
  const rank = (p: BridgePair) => ["USDC", "USDT", "ETH", "STRK", "WBTC"].indexOf(p.src.symbol) + 1 || 9;
  // Every provider path is quoted and ranked on what lands: the direct one plus the best alternative.
  const others = pairs.filter((p) => p !== direct).sort((a, b) => rank(a) - rank(b));
  return direct ? [direct, ...others.slice(0, 1)] : others.slice(0, 2);
}

export async function planOut(r: OutRequest, opts: { refuel?: boolean; noChain?: boolean } = {}): Promise<{ routes: OutRoute[]; suggest?: string }> {
  const p = await parse(r);
  const coin = await resolveOutCoin(p.net.name, p.net.type, p.net.chainId, p.destToken).catch(() => null);
  // A searched coin (by address) no provider lists: chained only.
  if (coin?.chained && !opts.noChain) return { routes: rankRoutes(await chainedRoutes(r, p, coin)) };
  const fee = outFee(p.raw);
  const feeRaw = fee.raw;
  const net = p.raw - feeRaw;
  // Circle CCTP V2: every CCTP EVM chain and Solana (forwarded: Circle submits the mint, the receiver signs nothing).
  const cctpDest = cctpOutDest(p.net.type, p.net.chainId);
  const cctpLane = p.destToken === "USDC" ? cctpDest : null;
  const chainable = !opts.noChain && p.destToken !== "USDC" && !!coin && (p.net.type === "solana" || (p.net.type === "evm" && Number(p.net.chainId) > 0));
  const errs: (Error & { code?: string })[] = [];
  // (no Layerswap pair for this coin: the other paths still run, and the answer below names what DOES arrive)
  const cands = await candidates(p.token, p.net.name, p.destToken).catch((e) => { errs.push(e as Error); return [] as BridgePair[]; });
  const [inUsd, strkUsd] = await Promise.all([quoteUsd(p.token, p.meta.decimals).catch(() => 0), quoteUsd("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", 18).catch(() => 0.1)]);
  const destPrice = coin?.priceUsd || ((await bridgeRoutes()).out.find((n) => n.name === p.net.name)?.tokens.find((t) => t.symbol === p.destToken)?.priceUsd ?? 0);
  // All providers and the chained path at once, each with its own deadline.
  const chainedP = chainable
    ? withDeadline(chainedRoutes(r, p, coin!), CHAINED_MS, "the destination swap is slow to answer").catch((e) => { errs.push(e as Error); return [] as OutRoute[]; })
    : Promise.resolve([] as OutRoute[]);
  const cctpP = cctpLane
    ? withDeadline(cctpRoutes(p, cctpLane, net, feeRaw, fee.bps, inUsd, strkUsd, destPrice), PROVIDER_MS, "Circle is slow to answer").catch((e) => { errs.push(e as Error); return [] as OutRoute[]; })
    : Promise.resolve([] as OutRoute[]);
  const built = await Promise.all(
    cands.map(async (c): Promise<OutRoute | null> => withDeadline((async (): Promise<OutRoute | null> => {
      try {
        let bridgeAmount: number;
        let swap: OutRoute["swap"] = null;
        const bd: OutFeeLine[] = [];
        // A meme's price: AVNU's one-whole-token quote often has none (dust), the swap's own
        // valuation of the input (its market's mid price) does.
        let tokUsd = inUsd;
        let venue = "";
        const swapLines: OutFeeLine[] = [];
        if (sameAddress(c.src.contract!, p.token)) bridgeAmount = rawTo6(net, c.src.decimals);
        else {
          const q = await swapLeg(p, c.src, net, true);
          bridgeAmount = rawTo6(BigInt(q.buy.minimum), c.src.decimals);
          swap = { sellSymbol: p.meta.symbol, buySymbol: c.src.symbol, out: String(q.buy.expected) };
          venue = q.route === "avnu" ? "AVNU" : q.route === "router" ? "StarkPad Router" : "Ekubo";
          if (!tokUsd && q.sellUsd && net > 0n) tokUsd = q.sellUsd / (Number(net) / 10 ** p.meta.decimals);
          const [sUsd, bUsd] = [q.sellUsd ?? (Number(net) / 10 ** p.meta.decimals) * tokUsd, q.buyUsd ?? 0];
          if (sUsd && bUsd) swapLines.push({ label: `Swap ${p.meta.symbol} → ${c.src.symbol} on Starknet (${venue})`, usd: Math.max(0, sUsd - bUsd), kind: "swap", note: "market price and pool fees" });
          if (bUsd) swapLines.push({ label: `Price protection on the swap (${q.slippageBps / 100}%)`, usd: (bUsd * q.slippageBps) / 10_000, kind: "swap", note: "anything above the minimum stays in your Starknet wallet" });
        }
        if (feeRaw > 0n) bd.push(bridgeFeeLine(fee.bps, fmtRaw(feeRaw, p.meta.decimals), p.meta.symbol, (Number(feeRaw) / 10 ** p.meta.decimals) * tokUsd));
        bd.push(...swapLines);
        const bq = await bridgeQuote({ direction: "out", network: p.net.name, sourceToken: c.src.symbol, destinationToken: p.destToken, amount: bridgeAmount, starknetAddress: p.starknet, refuel: !!opts.refuel });
        const perUnit = bq.fee > 0 ? bq.feeUsd / bq.fee : 0;
        bd.push({ label: "Layerswap bridge fee", usd: bq.feeUsd, kind: "fee", note: bq.serviceFee !== undefined && perUnit ? `service $${(bq.serviceFee * perUnit).toFixed(4)} + network $${((bq.networkFee ?? 0) * perUnit).toFixed(4)}` : undefined });
        // Typical fee of this one multicall, measured in mainnet dry runs (~0.1 STRK with a swap).
        bd.push({ label: "Starknet gas (one transaction)", usd: strkUsd * (swap ? 0.15 : 0.06), kind: "gas", note: "estimate, paid in STRK" });
        const inputUsd = Number(p.amountStr) * tokUsd;
        const outputUsd = bq.receive * destPrice;
        return {
          breakdown: bd, id: `${c.src.symbol}-${p.destToken}`, viaKey: c.src.symbol, tags: [], provider: "Layerswap", via: swap ? `${venue} + Layerswap` : "Layerswap", swap, bridgeToken: c.src.symbol, bridgeAmount, receive: bq.receive, receiveSymbol: p.destToken,
          minReceive: bq.minReceive, refuel: !!opts.refuel || undefined,
          seconds: bq.seconds + (swap ? 3 : 0), inputUsd, outputUsd, feeUsd: bd.reduce((a, l) => a + l.usd, 0) || (inputUsd && outputUsd ? Math.max(0, inputUsd - outputUsd) : bq.feeUsd),
          platformFee: feeRaw > 0n ? `${fee.bps / 100}% (${fmtRaw(feeRaw, p.meta.decimals)} ${p.meta.symbol})` : null,
        };
      } catch (e) {
        const x = e as Error & { code?: string };
        // Layerswap's limit is in the bridged token's units: name it.
        if (/MIN_ERROR|MAX_ERROR/.test(x.code ?? "")) {
          // its dollar value too: a maximum of a few dollars means the route is dry, not that the amount is large
          const lim = Number((x as { limit?: unknown }).limit);
          const unit = c.src.priceUsd || (/^USD/.test(c.src.symbol) ? 1 : 0);
          if (Number.isFinite(lim) && unit > 0) Object.assign(x, { limitUsd: lim * unit, limitText: `${lim} ${c.src.symbol}` });
          x.message = `${x.message} ${c.src.symbol}${sameAddress(c.src.contract!, p.token) ? "" : ` (after swapping your ${p.meta.symbol})`}`;
        }
        errs.push(x);
        return null;
      }
    })(), PROVIDER_MS, "Layerswap is slow to answer").catch((e) => { errs.push(e as Error); return null; })),
  );
  built.push(...(await cctpP), ...(await chainedP));
  const ok = rankRoutes(built.filter((x): x is OutRoute => !!x));
  // The coin asked for can't arrive in ONE signature (BNB on BSC: Layerswap never delivers it; SOL from STRK when
  // Layerswap won't route it): name the stable that does, so the screen can offer "Receive USDC instead".
  const suggest = ok.some((r) => r.signatures !== 2) || opts.noChain ? undefined : await stableOn(p.net.name, p.destToken, !!cctpDest).catch(() => undefined);
  if (!ok.length) {
    const lim = errs.find((e) => e.code === "LESS_THAN_MIN_ERROR" || e.code === "GREATER_THAN_MAX_ERROR" || e.code === "MORE_THAN_MAX_ERROR");
    // Every limit Layerswap gave is a maximum worth a few dollars: it is out of liquidity on this route, the amount
    // isn't "too large". Say so, and name what does work (2026-12-12: Starknet -> Solana capped at 0.345077 USDC).
    const lims = errs.filter((e) => /MIN_ERROR|MAX_ERROR/.test(e.code ?? ""));
    const dry = lims.length && lims.every((e) => e.code !== "LESS_THAN_MIN_ERROR" && lsDry((e as { limitUsd?: number }).limitUsd)) ? (lims[0] as { limitText?: string }) : null;
    if (dry?.limitText) throw Object.assign(bad(lsDryMessage(dry.limitText, lsDryAlt(p.destToken, p.net.display, !!cctpDest)), 503), { code: "LS_DRY", ...(cctpDest && p.destToken !== "USDC" && !opts.noChain ? { suggest: "USDC" } : {}) });
    if (lim) throw lim;
    const lsDown = errs.some((e) => e.code === "ROUTE_NOT_FOUND_ERROR" || e.code === "RATE_LIMITED" || (e as { status?: number }).status === 503);
    if (p.destToken !== "USDC" && cctpDest && lsDown && !opts.noChain)
      // Layerswap is down or busy and only Circle is left: it moves USDC, so say what DOES work instead of a dead end.
      throw Object.assign(bad(outFallbackHint(p.destToken, p.net.display), 503), { code: "NO_ROUTE", suggest: "USDC" });
    const busy = errs.find((e) => e.code === "RATE_LIMITED");
    if (busy) throw Object.assign(busy, suggest ? { suggest } : {});
    if (suggest) throw Object.assign(bad(`${p.destToken} can't be delivered on ${p.net.display} from Starknet right now - receive ${suggest} instead`), { code: "NO_ROUTE", suggest });
    throw errs.find((e) => (e as { status?: number }).status === 503) ?? errs[0] ?? bad("no route right now - try another token or amount");
  }
  return suggest ? { routes: ok, suggest } : { routes: ok };
}

/** The request itself is incomplete (no wallet, token, amount, network): nothing nearby to recommend. */
const INPUT_ERROR = /^(connect your Starknet wallet|pick a Starknet token|enter an amount|pick where to send it)$/;

/**
 * planOut, and when it finds no route for ANY reason (a limit, no liquidity, a provider down or slow), the nearby
 * options that DO quote right now, attached to the error as `alternatives` (lib/starknet/bridgeAlts.ts): USDC on the
 * same chain, the same token on Base / Arbitrum / Ethereum, for Solana USDC on Base then on to Solana. All probed at
 * once under one ~6 s deadline; only the ones that came back with a route are offered.
 */
export async function planOutOrAlts(r: OutRequest): Promise<{ routes: OutRoute[]; suggest?: string }> {
  try {
    return await planOut(r);
  } catch (e) {
    if (INPUT_ERROR.test(String((e as Error)?.message ?? ""))) throw e;
    const alternatives = await outAlternatives(r).catch(() => [] as BridgeAlt[]);
    throw alternatives.length ? Object.assign(e as Error, { alternatives }) : e;
  }
}

async function outAlternatives(r: OutRequest): Promise<BridgeAlt[]> {
  const routes = await bridgeRoutes();
  const nets = routes.out.map((n) => ({ name: n.name, display: n.display, type: n.type, chainId: n.chainId, tokens: n.tokens.map((t) => t.symbol) }));
  const targets = altTargets({ network: String(r.network ?? ""), destToken: String(r.destToken ?? "") }, nets);
  // the user's address belongs to the chain they picked: each probe quotes without one (a quote never needs it)
  return probeAlts(targets, async (t) => (await planOut({ ...r, network: t.network, destToken: t.destToken, destAddress: "" }, { noChain: true })).routes);
}

/** A stable that arrives on `network` in one signature (cached listings only: no quote is spent), for when the coin
 *  asked for can't. Circle CCTP's USDC counts on its lanes. */
async function stableOn(network: string, destToken: string, cctp: boolean): Promise<string | undefined> {
  const [pairs, list] = await Promise.all([bridgeOutPairs().catch(() => [] as BridgePair[]), swapListings("out", "USDC").catch(() => [] as SwapListing[])]);
  const there = new Set([...pairs.filter((x) => x.network === network).map((x) => x.dest.symbol), ...(list.find((n) => n.network === network)?.tokens.map((t) => t.symbol) ?? []), ...(cctp ? ["USDC"] : [])]);
  return stableInstead(destToken, there);
}

const USDC_SRC = { contract: SN_USDC, symbol: "USDC", decimals: 6 } as unknown as BridgePair["src"];

/** Does Circle also have to create the receiver's USDC account? Solana only. Unknown (no address yet, no Solana node
 *  answered) quotes WITH the setup: the higher price, never a promise the send can't keep. */
async function solanaSetup(lane: CctpOutDest, dest: string, strict: boolean): Promise<boolean> {
  if (!lane.solana) return false;
  // a quote never waits long on a Solana node (it then prices the setup in); the send reads it for sure
  const has = strict ? await solanaUsdcAccountExists(dest) : await Promise.race([solanaUsdcAccountExists(dest), new Promise<null>((r) => setTimeout(() => r(null), 4_000))]);
  if (has === null && strict) throw bad("couldn't read the Solana wallet right now - try again", 503);
  return has !== true;
}

/** Circle CCTP V2 routes (fast + standard, forwarded): the token swapped into native USDC first when it isn't USDC. */
async function cctpRoutes(p: Awaited<ReturnType<typeof parse>>, lane: CctpOutDest, net: bigint, feeRaw: bigint, bps: number, inUsd: number, strkUsd: number, destPrice: number): Promise<OutRoute[]> {
  let burn = net;
  let tokUsd = inUsd;
  let swap: OutRoute["swap"] = null;
  const swapLines: OutFeeLine[] = [];
  if (!sameAddress(p.token, SN_USDC)) {
    const q = await swapLeg(p, USDC_SRC, net, true);
    burn = BigInt(q.buy.minimum);
    const venue = q.route === "avnu" ? "AVNU" : q.route === "router" ? "StarkPad Router" : "Ekubo";
    swap = { sellSymbol: p.meta.symbol, buySymbol: "USDC", out: String(q.buy.expected) };
    if (!tokUsd && q.sellUsd && net > 0n) tokUsd = q.sellUsd / (Number(net) / 10 ** p.meta.decimals);
    const [sUsd, bUsd] = [q.sellUsd ?? (Number(net) / 10 ** p.meta.decimals) * tokUsd, q.buyUsd ?? 0];
    if (sUsd && bUsd) swapLines.push({ label: `Swap ${p.meta.symbol} → USDC on Starknet (${venue})`, usd: Math.max(0, sUsd - bUsd), kind: "swap", note: "market price and pool fees" });
    if (bUsd) swapLines.push({ label: `Price protection on the swap (${q.slippageBps / 100}%)`, usd: (bUsd * q.slippageBps) / 10_000, kind: "swap", note: "anything above the minimum stays in your Starknet wallet" });
  } else tokUsd = tokUsd || 1;
  const setup = await solanaSetup(lane, p.destAddress, false);
  const sched = await cctpOutFees(lane.domain, setup);
  const usd = (raw: bigint) => Number(raw) / 1e6;
  const out: OutRoute[] = [];
  for (const mode of ["fast", "standard"] as TransferMode[]) {
    const s = cctpOutSplit(burn, sched, mode);
    if (!s) continue;
    const bd: OutFeeLine[] = [];
    if (feeRaw > 0n) bd.push(bridgeFeeLine(bps, fmtRaw(feeRaw, p.meta.decimals), p.meta.symbol, (Number(feeRaw) / 10 ** p.meta.decimals) * tokUsd));
    bd.push(...swapLines);
    if (s.protocolFee > 0n) bd.push({ label: `Circle fast-transfer fee (${s.bps / 100}%)`, usd: usd(s.protocolFee), kind: "fee", note: "charged by Circle" });
    bd.push({ label: `Circle delivery on ${lane.name}`, usd: usd(s.delivery), kind: "fee", note: `charged by Circle: it submits the mint, so you need no gas on ${lane.name}${setup ? " (includes opening your USDC account there)" : ""}` });
    bd.push({ label: "Starknet gas (one transaction)", usd: strkUsd * (swap ? 0.15 : 0.06), kind: "gas", note: "estimate, paid in STRK" });
    const receive = usd(s.receive);
    const inputUsd = Number(p.amountStr) * tokUsd;
    out.push({
      breakdown: bd, id: `cctp-${mode}`, viaKey: `cctp-${mode}`, tags: [], provider: "Circle CCTP", via: `${swap ? "Swap + " : ""}Circle CCTP ${mode === "fast" ? "Fast" : "Standard"}`, swap, bridgeToken: "USDC", bridgeAmount: usd(burn),
      receive, minReceive: receive, receiveSymbol: "USDC", seconds: s.seconds + (swap ? 3 : 0), inputUsd, outputUsd: receive * (destPrice || 1), feeUsd: bd.reduce((a, l) => a + l.usd, 0),
      platformFee: feeRaw > 0n ? `${bps / 100}% (${fmtRaw(feeRaw, p.meta.decimals)} ${p.meta.symbol})` : null,
    });
  }
  return out;
}

const ROUTER_NAME: Record<string, string> = { relay: "Relay", kyber: "KyberSwap", lifi: "LI.FI", jup: "Jupiter" };

/**
 * The chained route: the best two routes to the destination chain's USDC (Layerswap, with gas brought along where it
 * can; or Circle CCTP), then that chain's own swap router (Relay / KyberSwap / LI.FI on EVM, Jupiter on Solana) from
 * the USDC that lands to the coin, quoted now on the first leg's MINIMUM. One quote: total fee, minimum, ETA. The
 * USDC lands in the user's own wallet, so a swap that fails (or is skipped) leaves it there, never stranded.
 */
async function chainedRoutes(r: OutRequest, p: Awaited<ReturnType<typeof parse>>, coin: Coin): Promise<OutRoute[]> {
  const type = p.net.type === "solana" ? "solana" : "evm";
  const chainId = type === "solana" ? SOLANA_LIFI_ID : Number(p.net.chainId);
  const { all, listing } = await outCoinsAll(p.net.name);
  const usdc = all.find((t) => t.symbol === "USDC" && t.contract);
  if (!usdc?.contract) throw bad(`${coin.symbol} can't be reached on ${p.net.display} right now (no USDC route there)`, 503);
  const refuel = !!listing?.refuel;
  const firsts = (await planOut({ ...r, destToken: "USDC" }, { refuel, noChain: true })).routes.slice(0, 2);
  const toToken = routerAddress(coin, type);
  const native = listing?.native || (type === "solana" ? "SOL" : "ETH");
  const out = await Promise.all(firsts.map(async (f): Promise<OutRoute | null> => {
    const minIn = decimalToRaw(f.minReceive ?? f.receive, usdc.decimals);
    if (minIn <= 0n) return null;
    const q = await srcQuote({ fromChain: chainId, toChain: chainId, fromToken: usdc.contract!, toToken, fromAmount: minIn.toString(), address: p.destAddress || (type === "solana" ? "11111111111111111111111111111111" : "0x000000000000000000000000000000000000dEaD") }, coin.decimals).catch(() => null);
    if (!q) return null;
    const dec = q.toDecimals || coin.decimals;
    const receive = Number(rawToDecimal(BigInt(q.toAmount), dec));
    const minReceive = Number(rawToDecimal(BigInt(q.toAmountMin), dec));
    const router = ROUTER_NAME[q.provider] ?? q.provider;
    const usdIn = Number(rawToDecimal(minIn, usdc.decimals)) * (usdc.priceUsd || 1);
    const usdOut = q.usd?.out ?? receive * coin.priceUsd;
    const bd: OutFeeLine[] = [...f.breakdown];
    if (usdOut > 0) bd.push({ label: `Swap USDC → ${coin.symbol} on ${p.net.display} (${router})`, usd: Math.max(0, usdIn - usdOut), kind: "swap", note: "market price, pool and router fees" });
    if (q.usd?.gas) bd.push({ label: `${p.net.display} gas (the swap)`, usd: q.usd.gas, kind: "gas", note: `paid in ${native} from your ${p.net.display} wallet` });
    const outputUsd = usdOut || 0;
    return {
      ...f, breakdown: bd, id: `chain-${f.id}-${coin.symbol}`, viaKey: `chain:${f.viaKey}`, tags: [], provider: `${f.provider} + ${router}`, via: `${f.via} + ${router} on ${p.net.display}`,
      receive, minReceive, receiveSymbol: coin.symbol, seconds: f.seconds + (q.seconds || 30) + 30, outputUsd, feeUsd: bd.reduce((a, l) => a + l.usd, 0),
      signatures: 2, note: secondSignNote(p.net.display, native, !!f.refuel),
      second: { provider: q.provider, chainId, type, fromToken: usdc.contract!, fromSymbol: "USDC", fromDecimals: usdc.decimals, fromRaw: minIn.toString(), toToken, toSymbol: coin.symbol, toDecimals: dec, chain: p.net.display, native, rpcs: type === "evm" ? evmRpcs(p.net.nodes, chainId) : [], explorerTx: p.net.explorerTx },
    };
  }));
  const ok = out.filter((x): x is OutRoute => !!x);
  if (!ok.length) throw bad(`no swap to ${coin.symbol} on ${p.net.display} right now - pick USDC or another coin`, 503);
  return ok;
}

/** Most net received first (after every fee, price impact and gas on both sides); ties to the faster. The shared rule
 *  (lib/starknet/bridgeRank.ts) on out routes: amounts at 12 decimals (ranking only). */
export function rankRoutes(rs: OutRoute[]): OutRoute[] {
  const byId = new Map(rs.map((r) => [r.id, r]));
  return rankInto(rs.map((r) => ({ ...r, receive: String(Math.round(r.receive * 1e12)), receiveDecimals: 12, tags: [] as string[] })))
    .map((x) => ({ ...byId.get(x.id)!, tags: x.tags }));
}

/** Builds the ONE Starknet transaction for a route, every part checked. */
export async function createOut(r: OutRequest & { via?: unknown }): Promise<{ id: string; calls: SnCall[]; receive: number; second?: OutSecond; refuel?: boolean }> {
  const via0 = String(r.via ?? "");
  if (via0.startsWith("chain:")) {
    // Leg 1 only (Starknet -> the chain's USDC, gas brought along where Layerswap can); the client runs `second`
    // from the destination wallet once the USDC has landed, re-quoted then on what actually arrived.
    const p0 = await parse(r);
    const coin = await resolveOutCoin(p0.net.name, p0.net.type, p0.net.chainId, p0.destToken);
    if (!coin) throw bad(`${p0.destToken} can't be sent there from Starknet - pick another coin`);
    const plan = (await chainedRoutes(r, p0, coin)).find((x) => x.viaKey === via0);
    if (!plan?.second) throw bad("that route isn't available any more - get a new quote", 409);
    const first = await createOutLeg({ ...r, destToken: "USDC", via: via0.slice(6) }, { refuel: !!plan.refuel });
    return { ...first, receive: plan.receive, second: plan.second, refuel: plan.refuel };
  }
  return createOutLeg(r);
}

async function createOutLeg(r: OutRequest & { via?: unknown }, opts: { refuel?: boolean } = {}): Promise<{ id: string; calls: SnCall[]; receive: number }> {
  const p = await parse(r);
  if (!destAddressOk(p.net.type, p.destAddress)) throw bad(`that isn't a ${p.net.display} address`);
  const fee = outFee(p.raw);
  const feeRaw = fee.raw;
  const net = p.raw - feeRaw;
  const via = String(r.via ?? "");
  if (via === "cctp-fast" || via === "cctp-standard") return createCctpOut(p, via === "cctp-fast" ? "fast" : "standard", feeRaw, fee.to, net);
  const cands = await candidates(p.token, p.net.name, p.destToken);
  const c = cands.find((x) => x.src.symbol === String(r.via ?? "")) ?? cands[0];
  const calls: SnCall[] = [];
  if (feeRaw > 0n && fee.to) calls.push({ contract_address: p.token, entry_point: "transfer", calldata: [hexFelt(BigInt(fee.to)), ...u256(feeRaw)] });
  let bridgeAmount: number;
  const swapped = !sameAddress(c.src.contract!, p.token);
  if (!swapped) bridgeAmount = rawTo6(net, c.src.decimals);
  else {
    // Dry-run on the user's account when it can be (the real fill), AVNU's calls checked by
    // verifyAvnu, Ekubo's built here: the output goes to the user's own account, no second fee.
    const q = await swapLeg(p, c.src, net, false);
    bridgeAmount = rawTo6(BigInt(q.buy.minimum), c.src.decimals);
    // The swap must return at least the minimum, and the deposit sends floor(minimum): the chain enforces it.
    calls.push(...q.calls);
  }
  const made = await createBridge({ direction: "out", network: p.net.name, sourceToken: c.src.symbol, destinationToken: p.destToken, amount: bridgeAmount, starknetAddress: p.starknet, otherAddress: p.destAddress, refuel: !!opts.refuel }, { noFee: true });
  if (made.deposit.kind !== "starknet") throw bad("the bridge returned an unexpected deposit", 503);
  calls.push(...made.deposit.calls);
  // The WHOLE transaction checked as one (lib/starknet/bridgeSwapFirst.ts): the fee, the swap spending exactly the net
  // input with a guaranteed output to this account that covers the deposit, and Layerswap's deposit of exactly that.
  // The same raw amount createBridge deposits (its own conversion of `bridgeAmount`).
  const depositRaw = BigInt(Math.round(bridgeAmount * 1e6)) * 10n ** BigInt(c.src.decimals) / 1_000_000n;
  const why = swapFirstProblem(calls, {
    user: p.starknet, sell: p.token, gross: p.raw, fee: feeRaw > 0n && fee.to ? { to: fee.to, raw: feeRaw } : null,
    swap: swapped ? { buy: c.src.contract!, amountIn: net } : null, deposit: { token: c.src.contract!, raw: depositRaw },
    venues: { ekuboRouter: EKUBO.router, starkpadRouter: starkpadRouter() },
  });
  if (why) throw bad(`the bridge's deposit didn't check out (${why}) - nothing was sent`, 502);
  // The whole transaction, dry-run as the user's account: a send that would revert (a balance
  // short of amount + fee, a moved price) is said here, not by the wallet after signing.
  const sim = await simulateCalls(p.starknet, calls).catch((e) => (e instanceof AccountNotDeployedError ? null : Promise.reject(e)));
  if (sim && !sim.ok) {
    const why = sim.revertReason ?? "";
    throw bad(/balance|u256_sub Overflow|insufficient/i.test(why) ? `not enough ${p.meta.symbol} in this wallet` : SIM_SENTENCES.has(why) ? why : `the transaction would fail: ${why.slice(0, 200)}`);
  }
  return { id: made.id, calls, receive: made.quote.receive };
}

async function createCctpOut(p: Awaited<ReturnType<typeof parse>>, mode: TransferMode, feeRaw: bigint, feeTo: string, net: bigint): Promise<{ id: string; calls: SnCall[]; receive: number }> {
  const lane = p.destToken === "USDC" ? cctpOutDest(p.net.type, p.net.chainId) : null;
  if (!lane) throw bad("Circle CCTP doesn't reach that chain from Starknet");
  // To Solana: the mint goes to the wallet's USDC account, opened by Circle when it doesn't exist yet (read now, not guessed).
  const solana = lane.solana ? { ata: await solanaRecipient(p.destAddress), setup: await solanaSetup(lane, p.destAddress, true) } : undefined;
  const calls: SnCall[] = [];
  if (feeRaw > 0n && feeTo) calls.push({ contract_address: p.token, entry_point: "transfer", calldata: [hexFelt(BigInt(feeTo)), ...u256(feeRaw)] });
  let burn = net;
  if (!sameAddress(p.token, SN_USDC)) {
    const q = await swapLeg(p, USDC_SRC, net, false);
    burn = BigInt(q.buy.minimum); // the swap must return at least this, or the whole transaction reverts
    // the swap checked as on the Layerswap path: exactly the net input, at least `burn` USDC to this account
    const why = swapLegProblem(q.calls, { user: p.starknet, sell: p.token, buy: SN_USDC, amountIn: net, minAtLeast: burn, venues: { ekuboRouter: EKUBO.router, starkpadRouter: starkpadRouter() } });
    if (why) throw bad(`the swap didn't check out (${why}) - nothing was sent`, 502);
    calls.push(...q.calls);
  }
  const s = cctpOutSplit(burn, await cctpOutFees(lane.domain, !!solana?.setup), mode);
  if (!s) throw bad(`Circle ${mode} isn't available to ${lane.name} for this amount right now`);
  calls.push(...cctpOutCalls({ burn, domain: lane.domain, recipient: p.destAddress, mode, maxFee: s.maxFee, solana }));
  const sim = await simulateCalls(p.starknet, calls).catch((e) => (e instanceof AccountNotDeployedError ? null : Promise.reject(e)));
  if (sim && !sim.ok) {
    const why = sim.revertReason ?? "";
    throw bad(/balance|u256_sub Overflow|insufficient/i.test(why) ? `not enough ${p.meta.symbol} in this wallet` : SIM_SENTENCES.has(why) ? why : `the transaction would fail: ${why.slice(0, 200)}`);
  }
  // The job id is the Starknet hash itself (cctp:<hash>), known after signing: Circle's API is keyed by it.
  return { id: "cctp", calls, receive: Number(s.receive) / 1e6 };
}

function rawToDec(raw: bigint, d: number): string {
  const s = raw.toString().padStart(d + 1, "0");
  const frac = d ? s.slice(-d).replace(/0+$/, "") : "";
  return (d ? s.slice(0, -d) : s) + (frac ? "." + frac.slice(0, 18) : "");
}
function toRaw(v: string, decimals: number): bigint {
  const [w, f = ""] = v.split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
const fmtRaw = (raw: bigint, d: number) => (Number(raw) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: 6 });
