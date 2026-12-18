// INK Launcher bridge fee: node --test scripts/inkpad-bridge-fee.test.mjs
// Rule (owner): a bridge platform fee is either OFF or paid to INK Launcher's own fee wallet. Never anyone else's.
// The recipient comes only from the build's env (lib/bridge/fee.ts fails closed when it is unset), so this reads the
// INK build settings exactly as the image and the CI build use them and asserts what the code would then pay.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
const file = ["../../../ink-host/ink.build.env", "../../host/ink.build.env"].map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u));
const env = {};
if (file) for (const l of fs.readFileSync(file, "utf8").split("\n")) { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()); if (m) env[m[1]] = m[2]; }
for (const k of ["NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT", "NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT_SOL", "NEXT_PUBLIC_BRIDGE_FEE_BPS", "LIFI_FEE_INTEGRATOR"]) {
  if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
}
const F = await import("../lib/bridge/fee.ts");
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

test("the INK build settings were found", () => assert.ok(file, "ink.build.env"));

test("bridge fee recipient is INK Launcher's fee wallet, or the fee is off", () => {
  const r = F.bridgeFeeRecipient();
  console.log(`bridge fee recipient in the INK build: ${r ?? "none (fee off)"}; rate setting: ${env.NEXT_PUBLIC_BRIDGE_FEE_BPS ?? "unset"}`);
  assert.ok(r === null || same(r, FEE_WALLET), `recipient ${r}`);
  const app = F.relayAppFees(false);
  assert.ok(app === undefined || (app.length === 1 && same(app[0].recipient, FEE_WALLET)), "Relay app fee recipient");
  if (r === null) assert.equal(app, undefined, "no recipient means no Relay fee is asked for");
});

test("no Solana fee wallet and no LI.FI fee account unless the owner names one", () => {
  assert.equal(F.bridgeFeeRecipientSolana(), null);
  assert.equal(F.lifiFeeIntegrator(), null);
  assert.equal(F.lifiFeeShare(false), 0);
});

test("a wrong or zero address can never become the recipient", () => {
  assert.equal(F.bridgeFeeRecipientEvm("0x0000000000000000000000000000000000000000"), null);
  assert.equal(F.bridgeFeeRecipientEvm("0xA6274c9b22C127143B201294EDdc51C344444444"), null); // bad checksum
  assert.ok(same(F.bridgeFeeRecipientEvm(FEE_WALLET), FEE_WALLET));
});
