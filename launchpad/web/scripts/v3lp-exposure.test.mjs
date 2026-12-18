// V3/LP on the create page (lib/v3lpExposure.ts, audit A-1): hidden on every pad without the fix; on Robinhood Chain and
// BNB Chain offered only when the pad switch (lib/padNext.ts) has made its new pad the chain's active pad AND the listing
// switch (NEXT_PUBLIC_LAUNCH_EXTRA) lists the chain. Arc, Elysium and the other chains are unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; return n(s, c); } });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const V = await import("../lib/v3lpExposure.ts");
const N = await import("../lib/padNext.ts");

const OLD = { robinhood: "0xdFF74999Ae4B3D17ae987b9225fA9148B0B1f35E", "bsc-mainnet": "0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8" };
const LEGACY = { robinhood: "0xD12334077e0f44EF4A467794AaC1cf38312E7e67", "bsc-mainnet": "0x25F3ae0FbafCEc8caB79973Eb244723FB157f549" };
const NEW = "0xB4059a6808Af368A69d12FBbD104Bb6B9c37e629"; // a fixed pad (the shape the /owner card prints)
const manifest = (key) => ({ launchpad: NEW, replaces: OLD[key], router: "0xe4FEed16F54b4244C174b408Ba3B5F1f19DD1E4D", locker: "0xAA3c442e244F70CF414f61aa0f57F494b7E80484" });
const chainOn = (key, pad) => ({ key, contracts: { launchpad: pad, router: "0x0000000000000000000000000000000000000001", locker: "0x0000000000000000000000000000000000000002", legacyLaunchpads: [] } });
const LISTED = ["robinhood", "bsc-mainnet"];

for (const key of ["robinhood", "bsc-mainnet"]) {
  test(`${key}: the old pad keeps V3/LP hidden, listed or not, with or without a manifest`, () => {
    assert.equal(V.v3lpBlocked(chainOn(key, OLD[key]), undefined, LISTED), true);
    assert.equal(V.v3lpBlocked(chainOn(key, OLD[key]), manifest(key), LISTED), true, "a manifest not applied yet: still the old pad");
    assert.equal(V.v3lpBlocked(chainOn(key, LEGACY[key]), manifest(key), LISTED), true, "a legacy pad");
  });

  test(`${key}: the pad switch's new pad offers V3/LP when listed, hides it when not`, () => {
    // the config as lib/chains.ts serves it: the switch applied (new pad active, old pad legacy)
    const switched = N.applyPadNext(chainOn(key, OLD[key]), manifest(key));
    assert.equal(switched.contracts.launchpad, NEW);
    assert.equal(V.v3lpBlocked(switched, manifest(key), LISTED), false, "offered: fixed pad active + listed");
    assert.equal(V.v3lpBlocked(switched, manifest(key), []), true, "hidden: the listing switch is off");
    assert.equal(V.v3lpBlocked(switched, { ...manifest(key), revert: true }, LISTED), true, "hidden: the switch was reverted");
    // a reverted switch serves the old pad again (new pad legacy): hidden
    const reverted = N.applyPadNext(chainOn(key, OLD[key]), { ...manifest(key), revert: true });
    assert.equal(V.v3lpBlocked(reverted, { ...manifest(key), revert: true }, LISTED), true);
  });
}

test("every other chain is unchanged: Base and Monad hidden, Arc / Elysium / the rest not blocked by this rule", () => {
  assert.equal(V.v3lpBlocked(chainOn("base-mainnet", "0xc589e49fdda6b67896a9cf9A2856CE5a00cfAA9b"), undefined, LISTED), true);
  assert.equal(V.v3lpBlocked(chainOn("monad-mainnet", "0x6c784D7ff32A840EA79345691e190De62dDe0670"), undefined, LISTED), true);
  for (const key of ["arc-mainnet", "elysium-mainnet", "ethereum-sepolia", "bnb-testnet"]) assert.equal(V.v3lpBlocked(chainOn(key, NEW), undefined, LISTED), false, key);
});

test("this build's own config: no switch in force, so V3/LP is hidden on Robinhood and BNB Chain", async () => {
  const C = await import("../lib/chains.ts");
  for (const key of ["robinhood", "bsc-mainnet"]) {
    const c = C.venueChainCatalog().find((x) => x.key === key);
    if (!N.PAD_NEXT[key]) assert.equal(V.v3lpBlocked(c, N.PAD_NEXT[key], LISTED), true, key);
  }
});

test("the create page reads the rule (and no chain-keyed exposure list is left in it)", () => {
  const src = readFileSync(path.join(web, "app/(site)/create/page.tsx"), "utf8");
  assert.match(src, /\(id === "V3LP" && \(!v3Ok \|\| v3lpOff \|\| v3lpBlocked\(cfg\)\)\)/);
  assert.doesNotMatch(src, /V3LP_PREINIT_EXPOSED/);
});
