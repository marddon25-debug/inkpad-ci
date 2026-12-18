// USDC out of Elysium and on to another chain in one flow at no UniPad fee (lib/bridge/elysiumOnward.ts): when the route
// is offered, what Circle is authorised to take, and that the page never promises more than the chains have confirmed.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const O = await import("../lib/bridge/elysiumOnward.ts");
const C = await import("../lib/cctp.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const U = 10n ** 6n;
// Circle's live answers from HyperEVM (domain 19) on 2026-12-05: transfer 0 bps, delivery priced per destination
const fees = (rows) => C.feeSchedule(rows);
const toArc = fees([{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { low: 16760, med: 16760, high: 17291 } }, { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 16760, med: 16760, high: 17291 } }]);
const toEth = fees([{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { low: 505807, med: 670476, high: 835144 } }, { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 505807, med: 670476, high: 835144 } }]);

test("dark by default: only the flag value \"1\" turns it on", () => {
  assert.equal(O.elysiumOnwardOn(undefined), false);
  assert.equal(O.elysiumOnwardOn(""), false);
  assert.equal(O.elysiumOnwardOn("true"), false);
  assert.equal(O.elysiumOnwardOn("1"), true);
  assert.equal(O.ELYSIUM_ONWARD_FLAG, "NEXT_PUBLIC_ELYSIUM_USDC_ONWARD");
});
const BUILD_ENV_PRESENT = existsSync(new URL("../fly/starkpad.build.env", import.meta.url)); // withheld from CI
test("dark in production: the flag is not set in the production build env", (t) => {
  if (!BUILD_ENV_PRESENT) return t.skip("skipped: input withheld from CI (fly/starkpad.build.env is not shipped to the runner)");
  assert.doesNotMatch(read("fly/starkpad.build.env"), /NEXT_PUBLIC_ELYSIUM_USDC_ONWARD/, "not set in the production build: the route stays dark until the owner asks");
});

test("offered only for USDC leaving Elysium to USDC on another EVM CCTP chain, with a reserve running", () => {
  const ok = { on: true, dir: "out", fromSymbol: "USDC", toSymbol: "usdc", toChainId: 8453, toVm: "evm", toIsCctpLane: true, reserveOn: true };
  assert.equal(O.onwardEligible(ok), true);
  for (const [k, v] of [["on", false], ["dir", "in"], ["fromSymbol", "HYPE"], ["toSymbol", "ETH"], ["toChainId", 999], ["toVm", "svm"], ["toIsCctpLane", false], ["reserveOn", false]]) {
    assert.equal(O.onwardEligible({ ...ok, [k]: v }), false, `${k}=${v}`);
  }
});

test("the quote: UniPad takes nothing; Circle's delivery (with 10% headroom) comes out of the amount", () => {
  const q = O.onwardQuote(500n * U, toArc);
  assert.equal(q.mode, "standard", "standard finality: HyperEVM finalises in seconds and standard carries no transfer fee");
  assert.equal(q.circleTransferFee, 0n);
  assert.equal(q.circleDelivery, C.forwardBudget({ low: 16760n, med: 16760n, high: 17291n }));
  assert.equal(q.circleDelivery, 19021n, "0.019021 USDC: Circle's high estimate + 10%");
  assert.equal(q.maxFee, 19021n);
  assert.equal(q.receive, 500n * U - 19021n, "everything else arrives");
  // Ethereum is the dear one, and still only Circle's
  assert.equal(O.onwardQuote(500n * U, toEth).receive, 500n * U - C.forwardBudget({ low: 505807n, med: 670476n, high: 835144n }));
  // an amount Circle's fee would swallow, or a lane Circle doesn't deliver on: not offered
  assert.equal(O.onwardQuote(900_000n, toEth), null);
  assert.equal(O.onwardQuote(500n * U, fees([{ finalityThreshold: 2000, minimumFee: 0 }])), null, "no delivery offered");
  assert.equal(O.onwardQuote(500n * U, null), null, "Circle's price unread: nothing is offered");
  assert.equal(O.onwardQuote(0n, toArc), null);
  // only fast delivers: fast, with its transfer fee counted as Circle's
  const fastOnly = fees([{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 50000, med: 50000, high: 50000 } }, { finalityThreshold: 2000, minimumFee: 0 }]);
  const f = O.onwardQuote(1000n * U, fastOnly);
  assert.equal(f.mode, "fast");
  assert.equal(f.circleTransferFee, C.maxFeeFor(1000n * U, 1));
  assert.equal(f.receive, 1000n * U - f.circleTransferFee - 55000n);
});

test("the page's words follow the chains: paid after HyperEVM, arrived after Circle, a refund ends it", () => {
  const line = (step) => O.onwardLine({ step, toName: "Base" });
  assert.match(line("waiting"), /waiting for the payout on HyperEVM/);
  assert.match(line("paid"), /paid on HyperEVM, no fee\. Step 2 of 2: send it to Base/);
  assert.match(line("delivering"), /Circle is delivering it on Base/);
  assert.equal(line("arrived"), "Arrived on Base.");
  assert.match(line("refunded"), /came back to your Elysium wallet\. Nothing else was sent/);
  assert.deepEqual(["opening", "waiting", "paid", "burning", "delivering", "arrived", "refunded"].filter(O.onwardDone), ["arrived", "refunded"]);
});

test("wiring: flag-gated in the bridge, no UniPad fee on the burn, Circle's fee named as Circle's, gas checked first", () => {
  const ub = read("components/UnifiedBridge.tsx");
  assert.match(ub, /onwardEligible\(\{ on: elysiumOnwardOn\(\), dir: ely\.leg\.dir, fromSymbol: ely\.leg\.symbol, toSymbol: to\.symbol, toChainId: to\.chainId, toVm: to\.vm, toIsCctpLane: to\.isArc \|\| isCctpLane\(to\.chainId\), reserveOn: elyFreeOn \}\)/);
  assert.ok(ub.indexOf("onwardEligible({") > ub.indexOf("if (!ely.twoStep) return card;") && ub.indexOf("onwardEligible({") < ub.indexOf("if (!legEl) return null;", ub.indexOf("if (!ely.twoStep) return card;")), "only inside the Elysium two-step, before the ordinary two steps");
  const c = read("components/bridge/ElysiumUsdcOnward.tsx");
  assert.match(c, /skipPlatformFee: true,/, "the ordinary bridge fee is not charged on this route");
  assert.match(c, /forward: true,/, "Circle delivers: no gas needed on the destination");
  assert.match(c, /recipient: address as Address/, "to the user's own address");
  assert.match(c, /openFastExit\(amountRaw, address, /, "step 1 pays the user's OWN address on HyperEVM");
  assert.match(c, /if \(!address \|\| !quote \|\| cover\.cover !== "instant" \|\| !gasOk\) return;/, "never started unless the reserve covers it, Circle delivers, and step 2's gas is there");
  assert.match(c, /await fetchFees\(hop\.domain, dst\.domain, true\)/, "Circle's price is re-read at the moment of signing");
  assert.match(c, /s\.minted === true \|\| forwardPhase\(s\.forwardState\) === "delivered" \|\| s\.forwardTxHash/, "arrived only on Circle's or the destination's word");
  assert.match(c, /UniPad 0 · Circle \$\{formatUsdc\(quote\.maxFee\)\} USDC/, "the fee line names whose fee it is");
  assert.doesNotMatch(c + read("lib/bridge/elysiumOnward.ts"), /[–—]/, "no em/en dashes in the copy");
});
