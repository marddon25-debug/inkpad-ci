// /whitepaper: the page exists on every site, and every fee it prints comes from the shared
// constants (imported here, never re-typed) or from the contract source it names.
// Offline: no network, no wallet, no key.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { register, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(WEB, "..");
const read = (f) => fs.readFileSync(path.join(WEB, f), "utf8");

// A configured site: fee wallets set, rates left at their defaults.
Object.assign(process.env, {
  KV_REST_API_URL: "", KV_REST_API_TOKEN: "",
  STARKPAD_FEE_RECIPIENT: "0x0" + "5".repeat(63),
  NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT: "0x" + "ab".repeat(20),
});
for (const k of ["STARKPAD_FEE_BPS", "STARKPAD_SUPPLY_BPS", "NEXT_PUBLIC_BRIDGE_FEE_BPS", "KYC_FEE_USD"]) delete process.env[k];

const W = await import("../lib/whitepaper.ts");
const { APP_SWAP_FEE_BPS, bpsLabel } = await import("../lib/appFee.ts");
const { BUNDLE_FEE_BPS, SWAP_FEE_BPS } = await import("../lib/chains.ts");
const { DEFAULT_BRIDGE_FEE_BPS } = await import("../lib/cctp.ts");
const { bridgeReferralBps } = await import("../lib/bridge/fee.ts");
const { KYC_FEE_USD_DEFAULT } = await import("../lib/kycApply.ts");
const { tradeReferralBps } = await import("../lib/bridge/fee.ts");
const { STARKPAD_FEE_BPS, STARKPAD_SUPPLY_BPS, STARKPAD_SWAP_FEE_BPS } = await import("../lib/server/starknet/fees.ts");
const SN = await import("../lib/starknet/constants.ts");
const { CURVE, MAX_LAUNCH_FEE_BPS } = await import("../lib/starknet/curvePad.ts");
const { V2, V6 } = await import("../lib/starknet/v2.ts");
const NEAR = await import("../lib/near/padNear.ts");
const TRON = await import("../lib/tron/pad.ts");

const all = (scope = "all") => W.feeTables(scope, false);
const rows = (scope) => all(scope).flatMap((t) => t.rows);
const row = (key, scope = "all") => {
  const r = rows(scope).find((x) => x.key === key);
  assert.ok(r, `fee row ${key} is on the page`);
  return r;
};

test("/whitepaper exists on every site, with its deep-link anchors, and is linked from the nav and the footer", () => {
  const page = read("app/(site)/whitepaper/page.tsx");
  const stark = read("app/(site)/starknet/whitepaper/page.tsx");
  assert.match(page, /<WhitepaperDoc scope=\{scope\}/);
  assert.match(stark, /<WhitepaperDoc scope="starkpad"/);
  const doc = read("components/whitepaper/WhitepaperDoc.tsx");
  assert.match(doc, /from "@\/lib\/whitepaper"/, "the page reads its numbers from lib/whitepaper.ts");
  for (const id of ["overview", "fees", "launch-fees", "tax", "anti-snipe", "lp-fees", "kyc", "launches", "curve", "graduation", "direct-pool", "pairing", "bundles", "supply-aside", "locking", "takeover", "networks", "contracts", "risks"]) {
    assert.match(doc, new RegExp(`id="${id}"`), `anchor #${id}`);
  }
  // the fee tables' own anchors (#app-fee, #bridge, #starknet, ...)
  for (const id of ["app-fee", "onchain-fee", "bridge", "starknet", "move", "near", "stellar", "tron"]) {
    assert.ok(all().some((t) => t.id === id), `table #${id}`);
  }
  const nav = read("components/Nav.tsx"), footer = read("components/SiteFooter.tsx");
  assert.match(nav, /href: "\/whitepaper"/);
  assert.match(nav, /href: "\/starknet\/whitepaper"/);
  assert.equal((footer.match(/href: "\/whitepaper"/g) ?? []).length, 2, "Pad's and UniPad's footers");
  assert.match(footer, /href: "\/starknet\/whitepaper"/);
  assert.match(read("next.config.js"), /source: "\/whitepaper", has: starkpad, destination: "\/starknet\/whitepaper"/);
});

