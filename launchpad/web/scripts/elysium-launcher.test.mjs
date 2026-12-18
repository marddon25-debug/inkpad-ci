// The Elysium launch page's labels and pair-picker grouping (app/(site)/create/page.tsx on elysium.unipad.club).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { elysiumHypeLabel } = await import("../lib/elysium/launchLabels.ts");
const { pairingGroupOf } = await import("../lib/pairing.ts");
const { pairLogo } = await import("../lib/pairLogos.ts");

const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";

test("Elysium's launch page shows its wrapped base (WHYPE) as HYPE; nothing else is relabelled", () => {
  assert.equal(elysiumHypeLabel("elysium-mainnet", true, "0xBA876237B0F021A6C6D852D6C26E107997CC5E81", WHYPE), true);
  assert.equal(elysiumHypeLabel("elysium-mainnet", true, "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", WHYPE), false); // USDC
  assert.equal(elysiumHypeLabel("base-mainnet", true, WHYPE, WHYPE), false); // other chains keep WETH etc.
  assert.equal(elysiumHypeLabel("elysium-mainnet", false, WHYPE, WHYPE), false);
  assert.equal(elysiumHypeLabel("elysium-mainnet", true, WHYPE, ""), false);
});

test("Uni stocks group as stocks on Elysium's pair picker (they did only on Arc)", () => {
  assert.equal(pairingGroupOf("elysium-mainnet", "UniTSLA"), "stock");
  assert.equal(pairingGroupOf("elysium-mainnet", "USDC"), "stable");
  assert.equal(pairingGroupOf("elysium-mainnet", "HYPE"), "major");
});

test("HYPE (and WHYPE) carry Hyperliquid's mark in the picker", () => {
  assert.match(pairLogo("HYPE"), /hyperliquid\.jpg$/);
  assert.equal(pairLogo("WHYPE"), pairLogo("HYPE"));
});
