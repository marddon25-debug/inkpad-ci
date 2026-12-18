// The AI trade chat's framework-free core: the structured intent the model hands back through its
// `propose_ticket` tool, the check that rejects anything malformed, and the mapping of an intent
// onto the site's EXISTING trade tickets (Market swap, Kyber Limit, Advanced conditionals) as a
// prefill. The chat never trades: it fills a ticket the user reviews and signs in their own wallet.
// Pure logic, no I/O, no server-only: unit-tested in scripts/ai-trade-intent.test.mjs.

/** Master switch. OFF by default: with it off the chat button never renders and /api/ai/chat 404s. */
export const AI_CHAT_ENABLED = process.env.NEXT_PUBLIC_AI_CHAT === "1";
/** The chains the chat trades on. Arc only for now (owner, 2026-10-31); add a chain key to open one. */
export const AI_CHAT_CHAINS: readonly string[] = ["arc-mainnet"];
export const aiChainAllowed = (chain: string | null | undefined) => !!chain && AI_CHAT_CHAINS.includes(chain);

export type IntentSide = "buy" | "sell";
export type IntentOrder = "market" | "limit" | "stop" | "take_profit" | "bracket" | "trailing";
export type SizeUnit = "usd" | "quote" | "token" | "percent";
/** A price line: an absolute USD price, a multiple of the current price (2 = 2x), a % move from
 *  it (-30 = 30% below), or a USD market cap. */
export type TargetKind = "usd" | "multiple" | "pct" | "mcap";
export interface PriceTarget { kind: TargetKind; value: number }
export interface IntentToken { chain: string; address: string; symbol: string }
export interface TradeIntent {
  side: IntentSide;
  order: IntentOrder;
  token: IntentToken;
  size: { unit: SizeUnit; value: number } | null;
  /** limit / stop / take_profit */
  trigger: PriceTarget | null;
  /** bracket */
  takeProfit: PriceTarget | null;
  stopLoss: PriceTarget | null;
  /** trailing: % below the peak */
  trailPct: number | null;
}

const SIDES: IntentSide[] = ["buy", "sell"];
export const INTENT_ORDERS: IntentOrder[] = ["market", "limit", "stop", "take_profit", "bracket", "trailing"];
const UNITS: SizeUnit[] = ["usd", "quote", "token", "percent"];
const TARGETS: TargetKind[] = ["usd", "multiple", "pct", "mcap"];
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
/** EVM, Starknet felts, Solana base58, Move coin types / object ids, TON: anything else is not a contract. */
const ANY_ADDR = /^(0x[0-9a-fA-F]{1,64}(::\w+::\w+)?|[1-9A-HJ-NP-Za-km-z]{32,44}|[EU]Q[\w-]{46})$/;

/** JSON schema of the `propose_ticket` tool input (strict: every key required, nulls for "not given"). */
const target = { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["kind", "value"], properties: { kind: { type: "string", enum: TARGETS }, value: { type: "number" } } }] };
export const INTENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["side", "order", "token", "size", "trigger", "takeProfit", "stopLoss", "trailPct"],
  properties: {
    side: { type: "string", enum: SIDES },
    order: { type: "string", enum: INTENT_ORDERS },
    token: { type: "object", additionalProperties: false, required: ["chain", "address", "symbol"], properties: { chain: { type: "string" }, address: { type: "string" }, symbol: { type: "string" } } },
    size: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["unit", "value"], properties: { unit: { type: "string", enum: UNITS }, value: { type: "number" } } }] },
    trigger: target,
    takeProfit: target,
    stopLoss: target,
    trailPct: { anyOf: [{ type: "null" }, { type: "number" }] },
  },
} as const;

const pos = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

