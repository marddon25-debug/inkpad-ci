#!/usr/bin/env node
// THE ANTI-SNIPE PAD'S OWNER LAYER, OFFLINE: the deploy artifact is the build the repo means (solc 0.8.35, under
// EIP-170), the library linking writes addresses exactly where the placeholders are, the step list is the
// DeployMainnet order, the dry-run verdicts hold for the numbers measured on the forks, and the config switch
// (lib/padNext.ts) is a strict no-op when empty, moves both pads when set, and reverts in one field.
// No node, wallet, key or network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const eng = await import("../lib/evmPadDeploy.ts");
const { EVM_PAD_DEPLOY: A } = await import("../lib/generated/evmPadDeploy.bytecode.ts");
const { applyPadNext, padNextProblem, parsePadNextEnv, PAD_NEXT } = await import("../lib/padNext.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const chains = await import("../lib/chains.ts");
const padNextJson = (await import("../lib/generated/evmPadNext.json", { with: { type: "json" } })).default;

const a = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const LIBS = { LaunchTokenDeployer: a(0x1111), PadLaunchArm: a(0x2222), PadRulesKit: a(0x3333) };
const plan = (over = {}) => ({
  chainId: 56, oldPad: a(0xaa), owner: a(0xbb), factory: a(0xcc), base: a(0xdd), feeRecipient: a(0xee), feeTier: 2500,
  tradeFeeBps: 10, creationFee: 0n, creatorLpFeeBps: 5000, minCurveVirtualBase: 10n ** 18n, v2Factory: a(0xff), oldPresaleVault: null,
  quotes: [{ address: a(0x51), unit: 0n }], ...over,
});

test("the artifact is the 0.8.35 build and the pad fits EIP-170", () => {
  assert.match(A.compiler, /^0\.8\.35\+/);
  assert.ok(A.padRuntimeBytes < eng.EIP170_LIMIT, `${A.padRuntimeBytes} bytes`);
  // EIP-3860: creation code + the 8 constructor words must stay under 49,152 bytes.
  assert.ok((A.padBytecode.length - 2) / 2 + 8 * 32 < 49152);
  assert.deepEqual(Object.keys(A.padLinks).sort(), ["LaunchTokenDeployer", "PadLaunchArm", "PadRulesKit"]);
  assert.deepEqual(A.padCtor.map((i) => i.type), ["address", "address", "address", "uint16", "uint256", "uint16", "address", "uint256"]);
});

test("linking writes each library address into every placeholder and leaves none", () => {
  const linked = eng.linkPad(LIBS);
  assert.equal(linked.length, A.padBytecode.length);
  assert.ok(!linked.includes("__$"));
  for (const [name, offs] of Object.entries(A.padLinks)) {
    for (const o of offs) assert.equal(linked.slice(2 + o * 2, 2 + o * 2 + 40), LIBS[name].slice(2));
  }
  // nothing but the placeholders changed
  let diff = 0;
  for (let i = 0; i < linked.length; i++) if (linked[i] !== A.padBytecode[i]) diff++;
  const slots = Object.values(A.padLinks).reduce((n, o) => n + o.length, 0);
  assert.ok(diff <= slots * 40 && diff > 0);
  assert.throws(() => eng.linkPad({ ...LIBS, PadRulesKit: "0x12" }), /No address/);
});

test("the steps are DeployMainnet's order, and a pad with no graduator skips those two", () => {
  const ids = eng.padSteps(plan()).map((s) => s.id);
  assert.deepEqual(ids, ["vaultFactory", "libTokenDeployer", "libLaunchArm", "libRulesKit", "pad", "router", "setRouter",
    "presaleVault", "communityPool", "setCommunityImpl", "setQuotes", "graduator", "setGraduator", "bundler"]);
  const rh = eng.padSteps(plan({ v2Factory: null, quotes: [] })).map((s) => s.id);
  assert.ok(!rh.includes("graduator") && !rh.includes("setGraduator") && !rh.includes("setQuotes"));
  assert.equal(rh.at(-1), "bundler"); // the bundler reads pad.router() in its constructor: after setRouter
  assert.ok(rh.indexOf("setRouter") < rh.indexOf("bundler"));
  // a step that needs an earlier address refuses to build without it
  const pad = eng.padSteps(plan()).find((s) => s.id === "pad");
  assert.throws(() => pad.tx(plan(), {}), /has not run yet/);
  const tx = pad.tx(plan(), { vaultFactory: a(0x9), libTokenDeployer: LIBS.LaunchTokenDeployer, libLaunchArm: LIBS.PadLaunchArm, libRulesKit: LIBS.PadRulesKit });
  assert.equal(tx.to, undefined);
  assert.equal((tx.data.length - A.padBytecode.length) / 64, 8);
});

test("the pad ABI carries the anti-snipe surface the app reads", () => {
  const names = new Set(launchpadAbi.filter((x) => x.type === "function").map((x) => x.name));
  for (const n of ["MAX_CURVE_LAUNCH_TAX", "MAX_CURVE_LAUNCH_TAX_DURATION", "MAX_PREMIUM_EXEMPT", "premiumExempt", "premiumExemptCount", "setPremiumExempt", "launch", "launchAndBuy", "buy", "sell", "getLaunch"]) {
    assert.ok(names.has(n), n);
  }
});

test("dry-run verdicts: the fork's own numbers pass, and each broken behaviour fails its own check", () => {
  const value = 10n ** 16n;
  // measured on the BNB Chain fork 2026-11-12 (0.1% platform fee, 1% base tax, 99.9% launch rate)
  const good = { token: a(0x77), exemptTokens: 2491278033112302025690838n, exemptFeeIn: 5000000000000n, lateAddRefused: true, removeWorked: true,
    taxedTokens: 27335038144633671240144n, taxedFeeIn: 4945055000000000n, sellOut: 5044895055000000n, sellFeeIn: 5049945000000n };
  assert.ok(eng.dryRunChecks(good, value, 10).every((c) => c.ok));
  const failed = (d) => eng.dryRunChecks(d, value, 10).filter((c) => !c.ok).map((c) => c.label);
  assert.deepEqual(failed({ ...good, exemptFeeIn: good.taxedFeeIn }), ["Whitelisted buy pays no anti-snipe tax"]);
  assert.deepEqual(failed({ ...good, lateAddRefused: false }), ["Whitelist is frozen once trading starts"]);
  assert.deepEqual(failed({ ...good, removeWorked: false }), ["Whitelist can still shrink"]);
  assert.deepEqual(failed({ ...good, taxedFeeIn: 5000000000000n }), ["Normal buy pays the anti-snipe tax in the chain's coin"]);
  // a sell that was charged the premium, or blocked
  assert.deepEqual(failed({ ...good, sellOut: 50n, sellFeeIn: 5000n }), ["Sell is open and pays no anti-snipe tax"]);
  assert.deepEqual(failed({ ...good, sellOut: 0n, sellFeeIn: 0n }), ["Sell is open and pays no anti-snipe tax"]);
});

const cfg = () => ({
  key: "x", curveCustom: undefined,
  contracts: { launchpad: a(1), router: a(2), locker: a(3), presaleVault: a(4), bundler: a(5), curveGraduator: a(6), curveV2Locker: a(7), legacyLaunchpads: [a(8)], weth: a(9) },
});
const next = (over = {}) => ({ launchpad: a(0x11), replaces: a(1), router: a(0x12), locker: a(0x13), presaleVault: a(0x14), bundler: a(0x15), minVirtualBase: "1400000000000000000", ...over });

test("the shipped manifest file is empty, and an empty manifest returns the very same config object", () => {
  assert.deepEqual(padNextJson, {});
  assert.deepEqual(PAD_NEXT, {}); // and no build variable is set for the test run
  assert.deepEqual(parsePadNextEnv(undefined), {});
  assert.deepEqual(parsePadNextEnv("not json"), {});
  assert.deepEqual(parsePadNextEnv("[1]"), {});
  assert.deepEqual(parsePadNextEnv('{"x":{"launchpad":"0x1"}}'), { x: { launchpad: "0x1" } });
  const c = cfg();
  assert.equal(applyPadNext(c, undefined), c);
  assert.equal(applyPadNext(c, null), c);
});

test("the switch moves the old pad to the front of the legacy list and brings the new pad's own wiring", () => {
  const c = cfg();
  const s = applyPadNext(c, next());
  assert.equal(s.contracts.launchpad, a(0x11));
  assert.deepEqual(s.contracts.legacyLaunchpads, [a(1), a(8)]);
  assert.equal(s.contracts.router, a(0x12));
  assert.equal(s.contracts.locker, a(0x13));
  assert.equal(s.contracts.presaleVault, a(0x14));
  assert.equal(s.contracts.bundler, a(0x15));
  // the old pad's graduator must not be claimed for a pad that has none
  assert.equal(s.contracts.curveGraduator, undefined);
  assert.equal(s.contracts.curveV2Locker, undefined);
  assert.deepEqual(s.curveCustom, { minVirtualBase: "1400000000000000000" });
  assert.equal(s.contracts.weth, a(9));
  assert.equal(c.contracts.launchpad, a(1)); // the input is not mutated
});

test("revert is one field: new launches go back, both pads stay readable", () => {
  const c = cfg();
  const r = applyPadNext(c, next({ revert: true }));
  assert.equal(r.contracts.launchpad, a(1));
  assert.equal(r.contracts.router, a(2));
  assert.equal(r.contracts.bundler, a(5));
  assert.deepEqual(r.contracts.legacyLaunchpads, [a(0x11), a(8)]);
});

test("a manifest that is malformed, self-referential or built against another pad is ignored", () => {
  const c = cfg();
  assert.match(padNextProblem(c, next({ replaces: a(0x99) })), /different current pad/);
  assert.equal(applyPadNext(c, next({ replaces: a(0x99) })), c);
  assert.equal(applyPadNext(c, next({ router: "0x0" })), c);
  assert.equal(applyPadNext(c, next({ launchpad: a(1) })), c);
  assert.equal(applyPadNext(c, next({ bundler: "nope" })), c);
  assert.equal(applyPadNext(c, next({ minVirtualBase: "1.4" })), c);
  assert.equal(applyPadNext(c, next({ router: `0x${"0".repeat(40)}` })), c);
  assert.equal(padNextProblem(c, next()), "");
});

test("with the empty manifest the live chains still point at their current pads", () => {
  const by = (k) => chains.venueChainCatalog().find((c) => c.key === k);
  assert.equal(by("robinhood").contracts.launchpad, "0xdFF74999Ae4B3D17ae987b9225fA9148B0B1f35E");
  assert.equal(by("bsc-mainnet").contracts.launchpad, "0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8");
  assert.equal(by("bsc-mainnet").contracts.curveGraduator, "0xb6961c195B507A9d0f2aF515DeAE96BA120Cc675");
  // and applying a real-shaped manifest to the real BNB Chain entry keeps every legacy pad
  const bsc = by("bsc-mainnet");
  const s = applyPadNext(bsc, next({ replaces: bsc.contracts.launchpad }));
  assert.deepEqual(s.contracts.legacyLaunchpads, [bsc.contracts.launchpad, ...bsc.contracts.legacyLaunchpads]);
});

// ── the quote-side tax schedule (lib/padAntiSnipeMath.ts) against Launchpad._effectiveTax ──────────────────────
const m = await import("../lib/padAntiSnipeMath.ts");
/** Launchpad._effectiveTax, transcribed with bigint so integer division is the EVM's. */
function contractTax(start, base, dur, elapsed) {
  if (dur === 0 || start <= base) return base;
  if (elapsed >= dur) return base;
  const steps = (BigInt(start - base) + 499n) / 500n;
  const t = BigInt(start) - ((BigInt(elapsed) * steps) / BigInt(dur)) * 500n;
  return t > BigInt(base) ? Number(t) : base;
}

test("the schedule equals the contract's at every second, for the cap and for odd shapes", () => {
  for (const [start, base, dur] of [[9990, 100, 600], [9990, 0, 600], [3000, 200, 600], [9990, 600, 37], [550, 100, 1], [9990, 100, 599]]) {
    for (let e = 0; e <= dur + 2; e++) assert.equal(m.curveTaxAt(start, base, dur, e), contractTax(start, base, dur, e), `${start}/${base}/${dur} @${e}`);
  }
  assert.equal(m.curveTaxAt(9990, 100, 600, 0), 9990);
  assert.equal(m.curveTaxAt(9990, 100, 600, 600), 100);
  assert.equal(m.curveTaxAt(9990, 100, 600, 10 ** 9), 100);
  assert.equal(m.curveTaxAt(100, 100, 600, 0), 100); // no premium recorded
  assert.equal(m.curveTaxAt(9990, 100, 600, -5), 9990); // a clock a little behind the chain never under-states
});

test("it only ever steps down, and the listed steps are exactly where the contract changes", () => {
  const sched = m.taxSchedule(9990, 100, 600);
  assert.equal(sched[0].totalBps, 9990);
  assert.deepEqual(sched.at(-1), { fromSec: 600, totalBps: 100 });
  for (let i = 1; i < sched.length; i++) assert.ok(sched[i].totalBps < sched[i - 1].totalBps && sched[i].fromSec > sched[i - 1].fromSec);
  for (const s of sched) {
    assert.equal(contractTax(9990, 100, 600, s.fromSec), s.totalBps, `at ${s.fromSec}`);
    if (s.fromSec > 0) assert.ok(contractTax(9990, 100, 600, s.fromSec - 1) > s.totalBps, `just before ${s.fromSec}`);
  }
  let prev = Infinity;
  for (let e = 0; e <= 600; e++) { const t = contractTax(9990, 100, 600, e); assert.ok(t <= prev); prev = t; }
  assert.deepEqual(m.taxSchedule(100, 100, 600), [{ fromSec: 0, totalBps: 100 }]);
});

test("the part taken in the coin is (total - base tax), zero for a whitelisted wallet, and the split adds up", () => {
  const a = { startBps: 9990, baseBps: 100, durationSec: 600, startedAt: 1000 };
  assert.equal(m.premiumBpsAt(a, 1000), 9890);
  assert.equal(m.premiumBpsAt(a, 1000, true), 0);
  assert.equal(m.premiumBpsAt(a, 1600), 0);
  // the fork's own buy (2026-11-12): 0.005 BNB, 0.1% platform fee, 98.9% premium -> fee recipient +4945055000000000
  const s = m.buySplit(5000000000000000n, 10, 9890);
  assert.equal(s.fee + s.premium, 4945055000000000n);
  assert.equal(s.fee + s.premium + s.buys, 5000000000000000n);
});

test("the launch form refuses what the pad would refuse", () => {
  const caps = { capBps: 9990, capSec: 600 };
  assert.equal(m.antiSnipeProblem({ startBps: 0, baseBps: 100, durationSec: 0, ...caps }), "");
  assert.equal(m.antiSnipeProblem({ startBps: 9990, baseBps: 100, durationSec: 600, ...caps }), "");
  assert.match(m.antiSnipeProblem({ startBps: 9991, baseBps: 100, durationSec: 600, ...caps }), /99\.9%/);
  assert.match(m.antiSnipeProblem({ startBps: 9990, baseBps: 100, durationSec: 601, ...caps }), /10 minutes/);
  assert.match(m.antiSnipeProblem({ startBps: 100, baseBps: 100, durationSec: 600, ...caps }), /above/);
  assert.match(m.antiSnipeProblem({ startBps: 5000, baseBps: 100, durationSec: 0, ...caps }), /how long/);
});

test("guardrails are stated on every surface that shows the tax", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const panel = src("components/AntiSnipePanel.tsx");
  assert.match(panel, /nobody can raise it, extend it or start it again/);
  assert.match(panel, /selling is never blocked and never pays/);
  assert.match(panel, /can only shrink/);
  const card = src("components/owner/DeployEvmPad.tsx");
  assert.match(card, /new launches only/);
  assert.match(card, /Existing tokens keep trading on the current pad; nothing migrates/);
  const form = src("app/(site)/create/page.tsx");
  assert.match(form, /can never be raised, extended or restarted/);
  assert.match(form, /frozen by the first buy/);
  // the form's caps come from the pad, and the old 30% cap stays where the pad has no quote-side tax
  assert.match(form, /const snipeMax = quoteSnipe \? padCaps!\.taxBps : 3000;/);
  // no em dashes in UI copy (lib/format rule)
  for (const f of [panel, card]) assert.ok(!f.includes("—"));
});

