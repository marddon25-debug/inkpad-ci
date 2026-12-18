// Records, from the LIVE chains (read-only), what the anti-snipe code would be shown for tokens of the CURRENT pads
// on Arc, Robinhood Chain and BNB Chain: each token's getLaunch tax fields, its own antiSnipe() answer, and whether
// the pad has the quote-side caps at all. scripts/antisnipe-dormancy.test.mjs pins the result offline.
//   node --experimental-strip-types scripts/antisnipe-dormancy-collect.mjs
import { register } from "node:module";
import { writeFileSync } from "node:fs";
import { createPublicClient, http, parseAbi } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const chains = await import("../lib/chains.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const { legacyLaunchpadAbi } = await import("../lib/padShape.ts");
const { padsOf } = await import("../lib/padWiring.ts");
const abi = parseAbi(["function allTokens(uint256) view returns (address)", "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)", "function MAX_CURVE_LAUNCH_TAX() view returns (uint16)", "function MAX_LAUNCH_TAX() view returns (uint16)", "function MAX_LAUNCH_TAX_DURATION() view returns (uint32)"]);
const out = { collectedAt: new Date().toISOString(), chains: {} };
for (const key of ["arc-mainnet", "robinhood", "bsc-mainnet"]) {
  const cfg = chains.venueChainCatalog().find((c) => c.key === key);
  const pad = cfg.contracts.launchpad;
  const c = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: 30000, retryCount: 3 }) });
  const rd = (address, a, functionName, args = []) => c.readContract({ address, abi: a, functionName, args });
  const reverted = (e) => /revert|returned no data/i.test(String(e?.shortMessage ?? e?.message));
  const quoteSideCaps = await rd(pad, abi, "MAX_CURVE_LAUNCH_TAX").then((v) => Number(v), (e) => { if (!reverted(e)) throw e; return null; });
  const maxTax = await rd(pad, abi, "MAX_LAUNCH_TAX").then(Number, () => null), maxDur = await rd(pad, abi, "MAX_LAUNCH_TAX_DURATION").then(Number, () => null);
  // every pad of the chain, current first (the current Robinhood and BNB Chain pads have launched nothing yet);
  // a pad has no length getter: allTokens(i) reverts past the end
  const tokens = [];
  let n = 0;
  for (const p of padsOf(cfg)) {
    for (let i = 0; i < 120; i++) {
      const token = await rd(p, abi, "allTokens", [BigInt(i)]).catch((e) => { if (!reverted(e)) throw e; return null; });
      if (!token) break;
      n++;
      const st = await rd(p, launchpadAbi, "getLaunch", [token]).catch(() => rd(p, legacyLaunchpadAbi, "getLaunch", [token]).catch(() => null));
      if (!st) continue;
      const snipe = await rd(token, abi, "antiSnipe").then((v) => v.map((x) => x.toString()), (e) => (reverted(e) ? null : "unread"));
      if (snipe === "unread") continue;
      tokens.push({ token, pad: p, mode: Number(st.mode), graduated: st.graduated, baseTaxBps: Number(st.baseTaxBps), launchTaxBps: Number(st.launchTaxBps), launchTaxDuration: Number(st.launchTaxDuration), snipe });
    }
  }
  const elevated = tokens.filter((t) => t.launchTaxBps > t.baseTaxBps);
  const keep = [...elevated, ...tokens.filter((t) => t.launchTaxBps <= t.baseTaxBps).slice(0, 12)];
  out.chains[key] = { chainId: cfg.chainId, pad, quoteSideCaps, maxLaunchTaxBps: maxTax, maxLaunchTaxDuration: maxDur, tokensOnPad: n, scanned: tokens.length, tokens: keep };
  console.log(key, "pad", pad, "tokens", n, "scanned", tokens.length, "with an elevated launch tax", elevated.length, "curve+elevated+live", elevated.filter((t) => t.mode === 1 && !t.graduated).length, "quote-side caps", quoteSideCaps, "max", maxTax, maxDur);
}
writeFileSync(new URL("./fixtures/antisnipe-dormancy.json", import.meta.url), JSON.stringify(out, null, 1));
