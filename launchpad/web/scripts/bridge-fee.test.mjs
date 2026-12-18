// The unified bridge's ONE platform-fee config, shared by all three engines (CCTP / Relay /
// LI.FI). Pure + offline: it only parses env and builds the per-engine fee descriptors. The
// live-quote proof that Relay's `appFees` actually charges 1% to the 4444 wallet is recorded in
// the agent's report (api.relay.link, 2026-10-22); this locks the wiring those quotes validated.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const FOUR = "0xa6274c9b22C127143B201294EDdc51C344444444"; // the platform-owner "4444" wallet
const SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const load = async () => import("../lib/bridge/fee.ts");

// ── the rate ──────────────────────────────────────────────────────────────────────────────
test("the rate defaults to 1.1% (110 bps, since 2026-10-29) and parses operator settings, failing to the default", async () => {
  const { parseBridgeFeeBps, BRIDGE_FEE_DEFAULT_BPS, BRIDGE_FEE_MAX_BPS } = await load();
  assert.equal(BRIDGE_FEE_DEFAULT_BPS, 110);
  assert.equal(parseBridgeFeeBps(undefined), 110);
  assert.equal(parseBridgeFeeBps(""), 110);
  assert.equal(parseBridgeFeeBps("110"), 110, "prod's fly/starkpad.build.env value");
  assert.equal(parseBridgeFeeBps("100"), 100);
  assert.equal(parseBridgeFeeBps("250"), 250);
  assert.equal(parseBridgeFeeBps(110), 110);
  assert.equal(parseBridgeFeeBps("0"), 0, "an explicit 0 disables the fee");
  assert.equal(parseBridgeFeeBps(String(BRIDGE_FEE_MAX_BPS + 1)), 110, "over the ceiling -> default, never a huge fee");
  assert.equal(parseBridgeFeeBps("-5"), 110);
  assert.equal(parseBridgeFeeBps("1.5"), 110);
  assert.equal(parseBridgeFeeBps("abc"), 110);
});

test("at 1.1%: the referrer's 20% is 22 bps, the fee on 100 USDC is 1.10, the label reads 1.1%", async () => {
  const { bridgeReferralBps, bridgeFeeOf, bridgeFeeLabel, bridgeReferralShareLabel, relayAppFees } = await load();
  assert.equal(bridgeReferralBps(110), 22);
  assert.equal(bridgeReferralShareLabel(22, 110), "20%");
  assert.equal(bridgeFeeOf(100_000000n, 110), 1_100000n);
  assert.equal(bridgeFeeLabel(110), "1.1%");
  const prev = { bps: process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS, to: process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT };
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "110"; process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = "0xa6274c9b22c127143b201294eddc51c344444444";
  try { assert.deepEqual(relayAppFees(), [{ recipient: "0xa6274c9b22c127143b201294eddc51c344444444", fee: "110" }], "Relay's appFees carry the live rate"); }
  finally {
    if (prev.bps === undefined) delete process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS; else process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = prev.bps;
    if (prev.to === undefined) delete process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT; else process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = prev.to;
  }
});

test("the label reads honestly", async () => {
  const { bridgeFeeLabel } = await load();
  assert.equal(bridgeFeeLabel(110), "1.1%");
  assert.equal(bridgeFeeLabel(100), "1%");
  assert.equal(bridgeFeeLabel(30), "0.3%");
  assert.equal(bridgeFeeLabel(25), "0.25%");
});

test("the fee amount rounds DOWN and never exceeds the rate; fail-closed on bad inputs", async () => {
  const { bridgeFeeOf } = await load();
  assert.equal(bridgeFeeOf(100_000000n, 100), 1_000000n, "1% of 100 USDC (6dp) = 1.0");
  assert.equal(bridgeFeeOf(999n, 100), 9n, "rounds down");
  assert.equal(bridgeFeeOf(0n, 100), 0n);
  assert.equal(bridgeFeeOf(100n, 0), 0n, "0 bps -> no fee");
  assert.equal(bridgeFeeOf(100n, 99999), 0n, "out-of-range bps -> no fee, not a wrong one");
});

// ── the recipient (fail closed) ─────────────────────────────────────────────────────────────
test("the EVM recipient is the 4444 wallet, lowercased; garbage/zero/bad-checksum => null", async () => {
  const { bridgeFeeRecipientEvm } = await load();
  assert.equal(bridgeFeeRecipientEvm(FOUR), FOUR.toLowerCase());
  assert.equal(bridgeFeeRecipientEvm(FOUR.toLowerCase()), FOUR.toLowerCase(), "all-lowercase has no checksum to fail");
  assert.equal(bridgeFeeRecipientEvm(""), null);
  assert.equal(bridgeFeeRecipientEvm(undefined), null);
  assert.equal(bridgeFeeRecipientEvm("0x" + "0".repeat(40)), null, "zero address is never a recipient");
  assert.equal(bridgeFeeRecipientEvm("0xnothex"), null);
  // one wrong character in a mixed-case address breaks EIP-55 -> null, never a fee to a wrong wallet
  assert.equal(bridgeFeeRecipientEvm("0xA6274c9b22C127143B201294EDdc51C344444444"), null);
});

