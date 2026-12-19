// STARKPad S- stocks (route B): what the BROWSER checks before the wallet opens (launchpad/docs/STOCK_ROUTE_B_DESIGN.md
// §11.2, risk R4). The server is not trusted for anything that gets signed:
//   1. the order's hash and box are re-derived here from the shipped lib/starknet/stockRouteB.json;
//   2. the floors are recomputed from this browser's OWN KyberSwap and Layerswap quotes, and the order is refused if any
//      floor is lower by more than 10 bps (buyOrderProblems / sellOrderProblems);
//   3. the Layerswap swap is read from Layerswap itself and checked (destination, refund address, networks, amount);
//   4. the calls signed are built HERE (buy: exactly Layerswap's own deposit; sell: one transfer_remote to the box),
//      and the server's calls must be the same, or nothing is signed;
//   5. the signed order is kept in this browser (and offered as a file), so recovery never depends on our server.
// A rescue (design §5.7) is checked the same way: the message is rebuilt here from the saved order, and a Layerswap
// rescue's swap is read from Layerswap itself and the Robinhood Chain values it depends on from the chain.
// Any failure throws a plain sentence and the wallet never opens.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { withBase } from "@/lib/basePath";
import {
  ACTION_LAYERSWAP, ACTION_PAY_TO_EVM, KIND_BUY, KIND_SELL, LS_DEPOSITORY_RH, MAX_BUY_USD6, MAX_FEE_BPS, LS_EXPIRY_S, RH_CHAIN_ID, SN_DEFAULT_HOOK, rescueBody, rescueCalls, rescueSeqFor, USDG, buyAmountIn, buyBoxOf, buyDepositCalls, buyFeeCall, buySplit, buyFloors, buyFromWire, buyHash, buyOrderProblems, checkBuySwap, checkSellSwap, homeBoxOf,
  lsSequence, sellBoxOf, sellCallsB, sellCallsProblem, sellFloors, sellFromWire, sellHash, sellOrderProblems, snUser32,
  type BuyOrder, type LsAction, type LsSwapView, type RouteBConfig, type SellOrder, type SnCall, type Wire,
} from "@/lib/starknet/stockRouteB";
import { depositoryAbi, erc20ReadAbi, routeAbi } from "@/lib/starknet/stockRouteBAbi";
import { SN_USDC } from "@/lib/starknet/stockRoute";
import { ETH_LS_SLIPPAGE_MAX_BPS, checkEthBuySwap, ethDepositCalls, ethSwapProblem, weiDec8 } from "@/lib/starknet/stockRouteBFunding";
import type { ConfirmAnswer, RescueAnswer } from "./stocksApi";
import MINT_FIRST_JSON from "@/lib/starknet/stockMintFirst.json";
import { MF, earlyOrderId, firmQuote, parseMintFirstConfig } from "@/lib/starknet/stockMintFirst";

/** STARKStock instant buy: the vault the on-chain order must name, from the list THIS page ships (never the server's). */
export function pinnedInstantVault(ticker: string, cfgJson: unknown = MINT_FIRST_JSON): { vault: string; decimals: number } | null {
  const r = parseMintFirstConfig(cfgJson);
  if (!("config" in r)) return null;
  const v = r.config.vaults.find((x) => x.ticker === ticker);
  return v ? { vault: v.vault, decimals: v.decimals } : null;
}
/** How far the server's live price may sit from the price this browser's own route read implies. */
export const INSTANT_PX_TOLERANCE_BPS = 200n;

const LS = "https://api.layerswap.io/api/v2";
const KYBER = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const TIMEOUT_MS = 8_000;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

class CheckFailed extends Error {}
const fail = (m: string): never => { throw new CheckFailed(`${m} Nothing was signed.`); };

/** Every read here is a GET with no side effect, so a busy answer (KyberSwap's 429, a 5xx, a dropped connection) is
 *  tried again before the check fails (2026-12-14 live: one 429 from KyberSwap stopped a sale with "Couldn't check the
 *  price"). A 4xx other than 429 is the provider's real answer and is not retried. */
export const READ_TRIES = 3, READ_RETRY_MS = [700, 1_800] as const;
async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  for (let i = 0; i < READ_TRIES; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, READ_RETRY_MS[i - 1] ?? 1_800));
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS), ...init }).catch(() => null);
    if (r?.ok) { const j = await r.json().catch(() => null); if (j !== null) return j; continue; }
    if (r && r.status >= 400 && r.status < 500 && r.status !== 429) return null;
  }
  return null;
}

/** KyberSwap's quote, read by this browser (RFQ makers excluded: they revert inside contracts).
 *  2026-12-14 live, measured in the owner's browser: with the "x-client-id" label the call needs a preflight (0.6 s
 *  against 0.3 s) and shares that label's limit with every other caller on the same connection; past it KyberSwap
 *  answers without CORS headers, so fetch throws and the sale stopped with "Couldn't check the price". The plain call
 *  goes first (no preflight, the visitor's own limit); the labelled one is the second way in; two rounds. */