function parseTarget(v: unknown, label: string): PriceTarget | null | string {
  if (v == null) return null;
  const t = v as Partial<PriceTarget>;
  if (!TARGETS.includes(t.kind as TargetKind) || typeof t.value !== "number" || !Number.isFinite(t.value)) return `${label} is not a price.`;
  if (t.kind === "pct" ? t.value <= -100 || t.value === 0 || Math.abs(t.value) > 10_000 : !(t.value > 0)) return `${label} is out of range.`;
  return { kind: t.kind as TargetKind, value: t.value };
}

/** Check a `propose_ticket` input. Returns the intent, or why it was refused (sent back to the model). */
export function parseIntent(raw: unknown): { ok: true; intent: TradeIntent } | { ok: false; error: string } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const no = (error: string) => ({ ok: false as const, error });
  if (!SIDES.includes(r.side)) return no("side must be buy or sell.");
  if (!INTENT_ORDERS.includes(r.order)) return no("Unknown order type.");
  const tk = r.token || {};
  const chain = String(tk.chain || "").trim(), address = String(tk.address || "").trim(), symbol = String(tk.symbol || "").trim().replace(/^\$/, "");
  if (!chain || !/^[a-z0-9-]{2,40}$/.test(chain)) return no("token.chain must be a chain key from lookup_token.");
  if (!aiChainAllowed(chain)) return no("The trade chat covers Arc tokens only for now.");
  if (!ANY_ADDR.test(address)) return no("token.address must be the contract address from lookup_token, never a ticker.");
  if (!symbol || symbol.length > 24) return no("token.symbol is missing.");

  let size: TradeIntent["size"] = null;
  if (r.size != null) {
    if (!UNITS.includes(r.size.unit) || !pos(r.size.value)) return no("size must be a positive amount.");
    if (r.size.unit === "percent" && r.size.value > 100) return no("A percent size is at most 100.");
    size = { unit: r.size.unit, value: r.size.value };
  }
  const trigger = parseTarget(r.trigger, "trigger");
  const takeProfit = parseTarget(r.takeProfit, "takeProfit");
  const stopLoss = parseTarget(r.stopLoss, "stopLoss");
  for (const t of [trigger, takeProfit, stopLoss]) if (typeof t === "string") return no(t);
  const trailPct = r.trailPct == null ? null : Number(r.trailPct);
  if (trailPct != null && !(trailPct > 0 && trailPct < 100)) return no("trailPct must be between 0 and 100.");

  const order = r.order as IntentOrder;
  const side = r.side as IntentSide;
  if ((order === "limit" || order === "stop" || order === "take_profit") && !trigger) return no(`A ${order.replace("_", " ")} order needs a trigger price.`);
  if (order === "bracket" && (!takeProfit || !stopLoss)) return no("A bracket needs both takeProfit and stopLoss.");
  if (order === "trailing" && trailPct == null) return no("A trailing stop needs trailPct.");
  if ((order === "bracket" || order === "trailing" || order === "take_profit") && side !== "sell") return no(`A ${order.replace("_", " ")} order is a sell.`);
  if ((order === "market" || order === "limit") && !size) return no("Ask the user how much before proposing a market or limit order.");
  return {
    ok: true,
    intent: { side, order, token: { chain, address, symbol }, size, trigger: trigger as PriceTarget | null, takeProfit: takeProfit as PriceTarget | null, stopLoss: stopLoss as PriceTarget | null, trailPct },
  };
}

// ---------------------------------------------------------------------------------------------
// Intent → ticket prefill

export type TicketMode = "market" | "limit" | "advanced";
export type AdvancedKind = "stop" | "limit" | "bracket" | "trailing";
/** What a trade panel applies when the chat hands it a ticket. Amounts are in that ticket's own
 *  input unit (the quote asset on a buy, the token on a sell). */
