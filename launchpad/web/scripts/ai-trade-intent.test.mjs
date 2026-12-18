// The AI trade chat ("trade by typing"): lib/ai/tradeIntent.ts + its mount points. Offline.
// Pinned here:
//   1. parseIntent accepts the model's propose_ticket shapes and refuses malformed or unsafe ones
//      (a ticker for an address, a market order with no size, a bracket missing a leg, ...);
//   2. intentToTicket maps each typed example onto the right EXISTING ticket with the right levels:
//      "buy $50 of X" → Market, "sell half at 2x" → Limit, "stop at -30%" → Advanced stop,
//      "limit buy if mcap hits 1M" → Advanced limit on market cap;
//   3. prefillAmount sizes a share of a raw balance exactly (bigint, no float drift);
//   4. the chat can only fill tickets: the trade panels apply it through useAiTicket, the route is
//      dark behind NEXT_PUBLIC_AI_CHAT, the key is a server env, and the chat signs nothing.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

const { parseIntent, intentToTicket, prefillAmount, INTENT_SCHEMA, INTENT_ORDERS, AI_CHAT_CHAINS, aiChainAllowed } = await import("../lib/ai/tradeIntent.ts");

const TOKEN = { chain: "arc-mainnet", address: "0x1111111111111111111111111111111111111111", symbol: "PEPE" };
const base = { side: "buy", order: "market", token: TOKEN, size: null, trigger: null, takeProfit: null, stopLoss: null, trailPct: null };
const intent = (o) => {
  const r = parseIntent({ ...base, ...o });
  assert.ok(r.ok, r.error);
  return r.intent;
};
const MKT = { priceUsd: 0.001, mcapUsd: 1_000_000, quoteSymbol: "USDC", ordersEnabled: true, kyberLimits: true };

test("parseIntent: the typed examples parse", () => {
  assert.equal(intent({ size: { unit: "usd", value: 50 } }).size.value, 50);
  const half = intent({ side: "sell", order: "limit", size: { unit: "percent", value: 50 }, trigger: { kind: "multiple", value: 2 } });
  assert.deepEqual(half.trigger, { kind: "multiple", value: 2 });
  assert.equal(intent({ side: "sell", order: "stop", trigger: { kind: "pct", value: -30 } }).size, null);
  assert.equal(intent({ order: "limit", size: { unit: "usd", value: 100 }, trigger: { kind: "mcap", value: 1e6 } }).trigger.kind, "mcap");
  assert.equal(intent({ token: { ...TOKEN, symbol: "$PEPE" }, size: { unit: "usd", value: 5 } }).token.symbol, "PEPE");
});

test("parseIntent: refuses what must not become a ticket", () => {
  const no = (o, re) => { const r = parseIntent({ ...base, ...o }); assert.equal(r.ok, false); assert.match(r.error, re); };
  no({ token: { ...TOKEN, address: "PEPE" }, size: { unit: "usd", value: 50 } }, /contract address/);
  no({ size: null }, /how much/i); // a market buy with no size: ask first
  no({ order: "limit", size: { unit: "usd", value: 5 } }, /trigger/);
  no({ side: "sell", order: "bracket", takeProfit: { kind: "multiple", value: 2 } }, /both/);
  no({ order: "take_profit", trigger: { kind: "multiple", value: 2 } }, /is a sell/);
  no({ side: "sell", order: "trailing" }, /trailPct/);
  no({ side: "sell", order: "trailing", trailPct: 150 }, /between/);
  no({ size: { unit: "usd", value: -5 } }, /positive/);
  no({ size: { unit: "percent", value: 150 } }, /at most 100/);
  no({ side: "sell", order: "stop", trigger: { kind: "pct", value: -100 } }, /out of range/);
  no({ side: "hold" }, /buy or sell/);
  no({ order: "yolo" }, /Unknown order/);
  no({ token: { ...TOKEN, chain: "Arc Mainnet!" }, size: { unit: "usd", value: 1 } }, /chain key/);
  assert.equal(parseIntent(null).ok, false);
});