export const KYBER_WAYS: readonly RequestInit[] = [{}, { headers: { "x-client-id": "starkpad" } }];
async function kyberOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
  const url = `${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`;
  for (let round = 0; round < 2; round++) {
    if (round) await new Promise((ok) => setTimeout(ok, 900));
    for (const way of KYBER_WAYS) {
      const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS), ...way }).catch(() => null);
      const j = r?.ok ? ((await r.json().catch(() => null)) as { data?: { routeSummary?: { amountOut?: string } } } | null) : null;
      const out = j?.data?.routeSummary?.amountOut;
      if (out && /^\d+$/.test(out)) return BigInt(out);
    }
  }
  return fail("Couldn't check the price with KyberSwap from your browser.");
}

/** Layerswap decimals -> 6 dp, rounded down (the server's own rounding). */
const to6 = (n: number) => BigInt(Math.floor(Math.round(n * 1e7) / 10));
const dec6 = (v: bigint) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")}`;

/** Layerswap's quote, read by this browser. */
async function lsQuote(dir: "in" | "out", amount6: bigint): Promise<{ receive: bigint; minReceive: bigint }> {
  const q = new URLSearchParams(dir === "in"
    ? { source_network: "STARKNET_MAINNET", source_token: "USDC", destination_network: "ROBINHOOD_MAINNET", destination_token: "USDG", amount: dec6(amount6), refuel: "false" }
    : { source_network: "ROBINHOOD_MAINNET", source_token: "USDG", destination_network: "STARKNET_MAINNET", destination_token: "USDC", amount: dec6(amount6), refuel: "false", use_depository: "true" });
  const j = (await getJson(`${LS}/quote?${q}`)) as { data?: { quote?: { receive_amount?: number; min_receive_amount?: number } } } | null;
  const d = j?.data?.quote;
  if (!d || !Number.isFinite(d.receive_amount) || !Number.isFinite(d.min_receive_amount)) return fail("Couldn't check Layerswap's quote from your browser.");
  return { receive: to6(d!.receive_amount!), minReceive: to6(d!.min_receive_amount!) };
}

/** Layerswap's quote for the ETH funding path (Starknet ETH -> RH USDG), read by this browser. */
async function lsQuoteEth(wei: bigint): Promise<{ receive: bigint; minReceive: bigint }> {
  const q = new URLSearchParams({ source_network: "STARKNET_MAINNET", source_token: "ETH", destination_network: "ROBINHOOD_MAINNET", destination_token: "USDG", amount: weiDec8(wei), refuel: "false" });
  const j = (await getJson(`${LS}/quote?${q}`)) as { data?: { quote?: { receive_amount?: number; min_receive_amount?: number } } } | null;
  const d = j?.data?.quote;
  if (!d || !Number.isFinite(d.receive_amount) || !Number.isFinite(d.min_receive_amount)) return fail("Couldn't check Layerswap's quote from your browser.");
  const r = { receive: to6(d!.receive_amount!), minReceive: to6(d!.min_receive_amount!) };
  if (r.minReceive <= 0n || r.minReceive * 10_000n < r.receive * (10_000n - ETH_LS_SLIPPAGE_MAX_BPS)) fail("Layerswap's ETH quote has unusual room right now.");
  return r;
}

/** The swap record and its deposit action, read from Layerswap itself. */
async function lsSwap(id: string): Promise<{ swap: LsSwapView; action: LsAction }> {
  if (!/^[0-9a-zA-Z-]{8,80}$/.test(id)) return fail("The Layerswap swap id is malformed.");
  const [s, a] = await Promise.all([getJson(`${LS}/swaps/${id}`), getJson(`${LS}/swaps/${id}/deposit_actions`)]);
  const sd = (s as { data?: { swap?: LsSwapView } & LsSwapView } | null)?.data;
  const swap = (sd?.swap ?? sd) as LsSwapView | undefined;
  const ad = (a as { data?: LsAction[] | { deposit_actions?: LsAction[] } } | null)?.data;
  const acts = Array.isArray(ad) ? ad : (ad?.deposit_actions ?? []);
  const action = acts.find((x) => x.step === "deposit" || x.type === "transfer");
  if (!swap?.id || !action) return fail("Couldn't read the swap from Layerswap.");
  return { swap: swap!, action: action! };
}

export interface Verified { calls: SnCall[]; checked: string[]; unchecked: string[] }

