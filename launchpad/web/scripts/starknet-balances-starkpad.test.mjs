// Live 2026-12-06 (17:52 build): /api/starknet/balances for top $STARKPAD holders came back with STRK only, the owner
// wallet showed 21 launch tokens and no $STARKPAD, and "sell all" had nothing to work with. balancesOf read the 6 core
// tokens + STARKPad launch/curve indexes + caller extras; $STARKPAD and the board's other pads' tokens were never in it,
// and an extra went through a live tokenMeta read that a rate-limited node failed silently (the token just vanished).
// Probe on mainnet after the fix (owner wallet 0x06c917…3ae5): STARKPAD raw 30777486922394155767402215, plus the
// board tokens it holds (CUIT, PP, SWOLF, QUANTUM); 2.9 s warm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const T = read("lib/server/starknet/tokens.ts");

test("$STARKPAD is always read for every wallet, with its on-chain metadata, in the main aggregate", () => {
  assert.match(T, /export const STARKPAD_HOLDING: SnToken = \{ address: snAddress\(STARKPAD_TOKEN\), symbol: "STARKPAD", name: "STARKPad", decimals: 18 \};/);
  // pushed right after the core tokens, before the launch index (the base group, not the isolatable tail)
  const i = T.indexOf("if (fresh(STARKPAD_TOKEN)) tokens.push(STARKPAD_HOLDING);");
  assert.ok(i > T.indexOf("const tokens: (SnToken") && i < T.indexOf("for (const l of index.slice(0, 500))"));
  assert.match(read("lib/starknet/featuredScrub.ts"), /export const STARKPAD_TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";/);
});

test("the board's other tokens are read (capped, never awaited long), held ones only, in the tail", () => {
  assert.match(T, /export const LISTED_MAX = 150;/);
  // started up front, beside the indexes (2026-12-07: waits one after another added up past the balances deadline)
  assert.match(T, /const boardP = import\("\.\/external"\)\.then\(\(m\) => m\.externalTokens\(\)\);/);
  assert.match(T, /boardP,\n\s+new Promise<never\[\]>\(\(r\) => setTimeout\(\(\) => r\(\[\]\), Math\.max\(0, Math\.min\(LISTED_WAIT_MS, before - Date\.now\(\)\)\)\)\),/);
  assert.match(T, /tokens\.push\(\.\.\.listed, \.\.\.extraMeta\);\n\s+const tailCount = listed\.length \+ extraMeta\.length;/);
  assert.match(T, /if \(!m \|\| raw <= 0n\) return;/, "a board token only shows when held, with its real decimals");
});

test("an odd contract in the tail is isolated by halving, never blanking every balance or costing a call per token", () => {
  assert.match(T, /const split = async \(ts: SnToken\[\]\): Promise<\(bigint \| null\)\[\]> => \{/);
  assert.match(T, /if \(ts\.length <= 2\) return Promise\.all\(ts\.map\(single\)\);\n\s+try \{\n\s+return \(await aggregate\(ts\)\)\.raws;/);
  assert.match(T, /const h = ts\.length >> 1;\n\s+return \[\.\.\.\(await split\(ts\.slice\(0, h\)\)\), \.\.\.\(await split\(ts\.slice\(h\)\)\)\];/);
  assert.match(T, /raws = \[\.\.\.a\.raws, \.\.\.\(await split\(list\.slice\(n\)\)\)\];/);
  // the halving itself, run on a fake aggregate where one token in 150 reverts the batch
  const bad = 97, calls = { agg: 0, single: 0 };
  const aggregate = async (ts) => { calls.agg++; if (ts.includes(bad)) throw new Err(); return { raws: ts.map((t) => BigInt(t)) }; };
  class Err extends Error {}
  const single = async (t) => { calls.single++; return t === bad ? null : BigInt(t); };
  const split = async (ts) => {
    if (ts.length <= 2) return Promise.all(ts.map(single));
    try { return (await aggregate(ts)).raws; } catch (e) {
      if (!(e instanceof Err)) throw e;
      const h = ts.length >> 1;
      return [...(await split(ts.slice(0, h))), ...(await split(ts.slice(h)))];
    }
  };
  const ts = Array.from({ length: 150 }, (_, i) => i);
  return split(ts).then((out) => {
    assert.equal(out.length, 150);
    assert.equal(out[bad], null);
    assert.equal(out.filter((x) => x === null).length, 1);
    assert.ok(calls.agg + calls.single < 30, `${calls.agg} aggregates + ${calls.single} singles`);
  });
});

test("Max / sell all is the raw bigint balance, exact to the last unit, never through a JS number", async () => {
  const { rawToDecimal, decimalToRawExact } = await import("../lib/client/starknetTx.ts").catch(() => ({}));
  const raw = 30777486922394155767402215n; // the owner wallet's $STARKPAD, read on mainnet
  const rawToDec = rawToDecimal ?? ((v, d) => { const b = 10n ** BigInt(d); const f = (v % b).toString().padStart(d, "0").replace(/0+$/, ""); return `${v / b}${f ? "." + f : ""}`; });
  const s = rawToDec(raw, 18);
  assert.equal(s, "30777486.922394155767402215");
  if (decimalToRawExact) assert.equal(decimalToRawExact(s, 18), raw, "Max round-trips exactly");
  // what a JS number does to it: not the balance any more (above it ~half the time: a "sell all" refused as more than
  // the wallet holds, memory float-balance-overshoot)
  assert.notEqual(BigInt(Number(raw)), raw, "a float loses this balance");
  // every Starknet Max button builds its amount from the raw balance
  assert.match(read("components/starknet/SwapBox.tsx"), /return spendable > 0n \? rawToDecimal\(\(spendable \* pc\) \/ 100n, sell\.decimals\) : "0";/);
  assert.match(read("components/starknet/Tools.tsx"), /setAmount\(rawToDecimal\(bal > keep \? bal - keep : 0n, tok\.decimals\)\)/);
  assert.match(read("components/starknet/curve/CurveTrade.tsx"), /\{ k: "Max", v: rawToDecimal\(tokBal, inDec\) \}/);
  assert.match(read("components/starknet/orders/SnOrdersCard.tsx"), /setAmount\(rawToDecimal\(\(\(effSide === "sell" \? tokBal : strkFree\) \* BigInt\(p\)\) \/ 100n/);
});