test("app, bundle, swap, referral, bridge and KYC fees are the shared constants", async () => {
  const eq = (key, bps) => {
    const r = row(key);
    assert.equal(r.bps, bps, key);
    assert.equal(r.value, bpsLabel(bps), key);
  };
  eq("app-fee", APP_SWAP_FEE_BPS);
  eq("bundle-fee", BUNDLE_FEE_BPS);
  eq("swap-router", SWAP_FEE_BPS);
  eq("referral", tradeReferralBps(APP_SWAP_FEE_BPS)); // 20% of the live app fee
  eq("bridge-cctp", DEFAULT_BRIDGE_FEE_BPS);
  eq("bridge-referral", bridgeReferralBps(DEFAULT_BRIDGE_FEE_BPS));
  assert.equal(row("kyc").value, `$${KYC_FEE_USD_DEFAULT}`);
  assert.equal(APP_SWAP_FEE_BPS, 30, "the app fee is 0.3%");
  // lib/onchainFeeFlag.ts default: the app fee is charged on every swap and bundle, on top of the on-chain fee
  const { SKIP_APP_FEE_ONCHAIN } = await import("../lib/onchainFeeFlag.ts");
  assert.equal(W.APP_FEE_ON_TOP, !SKIP_APP_FEE_ONCHAIN);
  if (!SKIP_APP_FEE_ONCHAIN) assert.match(row("app-fee").who, /every swap, bundle .*on top of any on-chain token fee/);
});

test("Starknet fees are STARKPad's constants and its deployment config", () => {
  // the supply share is its own setting since 2026-10-29 (STARKPAD_SUPPLY_BPS, 0.5%)
  assert.equal(row("sn-supply-fee").bps, STARKPAD_SUPPLY_BPS);
  assert.equal(row("sn-supply-fee").value, `${bpsLabel(STARKPAD_SUPPLY_BPS)} of supply`);
  assert.equal(STARKPAD_SUPPLY_BPS, 50);
  assert.equal(row("sn-app-fee").bps, Math.min(STARKPAD_SWAP_FEE_BPS, STARKPAD_FEE_BPS)); // Starknet swaps 1% (2026-12-08)
  assert.equal(STARKPAD_SWAP_FEE_BPS, 100);
  assert.equal(row("sn-bridge").bps, STARKPAD_FEE_BPS);
  assert.equal(row("bridge-starkpad").bps, STARKPAD_FEE_BPS);
  assert.equal(row("sn-curve-protocol").bps, CURVE.protocolFeeBps);
  assert.equal(row("sn-curve-creator").bps, CURVE.creatorFeeBps);
  assert.equal(row("sn-lp-curve").bps, CURVE.lpCreatorShareBps);
  assert.equal(row("sn-anti-snipe").bps, MAX_LAUNCH_FEE_BPS);
  assert.equal(row("sn-locker-platform").bps, V2.platformBps);
  assert.equal(row("sn-meme-tax").bps, SN.MEME_TAX_CAP_BPS);
  assert.equal(row("sn-utility-tax").bps, SN.UTILITY_TAX_CAP_BPS);
  assert.equal(row("onchain-starknet").bps, V6 ? V6.maxBps : SN.MAX_ONCHAIN_PLATFORM_FEE_BPS);
  assert.equal(row("near-platform").bps, NEAR.MAX_PLATFORM_FEE_BPS);
  assert.equal(row("near-creator").bps, NEAR.MAX_CREATOR_FEE_BPS);
  assert.equal(row("tron-platform").bps, TRON.MAX_PLATFORM_FEE_BPS);
});

test("with no fee wallet set, the page says the fee is off rather than quoting a rate nobody charges", () => {
  const saved = { sn: process.env.STARKPAD_FEE_RECIPIENT, br: process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT };
  process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = "";
  try {
    const r = W.bridgeFees("all").rows.find((x) => x.key === "bridge-cctp");
    assert.equal(r.bps, 0);
    assert.match(r.value, /Off/);
  } finally {
    process.env.STARKPAD_FEE_RECIPIENT = saved.sn;
    process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = saved.br;
  }
});

test("every contract figure is still what its contract source says", () => {
  const seen = new Set();
  for (const r of [...rows("all"), ...rows("starkpad")].map((x) => x.source).concat(Object.values(W.CONTRACT))) {
    if (r.kind !== "contract" || seen.has(r.file + r.name)) continue;
    seen.add(r.file + r.name);
    const src = fs.readFileSync(path.join(REPO, r.file), "utf8");
    const re = new RegExp(r.pattern ?? `\\b${r.name.replace(/\./g, "\\.")}\\b[^=;\\n]*=\\s*([0-9_]+)`);
    const m = src.match(re);
    assert.ok(m, `${r.name} not found in ${r.file}`);
    const want = Array.isArray(r.raw) ? r.raw : [r.raw];
    assert.deepEqual(m.slice(1).map((x) => Number(String(x).replace(/_/g, ""))), want, `${r.name} in ${r.file}`);
  }
  assert.ok(seen.size >= 20, `checked ${seen.size} contract figures`);
});