/** A buy: everything above, then the calls to sign (Layerswap's own Starknet deposit, as read from Layerswap). */
export async function verifyBuy(p: { config: RouteBConfig; ticker: string; amount6: bigint; snUser: string; salt: string; slippageBps: number; answer: ConfirmAnswer; nowS?: bigint; instant?: boolean }): Promise<Verified> {
  const { config: c, answer: a } = p;
  const s = c.stocks[p.ticker] ?? fail("That stock isn't in this page's list.");
  if (a.side !== "buy") fail("The server answered with the wrong side.");
  if (p.amount6 > MAX_BUY_USD6) fail("That is more than STARKPad takes in one buy."); // audit L2: STARKPad's own ceiling
  let o: BuyOrder;
  try { o = buyFromWire(a.order as Wire<BuyOrder>); } catch { return fail("The order is unreadable."); }
  // an instant buy: the on-chain order (and the deposit's refund) name the stock's vault from THIS page's list, the
  // backing order is built with the instant slippage; a standard buy must not come back as one, nor the other way round
  if (!!p.instant !== !!a.instant) fail(p.instant ? "The server didn't make an instant order." : "The server made an instant order you didn't ask for.");
  const pin = p.instant ? (pinnedInstantVault(p.ticker) ?? fail("Instant isn't listed for this stock on this page.")) : null;
  if (pin && !same(snUser32(a.instant!.vault), snUser32(pin.vault))) fail("The instant vault isn't the one this page lists.");
  if (pin && a.instant!.slippageBps !== MF.backingSlippageBps) fail("The instant order's backing isn't built the way this page expects.");
  const sn = pin ? snUser32(pin.vault) : snUser32(p.snUser);
  const slippageBps = pin ? MF.backingSlippageBps : p.slippageBps;
  if (o.snUser.toLowerCase() !== sn.toLowerCase()) fail(pin ? "The order isn't for the instant vault." : "The order isn't for your wallet.");
  if (o.salt.toLowerCase() !== p.salt.toLowerCase()) fail("The order isn't the one this page asked for.");
  if (!same(o.stock, s.token)) fail("The order buys a different token.");
  if (buyHash(o).toLowerCase() !== a.hash.toLowerCase()) fail("The order hash doesn't match the order.");
  const box = buyBoxOf(c, o);
  if (!same(box, a.box)) fail("The order's box isn't where the order says.");
  // the funding leg: USDC direct, or USDC -> ETH on Starknet (Ekubo) then Layerswap ETH (lib/starknet/stockRouteBFunding.ts)
  const eth = a.funding?.path === "eth";
  let wei = 0n;
  if (eth) { try { wei = BigInt(String(a.funding!.wei ?? "")); } catch { /* checked below */ } if (wei <= 0n) fail("The ETH deposit is unreadable."); }
  // STARKPad's Starknet fee (fixed bps, re-derived here): the first call pays it, the rest of the USDC is the deposit
  const { fee6, net6 } = buySplit(p.amount6);
  const feeCalls = buyFeeCall(SN_USDC, fee6);
  const given = normCalls(a.calls);
  if (JSON.stringify(given.slice(0, feeCalls.length)) !== JSON.stringify(feeCalls)) fail("The server's STARKPad fee isn't the one this page shows.");
  const rest = given.slice(feeCalls.length);
  // speed audit 2026-12-14: the swap's record needs only its id, so it is read while the floors are checked (it was
  // a fourth round trip in a row); every check below still runs, in the same order
  const swapRead = lsSwap(a.lsSwapId); swapRead.catch(() => {});
  // R4: this browser's own floors, at the platform fee this browser read from the route itself
  const [q, feeBps] = await Promise.all([eth ? lsQuoteEth(wei) : lsQuote("in", net6), routeFeeBps(c)]);
  const kin = buyAmountIn(q.receive, { keeperFee: c.keeperFee.buy, feeBps, minIn: 0n });
  if (!kin) fail("Too small: the fees would take it all.");
  const out = await kyberOut(USDG, s.token, kin!);
  const f = buyFloors({ lsReceive: q.receive, lsMinReceive: q.minReceive, kyberIn: kin!, kyberOut: out, slippageBps, keeperFee: c.keeperFee.buy, feeBps });
  const probs = buyOrderProblems(o, { minIn: f.minIn, minRate: f.minRate, keeperFeeMax: c.keeperFee.buy, feeBpsMax: feeBps, nowS: p.nowS ?? BigInt(Math.floor(Date.now() / 1000)) });
  if (probs.length) fail(probs.join(" "));
  // an instant buy: the shares promised are the firm price's (live + the 3% buffer) for this amount, the order id is
  // this order's, and the server's live price is near the one this browser's own route read implies
  if (pin) {
    const ins = a.instant!;
    let live6: bigint, shares: bigint;
    try { live6 = BigInt(ins.livePx6); shares = BigInt(ins.shares); } catch { return fail("The instant offer is unreadable."); }
    let fq: ReturnType<typeof firmQuote>;
    try { fq = firmQuote({ usdcIn6: p.amount6, feeBps, livePx6: live6, decimals: pin.decimals }); } catch { return fail("The instant offer is unreadable."); }
    if (fq.shares !== shares || String(fq.firmPx6) !== String(ins.firmPx6)) fail("The instant shares aren't what the firm price gives.");
    if (earlyOrderId(a.hash).toLowerCase() !== String(ins.orderId).toLowerCase()) fail("The instant order id isn't this order's.");
    if (out <= 0n) fail("Couldn't check the price from your browser.");
    const implied6 = (kin! * 10n ** BigInt(pin.decimals)) / out;
    const diff = live6 > implied6 ? live6 - implied6 : implied6 - live6;
    if (diff * 10_000n > implied6 * INSTANT_PX_TOLERANCE_BPS) fail("The instant price is too far from the price your browser sees.");
  }
  // the swap, from Layerswap
  const { swap, action } = await swapRead;
  if (pin && eth) fail("An instant buy is paid in USDC only.");
  const chk = eth ? checkEthBuySwap(swap, { box, snUser: sn, wei }) : checkBuySwap(swap, { box, snUser: sn, amount6: net6 });
  if (chk.problems.length) fail(`Layerswap's swap doesn't match the order (${chk.problems.join(", ")}).`);
  // the watch call must name THIS swap's sequence number, read from Layerswap (the server's copy only has to agree)
  const sequence = lsSequence(swap);
  if (sequence === null) return fail("Layerswap's swap has no sequence number to check.");
  if (a.lsSequence != null && String(a.lsSequence) !== String(sequence)) fail("The server's swap isn't the one Layerswap shows.");
  let calls: SnCall[];
  if (eth) {
    // [swap calls..., ETH.transfer, watch]: the tail must be exactly Layerswap's own ETH deposit, the head one Ekubo swap
    // of exactly this order's USDC that pays at least the deposit's ETH to this wallet (or the transaction reverts)
    let dep: SnCall[];
    try { dep = ethDepositCalls(action, { wei, sequence: sequence! }); } catch (e) { return fail(e instanceof Error ? e.message : "Layerswap's deposit is unreadable."); }
    const all = rest, head = all.slice(0, Math.max(0, all.length - dep.length));
    if (JSON.stringify(all.slice(head.length)) !== JSON.stringify(dep)) fail("The server's calls don't end with Layerswap's deposit.");
    if (a.funding!.swapCalls !== undefined && a.funding!.swapCalls !== head.length) fail("The server's swap isn't the one it described.");
    const bad = ethSwapProblem(head, { usdc: SN_USDC, amount6: net6, snUser: sn, wei });
    if (bad) fail(bad);
    calls = [...feeCalls, ...head, ...dep];
    return { calls, checked: ["STARKPad fee", "order hash", "box", "price floor", "guaranteed arrival", "fees", "deadline", "Layerswap swap", "deposit calls", "Starknet swap (Ekubo: your USDC in, at least the deposit's ETH to you)"],
      unchecked: [...chk.unchecked, "the Starknet swap's rate (any ETH above the deposit stays in your wallet)", "a Layerswap refund on this path is ETH, not USDC"] };
  }
  try { calls = [...feeCalls, ...buyDepositCalls(action, { usdc: SN_USDC, amount6: net6, sequence: sequence! })]; } catch (e) { return fail(e instanceof Error ? e.message : "Layerswap's deposit is unreadable."); }
  if (JSON.stringify(calls) !== JSON.stringify(given)) fail("The server's calls aren't the fee and the deposit.");
  return { calls, checked: ["STARKPad fee", "order hash", "box", "price floor", "guaranteed arrival", "fees", "deadline", "Layerswap swap", "deposit calls", ...(pin ? ["instant vault", "instant shares"] : [])], unchecked: chk.unchecked };
}