test("the Solana recipient accepts only base58, else null", async () => {
  const { bridgeFeeRecipientSol } = await load();
  assert.equal(bridgeFeeRecipientSol(SOL), SOL);
  assert.equal(bridgeFeeRecipientSol(""), null);
  assert.equal(bridgeFeeRecipientSol("0x1234"), null);
});

// ── per-engine descriptors (read from env) — Relay requires an EVM app-fee recipient on EVERY route ──
test("Relay appFees: always the 4444 EVM wallet (Relay rejects a non-EVM recipient), fee in bps", async () => {
  const { relayAppFees } = await load();
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "100";
  process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = FOUR;
  // One EVM recipient for all routes (EVM-origin and Solana-origin alike): Relay collects the fee
  // from the origin currency and settles it to this EVM address itself.
  assert.deepEqual(relayAppFees(), [{ recipient: FOUR.toLowerCase(), fee: "100" }], "always -> 4444, fee in bps");
});

test("Relay appFees fail closed when the recipient is missing or the rate is 0", async () => {
  const { relayAppFees } = await load();
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "100";
  delete process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT;
  assert.equal(relayAppFees("evm"), undefined, "no recipient -> no appFees");
  process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = FOUR;
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "0";
  assert.equal(relayAppFees("evm"), undefined, "0 bps -> no appFees");
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "100"; // restore for other tests
});

test("LI.FI fee share is off until a fee integrator is configured, then equals the rate", async () => {
  const { lifiFeeShare, lifiFeeIntegrator } = await load();
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "100";
  delete process.env.LIFI_FEE_INTEGRATOR;
  assert.equal(lifiFeeShare(), 0, "no fee integrator -> send no fee param, so LI.FI bridging never breaks");
  process.env.LIFI_FEE_INTEGRATOR = "pad";
  assert.equal(lifiFeeShare(), 0.01, "1% as a 0..1 share");
  assert.equal(lifiFeeIntegrator(), "pad");
  delete process.env.LIFI_FEE_INTEGRATOR;
});

// ── the owner's wallets bridge free (owner 2026-11-09: "zero fee for the bridge" for the 4444 wallet) ──
test("the 4444 fee wallet pays no UniPad bridge fee; any other wallet pays the normal fee; a spoofed quote stays charged", async () => {
  process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS = "110";
  process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = FOUR;
  process.env.LIFI_FEE_INTEGRATOR = "unipad-fee";
  const { relayAppFees, lifiFeeShare, BRIDGE_FEE_WAIVED_LABEL } = await load();
  const { bridgeFeeWaived } = await import("../lib/bridge/feeWaiver.ts");
  const OTHER = "0x1111111111111111111111111111111111111111";
  const lower = FOUR.toLowerCase();
  // fee wallet -> fee wallet (any case): free on every engine the server builds
  assert.equal(bridgeFeeWaived(FOUR, lower), true);
  assert.equal(relayAppFees(bridgeFeeWaived(FOUR, lower)), undefined, "no Relay appFees");
  assert.equal(lifiFeeShare(bridgeFeeWaived(lower, FOUR)), 0, "no LI.FI integrator fee");
  // any other wallet: the normal 1.1%
  assert.equal(bridgeFeeWaived(OTHER, OTHER), false);
  assert.deepEqual(relayAppFees(bridgeFeeWaived(OTHER, OTHER)), [{ recipient: lower, fee: "110" }]);
  assert.equal(lifiFeeShare(bridgeFeeWaived(OTHER, OTHER)), 0.011);
  assert.deepEqual(relayAppFees(), [{ recipient: lower, fee: "110" }], "not waived: the normal fee");
  // a quote spoofed "as 4444" but delivering elsewhere is charged (the server can't prove who signs)
  assert.equal(bridgeFeeWaived(FOUR, OTHER), false);
  assert.deepEqual(relayAppFees(bridgeFeeWaived(FOUR, OTHER)), [{ recipient: lower, fee: "110" }]);
  assert.equal(lifiFeeShare(bridgeFeeWaived(FOUR, OTHER)), 0.011);
  assert.equal(bridgeFeeWaived(FOUR, null), false, "unknown recipient: charged");
  assert.equal(bridgeFeeWaived(null), false);
  // the fee the sender signs itself (CCTP's fee transfer): the sender alone decides
  assert.equal(bridgeFeeWaived(FOUR), true);
  assert.equal(bridgeFeeWaived(OTHER), false);
  assert.equal(BRIDGE_FEE_WAIVED_LABEL, "0 (fee wallet)");
  // owner 2026-11-09 "Only 4444, any destination": a sign-in session proving the sender frees ANY recipient
  const { sessionProves } = await import("../lib/bridge/feeWaiver.ts");
  assert.equal(sessionProves(lower, FOUR), true, "session wallet = sender (any case)");
  assert.equal(bridgeFeeWaived(FOUR, OTHER, sessionProves(lower, FOUR)), true, "signed-in fee wallet -> any address: free");
  assert.equal(relayAppFees(bridgeFeeWaived(FOUR, OTHER, sessionProves(lower, FOUR))), undefined);
  assert.equal(sessionProves(null, FOUR), false, "no session: not proven");
  assert.equal(sessionProves(OTHER, FOUR), false, "someone else's session proves nothing");
  assert.equal(bridgeFeeWaived(FOUR, OTHER, sessionProves(OTHER, FOUR)), false);
  assert.equal(bridgeFeeWaived(OTHER, OTHER, sessionProves(OTHER, OTHER)), false, "a signed-in ordinary wallet still pays");
  delete process.env.LIFI_FEE_INTEGRATOR;
});

