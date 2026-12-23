// The bridge offers a network only when the wallet setup of INK's build (lib/wagmi.ts) knows it: one it does not know can
// neither be read nor switched to, and the page would say "Finding the best route" for ever.
//   node --test --experimental-strip-types scripts/inkpad-networks.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
Object.assign(process.env, { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun,www.inklauncher.fun", NEXT_PUBLIC_WALLET_CHAINS: "ink,ethereum,base,arbitrum,optimism" });
register(new URL("./inkpad-server-hook.mjs", import.meta.url));

test("every network of the bridge is one the wallet setup knows, with a node and the same coin for gas", async () => {
  const { INK, OTHERS } = await import("../lib/inkpad/bridge/chains.ts"), { wagmiConfig } = await import("../lib/wagmi.ts");
  const known = new Map(wagmiConfig.chains.map((c) => [c.id, c]));
  for (const c of [INK, ...OTHERS]) {
    const k = known.get(c.id);
    assert.ok(k, `${c.name} (${c.id}) is not known to the wallet setup`);
    assert.match(k.rpcUrls.default.http[0], /^https:\/\//, `${c.name} has no node`);
    assert.equal(k.nativeCurrency.symbol, c.gas, `${c.name} pays gas in ${c.gas}`);
  }
});
