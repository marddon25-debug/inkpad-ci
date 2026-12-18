// "Pending transfers": LI.FI's and Relay's per-wallet records -> the unfinished ones, with links.
// Shapes are the providers' real answers (2026-11-02: a 467 USDT BSC -> Arc transfer through
// Layerswap sat at PENDING / WAIT_DESTINATION_TRANSACTION).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/bridge/pending.ts");

const NOW = 1793632000;
const lifi = (status, substatus, at = NOW - 600, tool = "layerswap") => ({
  status, substatus, substatusMessage: "The bridge off-chain logic is being executed. Wait for the transaction to appear in the destination chain.", tool,
  lifiExplorerLink: "https://scan.li.fi/tx/0xa90d",
  sending: { txHash: "0xa90d5694ef65b5455614aa824fcf1956245d452671cb885ab393acffe3f30d04", chainId: 56, timestamp: at, amount: "467197242077070597615", token: { symbol: "USDT", decimals: 18 } },
  receiving: { chainId: 5042, token: { symbol: "USDC", decimals: 6 } },
});

test("a LI.FI transfer still owed by the bridge is pending, with LI.FI + bridge + source links", () => {
  const p = P.fromLifi(lifi("PENDING", "WAIT_DESTINATION_TRANSACTION"), NOW);
  assert.equal(p.state, "delivering");
  assert.equal(p.amount, "467.19", "stablecoins to the cent, never the 18-dp raw string");
  assert.equal(p.fromChainId, 56); assert.equal(p.toChainId, 5042);
  assert.equal(p.tool, "layerswap");
  const labels = p.links.map((l) => l.label);
  assert.deepEqual(labels, ["LI.FI status", "Layerswap", "source tx"]);
  assert.match(p.links[1].href, /layerswap\.io\/explorer\/0xa90d5694/);
  assert.match(p.links[2].href, /^https:\/\/bscscan\.com\/tx\/0xa90d5694/);
});

test("open for 45 min -> stuck; delivered -> gone; refunded/failed shown for a day", () => {
  assert.equal(P.fromLifi(lifi("PENDING", "", NOW - 46 * 60), NOW).state, "stuck");
  assert.equal(P.fromLifi(lifi("DONE", "COMPLETED"), NOW), null);
  assert.equal(P.fromLifi(lifi("DONE", "PARTIAL"), NOW), null, "something arrived");
  assert.equal(P.fromLifi(lifi("DONE", "REFUNDED"), NOW).state, "refunded");
  assert.equal(P.fromLifi(lifi("FAILED", ""), NOW).state, "failed");
  assert.equal(P.fromLifi(lifi("FAILED", "", NOW - 2 * 86400), NOW), null, "old failures drop off");
  assert.equal(P.fromLifi(lifi("PENDING", "", NOW - 8 * 86400), NOW), null, "outside the 7-day window");
});

test("Relay requests: only unfinished ones, with Relay status + source links", () => {
  const q = (status, mins = 5) => ({ id: "0xreq", status, createdAt: new Date((NOW - mins * 60) * 1000).toISOString(),
    data: { failReason: "N/A", metadata: { currencyIn: { currency: { chainId: 56, symbol: "USDC" }, amountFormatted: "25.0" }, currencyOut: { currency: { chainId: 5042, symbol: "USDC" } } },
      inTxs: [{ chainId: 56, hash: "0xin" }], outTxs: [] } });
  assert.equal(P.fromRelay(q("success"), NOW), null);
  const w = P.fromRelay(q("waiting"), NOW);
  assert.equal(w.state, "delivering"); assert.equal(w.amount, "25.00"); assert.equal(w.requestId, "0xreq");
  assert.deepEqual(w.links.map((l) => l.label), ["Relay status", "source tx"]);
  assert.equal(P.fromRelay(q("pending", 50), NOW).state, "stuck");
  assert.equal(P.fromRelay(q("refund"), NOW).state, "refunded");
  assert.equal(P.fromRelay(q("delayed"), NOW).note, "Relay reports a delay.");
});

test("Layerswap is late after 15 min; Across keeps the general 45 min", () => {
  assert.equal(P.fromLifi(lifi("PENDING", "WAIT_DESTINATION_TRANSACTION", NOW - 16 * 60), NOW).state, "stuck");
  assert.match(P.fromLifi(lifi("PENDING", "WAIT_DESTINATION_TRANSACTION", NOW - 16 * 60), NOW).note, /Layerswap: it either pays out or refunds/);
  assert.equal(P.fromLifi(lifi("PENDING", "", NOW - 16 * 60, "across"), NOW).state, "delivering");
  assert.equal(P.fromLifi(lifi("PENDING", "WAIT_DESTINATION_TRANSACTION"), NOW).note, "Deposit received. Waiting for the bridge to pay out on the destination chain.");
});

test("both lists merge newest first, one row per source tx", () => {
  const a = lifi("PENDING", "", NOW - 100);
  const out = P.pendingFrom([a, a, lifi("DONE", "COMPLETED")], [], NOW);
  assert.equal(out.length, 1);
});
