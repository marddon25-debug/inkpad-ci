import "server-only";
// The AI trade chat's server half: one Claude call loop with read-only tools (token lookup, the
// wallet's balance, its open limit orders) and one structured tool, `propose_ticket`, whose input is
// checked by lib/ai/tradeIntent.ts and mapped onto an existing ticket before the browser sees it.
// Nothing here can sign or send: the browser fills a ticket and the user signs it in their wallet.
import Anthropic from "@anthropic-ai/sdk";
import { erc20Abi, formatUnits, getAddress, isAddress } from "viem";
import { searchTokens } from "@/lib/server/tokenSearch";
import { clientsFor } from "@/lib/server/client";
import { listEvmLimits } from "@/lib/server/live/kyber";
import { CHAINS } from "@/lib/chains";
import { loQuoteAssets } from "@/lib/live/kyberCheck";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { INTENT_SCHEMA, aiChainAllowed, intentToTicket, parseIntent, type MarketFacts, type TradeIntent } from "@/lib/ai/tradeIntent";

export const AI_MODEL = "claude-sonnet-5-5";
/** The server env var holding the Anthropic API key (never NEXT_PUBLIC_). */
export const AI_KEY_ENV = "UNIPAD_AI_API_KEY";
const MAX_ROUNDS = 5;

// Whether the server key actually works, so the browser shows no chat button while it would only
// fail. Checked with the free models list; a good key is cached 1 h, a bad one 5 min. A model call
// that comes back 401/403 marks it bad at once (markKeyBad).
let keyState: { key: string; ok: boolean; at: number } | null = null;
export function markKeyBad(apiKey: string) { keyState = { key: apiKey, ok: false, at: Date.now() }; }
export async function keyReady(apiKey: string | undefined): Promise<boolean> {
  if (!apiKey) return false;
  const now = Date.now();
  if (keyState && keyState.key === apiKey && now - keyState.at < (keyState.ok ? 3_600_000 : 300_000)) return keyState.ok;
  let ok = false;
  try {
    const r = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    ok = r.ok;
    // A network blip or Anthropic outage is not a bad key: keep the last answer and retry soon.
    if (!r.ok && r.status !== 401 && r.status !== 403) return keyState?.key === apiKey ? keyState.ok : true;
  } catch {
    return keyState?.key === apiKey ? keyState.ok : true;
  }
  keyState = { key: apiKey, ok, at: now };
  return ok;
}

export interface ChatTurn { role: "user" | "assistant"; text: string }
export interface PageContext { chain?: string; token?: string; symbol?: string }
export interface Candidate { chain: string; address: string; symbol: string; name: string; priceUsd: number | null; mcapUsd: number | null; liquidityUsd: number | null; ours: boolean; href: string }
export interface ChatPlan { intent: TradeIntent; market: MarketFacts; href: string | null }
export interface ChatAnswer { reply: string; plan: ChatPlan | null; candidates: Candidate[] }

const SYSTEM = `You are the UniPad trade assistant. UniPad is a multichain token launchpad. You turn a user's plain-words trade into one of UniPad's existing trade tickets. The user reviews the filled ticket and signs it in their own wallet. You never hold keys, never send or sign anything, and never claim a trade happened.

How to work:
- Only Arc tokens can be traded here for now. If the user asks for a token on another chain, say the chat covers Arc only for now.
- Every trade needs one exact contract. Resolve the token with lookup_token (a ticker, a name or an address). If the user is on a token page, "this", "it" or no token at all means that page's token, and you may use its chain and address directly.
- If a ticker matches more than one contract, or the best match is unclear, do not guess: list the matches (symbol, chain, short address, liquidity) and ask which one. Only propose a contract that came from lookup_token or from the page.
- Then call propose_ticket once with the structured trade. Use null for anything not given.
  - "buy $50 of X": side buy, order market, size {unit:"usd", value:50}.
  - "sell half", "sell 25%": size {unit:"percent"}. "sell 1M X": size {unit:"token"}. "spend 0.1 ETH": size {unit:"quote"}.
  - "at 2x": trigger {kind:"multiple", value:2}. "at -30%": {kind:"pct", value:-30}. "at $0.002": {kind:"usd"}. "if mcap hits 1M": {kind:"mcap", value:1000000}.
  - "sell half at 2x" is order limit, side sell. "limit buy if mcap hits 1M" is order limit, side buy.
  - "stop at -30%" / "stop loss 20% down" is order stop, side sell. "take profit at 3x" is order take_profit. Both together is order bracket with takeProfit and stopLoss. "trail 10%" is order trailing with trailPct.
  - A market or limit order needs a size: ask "How much?" if it is missing. Exit orders without a size use the whole balance.
- If propose_ticket returns an error, fix the input or ask the user the one question that unblocks it.
- After a successful propose_ticket, reply in one short sentence saying what the ticket does, and that they review and sign it.

Rules:
- State facts only: prices, market caps, liquidity, balances, open orders, what an order will do. Never give investment advice: no opinions on whether to buy or sell, no predictions, no "good entry", no price targets of your own. If asked, say you don't give advice and offer the facts.
- Never invent numbers. A value no tool returned is unknown: write "-".
- Plain short sentences. No em dashes or en dashes; use commas or a hyphen.
- The brand is UniPad.`;