test("Arc only for now: other chains are refused before a ticket exists", () => {
  assert.deepEqual([...AI_CHAT_CHAINS], ["arc-mainnet"]);
  assert.equal(aiChainAllowed("arc-mainnet"), true);
  for (const [chain, address] of [["solana", "So11111111111111111111111111111111111111112"], ["sui-mainnet", "0x2::sui::SUI"], ["base", TOKEN.address], ["robinhood", TOKEN.address]]) {
    const r = parseIntent({ ...base, token: { chain, address, symbol: "X" }, size: { unit: "usd", value: 1 } });
    assert.equal(r.ok, false, chain);
    assert.match(r.error, /Arc tokens only/);
  }
  const server = read("lib/server/ai/tradeChat.ts");
  assert.match(server, /r\.hits\.filter\(\(h\) => aiChainAllowed\(h\.chain\)\)/, "lookup returns Arc tokens only");
  assert.match(server, /aiChainAllowed\(input\.page\.chain\)/, "a non-Arc page is not the chat's token");
  assert.match(read("components/ai/AiTradeChat.tsx"), /if \(pageToken === "other"\) return null;/, "no chat on other chains' token pages");
});

test("the tool schema is strict and covers every order type", () => {
  assert.equal(INTENT_SCHEMA.additionalProperties, false);
  assert.deepEqual([...INTENT_SCHEMA.required].sort(), Object.keys(INTENT_SCHEMA.properties).sort());
  assert.deepEqual(INTENT_SCHEMA.properties.order.enum, INTENT_ORDERS);
});

test("buy $50 of X → the Market ticket, 50 USDC", () => {
  const t = intentToTicket(intent({ size: { unit: "usd", value: 50 } }), MKT, "a");
  assert.ok(t.ok);
  assert.deepEqual(t.prefill, { id: "a", chain: TOKEN.chain, token: TOKEN.address, symbol: "PEPE", side: "buy", mode: "market", amount: "50" });
  assert.equal(t.title, "Market buy $PEPE");
  // A non-USD quote (a WETH pair): the panel converts the USD with its own quote price.
  const w = intentToTicket(intent({ size: { unit: "usd", value: 50 } }), { ...MKT, quoteSymbol: "WETH" }, "b");
  assert.equal(w.prefill.amountUsd, 50);
  assert.equal(w.prefill.amount, undefined);
  // Unknown quote too (the server does not know the panel's pair).
  assert.equal(intentToTicket(intent({ size: { unit: "usd", value: 50 } }), { ...MKT, quoteSymbol: null }).prefill.amountUsd, 50);
  // Market trades need no order switch.
  assert.ok(intentToTicket(intent({ size: { unit: "usd", value: 50 } }), { ...MKT, ordersEnabled: false }).ok);
});

test("sell half at 2x → the Kyber Limit ticket at twice the price, half the balance", () => {
  const t = intentToTicket(intent({ side: "sell", order: "limit", size: { unit: "percent", value: 50 }, trigger: { kind: "multiple", value: 2 } }), MKT);
  assert.ok(t.ok);
  assert.equal(t.prefill.mode, "limit");
  assert.equal(t.prefill.side, "sell");
  assert.equal(t.prefill.limitPriceUsd, 0.002);
  assert.equal(t.prefill.fraction, 0.5);
  assert.deepEqual(t.lines[1], ["Sell at or above", "$0.002 (+100%)"]);
  // Where Kyber doesn't route the pool (Arc v4 launches) it is the watched Advanced limit instead.
  const w = intentToTicket(intent({ side: "sell", order: "limit", size: { unit: "percent", value: 50 }, trigger: { kind: "multiple", value: 2 } }), { ...MKT, kyberLimits: false });
  assert.equal(w.prefill.mode, "advanced");
  assert.equal(w.prefill.kind, "limit");
  assert.equal(w.prefill.trigger, 0.002);
});