/** How far above this browser's own Layerswap minimum a sale's shown minimum may be (quotes move a little between
 *  the server's read and ours) before the wallet stays shut. */
export const SELL_MIN_OVER_BPS = 50;
/** A sale: everything above, then the ONE call to sign (built here). */
export async function verifySell(p: { config: RouteBConfig; ticker: string; amount: bigint; snUser: string; salt: string; slippageBps: number; answer: ConfirmAnswer; nowS?: bigint }): Promise<Verified> {
  const { config: c, answer: a } = p;
  const s = c.stocks[p.ticker] ?? fail("That stock isn't in this page's list.");
  if (a.side !== "sell") fail("The server answered with the wrong side.");
  let o: SellOrder;
  try { o = sellFromWire(a.order as Wire<SellOrder>); } catch { return fail("The order is unreadable."); }
  const sn = snUser32(p.snUser);
  if (o.snUser.toLowerCase() !== sn.toLowerCase()) fail("The order isn't for your wallet.");
  if (o.salt.toLowerCase() !== p.salt.toLowerCase()) fail("The order isn't the one this page asked for.");
  if (!same(o.token, s.token)) fail("The order sells a different token.");
  if (o.amount !== p.amount) fail("The amount isn't what you asked to sell.");
  if (sellHash(o).toLowerCase() !== a.hash.toLowerCase()) fail("The order hash doesn't match the order.");
  const box = sellBoxOf(c, o);
  if (!same(box, a.box)) fail("The order's box isn't where the order says.");
  const homeBox = homeBoxOf(c, sn);
  if (!same(homeBox, a.homeBox)) fail("The refund box isn't yours.");
  // the swap and the whitelist need nothing from the floor check: read meanwhile (speed audit 2026-12-14)
  const records = Promise.all([
    lsSwap(a.lsSwapId),
    rhRead(LS_DEPOSITORY_RH, encodeFunctionData({ abi: depositoryAbi, functionName: "getWhitelistedAddresses" }),
      (d) => decodeFunctionResult({ abi: depositoryAbi, functionName: "getWhitelistedAddresses", data: d }) as readonly string[], "Layerswap's Depository whitelist").catch(() => null),
  ]);
  records.catch(() => {});
  // audit 2026-12-14: the USDC minimum the page shows for a sale is Layerswap's, so this browser asks Layerswap itself
  // what the order's exact deposit pays at least (the buy side always did). Unreadable = reported as unchecked.
  const payout = lsQuote("out", o.lsAmount).catch(() => null);
  // R4: this browser's own floor
  const [out, feeBps] = await Promise.all([kyberOut(s.token, USDG, p.amount), routeFeeBps(c)]);
  const f = sellFloors({ kyberOut: out, slippageBps: p.slippageBps, keeperFee: c.keeperFee.sell, feeBps });
  const probs = sellOrderProblems(o, { minOut: f.minOut, lsAmountMax: f.lsAmountMax, keeperFeeMax: c.keeperFee.sell, feeBpsMax: feeBps, nowS: p.nowS ?? BigInt(Math.floor(Date.now() / 1000)), amount: p.amount });
  if (probs.length) fail(probs.join(" "));
  // audit L8: the receiver must be on the Depository's own whitelist, read from Robinhood Chain (an unreadable list is
  // reported as unchecked, as before; the Depository itself refuses a receiver that isn't on it)
  const [{ swap, action }, receivers] = await records;
  const chk = checkSellSwap(swap, action, { snUser: sn, homeBox, lsDepository: c.lsDepository, receivers, order: o });
  if (chk.problems.length) fail(`Layerswap's swap doesn't match the order (${chk.problems.join(", ")}).`);
  const want = { sToken: s.sToken, box, amount: p.amount, zeroFeeHook: c.zeroFeeHook };
  const bad = sellCallsProblem(normCalls(a.calls), want);
  if (bad) fail(bad);
  const pay = await payout;
  let shown: bigint | null = null;
  try { shown = a.quote?.min != null ? BigInt(a.quote.min) : null; } catch { shown = null; }
  if (pay && shown !== null && shown * 10_000n > pay.minReceive * BigInt(10_000 + SELL_MIN_OVER_BPS)) fail("The minimum shown is more than Layerswap's own quote pays for this sale.");
  return { calls: sellCallsB(want), checked: ["order hash", "box", "refund box", "sale floor", "fees", "deadline", "Layerswap swap", "the one transfer", ...(pay && shown !== null ? ["minimum you get"] : [])],
    unchecked: [...chk.unchecked, ...(pay && shown !== null ? [] : ["the minimum shown (Layerswap's quote was unreadable)"])] };
}