const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "lookup_token",
    description: "Find Arc tokens by ticker, name or contract address. Returns up to 6 matches with chain key, contract address, price, market cap and liquidity (null = unknown).",
    input_schema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "A ticker (without $), name or contract address." } } },
    strict: true,
  },
  {
    name: "get_balance",
    description: "The connected wallet's balance of one token (EVM chains). Fails when no wallet is connected.",
    input_schema: { type: "object", additionalProperties: false, required: ["chain", "token"], properties: { chain: { type: "string" }, token: { type: "string" } } },
    strict: true,
  },
  {
    name: "get_open_orders",
    description: "The connected wallet's open on-chain limit orders (Kyber book), optionally for one token.",
    input_schema: { type: "object", additionalProperties: false, required: ["token"], properties: { token: { anyOf: [{ type: "string" }, { type: "null" }] } } },
    strict: true,
  },
  {
    name: "propose_ticket",
    description: "Fill one of UniPad's trade tickets for the user to review and sign. Call once the contract is resolved and the trade is clear.",
    input_schema: INTENT_SCHEMA as unknown as Anthropic.Beta.BetaTool.InputSchema,
    strict: true,
  },
];

/** No em / en dashes in anything the chat prints (house rule). */
export const cleanText = (s: string) => s.replace(/\s*[\u2014\u2013]\s*/g, " - ").trim();
const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/** Kyber's on-chain limit book routes this token (it does not route the Arc v4 launcher pools). */
function kyberRoutes(chain: string, ours: boolean): boolean {
  const cfg = CHAINS.find((c) => c.key === chain);
  if (!cfg || !cfg.mainnet || !loQuoteAssets(cfg).length) return false;
  return !(ours && cfg.chainId === 5042);
}