test("the token page's read finishes a quote-side launch before it answers; the feed path says pending", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../lib/server/read.ts", import.meta.url), "utf8");
  // the single-token scan awaits the launch time, the pad and the whitelist; a failure keeps the honest partial
  assert.match(src, /const raw = raw0 \? await finishQuoteSnipe\(c, token, raw0\)\.catch\(\(\) => raw0\) : raw0;/);
  // unknown launch time is never published as the base rate: 0 + unread + pending
  assert.match(src, /qsStart === null \? 0 :/);
  assert.match(src, /p\.snipeUnread \|\| qsStart === null \? \[UNREAD_ANTISNIPE\]/);
  assert.match(src, /qsStart === null \? \{ antiSnipePending: true as const \}/);
  // the discriminator: the pad recorded a launch tax, the token carries none (measured on the fork 2026-11-12)
  assert.match(src, /return isQuoteSideLaunch\(st, snipe\);/);
});

// ── bundler and presale vault per token's pad (lib/padTools.ts) ────────────────────────────────────────────────
const T = await import("../lib/padTools.ts");

test("with no pad switch the chain's own bundler and vault come back, whatever pad is named", () => {
  const c = cfg();
  assert.equal(T.hasReplacedPadTools(c), false);
  assert.deepEqual(T.toolsForPad(c, a(1)), { bundler: a(5), presaleVault: a(4) });
  assert.deepEqual(T.toolsForPad(c, null), { bundler: a(5), presaleVault: a(4) });
});

