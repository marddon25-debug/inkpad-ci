// Bridge origin transactions on Arc go out at priority fee 0 and are simulated first.
// Measured 2026-10-28 (Arc tx 0x273d579d…dfc2): a Relay route through a KyberSwap CLPool whose
// swap hook reverts "IG" on any tipped transaction failed with the wallet's 2 gwei tip and passed
// at tip 0 in the same state. Source-level: the signing paths need a live wallet to run.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("Arc sends at tip 0 with a 2x base-fee cap; other chains keep the wallet's fees", () => {
  const s = src("lib/client/bridgeSendFees.ts");
  assert.match(s, /chainId !== ARC_CHAIN_ID\) return \{\}/);
  assert.match(s, /maxFeePerGas: base \* 2n, maxPriorityFeePerGas: 0n/);
  assert.match(s, /await call\(wagmiConfig, \{[^}]*\.\.\.p\.fees/);
});

test("every bridge origin tx is simulated with its send fees, then sent with them (lib/client/bridgeTx.ts)", () => {
  const s = src("lib/client/bridgeTx.ts");
  assert.match(s, /const fees = await bridgeSendFees\(p\.chainId\)/);
  assert.match(s, /await preflightSend\(\{ chainId: p\.chainId, account: p\.account, to: p\.to, data: p\.data, value: p\.value, fees \}\)/);
  assert.match(s, /const req = \{ to: p\.to, data: p\.data, value: p\.value, \.\.\.fees \}/);
});