export async function runTradeChat(input: { history: ChatTurn[]; message: string; wallet: string | null; page: PageContext | null }, apiKey: string): Promise<ChatAnswer> {
  // baseURL pinned: a stray ANTHROPIC_BASE_URL in the host env must not reroute the key.
  const client = new Anthropic({ apiKey, baseURL: "https://api.anthropic.com", timeout: 45_000, maxRetries: 1 });
  const seen = new Map<string, Candidate>(); // contracts lookup_token returned this request (chain|address)
  const key = (chain: string, address: string) => `${chain}|${address.toLowerCase()}`;
  let lastHits: Candidate[] = [];
  let plan: ChatPlan | null = null;

  const page = input.page?.token && aiChainAllowed(input.page.chain) ? input.page : null;
  async function facts(chain: string, address: string): Promise<Candidate | null> {
    const hit = seen.get(key(chain, address));
    if (hit) return hit;
    const r = await searchTokens(address).catch(() => null);
    const h = r?.hits.find((x) => x.chain === chain && x.address.toLowerCase() === address.toLowerCase());
    return h ? { chain: h.chain, address: h.address, symbol: h.symbol, name: h.name, priceUsd: h.priceUsd, mcapUsd: h.mcapUsd, liquidityUsd: h.liquidityUsd, ours: h.ours, href: h.href } : null;
  }

  async function runTool(name: string, args: any): Promise<{ content: string; isError?: boolean }> {
    if (name === "lookup_token") {
      const q = String(args?.query || "").trim().replace(/^\$/, "").slice(0, 120);
      if (q.length < 2) return { content: "Query too short.", isError: true };
      const r = await searchTokens(q);
      lastHits = r.hits.filter((h) => aiChainAllowed(h.chain)).slice(0, 6).map((h) => ({ chain: h.chain, address: h.address, symbol: h.symbol, name: h.name, priceUsd: num(h.priceUsd), mcapUsd: num(h.mcapUsd), liquidityUsd: num(h.liquidityUsd), ours: h.ours, href: h.href }));
      for (const h of lastHits) seen.set(key(h.chain, h.address), h);
      return { content: JSON.stringify({ matches: lastHits.map(({ href: _h, ...h }) => ({ ...h, flags: r.hits.find((x) => x.address === h.address)?.flags ?? [] })) }) };
    }
    if (name === "get_balance") {
      if (!input.wallet) return { content: "No wallet is connected.", isError: true };
      const chain = String(args?.chain || ""), token = String(args?.token || "");
      if (!isAddress(token)) return { content: "Balances are read on EVM chains only.", isError: true };
      const cfg = CHAINS.find((c) => c.key === chain);
      if (!cfg || cfg.kind === "move") return { content: "Balances are read on EVM chains only.", isError: true };
      const pc = clientsFor(chain).publicClient;
      const t = getAddress(token);
      const [bal, dec, sym] = await Promise.all([
        pc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [getAddress(input.wallet)] }),
        pc.readContract({ address: t, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
        pc.readContract({ address: t, abi: erc20Abi, functionName: "symbol" }).catch(() => ""),
      ]);
      return { content: JSON.stringify({ chain, token: t, symbol: sym, balance: formatUnits(bal as bigint, Number(dec)) }) };
    }
    if (name === "get_open_orders") {
      if (!LIVE_ORDERS_ENABLED) return { content: "Limit orders are not switched on.", isError: true };
      if (!input.wallet || !isAddress(input.wallet)) return { content: "No EVM wallet is connected.", isError: true };
      const r = await listEvmLimits(input.wallet, "active");
      const t = typeof args?.token === "string" ? args.token.toLowerCase() : "";
      const orders = r.orders.filter((o) => !t || o.token.toLowerCase() === t).slice(0, 20)
        .map((o) => ({ chain: o.chain, side: o.side, symbol: o.symbol, token: o.token, amount: o.tokenAmount, limitPriceUsd: o.limitPriceUsd, filledPct: o.filledPct, status: o.status }));
      return { content: JSON.stringify({ orders, note: "Watched stop / TP-SL orders are private to the wallet and show on the token page." }) };
    }
    if (name === "propose_ticket") {
      const p = parseIntent(args);
      if (!p.ok) return { content: p.error, isError: true };
      const { chain, address } = p.intent.token;
      const onPage = !!page && page.chain === chain && page.token!.toLowerCase() === address.toLowerCase();
      if (!onPage && !seen.has(key(chain, address))) return { content: "That contract was not returned by lookup_token. Look the token up first.", isError: true };
      const f = await facts(chain, address);
      const market: MarketFacts = { priceUsd: f?.priceUsd ?? null, mcapUsd: f?.mcapUsd ?? null, quoteSymbol: CHAINS.find((c) => c.key === chain)?.chainId === 5042 ? "USDC" : null, ordersEnabled: LIVE_ORDERS_ENABLED, kyberLimits: kyberRoutes(chain, f?.ours ?? false) };
      const t = intentToTicket(p.intent, market);
      if (!t.ok) return { content: t.error, isError: true };
      plan = { intent: p.intent, market, href: f?.href ?? null };
      return { content: JSON.stringify({ filled: t.title, lines: t.lines, notes: t.notes }) };
    }
    return { content: `Unknown tool ${name}.`, isError: true };
  }

  // One fresh conversation per request: the earlier turns ride along as a plain transcript in the
  // first user message (no replayed assistant turns, so no thinking blocks to keep intact).
  const transcript = input.history.slice(-10).map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text}`).join("\n");
  const ctx = [
    page ? `The user is on the page of ${page.symbol ? "$" + page.symbol : "a token"}: chain ${page.chain}, contract ${page.token}.` : "The user is not on a token page.",
    input.wallet ? `Connected wallet: ${input.wallet}.` : "No wallet connected.",
    transcript ? `Earlier in this chat:\n${transcript}` : "",
    `User: ${input.message}`,
  ].filter(Boolean).join("\n\n");
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: ctx }];

  let reply = "";
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await client.beta.messages.create({
      model: AI_MODEL,
      max_tokens: 4000,
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: TOOLS,
      tool_choice: { type: "auto" },
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages,
    });
    const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
    if (res.stop_reason === "refusal") return { reply: "I can't help with that one. I can fill a buy, sell, limit, stop or take-profit ticket.", plan: null, candidates: [] };
    if (res.stop_reason !== "tool_use") { reply = text; break; }
    messages.push({ role: "assistant", content: res.content });
    const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const results = await Promise.all(uses.map(async (u) => {
      const r = await runTool(u.name, u.input).catch((e: any) => ({ content: `Failed: ${String(e?.shortMessage || e?.message || e).slice(0, 160)}`, isError: true }));
      return { type: "tool_result" as const, tool_use_id: u.id, content: r.content, ...(r.isError ? { is_error: true } : {}) };
    }));
    messages.push({ role: "user", content: results });
    reply = text;
  }
  if (!reply) reply = plan ? "Ticket filled. Review it and sign in your wallet." : "Sorry, I couldn't work that out. Try e.g. \"buy $50 of TOKEN\".";
  // Several contracts and no ticket: offer them as buttons (the reply asks which one).
  const candidates = !plan && lastHits.length > 1 ? lastHits : [];
  return { reply: cleanText(reply), plan, candidates };
}