/** Calls as {contract_address, entry_point, calldata} with hex felts (the shape both builders produce). */
function normCalls(calls: unknown): SnCall[] {
  if (!Array.isArray(calls)) return [];
  return calls.map((c) => {
    const x = c as Record<string, unknown>;
    const hex = (v: unknown) => { try { return "0x" + BigInt(String(v)).toString(16); } catch { return String(v); } };
    return { contract_address: hex(x.contract_address ?? x.contractAddress), entry_point: String(x.entry_point ?? x.entrypoint ?? ""), calldata: Array.isArray(x.calldata) ? x.calldata.map(hex) : [] };
  });
}

export const isCheckFailure = (e: unknown) => e instanceof CheckFailed;

// ───────────────────────────── rescue (design §5.7): checked the same way ─────────────────────────────

/** Starknet's Hyperlane mailbox (lib/multichain/starknet.ts STARKNET_WARP.mainnet.mailbox). */
const SN_MAILBOX = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8";
const felt = (v: string): bigint | null => { try { return BigInt(v); } catch { return null; } };

/** The configured zero-fee hook, or a refusal (a rescue without it would pay Hyperlane's 10.178 STRK or revert). */
function rescueHook(config: RouteBConfig): bigint {
  const hook = felt(config.zeroFeeHook);
  if (!hook || hook === BigInt(SN_DEFAULT_HOOK)) return fail("This page has no zero-fee hook set, so it can't build a free rescue.");
  return hook;
}
/** The server's rescue number, accepted only above the box's last one and at most 10 minutes ahead of this clock. */
function rescueSeqOf(raw0: unknown, rescueSeq: bigint, nowMs: number): bigint {
  const raw = typeof raw0 === "bigint" ? raw0.toString() : String(raw0 ?? "");
  if (!/^\d{1,20}$/.test(raw)) return fail("The rescue answer has no rescue number.");
  const s = rescueSeqFor(rescueSeq, nowMs, BigInt(raw));
  if (s.seq === undefined) return fail(`The server's rescue number can't be used. ${s.problem ?? ""}`.trim());
  return s.seq;
}
/** The calls must be exactly ONE dispatch carrying `body` (built here), fee 0, Some(empty), Some(hook); returns the
 *  calls rebuilt here (the ones signed). */