export interface TicketPrefill {
  id: string;
  chain: string;
  token: string;
  symbol: string;
  mode: TicketMode;
  side: IntentSide;
  amount?: string;
  /** A USD amount the host converts with its own quote price (non-USD quote, e.g. a WETH pair). */
  amountUsd?: number;
  /** A share of the wallet's spendable balance (0 < f <= 1), applied once the balance loads. */
  fraction?: number;
  /** mode "limit": the Kyber limit price, USD per token */
  limitPriceUsd?: number;
  /** mode "advanced" */
  kind?: AdvancedKind;
  basis?: "price" | "mcap";
  trigger?: number;
  tp?: number;
  sl?: number;
  trail?: number;
}
export interface MarketFacts {
  priceUsd: number | null;
  mcapUsd: number | null;
  /** the market ticket's quote asset (USDC on Arc launches; the pair's quote elsewhere) */
  quoteSymbol?: string | null;
  /** advanced + limit tickets exist (NEXT_PUBLIC_LIVE_ORDERS) */
  ordersEnabled: boolean;
  /** the Kyber on-chain limit book routes this token (not the Arc v4 launcher pools) */
  kyberLimits: boolean;
}
export type TicketPlan = { ok: true; prefill: TicketPrefill; title: string; lines: [string, string][]; notes: string[] } | { ok: false; error: string };