test("after a switch each pad's tokens get that pad's own bundler and vault, and an unknown pad gets none", () => {
  const s = applyPadNext(cfg(), next());
  assert.equal(T.hasReplacedPadTools(s), true);
  assert.deepEqual(T.toolsForPad(s, a(0x11)), { bundler: a(0x15), presaleVault: a(0x14) }); // new pad: the new ones
  assert.deepEqual(T.toolsForPad(s, a(1)), { bundler: a(5), presaleVault: a(4) }); // replaced pad: its own
  assert.deepEqual(T.toolsForPad(s, a(1).toUpperCase().replace("0X", "0x")), { bundler: a(5), presaleVault: a(4) }); // any case
  assert.deepEqual(T.toolsForPad(s, a(8)), { bundler: "", presaleVault: "" }); // an older pad nobody recorded: none, never another pad's
  assert.deepEqual(T.toolsForPad(s, null), { bundler: "", presaleVault: "" }); // pad not known: refuse rather than guess
});

test("a revert keeps both: the old pad is current again with its tools, the new pad's tokens keep the new ones", () => {
  const r = applyPadNext(cfg(), next({ revert: true }));
  assert.deepEqual(T.toolsForPad(r, a(1)), { bundler: a(5), presaleVault: a(4) });
  assert.deepEqual(T.toolsForPad(r, a(0x11)), { bundler: a(0x15), presaleVault: a(0x14) });
});

test("every place that bundles an existing token asks for that token's bundler", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const exec = src("lib/client/exec.ts");
  assert.equal((exec.match(/await bundlerForToken\(cfgF?, p\.token\)/g) ?? []).length, 3);
  assert.ok(!/const bundler = \(cfg\.contracts\.bundler \?\? ""\)\.trim\(\);/.test(exec), "no bundle call reads the chain-level bundler any more");
  assert.match(src("lib/server/relay.ts"), /toolsForPad\(cfg, found\.wiring\.pad\)\.bundler/);
  // no switch = no extra read
  assert.match(src("lib/client/padTools.ts"), /if \(!hasReplacedPadTools\(cfg\)\) return \(cfg\.contracts\.bundler \?\? ""\)\.trim\(\);/);
  // the switch is refused while the current vault holds a presale, and the card says what still blocks it
  assert.match(src("lib/evmPadDeploy.ts"), /No presale on the current pad's vault/);
  assert.match(src("components/owner/DeployEvmPad.tsx"), /data-note="switch-ready"/);
});