function rescueCallsMatch(config: RouteBConfig, hook: bigint, body0: `0x${string}`, raw: unknown): SnCall[] {
  const body = body0.slice(2);
  if (body.length % 32) return fail("The rescue message has an odd length.");
  const words = Array.from({ length: body.length / 32 }, (_, i) => BigInt(`0x${body.slice(i * 32, i * 32 + 32)}`));
  const want = [BigInt(body.length / 2), BigInt(words.length), ...words];
  let exp: SnCall[];
  try { exp = rescueCalls({ mailbox: SN_MAILBOX, route: config.route, body: `0x${body}`, zeroFeeHook: config.zeroFeeHook }); } catch { return fail("This page has no zero-fee hook set, so it can't build a free rescue."); }
  const calls = normCalls(raw);
  // plain-words reasons first, then the exact comparison decides
  const dispatch = calls.filter((c) => felt(c.contract_address) === BigInt(SN_MAILBOX) && c.entry_point === "dispatch");
  if (dispatch.length !== 1) return fail("The rescue isn't one message from your wallet.");
  if (calls.length !== 1) return fail("The rescue carries a call it shouldn't.");
  // dispatch(destination u32, recipient u256, message_body Bytes, fee_amount u256, hook_metadata Option<Bytes>, hook Option<ContractAddress>)
  let d: bigint[];
  try { d = dispatch[0].calldata.map((x) => BigInt(x)); } catch { return fail("The rescue message is unreadable."); }
  if (d[0] !== BigInt(RH_CHAIN_ID) || d[1] + (d[2] << 128n) !== BigInt(config.route)) fail("The rescue message isn't addressed to the stock route on the stock chain.");
  if (!want.every((w, j) => d[3 + j] === w)) fail("The rescue message isn't the one this page built.");
  const tail = d.slice(3 + want.length);
  if (tail.length === 7 && (tail[0] !== 0n || tail[1] !== 0n)) fail("The rescue charges a Hyperlane fee: it should be free.");
  if (tail.length !== 7 || tail[2] !== 0n || tail[3] !== 0n || tail[4] !== 0n || tail[5] !== 0n || tail[6] !== hook) fail("The rescue doesn't use the zero-fee hook.");
  if (JSON.stringify(calls) !== JSON.stringify(exp)) fail("The rescue isn't exactly the one message this page built.");
  return exp;
}

/** A PAY_TO_EVM rescue request (STOCK_ROUTE_B_DEPLOY.md §8 items 2, 10, 11). The calls must be exactly ONE mailbox
 *  dispatch to Robinhood Chain's RhStockRoute carrying the body THIS browser encodes from the saved order, the address
 *  the user typed and the server's rescue number, with no Hyperlane fee: fee 0, hook_metadata Some(empty bytes) and
 *  hook Some(the configured zero-fee hook) = [..., 0, 0, 0, 0, 0, 0, hook], the same shape as a sale. Never None (the
 *  mailbox's default hook charges 10.178 STRK) and never that default hook; no approve, no other call. The answer is
 *  JSON-compared with rescueCalls rebuilt here (as the sale is with sellCallsB) and the calls built HERE are signed.
 *  The number (`seq`, from the server's answer) must be above the box's last one (`rescueSeq`, read from Robinhood
 *  Chain) and at most 10 minutes ahead of this clock: the server picks max(rescueSeq + 1, unix ms), and a number far in
 *  the future would lock every later request for the box out. Anything else = nothing is signed. */
export function verifyRescue(p: { config: RouteBConfig; side: "buy" | "sell"; order: ConfirmAnswer["order"]; payTo: string; calls: unknown; seq: unknown; rescueSeq: bigint; nowMs?: number }): SnCall[] {
  if (!/^0x[0-9a-fA-F]{40}$/.test(p.payTo) || /^0x0{40}$/.test(p.payTo)) return fail("Enter the EVM address to pay.");
  const hook = rescueHook(p.config);
  const seq = rescueSeqOf(p.seq, p.rescueSeq, p.nowMs ?? Date.now());
  let order: BuyOrder | SellOrder;
  try { order = p.side === "buy" ? buyFromWire(p.order as Wire<BuyOrder>) : sellFromWire(p.order as Wire<SellOrder>); } catch { return fail("The saved order is unreadable."); }
  const body = rescueBody({ kind: p.side === "buy" ? KIND_BUY : KIND_SELL, order, action: ACTION_PAY_TO_EVM, payTo: p.payTo as `0x${string}`, seq });
  return rescueCallsMatch(p.config, hook, body, p.calls);
}

/** checkSellSwap's findings in plain words (the Layerswap rescue's swap is a sale-shaped swap: Robinhood USDG to
 *  Starknet USDC through the Depository). */
const LS_PROBLEM_WORDS: Record<string, string> = {
  networks: "it isn't a transfer to Starknet",
  tokens: "it isn't USDG to USDC",
  destination: "it doesn't pay your Starknet wallet",
  "refund address": "its refunds don't go to your home box",
  depository: "the deposit doesn't go to Layerswap's Depository",
  "deposit call": "the deposit call is unreadable",
  "deposit token": "the deposit isn't USDG",
  "sequence number": "Layerswap's swap has no sequence number",
  "deposit id": "the deposit id isn't the swap's",
  receiver: "the deposit's receiver isn't on the Depository's whitelist on the stock chain",
  "deposit arguments": "the server's deposit isn't the one Layerswap shows",
};
export interface LsRescueChecked { calls: SnCall[]; swapId: string; lsAmount: bigint; lsExpiry: bigint; sendBy: number; unchecked: string[] }

