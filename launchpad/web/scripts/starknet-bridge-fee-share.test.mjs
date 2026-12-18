// The one line under a bridge quote about its cost (lib/starknet/bridgeFeeShare.ts; owner 2026-12-10: 0.30 USDC sent
// from Starknet to Solana, 0.14 arrived, nothing on screen said the fee was most of it; "no alerts unless something is
// wrong"). Mostly fixed fees at 20% or more of the amount: a calm note that a LARGER amount costs a smaller share. A thin
// market's price impact (a swap losing 5%+ and outweighing the fixed costs): a plain warning that a SMALLER amount or
// another coin loses less. Nothing below, nothing when the fees or the amount are unknown. Same line on every bridge
// quote: the Bridge page both ways, a token page's pay from / sell to another network. No red "High cost" box.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { feeShareNote, feeShare, bridgeCostNote } = await import("../lib/starknet/bridgeFeeShare.ts");

// the route lines exactly as lib/server/starknet/bridgeOut.ts itemises a Layerswap out route
const lines = (input, layerswap, gas = 0.007) => [
  { label: "Platform fee (1%)", usd: input * 0.01, kind: "fee" },
  { label: "Layerswap bridge fee", usd: layerswap, kind: "fee" },
  { label: "Starknet gas (one transaction)", usd: gas, kind: "gas" },
];

test("fees at 55% of the amount: one plain line, with the size where the share gets small", () => {
  // $0.30 sent: 1% STARKPad fee + Layerswap's ~$0.15 + gas = 55%
  const l = lines(0.3, 0.155, 0.007);
  assert.equal(Math.round(feeShare(0.3, l).share * 100), 55);
  assert.equal(feeShareNote(0.3, l), "Fees are 55% of this amount. Bridging $5 or more costs a much smaller share.");
});
test("the owner's case ($0.30, Layerswap ~$0.17) reads the same way", () => {
  assert.equal(feeShareNote(0.3, lines(0.3, 0.17)), "Fees are 60% of this amount. Bridging $5 or more costs a much smaller share.");
});
test("fees at 10%: nothing", () => {
  const l = lines(2, 0.17, 0.01); // 1% + 8.5% + 0.5%
  assert.equal(Math.round(feeShare(2, l).share * 100), 10);
  assert.equal(feeShareNote(2, l), "");
  assert.equal(feeShareNote(100, lines(100, 0.17)), "");
});
test("an unknown fee or amount: nothing", () => {
  assert.equal(feeShareNote(0.3, undefined), "");
  assert.equal(feeShareNote(0.3, []), "");
  assert.equal(feeShareNote(0.3, [{ label: "Layerswap bridge fee", usd: NaN, kind: "fee" }, { label: "Starknet gas (one transaction)", usd: 0.01, kind: "gas" }]), "");
  assert.equal(feeShareNote(0, lines(0.3, 0.17)), "");
  assert.equal(feeShareNote(undefined, lines(0.3, 0.17)), "");
  assert.equal(feeShareNote(0.3, [{ label: "Gas top-up", usd: 0.2, kind: "convert" }]), "", "converted value is not a fee");
});
test("a thin market's price impact: a plain warning whose advice is a SMALLER amount, never a larger one", () => {
  const l = [{ label: "Platform fee (1%)", usd: 0.1, kind: "fee" }, { label: "Swap MEME → USDC on Starknet (AVNU)", usd: 3, kind: "swap" }];
  assert.deepEqual(bridgeCostNote(10, l), { kind: "impact", text: "About 30% of this amount is lost to price impact in a thin market. A smaller amount or another coin loses less." });
  assert.equal(feeShareNote(10, l), "", "not the fee note");
  // from 5% of the amount lost in the swap (below the 20% fee line), as the red line it replaces did
  const six = [{ label: "Platform fee (1%)", usd: 10, kind: "fee" }, { label: "Layerswap bridge fee", usd: 0.2, kind: "fee" }, { label: "Swap USDC → MEME on Starknet (AVNU)", usd: 60, kind: "swap" }];
  assert.equal(bridgeCostNote(1000, six).text, "About 6% of this amount is lost to price impact in a thin market. A smaller amount or another coin loses less.");
  // a normal pool (pool fee + 1% price protection) with the usual fees: nothing
  const calm = [{ label: "Platform fee (1%)", usd: 10, kind: "fee" }, { label: "Layerswap bridge fee", usd: 0.2, kind: "fee" }, { label: "Swap USDC → MEME on Starknet (AVNU)", usd: 3, kind: "swap" }, { label: "Price protection on the swap (1%)", usd: 10, kind: "swap" }];
  assert.equal(bridgeCostNote(1000, calm), null);
});
test("fixed fees outweigh a large swap loss: the fee note (size is what helps), not the impact warning", () => {
  const l = [{ label: "Layerswap bridge fee", usd: 0.17, kind: "fee" }, { label: "Swap USDC → MEME on Starknet (AVNU)", usd: 0.03, kind: "swap" }];
  assert.equal(bridgeCostNote(0.5, l).kind, "fees");
  assert.match(bridgeCostNote(0.5, l).text, /^Fees are 40% of this amount\./);
});
test("the size is a round dollar figure from the quote's fixed part (Circle's delivery, the bridge fee, gas)", () => {
  const cctp = (input) => [
    { label: "Platform fee (1%)", usd: input * 0.01, kind: "fee" },
    { label: "Circle fast-transfer fee (0.1%)", usd: input * 0.001, kind: "fee" },
    { label: "Circle delivery on Solana", usd: 0.5, kind: "fee" },
    { label: "Starknet gas (one transaction)", usd: 0.01, kind: "gas" },
  ];
  // fixed $0.51 at 1.1%: 0.51 / (5% - 1.1%) = $13.08 -> $20
  assert.equal(feeShareNote(1, cctp(1)), "Fees are 52% of this amount. Bridging $20 or more costs a much smaller share.");
  assert.doesNotMatch(feeShareNote(1, cctp(1)), /[–—]/, "no en/em dashes");
});
test("one CostNote on every bridge quote: fee note muted, impact warning plain; the red High cost boxes are gone", () => {
  const n = read("components/starknet/FeeBreakdown.tsx");
  const note = n.slice(n.indexOf("export function CostNote"));
  assert.match(note, /const n = bridgeCostNote\(inputUsd, lines\);/);
  assert.match(note, /n\.kind === "impact" \? "text-warn" : "text-mut"/);
  assert.doesNotMatch(note, /danger|border|role="alert"/);
  const uses = { "components/starknet/BridgeAny.tsx": 2, "components/starknet/BridgeOut.tsx": 1, "components/starknet/SwapBox.tsx": 1 };
  for (const [f, count] of Object.entries(uses)) {
    const s = read(f);
    assert.equal((s.match(/<CostNote inputUsd=\{route\.inputUsd\} lines=\{route\.breakdown\}/g) ?? []).length, count, f);
    assert.doesNotMatch(s, /High cost|usually a thin market|Try a smaller amount or another coin|route\.feeUsd > route\.inputUsd \* 0\.05/, f);
  }
});