const STABLE = new Set(["USDC", "USDT", "USDC.E", "DAI", "USD", "PYUSD", "USDS", "USDE"]);
export const isUsdQuote = (s?: string | null) => !!s && STABLE.has(s.toUpperCase());
/** A plain decimal for an input field (never scientific notation), up to 8 significant digits. */
export const toField = (n: number) => (Number.isFinite(n) && n > 0 ? n.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 8 }) : "");
const usd = (n: number) => (!Number.isFinite(n) || n <= 0 ? "-" : n < 1 ? "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 4 }) : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
const cap = (n: number) => (Number.isFinite(n) && n > 0 ? "$" + n.toLocaleString("en-US", { notation: "compact", maximumSignificantDigits: 4 }) : "-");
const pctOf = (v: number, ref: number | null) => (ref && ref > 0 && v > 0 ? ` (${v >= ref ? "+" : ""}${((v / ref - 1) * 100).toFixed(0)}%)` : "");

/** A target as a value on one basis: a USD price ("price") or a USD market cap ("mcap"). */
function resolveTarget(t: PriceTarget, m: MarketFacts): { basis: "price" | "mcap"; value: number } | string {
  if (t.kind === "usd") return { basis: "price", value: t.value };
  if (t.kind === "mcap") return { basis: "mcap", value: t.value };
  if (!(m.priceUsd && m.priceUsd > 0)) return "The current price is unknown, so a relative target can't be set. Give a $ price instead.";
  return { basis: "price", value: t.kind === "multiple" ? m.priceUsd * t.value : m.priceUsd * (1 + t.value / 100) };
}
/** Put two targets on one basis (a bracket's TP and SL share the ticket's $ / MC switch). */
function sameBasis(a: { basis: "price" | "mcap"; value: number }, b: { basis: "price" | "mcap"; value: number }, m: MarketFacts): [number, number, "price" | "mcap"] | string {
  if (a.basis === b.basis) return [a.value, b.value, a.basis];
  if (!(m.priceUsd && m.mcapUsd)) return "Give both levels as prices or both as market caps.";
  const toPrice = (x: { basis: string; value: number }) => (x.basis === "price" ? x.value : (x.value * m.priceUsd!) / m.mcapUsd!);
  return [toPrice(a), toPrice(b), "price"];
}

/** Map a checked intent onto one of the existing tickets. `id` makes each fill a distinct event. */
export function intentToTicket(intent: TradeIntent, m: MarketFacts, id = String(Date.now())): TicketPlan {
  const { side, order, token } = intent;
  const sym = token.symbol;
  const notes: string[] = [];
  const lines: [string, string][] = [];
  const base = { id, chain: token.chain, token: token.address, symbol: sym, side };
  const needsOrders = order !== "market";
  if (needsOrders && !m.ordersEnabled) return { ok: false, error: "Limit, stop and take-profit orders aren't switched on here yet. A market trade works." };

  // Which ticket. A $-price limit goes to the Kyber on-chain book where it routes the token; an
  // MC-based limit (and any limit Kyber can't route) is the watched Advanced limit.
  let mode: TicketMode = "market";
  let kind: AdvancedKind | undefined;
  let trig: { basis: "price" | "mcap"; value: number } | null = null;
  if (order === "limit" || order === "stop" || order === "take_profit") {
    const t = resolveTarget(intent.trigger!, m);
    if (typeof t === "string") return { ok: false, error: t };
    trig = t;
    if (order === "limit" && t.basis === "price" && m.kyberLimits) mode = "limit";
    else { mode = "advanced"; kind = order === "stop" ? "stop" : "limit"; }
  } else if (order === "bracket") { mode = "advanced"; kind = "bracket"; }
  else if (order === "trailing") { mode = "advanced"; kind = "trailing"; }

  // Size, in the chosen ticket's input unit: the quote on a buy, the token on a sell. The limit and
  // advanced tickets quote in USDC; the market ticket in the panel's own quote asset.
  const quote = mode === "market" ? m.quoteSymbol || null : "USDC";
  const sz = intent.size;
  const size: Pick<TicketPrefill, "amount" | "amountUsd" | "fraction"> = {};
  let sizeText = "-";
  if (!sz) {
    if (side === "sell") { size.fraction = 1; sizeText = `All your ${sym}`; notes.push(`Size not given: set to your whole ${sym} balance. Change it on the ticket if you meant less.`); }
    else return { ok: false, error: "How much should it spend?" };
  } else if (sz.unit === "percent") {
    size.fraction = sz.value / 100;
    sizeText = `${toField(sz.value)}% of your ${side === "buy" ? quote || "balance" : sym}`;
  } else if (side === "buy") {
    const usdAmt = sz.unit === "usd" ? sz.value : sz.unit === "token" ? (m.priceUsd ? sz.value * m.priceUsd : null) : null;
    if (sz.unit === "quote") { size.amount = toField(sz.value); sizeText = `${toField(sz.value)} ${quote || "quote"}`; }
    else if (usdAmt == null) return { ok: false, error: `The ${sym} price is unknown, so a token amount can't be converted. Say how much to spend instead.` };
    else if (isUsdQuote(quote)) { size.amount = toField(usdAmt); sizeText = `${toField(usdAmt)} ${quote}`; }
    else { size.amountUsd = usdAmt; sizeText = quote ? `${usd(usdAmt)} worth of ${quote}` : `${usd(usdAmt)}, paid in the pair's quote`; }
    if (sz.unit === "token") notes.push(`About ${toField(sz.value)} ${sym} at today's price. The ticket shows the exact amount you get.`);
  } else {
    if (sz.unit === "token") { size.amount = toField(sz.value); sizeText = `${toField(sz.value)} ${sym}`; }
    else if (sz.unit === "usd" && m.priceUsd) { size.amount = toField(sz.value / m.priceUsd); sizeText = `${size.amount} ${sym} (about ${usd(sz.value)})`; }
    else return { ok: false, error: `Say the sell size in ${sym} or as a share of your balance.` };
  }
  lines.push([side === "buy" ? "Spend" : "Sell", sizeText]);

  const fmt = (basis: "price" | "mcap", v: number) => (basis === "mcap" ? `${cap(v)} MC${pctOf(v, m.mcapUsd)}` : `${usd(v)}${pctOf(v, m.priceUsd)}`);
  let prefill: TicketPrefill;
  let title: string;
  if (mode === "market") {
    prefill = { ...base, mode, ...size };
    title = `Market ${side} $${sym}`;
  } else if (mode === "limit") {
    prefill = { ...base, mode, ...size, limitPriceUsd: trig!.value };
    title = `Limit ${side} $${sym}`;
    lines.push([side === "buy" ? "Buy at or below" : "Sell at or above", fmt("price", trig!.value)]);
  } else if (kind === "bracket") {
    const tp = resolveTarget(intent.takeProfit!, m), sl = resolveTarget(intent.stopLoss!, m);
    if (typeof tp === "string") return { ok: false, error: tp };
    if (typeof sl === "string") return { ok: false, error: sl };
    const both = sameBasis(tp, sl, m);
    if (typeof both === "string") return { ok: false, error: both };
    const [tpV, slV, basis] = both;
    if (tpV <= slV) return { ok: false, error: "The take-profit has to sit above the stop-loss." };
    prefill = { ...base, mode, kind, basis, tp: tpV, sl: slV, ...size };
    title = `TP/SL on $${sym}`;
    lines.push(["Take profit at", fmt(basis, tpV)], ["Stop loss at", fmt(basis, slV)]);
  } else if (kind === "trailing") {
    prefill = { ...base, mode, kind, trail: intent.trailPct!, ...size };
    title = `Trailing stop on $${sym}`;
    lines.push(["Below the peak", `${toField(intent.trailPct!)}%`]);
  } else {
    prefill = { ...base, mode, kind, basis: trig!.basis, trigger: trig!.value, ...size };
    const label = kind === "stop" ? (side === "sell" ? "Sell if at or below" : "Buy if at or above") : side === "buy" ? "Buy if at or below" : "Sell if at or above";
    title = `${order === "stop" ? "Stop" : order === "take_profit" ? "Take profit" : "Limit"} ${side} $${sym}`;
    lines.push([label, fmt(trig!.basis, trig!.value)]);
    // A trigger on the wrong side of the market fires on the first tick: say so before it's armed.
    const ref = trig!.basis === "mcap" ? m.mcapUsd : m.priceUsd;
    if (ref && ref > 0) {
      const below = trig!.value < ref;
      const firesNow = kind === "stop" ? (side === "sell" ? !below : below) : side === "buy" ? !below : below;
      if (firesNow) notes.push("That level is already past the current market, so it would fire right away.");
    }
  }
  if (mode !== "market") notes.push("Watched for you; when it hits, you sign the trade in your wallet.");
  return { ok: true, prefill, title, lines, notes };
}

/** The amount a host ticket should show for a prefill, in its input unit, once it knows its
 *  balance (raw units + decimals) and prices. null = nothing to set yet (waiting on the balance). */
export function prefillAmount(p: Pick<TicketPrefill, "amount" | "amountUsd" | "fraction" | "side">, ctx: { balance?: bigint | null; decimals?: number; quoteUsd?: number | null; priceUsd?: number | null }): string | null {
  if (p.amount) return p.amount;
  if (p.fraction != null) {
    if (ctx.balance == null || ctx.decimals == null) return null;
    const bps = BigInt(Math.round(Math.min(1, Math.max(0, p.fraction)) * 10_000));
    const v = (ctx.balance * bps) / 10_000n;
    if (v <= 0n) return "";
    const s = v.toString().padStart(ctx.decimals + 1, "0");
    const whole = s.slice(0, s.length - ctx.decimals), frac = s.slice(s.length - ctx.decimals).replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole;
  }
  if (p.amountUsd != null) {
    const px = p.side === "buy" ? ctx.quoteUsd : ctx.priceUsd;
    return px && px > 0 ? toField(p.amountUsd / px) : "";
  }
  return "";
}

// ---------------------------------------------------------------------------------------------
// Handing a ticket to the page's trade panel

export const AI_TICKET_EVENT = "unipad:ai-ticket";
export const AI_TICKET_STORE = "unipad:ai-ticket";
/** A pending ticket survives one navigation (chat on another page → the token page) for this long. */
export const AI_TICKET_TTL_MS = 5 * 60_000;