/** A LAYERSWAP rescue request (action 2, design §5.7; the server's GET /rescue?action=layerswap), checked with what
 *  this browser read itself: `swap` and `action` from Layerswap, `receivers` (the Depository's whitelist) and `boxUsdg`
 *  (the buy box's USDG) from Robinhood Chain. Refused unless: it is a buy (only a buy box's USDG can go); the swap the
 *  server named is the one read; checkSellSwap passes against the order's own Starknet account, its home box,
 *  LS_DEPOSITORY_RH and the whitelist, with the deposit's (lsId, lsReceiver, lsAmount) exactly the server's; lsExpiry
 *  is the swap's creation time plus LS_EXPIRY_S; 0 < lsAmount <= the box's USDG; the request can still land before
 *  `sendBy`. The body is rebuilt HERE from the saved order with those values and the server's rescue number, and the
 *  calls must be exactly the one zero-fee dispatch (as for the pay rescue). `wallet` = the connected Starknet account:
 *  RhStockRoute takes a rescue only from the order's own account. */
export function checkLsRescue(p: {
  config: RouteBConfig; side: "buy" | "sell"; order: ConfirmAnswer["order"]; wallet?: string | null;
  answer: Pick<RescueAnswer, "calls" | "seq" | "layerswap">; swap: LsSwapView; action: LsAction;
  receivers: readonly string[]; boxUsdg: bigint; rescueSeq: bigint; nowMs?: number;
}): LsRescueChecked {
  if (p.side !== "buy") return fail("A Layerswap rescue covers only a buy box's USDG. Use the pay rescue.");
  const ls = p.answer.layerswap ?? fail("The rescue answer has no Layerswap swap.");
  const nowMs = p.nowMs ?? Date.now();
  const hook = rescueHook(p.config);
  const seq = rescueSeqOf(p.answer.seq, p.rescueSeq, nowMs);
  let order: BuyOrder;
  try { order = buyFromWire(p.order as Wire<BuyOrder>); } catch { return fail("The saved order is unreadable."); }
  if (p.wallet != null) {
    let mine = false;
    try { mine = snUser32(p.wallet).toLowerCase() === order.snUser.toLowerCase(); } catch { /* not an address */ }
    if (!mine) fail("This order belongs to another Starknet wallet: connect the one that signed it.");
  }
  const homeBox = homeBoxOf(p.config, order.snUser);
  // the server's values, exactly as they go into the body
  if (!/^0x[0-9a-fA-F]{64}$/.test(ls.lsId) || !/^0x[0-9a-fA-F]{40}$/.test(ls.lsReceiver) || !/^\d{1,30}$/.test(ls.lsAmount) || !/^\d{1,20}$/.test(ls.lsExpiry)) {
    return fail("The rescue's Layerswap details are malformed.");
  }
  const lsId = ls.lsId as `0x${string}`, lsReceiver = ls.lsReceiver as `0x${string}`, lsAmount = BigInt(ls.lsAmount), lsExpiry = BigInt(ls.lsExpiry);
  if (p.swap.id !== ls.swapId) fail("The server's swap isn't the one Layerswap shows.");
  const chk = checkSellSwap(p.swap, p.action, { snUser: order.snUser, homeBox, lsDepository: p.config.lsDepository, receivers: p.receivers, order: { lsId, lsReceiver, lsAmount } });
  if (chk.problems.length) fail(`The Layerswap rescue doesn't check out: ${chk.problems.map((x) => LS_PROBLEM_WORDS[x] ?? x).join("; ")}.`);
  // RhStockRoute deposits once, before lsExpiry; Layerswap's swap expires LS_EXPIRY_S after it was made
  const ms = Date.parse(p.swap.created_date ?? "");
  if (!Number.isFinite(ms)) return fail("Layerswap's swap has no creation time to check the rescue's expiry against.");
  if (lsExpiry !== BigInt(Math.floor(ms / 1000)) + BigInt(LS_EXPIRY_S)) fail("The rescue's expiry isn't the swap's creation time plus 5 hours.");
  if (lsAmount <= 0n) fail("The rescue deposits nothing.");
  if (lsAmount > p.boxUsdg) fail("The rescue would deposit more USDG than your buy box holds.");
  const sendBy = ls.sendBy;
  if (sendBy === null || !Number.isSafeInteger(sendBy) || BigInt(sendBy) >= lsExpiry) return fail("The rescue answer has no usable send-by time.");
  if (Math.floor(nowMs / 1000) > sendBy) fail("The time to send this rescue has passed: check again for a new one.");
  const body = rescueBody({ kind: KIND_BUY, order, action: ACTION_LAYERSWAP, lsId, lsReceiver, lsAmount, lsExpiry, seq });
  return { calls: rescueCallsMatch(p.config, hook, body, p.answer.calls), swapId: ls.swapId, lsAmount, lsExpiry, sendBy, unchecked: chk.unchecked };
}

/** checkLsRescue with its reads: the swap and its deposit action from Layerswap (keyless), the Depository's receiver
 *  whitelist (LS_DEPOSITORY_RH) and the buy box's USDG from Robinhood Chain through this site's eth_call door. */
