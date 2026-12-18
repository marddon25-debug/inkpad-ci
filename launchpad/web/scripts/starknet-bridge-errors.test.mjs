// The bridge's error sentences (lib/starknet/bridgeErrors.ts): every sentence the server says (both directions) maps
// to a dictionary key with its numbers, in 13 languages; unknown values read "-"; the stable offered instead of a coin
// that can't arrive; the status read back-off. The server sentences are read from the source, so a reworded one
// fails here instead of silently showing English.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const E = await import("../lib/starknet/bridgeErrors.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const t = (en, vars) => en.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
const key = (m) => E.bridgeErrorKey(m)?.key ?? null;

test("rate limited: Layerswap's 429 / our budget, and our per-connection limit", () => {
  assert.equal(key("the bridge is busy right now - try again in a minute"), E.BRIDGE_ERROR_KEYS[0]);
  assert.equal(key("bridge: the bridge is busy right now - try again in a minute"), E.BRIDGE_ERROR_KEYS[0]);
  assert.equal(key("too many bridge requests from this connection - wait a minute and try again"), E.BRIDGE_ERROR_KEYS[1]);
  assert.equal(key("slow down"), E.BRIDGE_ERROR_KEYS[1]);
});

test("below min / above max keep the numbers and the token (and the swapped-from token)", () => {
  assert.deepEqual(E.bridgeErrorKey("too small to bridge - the minimum is 0.5 USDC"), { key: "Too small to bridge: the minimum is {min} {token}.", vars: { min: "0.5", token: "USDC" } });
  assert.deepEqual(E.bridgeErrorKey("too large to bridge in one go - the maximum is 58736 USDC"), { key: "Too large to bridge in one go: the maximum is {max} {token}.", vars: { max: "58736", token: "USDC" } });
  assert.deepEqual(E.bridgeErrorKey("too small to bridge - the minimum is 0.028 USDC (after swapping your STRK)"), { key: "Too small to bridge: the minimum is {min} {token} (after swapping your {from}).", vars: { min: "0.028", token: "USDC", from: "STRK" } });
  // Layerswap's number without a unit: "-", never "undefined"
  assert.equal(E.bridgeErrorText(t, "too small to bridge - the minimum is 0.5"), "Too small to bridge: the minimum is 0.5 -.");
});

test("no route, provider down, CCTP fallback, the stable instead, safety check", () => {
  assert.equal(key("Layerswap isn't routing this right now - try again in a few minutes"), "Layerswap isn't routing this right now. Try again in a few minutes.");
  assert.deepEqual(E.bridgeErrorKey("Layerswap isn't routing ETH to Base right now - receive USDC instead (Circle CCTP is working), or try again in a few minutes")?.vars, { token: "ETH", network: "Base" });
  assert.deepEqual(E.bridgeErrorKey("BNB can't be delivered on BSC from Starknet right now - receive USDC instead"), { key: "{token} can't be delivered on {network} from Starknet right now. Receive {alt} instead.", vars: { token: "BNB", network: "BSC", alt: "USDC" } });
  assert.equal(key("couldn't reach the bridge - try again"), "Layerswap isn't answering right now. Try again in a few minutes.");
  assert.deepEqual(E.bridgeErrorKey("no route from BNB on BNB Chain to STRK right now - try another token or amount")?.vars, { from: "BNB", chain: "BNB Chain", to: "STRK" });
  assert.equal(key("BNB can't be sent there from Starknet - pick another token to receive"), "{token} can't be sent there from Starknet. Pick another token to receive.");
  assert.equal(key("no route right now - try another token or amount"), "No route right now. Try another token or amount.");
  assert.equal(key("the bridges are slow to answer - try again"), "The bridges are slow to answer. Try again.");
  assert.equal(key("Layerswap is slow to answer"), "The bridges are slow to answer. Try again.");
  assert.deepEqual(E.bridgeErrorKey("the bridge's deposit didn't check out (swap minimum) - nothing was sent")?.vars, { why: "swap minimum" });
  assert.deepEqual(E.bridgeErrorKey("the swap didn't check out (swap recipient) - nothing was sent")?.vars, { why: "swap recipient" });
  // anything else is shown as the server said it
  assert.equal(E.bridgeErrorKey("not enough STRK in this wallet"), null);
  assert.equal(E.bridgeErrorText(t, "bridge: not enough STRK in this wallet"), "not enough STRK in this wallet");
});

