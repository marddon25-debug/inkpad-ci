// Every way a bridge can look "sent" while it isn't (user report 2026-10-28) ends in a named state
// with links: lib/bridge/txStatus.ts (pure rules), and the send path's order (source-level, since
// it needs a wallet): simulate -> send -> hash reported -> receipt with a deadline -> revert/cancel
// /timeout as distinct errors.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const T = await import("../lib/bridge/txStatus.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("LI.FI status maps to delivered / partial / refunded / failed / still delivering", () => {
  assert.equal(T.lifiDelivery({ status: "DONE", substatus: "COMPLETED", receiving: { txHash: "0xabc" } }).state, "done");
  assert.equal(T.lifiDelivery({ status: "DONE", substatus: "COMPLETED", receiving: { txHash: "0xabc" } }).outTx, "0xabc");
  const partial = T.lifiDelivery({ status: "DONE", substatus: "PARTIAL" });
  assert.equal(partial.state, "done"); assert.match(partial.note, /different token/);
  assert.equal(T.lifiDelivery({ status: "DONE", substatus: "REFUNDED" }).state, "refunded");
  assert.equal(T.lifiDelivery({ status: "FAILED" }).state, "failed"); // e.g. the Arc revert of 2026-10-28
  assert.equal(T.lifiDelivery({ status: "INVALID" }).state, "failed");
  for (const j of [{ status: "PENDING" }, { status: "NOT_FOUND" }, null, undefined, {}]) assert.equal(T.lifiDelivery(j).state, "delivering");
});

test("Relay status maps the same way; an unknown answer is never 'done'", () => {
  assert.equal(T.relayDelivery({ status: "success", outTx: "0x1" }).state, "done");
  assert.equal(T.relayDelivery({ status: "refund" }).state, "refunded");
  assert.equal(T.relayDelivery({ status: "failure", details: "solver reverted" }).note, "solver reverted");
  for (const st of ["waiting", "pending", "submitted", "delayed", "unknown", ""]) assert.equal(T.relayDelivery({ status: st }).state, "delivering");
  assert.equal(T.relayDelivery(null).state, "delivering");
});

test("stuck: a source tx unseen for 10 min, a delivery open for 45 min; final states never", () => {
  const now = 1_000_000_000;
  assert.equal(T.isStuck("confirming", now - 9 * 60_000, now), false);
  assert.equal(T.isStuck("confirming", now - 11 * 60_000, now), true);
  assert.equal(T.isStuck("delivering", now - 44 * 60_000, now), false);
  assert.equal(T.isStuck("delivering", now - 46 * 60_000, now), true);
  for (const s of ["done", "failed", "refunded"]) { assert.equal(T.isStuck(s, 0, now), false); assert.equal(T.isFinal(s), true); }
  assert.equal(T.isFinal("stuck"), false); // still watched: it may yet land or refund
});

test("every state has a link to check it: source/destination explorers and the provider page", () => {
  const h = "0x273d579ddee8dd01a6098935b099616752272ca59d917f835b90008d4778dfc2";
  assert.equal(T.explorerTxUrl(5042, h), `https://arc.etherscan.io/tx/${h}`);
  assert.equal(T.explorerTxUrl(56, h), `https://bscscan.com/tx/${h}`);
  assert.equal(T.explorerTxUrl(792703809, "5sig"), "https://solscan.io/tx/5sig");
  assert.equal(T.explorerTxUrl(undefined, h), undefined);
  assert.equal(T.providerStatusUrl("relay", "0xreq"), "https://relay.link/transaction/0xreq");
  assert.equal(T.providerStatusUrl("lifi", h), `https://scan.li.fi/tx/${h}`);
});