test("every bridge fee point asks bridgeFeeWaived with the real sender (and recipient where the server builds the fee)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  assert.match(src("lib/server/relay.ts"), /feeWaived = !bundleFund && bridgeFeeWaived\(user, recipient, sessionProves\(sessionWallet, user\)\)/);
  assert.match(src("app/api/relay/route.ts"), /quoteRelayTransfer\(b, await sessionFrom\(req\)\)/);
  assert.match(src("lib/client/relay.ts"), /feeWalletSession\(p\.user\)/);
  assert.match(src("lib/client/assetBridge.ts"), /feeWalletSession\(input\.fromAddress\)/);
  assert.match(src("app/api/bridge/route.ts"), /feeWaived = bridgeFeeWaived\(fromAddress, toAddress, sessionProves\(await sessionFrom\(req\), fromAddress\)\);\n\s*const feeShare = lifiFeeShare\(feeWaived\)/);
  assert.match(src("app/api/bridge/route.ts"), /&waived=\$\{feeWaived\}/, "a waived quote never shares a memo with a charged one");
  assert.match(src("app/api/sui/bridge/route.ts"), /lifiFeeShare\(bridgeFeeWaived\(pair\.from, pair\.to\)\)/);
  assert.match(src("lib/client/cctpBridge.ts"), /quoteFee\(i\.amount, owner\)/);
  assert.match(src("lib/client/suiCctpBridge.ts"), /!bridgeFeeWaived\(pairs\[i\]\.from\)/);
  assert.match(src("app/api/referral/route.ts"), /if \(bridgeFeeWaived\(trader\)\)/);
  for (const f of ["components/RelayBridge.tsx", "components/AssetBridge.tsx", "components/ArcBridge.tsx"]) assert.match(src(f), /BRIDGE_FEE_WAIVED_LABEL/, f);
});

test("leaving Elysium through Relay carries no UniPad fee for anyone (Relay alone charges ~2-3% there)", async () => {
  const { RELAY_FEE_FREE_ORIGINS, BRIDGE_FEE_FREE_ROUTE_LABEL } = await load();
  assert.ok(RELAY_FEE_FREE_ORIGINS.has(99901), "Elysium");
  assert.ok(!RELAY_FEE_FREE_ORIGINS.has(999) && !RELAY_FEE_FREE_ORIGINS.has(5042) && !RELAY_FEE_FREE_ORIGINS.has(8453), "everywhere else keeps the fee");
  assert.match(BRIDGE_FEE_FREE_ROUTE_LABEL, /^0 /);
  const { readFileSync } = await import("node:fs");
  const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  assert.match(src("lib/server/relay.ts"), /routeFree = !bundleFund && RELAY_FEE_FREE_ORIGINS\.has\(origin\.chainId\)/);
  assert.match(src("lib/server/relay.ts"), /relayAppFees\(feeWaived \|\| routeFree\)/);
  assert.doesNotMatch(src("components/UnifiedBridge.tsx"), /~1% fee/, "the old label understated Relay's real ~2-3%");
  assert.match(src("components/UnifiedBridge.tsx"), /no UniPad fee/);
});