test("a row's printed rate is its bps (or says the fee is off): nothing typed by hand", () => {
  for (const scope of ["all", "pad", "starkpad"]) {
    for (const r of rows(scope)) {
      if (typeof r.bps !== "number" || r.bps === 0) continue;
      assert.ok(r.value.includes(bpsLabel(r.bps)) || /Off/.test(r.value) || r.key === "tron-tax", `${scope}/${r.key}: "${r.value}" vs ${bpsLabel(r.bps)}`);
    }
  }
  // no literal percentage in the data module: every rate goes through bpsLabel(constant)
  const src = read("lib/whitepaper.ts").replace(/\/\/.*$/gm, "");
  const literal = [...src.matchAll(/["`][^"`\n]*\b\d+(?:\.\d+)?%[^"`\n]*["`]/g)].map((m) => m[0]).filter((s) => s !== '"0%"');
  assert.deepEqual(literal, [], "hardcoded percentages");
});

test("Pad's copy leaves Starknet out; STARKPad's is Starknet only", () => {
  assert.ok(!all("pad").some((t) => t.id === "starknet"));
  assert.ok(!rows("pad").some((r) => r.key.startsWith("sn-") || r.key === "bridge-starkpad" || r.key === "onchain-starknet"));
  assert.ok(rows("starkpad").every((r) => r.key.startsWith("sn-") || r.key === "bridge-starkpad" || r.key === "onchain-starknet"));
});

test("whitepaper copy: no em or en dashes, never the name of another launchpad", () => {
  for (const f of ["lib/whitepaper.ts", "components/whitepaper/WhitepaperDoc.tsx", "components/whitepaper/parts.tsx", "components/whitepaper/LiveEvmFees.tsx", "components/LearnMore.tsx", "app/(site)/whitepaper/page.tsx", "app/(site)/starknet/whitepaper/page.tsx"]) {
    const s = read(f);
    assert.doesNotMatch(s, /[–—]/, `${f}: em/en dash`);
    assert.doesNotMatch(s, /launchy/i, f);
  }
});

test("owner-settable fees and the 90-day EVM lock are stated (2026-10-17)", () => {
  const app = row("app-fee");
  assert.match(app.who, /Set by the platform owner and can change, up to 10%/); // cap raised to 10% (2026-10-22)
  assert.equal(row("app-fee-max").bps, 1000);
  assert.equal(row("app-fee-max").source.name, "MAX_APP_FEE_BPS");
  assert.match(row("swap-router").who, /next router version: set by the platform owner and can change, up to 1%/);
  const share = row("evm-platform-share");
  assert.equal(share.bps, 5000);
  assert.equal(share.value, "Up to 50%");
  assert.match(share.who, /minus this share\. Set by the platform owner and can change\. Coming with the next pad version\./);
  // the runtime rate: APP_FEE_BPS, read when the table is built
  const prev = process.env.APP_FEE_BPS;
  process.env.APP_FEE_BPS = "45";
  try { assert.equal(row("app-fee").bps, 45); assert.equal(row("app-fee").value, "0.45%"); }
  finally { if (prev === undefined) delete process.env.APP_FEE_BPS; else process.env.APP_FEE_BPS = prev; }
  const doc = read("components/whitepaper/WhitepaperDoc.tsx");
  assert.match(doc, /Every EVM launch locks its LP for <B>\{FACTS\.minLockDays\} days<\/B>\. There is no other option\./);
  assert.match(doc, /After that the platform holds the LP and can withdraw it\./);
  assert.doesNotMatch(doc, /Arc launcher pools: the LP is locked forever/);
  assert.doesNotMatch(doc, /You choose <B>burn<\/B> or <B>lock<\/B>/);
  assert.doesNotMatch(doc, /with the LP locked forever/);
  // Starknet's permanent lockers are still described as permanent
  assert.match(doc, /Every STARKPad launch&apos;s liquidity is permanent/);
});