test("the send path: simulate -> send with the same fees -> hash reported -> receipt with a deadline", () => {
  const s = src("lib/client/bridgeTx.ts");
  const at = (x) => { const i = s.indexOf(x); assert.ok(i > 0, `missing: ${x}`); return i; };
  const pre = at("await preflightSend(");
  const send = at("await sendTransaction(wagmiConfig");
  const hash = at("p.onHash?.(hash);");
  const wait = at("await waitForTransactionReceipt(");
  assert.ok(pre < send && send < hash && hash < wait, "order: simulate, send, report hash, then wait");
  assert.match(s, /timeout: RECEIPT_WAIT_MS/);
  assert.match(s, /"reverted"/); assert.match(s, /"cancelled"/); assert.match(s, /"timeout"/); assert.match(s, /"preflight"/);
  assert.match(s, /x\.reason === "cancelled"/); // a cancelled replacement is a failure, a sped-up one is followed
});

test("both engines use it, report the hash at once, and never call an unsent transfer sent", () => {
  const relay = src("lib/client/relay.ts");
  assert.equal((relay.match(/sendBridgeTx\(/g) ?? []).length, 2, "approval + payment");
  assert.ok(!/waitForTransactionReceipt\(/.test(relay));
  assert.match(relay, /approval went through, but the payment wasn't sent/);
  const lifi = src("lib/client/assetBridge.ts");
  assert.equal((lifi.match(/sendBridgeTx\(/g) ?? []).length, 2, "approval + bridge tx");
  assert.ok(!/waitForTransactionReceipt\(/.test(lifi), "no unchecked receipt wait");
  assert.match(lifi, /approval went through, but the bridge transaction wasn't sent/);
  for (const card of ["components/AssetBridge.tsx", "components/RelayBridge.tsx"]) {
    const c = src(card);
    assert.match(c, /setBridgeState\(id, "confirming"/, `${card} records on the hash`);
    assert.match(c, /<BridgeTxStatus id=\{activeId\}/, `${card} shows the live state`);
    assert.match(c, /setSendErr\(/, `${card} says why nothing was sent`);
  }
  assert.match(src("components/BridgeTabs.tsx"), /useBridgeWatcher\(\)/);
});

test("CCTP: approval and fee transfer are simulated before the wallet, like the burn", () => {
  const s = src("lib/client/cctpBridge.ts");
  assert.match(s, /const \{ request: approveReq \} = await simulateContract/);
  assert.match(s, /const \{ request: feeReq \} = await simulateContract/);
});

test("amounts read short: 467.197242077070597615 USDT -> 467.19", () => {
  assert.equal(T.fmtBridgeAmount("467.197242077070597615", "USDT"), "467.19");
  assert.equal(T.fmtBridgeAmount("1999.991317148602499684", "USDC"), "1,999.99");
  assert.equal(T.fmtBridgeAmount("0.0123456", "ETH"), "0.01234");
  assert.equal(T.fmtBridgeAmount("abc", "USDT"), "abc");
});

test("fast first: Layerswap and >10 min routes are slow; stuck is relative to the bridge's own ETA", () => {
  assert.equal(T.isSlowRoute("layerswap", 60), true);
  assert.equal(T.isSlowRoute("across", 2), false);
  assert.equal(T.isSlowRoute("mayan", 1200), true);
  assert.equal(T.deliveryStuckAfterMs(undefined, "layerswap"), 15 * 60_000);
  assert.equal(T.deliveryStuckAfterMs(600), 40 * 60_000, "4x a 10-min ETA");
  assert.equal(T.deliveryStuckAfterMs(2), 15 * 60_000, "never under 15 min");
  assert.equal(T.isStuck("delivering", 0, 16 * 60_000, undefined, "layerswap"), true);
  assert.match(T.stuckAdvice("layerswap"), /Layerswap: it either pays out or refunds - nothing is lost/);
  assert.equal(T.lifiSubstatusText("WAIT_DESTINATION_TRANSACTION"), "Deposit received. Waiting for the bridge to pay out on the destination chain.");
});

test("the LI.FI quote asks for FASTEST with slow bridges denied, and flags a slow-only route", () => {
  const s = src("app/api/bridge/route.ts");
  assert.match(s, /quoteLifi\(\{ order: "FASTEST", denyBridges: deny\.join\(","\) \}\)/);
  assert.match(s, /memo = \{ at: Date\.now\(\), p: quoteFast\(\) \}/);
  assert.match(s, /slow: !!slow/);
  assert.match(src("components/AssetBridge.tsx"), /Only a slow route is available/);
});
