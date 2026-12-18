// Owner 2026-10-30: "it doesn't tell me the amount of tokens or coins I'm getting on swaps on the token
// page". Every swap surface a token page can show keeps "You get" and the minimum after slippage on
// screen, in every state (no amount, quoting, failed quote), and a side switch never carries the amount.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("shared summary: always rendered, You get + visible Min received, never blank", () => {
  const s = read("components/TradeSummary.tsx");
  assert.doesNotMatch(s, /if \(!active\)/);
  assert.match(s, /receiveText\(\{ receive, loading, error \}\)/);
  assert.match(s, /data-min-received/);
});

test("panels on the shared summary pass the minimum (and Arc its quote failure)", () => {
  for (const f of ["components/TradePanel.tsx", "components/arc/ArcVenueTrade.tsx", "components/move/SuiTrade.tsx", "components/move/AptosTrade.tsx", "components/starknet/curve/CurveTrade.tsx"]) {
    assert.match(read(f), /minReceived=\{/, `${f} passes minReceived`);
  }
  const arc = read("components/arc/ArcVenueTrade.tsx");
  assert.match(arc, /error=\{quoteErr \|\| /, "a failed Arc quote says so instead of shimmering forever");
  assert.match(arc, /setSide\(s\); setAmount\(""\);/, "switching Buy/Sell clears the amount");
});

test("own-layout surfaces: limit, advanced, multi-chain, Solana, TON", () => {
  const has = (f, ...res) => { const s = read(f); for (const r of res) assert.match(s, r, `${f}: ${r}`); };
  has("components/orders/LimitOrderTicket.tsx", /You get at your price/, /Min received/, /limitReceive\(side, n, p\)/);
  has("components/orders/ConditionTicket.tsx", /You get /, /At the trigger/, /At take-profit/, /Min received/);
  has("components/multichain/OracleTrade.tsx", /<span>You get<\/span>/, /Min received \(1% slippage\)/);
  has("components/multichain/StarknetOracleTrade.tsx", /<span>You get<\/span>/, /Min received \(1% slippage\)/);
  has("components/sol/SolanaMarket.tsx", /You receive/, /Minimum after \{slip \/ 100\}% slippage/);
  has("components/ton/TonMarket.tsx", /You get<\/span>/, /Min received \(3% slippage\)/);
});

test("limit estimate arithmetic", async () => {
  const { limitReceive } = await import("../lib/tradeFees.ts");
  assert.equal(limitReceive("buy", 25, 0.5), 50);
  assert.equal(limitReceive("sell", 1000, 0.002), 2);
  assert.equal(limitReceive("buy", 0, 1), null);
  assert.equal(limitReceive("sell", 5, NaN), null);
});