test("stop at -30% → the Advanced stop, 30% under the price, whole balance", () => {
  const t = intentToTicket(intent({ side: "sell", order: "stop", trigger: { kind: "pct", value: -30 } }), MKT);
  assert.ok(t.ok);
  assert.equal(t.prefill.mode, "advanced");
  assert.equal(t.prefill.kind, "stop");
  assert.equal(t.prefill.basis, "price");
  assert.ok(Math.abs(t.prefill.trigger - 0.0007) < 1e-15);
  assert.equal(t.prefill.fraction, 1);
  assert.ok(t.notes.some((n) => /whole PEPE balance/.test(n)));
  assert.ok(!t.notes.some((n) => /fire right away/.test(n)));
  // A sell stop ABOVE the market fires on the first tick: said before it is armed.
  const now = intentToTicket(intent({ side: "sell", order: "stop", trigger: { kind: "usd", value: 0.002 } }), MKT);
  assert.ok(now.notes.some((n) => /fire right away/.test(n)));
});

test("limit buy if mcap hits 1M → the Advanced limit on market cap", () => {
  const t = intentToTicket(intent({ order: "limit", size: { unit: "usd", value: 100 }, trigger: { kind: "mcap", value: 500_000 } }), MKT);
  assert.ok(t.ok);
  assert.equal(t.prefill.mode, "advanced");
  assert.equal(t.prefill.kind, "limit");
  assert.equal(t.prefill.basis, "mcap");
  assert.equal(t.prefill.trigger, 500_000);
  assert.equal(t.prefill.amount, "100");
  assert.deepEqual(t.lines[1], ["Buy if at or below", "$500K MC (-50%)"]);
});

test("take profit, bracket and trailing map onto the Advanced kinds", () => {
  const tp = intentToTicket(intent({ side: "sell", order: "take_profit", trigger: { kind: "multiple", value: 3 }, size: { unit: "token", value: 1000 } }), MKT);
  assert.equal(tp.prefill.kind, "limit");
  assert.equal(tp.prefill.amount, "1000");
  const br = intentToTicket(intent({ side: "sell", order: "bracket", takeProfit: { kind: "multiple", value: 2 }, stopLoss: { kind: "pct", value: -20 } }), MKT);
  assert.equal(br.prefill.kind, "bracket");
  assert.equal(br.prefill.tp, 0.002);
  assert.ok(Math.abs(br.prefill.sl - 0.0008) < 1e-15);
  // Mixed bases: put on price with the price / market-cap ratio.
  const mixed = intentToTicket(intent({ side: "sell", order: "bracket", takeProfit: { kind: "mcap", value: 3e6 }, stopLoss: { kind: "usd", value: 0.0005 } }), MKT);
  assert.equal(mixed.prefill.basis, "price");
  assert.ok(Math.abs(mixed.prefill.tp - 0.003) < 1e-12);
  const inv = intentToTicket(intent({ side: "sell", order: "bracket", takeProfit: { kind: "usd", value: 0.0005 }, stopLoss: { kind: "usd", value: 0.002 } }), MKT);
  assert.equal(inv.ok, false);
  const tr = intentToTicket(intent({ side: "sell", order: "trailing", trailPct: 10 }), MKT);
  assert.equal(tr.prefill.kind, "trailing");
  assert.equal(tr.prefill.trail, 10);
});

test("mapping refuses instead of guessing", () => {
  const relNoPrice = intentToTicket(intent({ side: "sell", order: "stop", trigger: { kind: "pct", value: -30 } }), { ...MKT, priceUsd: null });
  assert.equal(relNoPrice.ok, false);
  assert.match(relNoPrice.error, /price is unknown/);
  const off = intentToTicket(intent({ side: "sell", order: "stop", trigger: { kind: "pct", value: -30 } }), { ...MKT, ordersEnabled: false });
  assert.equal(off.ok, false);
  const tokNoPrice = intentToTicket(intent({ size: { unit: "token", value: 1e6 } }), { ...MKT, priceUsd: null });
  assert.equal(tokNoPrice.ok, false);
  // Sells: a USD size converts with the price; no price, no guess.
  assert.equal(intentToTicket(intent({ side: "sell", size: { unit: "usd", value: 10 } }), MKT).prefill.amount, "10000");
  assert.equal(intentToTicket(intent({ side: "sell", size: { unit: "usd", value: 10 } }), { ...MKT, priceUsd: null }).ok, false);
});