export async function verifyLsRescue(p: { config: RouteBConfig; side: "buy" | "sell"; order: ConfirmAnswer["order"]; wallet?: string | null; answer: RescueAnswer; rescueSeq: bigint; nowMs?: number }): Promise<LsRescueChecked> {
  if (p.side !== "buy") return fail("A Layerswap rescue covers only a buy box's USDG. Use the pay rescue.");
  const ls = p.answer.layerswap ?? fail("The rescue answer has no Layerswap swap.");
  let box: `0x${string}`;
  try { box = buyBoxOf(p.config, buyFromWire(p.order as Wire<BuyOrder>)); } catch { return fail("The saved order is unreadable."); }
  const [{ swap, action }, receivers, boxUsdg] = await Promise.all([
    lsSwap(ls.swapId),
    rhRead(LS_DEPOSITORY_RH, encodeFunctionData({ abi: depositoryAbi, functionName: "getWhitelistedAddresses" }),
      (d) => decodeFunctionResult({ abi: depositoryAbi, functionName: "getWhitelistedAddresses", data: d }) as readonly string[], "Layerswap's Depository whitelist"),
    rhRead(USDG, encodeFunctionData({ abi: erc20ReadAbi, functionName: "balanceOf", args: [box] }),
      (d) => decodeFunctionResult({ abi: erc20ReadAbi, functionName: "balanceOf", data: d }) as bigint, "your buy box's USDG"),
  ]);
  return checkLsRescue({ ...p, swap, action, receivers, boxUsdg });
}

/** Robinhood Chain reads go through this site's own narrow read door (app/api/revoke/rpc, lib/revoke/rpcProxy.ts:
 *  eth_call only, same-origin), because the chain's public RPC answers browsers with a broken CORS header. */
const RH_READ_DOOR = "/api/revoke/rpc?chain=robinhood";
/** One eth_call on Robinhood Chain through the read door, decoded; any failure is a plain refusal naming `what`. */
/** RhStockRoute.feeBps() as THIS browser reads it (never the server's word, never the bundled number): the order may
 *  sign at most this rate, and the floors are checked net of it. Unreadable or out of range = nothing is signed. */
async function routeFeeBps(c: RouteBConfig): Promise<number> {
  const v = await rhRead(c.route, encodeFunctionData({ abi: routeAbi, functionName: "feeBps" }),
    (d) => Number(decodeFunctionResult({ abi: routeAbi, functionName: "feeBps", data: d })), "the route's fee");
  if (!Number.isInteger(v) || v < 0 || v > MAX_FEE_BPS) return fail("The route's fee on the stock chain is out of range. Nothing was signed.");
  return v;
}
async function rhRead<T>(to: string, data: `0x${string}`, decode: (d: `0x${string}`) => T, what: string): Promise<T> {
  const j = (await getJson(withBase(RH_READ_DOOR), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
  })) as { result?: unknown } | null;
  try {
    return decode(j?.result as `0x${string}`);
  } catch {
    return fail(`Couldn't read ${what} on the stock chain. Try again in a moment.`);
  }
}

/** The box's last rescue number, RhStockRoute.rescueSeq(box), with the box derived HERE from the saved order. */
export async function readRescueSeq(config: RouteBConfig, side: "buy" | "sell", wire: ConfirmAnswer["order"]): Promise<bigint> {
  let box: `0x${string}`;
  try { box = side === "buy" ? buyBoxOf(config, buyFromWire(wire as Wire<BuyOrder>)) : sellBoxOf(config, sellFromWire(wire as Wire<SellOrder>)); } catch { return fail("The saved order is unreadable."); }
  const data = encodeFunctionData({ abi: routeAbi, functionName: "rescueSeq", args: [box] });
  const j = (await getJson(withBase(RH_READ_DOOR), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: config.route, data }, "latest"] }),
  })) as { result?: unknown } | null;
  try {
    return decodeFunctionResult({ abi: routeAbi, functionName: "rescueSeq", data: j?.result as `0x${string}` }) as bigint;
  } catch {
    return fail("Couldn't read your box's last rescue number on the stock chain. Try again in a moment.");
  }
}

// ───────────────────────────── the signed orders, kept in this browser ─────────────────────────────

const KEY = "starkpad:s-stocks:orders:v1";
export interface SavedOrder { hash: string; side: "buy" | "sell"; ticker: string; snUser: string; order: ConfirmAnswer["order"]; box: string; homeBox: string; lsSwapId: string; snTx?: string; at: number }

export function savedOrders(): SavedOrder[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? (v as SavedOrder[]) : [];
  } catch {
    return [];
  }
}
export function saveOrder(o: SavedOrder): void {
  try {
    const rest = savedOrders().filter((x) => x.hash.toLowerCase() !== o.hash.toLowerCase());
    localStorage.setItem(KEY, JSON.stringify([o, ...rest].slice(0, 50)));
  } catch {
    /* private window or full storage: the download below still works */
  }
}
/** Offer the signed order as a file (everything a rescue needs, no secrets). */
export function downloadOrder(o: SavedOrder): void {
  const blob = new Blob([JSON.stringify(o, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: `starkpad-${o.side}-${o.ticker}-${o.hash.slice(2, 10)}.json` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}