test("the server still says each mapped sentence (bridge.ts, bridgeOut.ts, bridgeFallback.ts, router.ts, the API routes)", () => {
  const src = ["lib/server/starknet/bridge.ts", "lib/server/starknet/bridgeOut.ts", "lib/starknet/bridgeFallback.ts", "lib/server/starknet/router.ts", "app/api/starknet/bridge/route.ts", "app/api/starknet/route/route.ts"].map(read).join("\n");
  for (const s of ["the bridge is busy right now - try again in a minute", "too many bridge requests from this connection - wait a minute and try again", "too small to bridge - the minimum is", "too large to bridge in one go - the maximum is",
    "Layerswap isn't routing this right now - try again in a few minutes", "right now - receive USDC instead (Circle CCTP is working)", "from Starknet right now - receive ${suggest} instead", "couldn't reach the bridge - try again",
    "right now - try another token or amount", "can't be sent there from Starknet - pick another token to receive", "no route right now - try another token or amount", "the bridges are slow to answer - try again",
    "the bridge's deposit didn't check out (${why}) - nothing was sent", "the swap didn't check out (${why}) - nothing was sent"])
    assert.ok(src.includes(s), s);
});

test("every key is in the dictionaries (13 languages), placeholders kept", async () => {
  const keys = new Set(JSON.parse(read("lib/i18n/dict/keys.json")));
  for (const k of E.BRIDGE_ERROR_KEYS) assert.ok(keys.has(k), k);
  for (const c of ["zh", "es", "ar", "fa", "vi", "ru", "tr", "ko", "ja", "fr", "pt", "id", "hi"]) {
    const d = (await import(`../lib/i18n/dict/${c}.ts`)).default;
    for (const k of E.BRIDGE_ERROR_KEYS) {
      assert.ok(d[k], `${c}: ${k}`);
      const ph = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
      assert.equal(ph(d[k]), ph(k), `${c}: ${k}`);
    }
  }
});

test("stableInstead: a stable that arrives there, never the coin asked for, none for a stable", () => {
  assert.equal(E.stableInstead("BNB", ["USDT", "USDC", "ETH"]), "USDC");
  assert.equal(E.stableInstead("BNB", ["USDT", "ETH"]), "USDT");
  assert.equal(E.stableInstead("SOL", ["USDG"]), undefined);
  assert.equal(E.stableInstead("USDT", ["USDC"]), undefined);
  assert.equal(E.stableInstead("ETH", ["USDT0", "ETH"]), "USDT0");
});

test("statusDelay: 4 s for a minute, then slower, never above 30 s", () => {
  assert.equal(E.statusDelay(0), 4000);
  assert.equal(E.statusDelay(14), 4000);
  assert.ok(E.statusDelay(15) > 4000);
  for (let k = 15; k < 100; k++) assert.ok(E.statusDelay(k) >= E.statusDelay(k - 1) && E.statusDelay(k) <= 30_000);
  assert.equal(E.statusDelay(500), 30_000);
  assert.equal(E.statusDelay(NaN), 4000);
  // the whole first 15 minutes cost at most ~60 reads (was 225 at 4 s)
  let ms = 0, n = 0;
  while (ms < 15 * 60_000) { ms += E.statusDelay(n); n++; }
  assert.ok(n <= 60, `${n}`);
});

test("wired: both bridge screens show errors through BridgeError, the engines back off", () => {
  for (const f of ["components/starknet/BridgeOut.tsx", "components/starknet/BridgeAny.tsx"]) assert.match(read(f), /<BridgeError /, f);
  assert.match(read("components/starknet/bridgeOutEngine.ts"), /statusDelay\(/);
  assert.match(read("components/starknet/bridgeInEngine.ts"), /statusDelay\(/);
  assert.doesNotMatch(read("components/starknet/bridgeOutEngine.ts"), /setInterval/);
});