test("prefillAmount: exact shares of a raw balance, USD via the panel's own prices", () => {
  assert.equal(prefillAmount({ side: "sell", fraction: 0.5 }, { balance: 3n * 10n ** 18n, decimals: 18 }), "1.5");
  assert.equal(prefillAmount({ side: "sell", fraction: 1 }, { balance: 123456789n, decimals: 6 }), "123.456789");
  assert.equal(prefillAmount({ side: "sell", fraction: 0.25 }, { balance: 7n, decimals: 18 }), "0.000000000000000001");
  assert.equal(prefillAmount({ side: "sell", fraction: 0.5 }, { balance: null, decimals: 18 }), null); // wait for the balance
  assert.equal(prefillAmount({ side: "buy", amountUsd: 50 }, { quoteUsd: 2500 }), "0.02");
  assert.equal(prefillAmount({ side: "buy", amountUsd: 50 }, { quoteUsd: null }), "");
  assert.equal(prefillAmount({ side: "buy", amount: "7" }, {}), "7");
});

test("the chat only fills tickets: mount points, flag, key, no signing", () => {
  for (const f of ["components/TradePanel.tsx", "components/arc/ArcVenueTrade.tsx"]) {
    const s = read(f);
    assert.match(s, /useAiTicket\(token,/, `${f} listens for chat tickets`);
    assert.match(s, /<LimitOrderTicket[^>]*prefill=/, `${f} passes the limit prefill`);
    assert.match(s, /<ConditionTicket[^>]*prefill=/, `${f} passes the advanced prefill`);
  }
  for (const f of ["components/orders/LimitOrderTicket.tsx", "components/orders/ConditionTicket.tsx"]) assert.match(read(f), /\[prefill\?\.id\]/);
  const route = read("app/api/ai/chat/route.ts");
  assert.match(route, /if \(!AI_CHAT_ENABLED\) return NextResponse\.json\(\{ error: "Not found" \}, \{ status: 404 \}\)/);
  assert.match(route, /rateLimit\(`ai-chat:\$\{ip\}`/);
  assert.match(route, /rateLimit\(`ai-chat-w:/);
  const server = read("lib/server/ai/tradeChat.ts");
  assert.match(server, /^import "server-only";/);
  assert.match(server, /AI_MODEL = "claude-sonnet-5-5"/);
  assert.match(server, /AI_KEY_ENV = "UNIPAD_AI_API_KEY"/);
  assert.doesNotMatch(server, /NEXT_PUBLIC_[A-Z_]*KEY/);
  assert.match(server, /investment advice/);
  const chat = read("components/ai/AiTradeChat.tsx");
  assert.match(chat, /if \(!AI_CHAT_ENABLED \|\| !ready\) return null;/); // no button while the key is missing or rejected
  assert.match(route, /export async function GET\(\)[\s\S]*?keyReady\(/);
  assert.match(route, /markKeyBad\(apiKey\)/);
  for (const f of ["components/ai/AiTradeChat.tsx", "lib/server/ai/tradeChat.ts", "lib/client/aiTicket.ts"]) {
    const s = read(f);
    assert.doesNotMatch(s, /writeContract|sendTransaction|signTypedData|signMessage|privateKey/, `${f} never signs`);
    assert.doesNotMatch(s.replace(/\\u2014|\\u2013/g, ""), /[\u2014\u2013]/, `${f} has no em/en dashes`);
  }
  assert.doesNotMatch(read("lib/ai/tradeIntent.ts"), /[\u2014\u2013]/);
  assert.doesNotMatch(chat + server, /Pad/);
});
