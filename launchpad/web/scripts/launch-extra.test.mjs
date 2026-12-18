// NEXT_PUBLIC_LAUNCH_EXTRA (lib/arcOnly.ts): the ONE switch that lists Robinhood Chain + BNB Chain next to Arc + Elysium
// (owner-approved 2026-11-12, on the pads already deployed there). Pinned here:
//   switch on ("1", or the two keys) → both are launch chains, in LIVE_NETWORKS (create's network step, discovery chips,
//                                      nav), in the discover feed's chain loop and in the /bundle tab row;
//   switch off (unset, the default, or "0") → exactly today's Arc + Elysium launchpad, nothing else.
// Each case runs in its own node process: the switch is read once at module load, like the real build inlines it.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(web, p), "utf8");

// What the listing layer says under a given environment, read in a fresh process.
function listing(extra) {
  const env = { ...process.env };
  delete env.NEXT_PUBLIC_LAUNCH_EXTRA;
  delete env.NEXT_PUBLIC_ARC_ONLY;
  delete env.KV_REST_API_URL;
  delete env.KV_REST_API_TOKEN;
  if (extra !== undefined) env.NEXT_PUBLIC_LAUNCH_EXTRA = extra;
  const probe = `
    import { register, registerHooks } from "node:module";
    registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; return n(s, c); } });
    register(${JSON.stringify(new URL("./ts-esm-hook.mjs", import.meta.url).href)});
    const A = await import(${JSON.stringify(new URL("../lib/arcOnly.ts", import.meta.url).href)});
    const N = await import(${JSON.stringify(new URL("../lib/networks.ts", import.meta.url).href)});
    const C = await import(${JSON.stringify(new URL("../lib/chains.ts", import.meta.url).href)});
    const launchable = C.CHAINS.filter(A.isLaunchChain).map((c) => c.key);
    process.stdout.write(JSON.stringify({ keys: A.LAUNCH_KEYS, extra: A.LAUNCH_EXTRA_KEYS, live: N.LIVE_NETWORKS.map((n) => n.key), launchable,
      filtered: A.arcOnlyFilter([{ key: "arc-mainnet" }, { key: "robinhood" }, { key: "base-mainnet" }, { key: "bsc-mainnet" }, { key: "elysium-mainnet" }]).map((e) => e.key) }));`;
  const out = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", probe],
    { cwd: web, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out);
}

test("switch ON (\"1\"): Robinhood Chain and BNB Chain are listed next to Arc + Elysium", () => {
  assert.deepEqual(listing("robinhood,bsc-mainnet").extra, ["robinhood", "bsc-mainnet"]);
  const on = listing("1");
  assert.deepEqual(on.extra, ["robinhood", "bsc-mainnet"]);
  assert.deepEqual(on.keys, ["arc-mainnet", "elysium-mainnet", "robinhood", "bsc-mainnet"]);
  for (const k of ["arc-mainnet", "elysium-mainnet", "robinhood", "bsc-mainnet"]) {
    assert.ok(on.live.includes(k), `${k} must be in LIVE_NETWORKS (create network step, chips, nav)`);
    assert.ok(on.launchable.includes(k), `${k} must be launchable (its pad is deployed)`);
  }
  assert.deepEqual(on.live.slice().sort(), ["arc-mainnet", "bsc-mainnet", "elysium-mainnet", "robinhood"]);
  assert.deepEqual(on.filtered, ["arc-mainnet", "robinhood", "bsc-mainnet", "elysium-mainnet"], "base-mainnet stays out");
});

test("switch OFF (unset by default, or \"0\"): exactly today's Arc + Elysium launchpad", () => {
  for (const v of [undefined, "0", "off", ""]) {
    const off = listing(v);
    assert.deepEqual(off.extra, [], `"${v}"`);
    assert.deepEqual(off.keys, ["arc-mainnet", "elysium-mainnet"]);
    assert.deepEqual(off.live.slice().sort(), ["arc-mainnet", "elysium-mainnet"]);
    assert.deepEqual(off.filtered, ["arc-mainnet", "elysium-mainnet"]);
    assert.ok(!off.launchable.includes("robinhood") && !off.launchable.includes("bsc-mainnet"));
  }
});

test("a subset can be named; unknown or unproven chains are never listed", () => {
  assert.deepEqual(listing("bsc-mainnet").extra, ["bsc-mainnet"]);
  assert.deepEqual(listing("robinhood, base-mainnet, nope").extra, ["robinhood"]);
});

test("every listing surface reads the switch through lib/arcOnly.ts, and the off path is today's code", () => {
  // discovery feed + all-networks board: arcOnlyFilter (LAUNCH_KEYS)
  assert.match(read("lib/server/discover.ts"), /for \(const c of arcOnlyFilter\(CHAINS\.filter\(isDeployed\)\)\)/);
  // board cards and chips: extra chains pass, and with none the Arc-only filter is unchanged
  const board = read("app/(site)/board/page.tsx");
  assert.match(board, /!\(ARC_ONLY && !\(c\.chain \?\? "arc"\)\.startsWith\("arc"\) && !isExtraLaunchKey\(c\.chain\) && !\(net === ELYSIUM_KEY && c\.chain === ELYSIUM_KEY\)\)/);
  assert.match(board, /\(!ARC_ONLY \|\| LAUNCH_EXTRA_KEYS\.length > 0\) && <div className="mb-2"><NetworkChips/);
  // /bundle: one tab row (Arc, Elysium, the extra chains), the extra chains run the EVM desk
  const bundle = read("app/(site)/bundle/page.tsx");
  assert.match(bundle, /\.\.\.LAUNCH_EXTRA_KEYS\.filter/);
  assert.match(bundle, /ARC_ONLY && isExtraLaunchKey\(chain\)\) return <div className="space-y-3">\{arcElysium\}<MultiChainBundle/);
  // the create page's network step and the nav switcher follow isLaunchChain (LAUNCH_KEYS)
  assert.match(read("app/(site)/create/page.tsx"), /if \(!isLaunchChain\(cfg\) && CHAINS\.some\(\(c\) => c\.key === ARC_KEY\)\) setChain\(ARC_KEY\)/);
  assert.match(read("components/Nav.tsx"), /ARC_ONLY \? allChains\.filter\(isLaunchChain\) : allChains/);
});
