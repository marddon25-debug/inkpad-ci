// The direct pool sell fallback for the LIVE pad v3 routers (Arc audit F-1 class, 2026-10-16): offered only
// after the ROUTER's own sell simulation failed, only where the quote asset can blocklist a fee recipient
// (non-native quotes, and Arc whose base IS USDC) and a swap layer exists; the user is told it skips the
// creator's sell tax. Also: pad v3.2 tokens pay no app fee on top of their on-chain platform fee. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const r = await import("../lib/directSellRules.ts");
const { CHAINS } = await import("../lib/chains.ts");

const chain = (key) => CHAINS.find((c) => c.key === key);

test("eligible: a USDC/USDT-quoted token on a chain with a swap layer; never the wrapped native; Arc always", () => {
  const base = chain("base-mainnet");
  assert.ok(base, "base-mainnet config");
  if (base.contracts.swapRouter) {
    assert.equal(r.directSellEligible(base, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), true, "USDC on Base");
    assert.equal(r.directSellEligible(base, base.contracts.weth), false, "WETH-quoted: the router failure is not a blocklist");
  }
  const arc = CHAINS.find((c) => c.key === "arc" || c.key.startsWith("arc-"));
  if (arc && arc.contracts.swapRouter && arc.contracts.quoter) assert.equal(r.directSellEligible(arc, arc.contracts.weth), true, "Arc: base is USDC");
  const noLayer = { ...base, contracts: { ...base.contracts, swapRouter: "", quoter: "" } };
  assert.equal(r.directSellEligible(noLayer, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), false, "no swap layer, nothing to offer");
});

test("the error and the note say plainly that the route skips the creator's sell tax", () => {
  const e = new r.RouterSellBlocked("base-mainnet", "0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002", "Blocked address");
  assert.equal(e.name, "RouterSellBlocked");
  assert.match(e.message, /skips the creator's sell tax/);
  assert.match(r.DIRECT_SELL_NOTE, /skips the creator's sell tax/);
});

test("the trade flow throws it ONLY from the router sell after its simulation failed, and the panel offers the direct sell", () => {
  const exec = readFileSync(new URL("../lib/client/exec.ts", import.meta.url), "utf8");
  const i = exec.indexOf("throw new RouterSellBlocked(");
  assert.ok(i > 0, "exec.ts throws RouterSellBlocked");
  const ctx = exec.slice(Math.max(0, i - 900), i);
  assert.match(ctx, /expectedOut = await bindingOut\(c, "sell", amt, owner\)/, "only after the router's sell simulation");
  assert.match(ctx, /!c\.onCurve && !c\.onPair && !c\.onV4 && !c\.directV2/, "only on the LaunchRouter path");
  const panel = readFileSync(new URL("../components/TradePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /e instanceof RouterSellBlocked/);
  assert.match(panel, /directPoolSellClient\(/);
  assert.match(panel, /DIRECT_SELL_NOTE/);
});

test("app fee: charged by default on every swap; the v3.2 skip only behind NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN=1", () => {
  const exec = readFileSync(new URL("../lib/client/exec.ts", import.meta.url), "utf8");
  assert.match(exec, /function onchainFeeVenue\(c: TradeCtx\): boolean \{\s*return c\.onCurve \|\| \(SKIP_APP_FEE_ONCHAIN && c\.v32 && \(c\.onPair \|\| c\.onV4\)\);/);
  assert.equal((exec.match(/appFeeBpsForVenue\(onchainFeeVenue\(c\)\)/g) ?? []).length, 3, "every app-fee site uses it");
  const flag = readFileSync(new URL("../lib/onchainFeeFlag.ts", import.meta.url), "utf8");
  assert.match(flag, /return process\.env\.NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN === "1";/, "on only when set to exactly 1");
});

test("the flag is off unless set to exactly 1", async () => {
  const prev = process.env.NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN;
  delete process.env.NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN;
  const m = await import("../lib/onchainFeeFlag.ts");
  assert.equal(m.SKIP_APP_FEE_ONCHAIN, false);
  if (prev !== undefined) process.env.NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN = prev;
});
