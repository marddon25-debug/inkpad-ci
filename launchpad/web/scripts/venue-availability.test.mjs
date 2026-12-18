#!/usr/bin/env node
// What the create form TELLS a creator about a venue it will not give them.
//
// This exists because the Arc build shipped a line that was simply false: with the pad
// deployed, "Venue availability" said "Bonding curve: launcher not deployed on Arc", which
// reads as "come back after the next deploy". No deploy will ever turn it on. Arc's base
// asset is USDC at 6 decimals and the curve's reserve constants are 18-decimal `ether`
// literals in Launchpad.sol - which is exactly why the contract sets BASE_IS_18 = false and
// reverts Base18() for every mode except V3LP there. A permanent property was being reported
// as a temporary gap, on the one chain this app is being narrowed down to.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

// Arc is deliberately absent from the default CHAINS until its pad is deployed, so name it.
process.env.NEXT_PUBLIC_CHAINS = "arc-mainnet";
const { CHAINS, curveUnavailableReason, hasCurve, hasV3, bundlerFor, swapRouterFor, cappedSwapRouterFor, MAX_IMPACT_BPS } =
  await import("../lib/chains.ts");

const arc = CHAINS.find((c) => c.chainId === 5042);
// A pad deployed on Arc: the ONLY state in which the old string was reachable and wrong.
const deployed = (c) => ({
  ...c,
  contracts: {
    ...c.contracts,
    launchpad: "0x1111111111111111111111111111111111111111",
    locker: "0x2222222222222222222222222222222222222222",
    router: "0x3333333333333333333333333333333333333333",
  },
});

test("the Arc entry really is the 6-decimal USDC-based chain this is about", () => {
  assert.ok(arc, "arc-mainnet missing from CHAINS");
  assert.equal(arc.baseSymbol, "USDC");
  assert.equal(arc.baseDecimals, 6);
});

// Derived from the Arc entry rather than asserted about it: Arc's pad went live on
// 2026-09-16, and a test pinned to "Arc has no pad" fails the moment a chain ships. The
// property under test is the BRANCH, not any chain's current deployment state.
const undeployed = (c) => ({ ...c, contracts: { ...c.contracts, launchpad: "", locker: "", router: "" } });

test("an undeployed pad is reported as a deployment gap, because that is what it is", () => {
  const pending = undeployed(arc);
  assert.equal(hasV3(pending), false);
  assert.equal(curveUnavailableReason(pending), "Launcher not deployed on Arc.");
});

test("Arc as actually shipped: pad live, curve off for the structural reason", () => {
  assert.equal(hasV3(arc), true, "Arc's pad is deployed - if this fails the config lost its addresses");
  assert.equal(hasCurve(arc), false);
  assert.doesNotMatch(curveUnavailableReason(arc), /not deployed/i);
  assert.match(curveUnavailableReason(arc), /6 decimals/);
});

test("a DEPLOYED pad on a 6-decimal base never blames the deployment", () => {
  const live = deployed(arc);
  assert.equal(hasV3(live), true, "precondition: the pad must read as deployed");
  assert.equal(hasCurve(live), false, "precondition: the curve must still be off");
  const why = curveUnavailableReason(live);
  // The specific regression: a permanent property described as a pending deploy.
  assert.doesNotMatch(why, /not deployed/i, `still blames the deployment: ${why}`);
  assert.match(why, /6 decimals/, why);
  assert.match(why, /18-decimal/, why);
  assert.match(why, /v3 pool/i, "must say what the creator can do instead");
});

test("a live 18-decimal chain gets no curve complaint at all", () => {
  const eighteen = { ...arc, baseDecimals: 18, baseSymbol: "WETH", label: "Somewhere" };
  const live = deployed(eighteen);
  assert.equal(hasCurve(live), true);
  assert.equal(curveUnavailableReason(live), "", "an available venue must return the empty string");
});

// LaunchBundler is DEPLOYED on Arc (0x38e4908A...) and cannot work there: both entry points
// wrap native into the base with IWrappedNative(base).deposit{value}, and Arc's base is the
// gas token itself (Circle USDC), which has no deposit(). Simulated on mainnet: reverts
// "Blocked address". The create page gated multi-wallet bundling on the ADDRESS existing, so
// it offered the option and would have failed in the user's wallet after they configured it.
test("Arc does not offer the bundler, despite one being deployed there", () => {
  // Asserted as a PROPERTY, not a literal. The first version of this pinned the exact v1
  // bundler address and went red the moment pad v2 shipped a new one - a test failing for a
  // deploy it was never about. What matters is that an address IS configured, because that
  // is the only state in which the gate below is doing any work.
  assert.match(arc.contracts.bundler ?? "", /^0x[0-9a-fA-F]{40}$/,
    "precondition: a bundler address really is configured on Arc");
  assert.equal(bundlerFor(arc), "", "a deployed-but-unusable bundler must not be offered");
});

test("a chain whose base IS a wrapped native still gets its bundler", () => {
  const wrapped = { ...arc, baseSymbol: "WETH", baseIsWrappedNative: undefined };
  assert.equal(bundlerFor(wrapped), arc.contracts.bundler,
    "the gate must not disable bundling on the chains where it works");
});

// THE MODE ENUM, pinned across the three places that must agree.
//
// `Mode { V3LP, CURVE }` means V3LP = 0. exec.ts mapped `p.mode === 0 ? "curve" : "v3"` and
// launch-guard.test.mjs passed `mode: 0` for curves - both inverted, so they AGREED and
// neither caught it. The consequences were real: v3 launches ran the curve preflight, and
// `launchAndBuyClient` sent mode 0 into `launchAndBuy`, which reverts NotCurve() for anything
// but CURVE, so every atomic opening bundle failed. A unit test on either file alone would
// have kept passing; only comparing them to the contract catches it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the Mode enum means the same thing in Solidity, the create page and exec", () => {
  const sol = readFileSync(path.join(repo, "contracts/src/Launchpad.sol"), "utf8");
  const m = sol.match(/enum\s+Mode\s*\{([^}]*)\}/);
  assert.ok(m, "could not find `enum Mode` in Launchpad.sol");
  const order = m[1].split(",").map((x) => x.trim()).filter(Boolean);
  assert.deepEqual(order, ["V3LP", "CURVE"], "Solidity changed the Mode order - every mapping below must follow");

  const page = readFileSync(path.join(repo, "web/app/(site)/create/page.tsx"), "utf8");
  assert.match(page, /mode:\s*mode === "CURVE" \? 1 : 0/, "the create page must send CURVE as 1");

  const exec = readFileSync(path.join(repo, "web/lib/client/exec.ts"), "utf8");
  assert.match(exec, /p\.mode === 1 \? "curve" : "v3"/, "exec must treat mode 1 as the curve when picking the preflight");
  // launchAndBuy is CURVE-only on the pad; the client must send CURVE, not V3LP.
  assert.match(exec, /metadataURI, mode: 1, category/, "launchAndBuyClient must send mode 1 (CURVE)");
});


// THE LAUNCH BOUNDS, pinned to the contract.
//
// The create page validates the opening market cap and the allowlist window before it opens
// a wallet. Those numbers are copies of Solidity constants, and a copy drifts: if the pad
// ever widens MIN_OPEN_MCAP the form keeps refusing valid launches, and if it NARROWS it the
// form waves through a value that reverts BadMcap() after the user has paid gas to find out.
test("the create page's launch bounds match Launchpad.sol", () => {
  const sol = readFileSync(path.join(repo, "contracts/src/Launchpad.sol"), "utf8");
  const num = (name) => {
    const m = sol.match(new RegExp(`${name}\\s*=\\s*([0-9_]+)`));
    assert.ok(m, `${name} not found in Launchpad.sol`);
    return Number(m[1].replace(/_/g, ""));
  };
  const page = readFileSync(path.join(repo, "web/app/(site)/create/page.tsx"), "utf8");
  // The bounds moved into lib/capUnits.ts when the cap became a count of per-asset units; the
  // page reads them from there, and the copy there is what has to agree with the contract.
  const units = readFileSync(path.join(repo, "web/lib/capUnits.ts"), "utf8");
  const unitsNum = (name) => {
    const m = units.match(new RegExp(`export const ${name} = ([0-9_]+)n`));
    assert.ok(m, `${name} not found in lib/capUnits.ts`);
    return Number(m[1].replace(/_/g, ""));
  };
  assert.equal(unitsNum("MIN_OPEN_MCAP"), num("MIN_OPEN_MCAP"), "MIN_OPEN_MCAP drifted");
  assert.equal(unitsNum("MAX_OPEN_MCAP"), num("MAX_OPEN_MCAP"), "MAX_OPEN_MCAP drifted");
  assert.equal(unitsNum("DEFAULT_OPEN_MCAP"), num("DEFAULT_OPEN_MCAP"), "DEFAULT_OPEN_MCAP drifted");
  assert.match(page, /readCap\(openMcap, capQuote, capUnit\)/, "the page must validate the cap through capUnits.readCap");
  assert.match(page, /Math\.min\(n, 3600\)/, "the allowlist clamp must match MAX_ALLOWLIST_WINDOW (1 hour)");
  assert.match(sol, /MAX_ALLOWLIST_WINDOW = 1 hours/, "the contract's window cap changed");
});

// The swap router refuses a zero floor on chain; the client must never send one.
test("the swap client can never derive a zero minimum", () => {
  const swap = readFileSync(path.join(repo, "web/lib/client/arcSwap.ts"), "utf8");
  assert.match(swap, /return floor > 0n \? floor : 1n;/, "floorFrom must never return 0");
  assert.match(swap, /if \(p\.minAmountOut <= 0n\) throw new SwapUnavailable/, "executeSwap must refuse a zero floor");
});


// THE 5% IMPACT CAP, pinned to the contract.
//
// `MAX_IMPACT_BPS` in chains.ts is a mirror of a Solidity `constant`. A constant cannot drift
// at runtime, which is exactly what makes a stale mirror dangerous: the UI would keep showing
// "max 5%" while the deployed router refused at some other number, and the user would only
// find out from a revert. The contract is the source of truth; this reads it.
test("the client's MAX_IMPACT_BPS matches CappedSwapRouter.sol", () => {
  const sol = readFileSync(path.join(repo, "contracts/src/CappedSwapRouter.sol"), "utf8");
  const m = sol.match(/MAX_IMPACT_BPS\s*=\s*([0-9_]+)/);
  assert.ok(m, "MAX_IMPACT_BPS not found in CappedSwapRouter.sol");
  assert.equal(Number(m[1].replace(/_/g, "")), MAX_IMPACT_BPS, "client mirror has drifted from the contract");
  // It must also still be a constant with no setter, or the mirror is meaningless.
  assert.match(sol, /constant\s+MAX_IMPACT_BPS/, "the cap stopped being a constant");
  assert.doesNotMatch(sol, /function\s+setMaxImpact/i, "a setter would make the deployed cap unknowable from source");
});

// The capped router is a SEPARATE venue, not a replacement. If it ever becomes the value of
// `swapRouter` on Arc, every opening buy on a fresh single-sided pool starts reverting
// ImpactTooHigh - the pool is thin by construction at launch and a first buy moves it far
// more than 5%. That failure would look like "the swap is broken", not like a policy change,
// so it gets a test rather than a comment.
test("Arc's default swap venue is the uncapped router, and the capped one is separate", () => {
  const capped = cappedSwapRouterFor(arc);
  assert.match(capped, /^0x[0-9a-fA-F]{40}$/, "the capped router must be configured on Arc");
  assert.notEqual(
    capped.toLowerCase(),
    swapRouterFor(arc).toLowerCase(),
    "the capped router must not be the default venue - a 5% cap refuses opening buys on a fresh pool",
  );
});

// A chain with no capped router configured must return "", not the default one. Falling back
// to the uncapped router would silently drop the cap on a caller that explicitly asked for it.
test("a chain without a capped router does not fall back to the uncapped one", () => {
  const { cappedSwapRouter, ...rest } = arc.contracts;
  const none = { ...arc, contracts: rest };
  assert.equal(none.contracts.cappedSwapRouter, undefined, "precondition: no capped router configured");
  assert.match(swapRouterFor(none), /^0x/, "precondition: the uncapped one is still there to fall back TO");
  assert.equal(cappedSwapRouterFor(none), "", "must refuse, not fall back");
});


// THE ARC PAIRING LIST.
//
// These are real assets with real pools, and the list is ORDERED by measured depth so the
// usable ones surface first. The invariants worth defending are about honesty, not ordering:
// the base must stay first (the create page shows index 0 unconditionally and the curve can
// only pair against it), and an unmeasured asset must be distinguishable from a thin one.
test("USDC is first in Arc's pairing list and is the only one with no depth figure", () => {
  const qs = arc.quotes ?? [];
  assert.ok(qs.length > 1, "Arc should offer more than just the base");
  assert.equal(qs[0].symbol, "USDC", "the base must stay at index 0 - the create page pins it there");
  assert.equal(qs[0].maxImpactUsd, null, "depth denominated in the base against the base is circular");
  for (const q of qs.slice(1)) {
    assert.equal(typeof q.maxImpactUsd, "number", `${q.symbol} carries no measured depth`);
    assert.ok(q.maxImpactUsd > 0, `${q.symbol} has a non-positive depth figure`);
  }
});

test("the pairing list is sorted by depth, deepest first", () => {
  const d = (arc.quotes ?? []).slice(1).map((q) => q.maxImpactUsd);
  for (let i = 1; i < d.length; i++) {
    assert.ok(d[i] <= d[i - 1], `out of order at ${i}: ${d[i - 1]} then ${d[i]}`);
  }
});

test("every pairing asset is a distinct, well-formed address with real decimals", () => {
  const qs = arc.quotes ?? [];
  const seen = new Set();
  for (const q of qs) {
    assert.match(q.address, /^0x[0-9a-fA-F]{40}$/, `${q.symbol} has a malformed address`);
    const k = q.address.toLowerCase();
    assert.ok(!seen.has(k), `${q.symbol} duplicates an address already in the list`);
    seen.add(k);
    // Decimals are READ from each contract, never assumed. cirBTC is 8 and EURC is 6; a
    // blanket 18 would misprice both by orders of magnitude.
    assert.ok(Number.isInteger(q.decimals) && q.decimals >= 0 && q.decimals <= 18, `${q.symbol} decimals`);
    assert.ok(q.symbol.length > 0 && q.symbol.length <= 12, `${q.symbol} symbol length`);
  }
});

test("cirBTC and EURC keep their non-18 decimals", () => {
  const qs = arc.quotes ?? [];
  const by = (sym) => qs.find((q) => q.symbol === sym);
  assert.equal(by("cirBTC")?.decimals, 8, "cirBTC is 8dp on chain");
  assert.equal(by("EURC")?.decimals, 6, "EURC is 6dp on chain");
});


// THE DLMM VENUE.
//
// All-or-nothing on purpose. A factory with no router mints pools nobody can trade, and that
// failure surfaces on the first buyer rather than on the creator who chose the venue.
const { hasDlmm, dlmmUnavailableReason, dlmmFor } = await import("../lib/chains.ts");

// The first HoodLaunchpads (referral payout bug, no quote whitelist) are paused by address, and
// the venue returns by itself once the fixed launchpad is wired. These tests hold in BOTH
// states: they check the stack's plumbing against a stand-in launchpad, and the pause against
// whatever is configured today.
const RETIRED_DLMM = ["0x29760384023991e77eb4ad4c7439def2b590c5b7", "0x5871cd08e4f12dd655c007510f2a7ecbb54274a0"];
const withLaunchpad = (c) => ({ ...c, contracts: { ...c.contracts, dlmmLaunchpad: "0x1111111111111111111111111111111111111111" } });
const arcLive = withLaunchpad(arc);

test("a retired DLMM launchpad keeps the venue off, and says why", () => {
  const retired = RETIRED_DLMM.includes((arc.contracts.dlmmLaunchpad ?? "").toLowerCase());
  assert.equal(hasDlmm(arc), !retired);
  if (retired) assert.match(dlmmUnavailableReason(arc), /being replaced by a fixed version/);
  assert.equal(hasDlmm(arcLive), true, "a fixed launchpad reopens the venue with no other change");
});

test("Arc has the full DLMM stack", () => {
  assert.equal(hasDlmm(arcLive), true, dlmmUnavailableReason(arcLive));
  const d = dlmmFor(arcLive);
  assert.ok(d, "dlmmFor returned null for a chain that hasDlmm says is ready");
  for (const k of ["factory", "router", "quoter", "launchpad"]) {
    assert.match(d[k], /^0x[0-9a-fA-F]{40}$/, `${k} is malformed`);
  }
  const seen = new Set([d.factory, d.router, d.quoter, d.launchpad].map((a) => a.toLowerCase()));
  assert.equal(seen.size, 4, "two DLMM roles point at the same address");
});

test("Arc's bin budget respects its 2**24 per-transaction gas cap", () => {
  const d = dlmmFor(arcLive);
  // Graduation mints 2n+1 bins in ONE transaction. 203 is the measured ceiling on Arc; a
  // config above it produces a sale that completes and then cannot graduate, which is the
  // worst possible time to find out.
  assert.ok(d.maxBinsPerSide * 2 + 1 <= 203, `${d.maxBinsPerSide * 2 + 1} bins exceeds Arc's cap`);
  assert.ok(d.maxBinsPerSide > 0, "a zero bin budget makes graduation impossible");
});

test("a partial DLMM deployment is refused AND named", () => {
  // The dangerous state is three-of-four, because it looks deployed. It must not read as
  // available, and the message has to say which piece is missing or nobody can finish it.
  const { dlmmRouter, ...rest } = arcLive.contracts;
  const half = { ...arcLive, contracts: rest };
  assert.equal(hasDlmm(half), false, "three of four addresses must not count as deployed");
  assert.equal(dlmmFor(half), null, "dlmmFor must never return a partial object");
  const why = dlmmUnavailableReason(half);
  assert.match(why, /half deployed/i, why);
  assert.match(why, /dlmmRouter/, "the message must name the missing piece");
});

test("a chain with no DLMM at all says so plainly, not 'half deployed'", () => {
  const none = { ...arc, contracts: { ...arc.contracts, dlmmFactory: undefined, dlmmRouter: undefined, dlmmQuoter: undefined, dlmmLaunchpad: undefined } };
  assert.equal(hasDlmm(none), false);
  assert.match(dlmmUnavailableReason(none), /not deployed/i);
  assert.doesNotMatch(dlmmUnavailableReason(none), /half/i);
});

test("an available venue returns the empty string, like every other venue check", () => {
  assert.equal(dlmmUnavailableReason(arcLive), "");
});


// THE VENUE FALLTHROUGH.
//
// create/page.tsx dispatches the launch with a chain of ternaries that ENDS IN A BARE ELSE
// calling launchClient with `mode: mode === "CURVE" ? 1 : 0`. Every venue that chain does not
// name explicitly therefore opens a Uniswap v3 pool. That is a silent wrong-contract launch:
// it succeeds, the receipt looks fine, and the token is on a venue the creator did not pick.
// This test reads the page and fails if a Mode exists with neither a dispatch branch nor a
// refusal - so adding a venue forces you to wire it or block it, and not to discover the
// difference in production.
test("every venue either has a launch path or is refused outright", () => {
  const page = readFileSync(path.join(repo, "web/app/(site)/create/page.tsx"), "utf8");
  const m = page.match(/^type Mode =([^;]+);/m);
  assert.ok(m, "could not find the Mode union");
  const modes = [...m[1].matchAll(/"([A-Z0-9]+)"/g)].map((x) => x[1]);
  assert.ok(modes.length >= 4, `parsed too few modes: ${modes}`);

  for (const mode of modes) {
    if (mode === "V3LP" || mode === "CURVE") continue; // these ARE the bare-else branch
    const dispatched = new RegExp(`mode === "${mode}"\\s*\\n?\\s*\\?\\s*await launch`).test(page)
      || new RegExp(`\\? await launch\\w*Client\\(chain, \\{[\\s\\S]{0,40}\\)\\s*:\\s*mode === "${mode}"`).test(page);
    const refused = new RegExp(`if \\(mode === "${mode}"\\) \\{[\\s\\S]{0,400}?return;`).test(page);
    assert.ok(dispatched || refused, `venue ${mode} would fall through to the v3 launch path`);
  }
});


// TWO PAIRING ASSETS MUST NOT SHARE A SYMBOL.
//
// Arc has two contracts calling themselves WETH ($694 and $76 of depth inside the cap) and a
// second one calling itself USDC that is NOT the gas-token predeploy. In a picker that shows
// symbols, two identical labels are indistinguishable, and picking the wrong one is not a
// mistake a creator can see or undo. The address is the identity; the symbol is a label. If a
// duplicate ever has to be listed, it needs a disambiguating label FIRST, and this test is
// what forces that conversation instead of letting it ship quietly.
test("no two Arc pairing assets share a symbol", () => {
  const seen = new Map();
  for (const q of arc.quotes ?? []) {
    const prev = seen.get(q.symbol);
    assert.equal(
      prev,
      undefined,
      `two pairing assets are both labelled ${q.symbol}: ${prev} and ${q.address}. ` +
        "In the picker they are the same word. Disambiguate the label or drop one.",
    );
    seen.set(q.symbol, q.address);
  }
});

// The pairing list came from enumerating PoolCreated on Arc's v3 factory. The FIRST version
// of it was built from a scan that was still running - 9,365 of the eventual 16,316 pools -
// and it picked the thinner of the two WETHs because it ranked by pool count rather than by
// measured depth. Depth is the property that matters and pool count is a proxy for it that
// can be wrong, so this pins the outcome of that correction.
test("the WETH entry is the deeper of Arc's two WETH contracts", () => {
  const weth = (arc.quotes ?? []).filter((q) => q.symbol === "WETH");
  assert.equal(weth.length, 1, "exactly one WETH should be listed");
  assert.equal(
    weth[0].address.toLowerCase(),
    "0x128cc466b61f542da60c70e3aa11c10e19b84edb",
    "this is the WETH with ~$694 of depth; 0xd02d2b38... is the one with ~$76",
  );
});


// DEPTH IS DIRECTIONAL, AND THE EXIT IS THE ONE THAT MATTERS.
//
// The first version of this list measured only USDC -> asset. Arc's bridged USDC scores
// $1,645,996 that way and is the deepest asset on the chain by that metric, while its pool
// holds 2.91 native USDC against 42,454,660 bridged - selling 100 back returns $2.88. A
// million dollars in, nothing out. These tests pin the correction.
test("the bridged USDC is NOT a pairing asset", () => {
  const listed = (arc.quotes ?? []).map((q) => q.address.toLowerCase());
  assert.ok(
    !listed.includes("0xc2caf92179b474ae59d9fea3433db1858eb5372a"),
    "the bridged USDC pool is one-sided: $1.6M goes in, $2.88 comes back out",
  );
});

test("every listed depth is the WORSE direction, not the buy side", () => {
  // Measured 2026-09-21, min(buy, sell-back). If a snapshot ever reappears at its buy-side
  // value, someone has re-measured one direction only and the list is lying again.
  const buySide = { SPY: 21, TSLA: 15, OPENAI: 90, SPCX: 88, AAPL: 1678 };
  for (const [sym, buy] of Object.entries(buySide)) {
    const q = (arc.quotes ?? []).find((x) => x.symbol === sym);
    assert.ok(q, `${sym} vanished from the list`);
    assert.ok(
      q.maxImpactUsd < buy,
      `${sym} is listed at ${q.maxImpactUsd}, which is its BUY-side depth (${buy}). The exit is thinner.`,
    );
  }
});

test("the client measures both directions and reports the worse one", () => {
  const src = readFileSync(path.join(repo, "web/lib/client/arcSwap.ts"), "utf8");
  assert.match(src, /sellBack/, "measureQuoteCapacity no longer measures the exit");
  assert.match(src, /oneSided/, "the one-sided flag is gone");
  // the min, not the max, not the buy side
  assert.match(src, /buy\.maxIn < sellBack \? buy\.maxIn : sellBack/, "it stopped taking the worse direction");
  const page = readFileSync(path.join(repo, "web/app/(site)/create/page.tsx"), "utf8");
  assert.match(page, /One-sided pool/, "the create page no longer warns about a one-sided pool");
});


// EVERY EQUITY-NAMED PAIRING ASSET MUST CARRY ITS DISCLAIMER.
//
// These are third-party contracts named after real companies. Nothing on chain shows an asset
// behind any of them and one key can pause all ten. A creator scanning chips that read NVDA
// and AAPL will assume otherwise unless the page says so, so the page has to say so, and the
// set that triggers the warning has to stay in step with what is actually listed.
test("every equity-named pairing asset is covered by the create page's warning set", () => {
  const page = readFileSync(path.join(repo, "web/app/(site)/create/page.tsx"), "utf8");
  const m = page.match(/const EQUITY_NAMED = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, "EQUITY_NAMED is gone from the create page");
  const flagged = new Set([...m[1].matchAll(/"([A-Z]+)"/g)].map((x) => x[1]));
  // Anything listed whose symbol is a company or fund ticker must be in that set.
  const known = ["NVDA", "AAPL", "TSLA", "GME", "AMC", "SPY", "CRCL", "SPCX", "OPENAI", "ANTHROPIC"];
  for (const sym of known) {
    const listed = (arc.quotes ?? []).some((q) => q.symbol === sym);
    if (!listed) continue;
    assert.ok(flagged.has(sym), `${sym} is offered as a pairing asset but carries no warning`);
  }
  // Circle's own assets must NOT be flagged - they are a different thing and a blanket
  // warning that covers everything teaches a creator to ignore it.
  for (const sym of ["USDC", "EURC", "cirBTC", "WETH"]) {
    assert.ok(!flagged.has(sym), `${sym} should not carry the third-party warning`);
  }
  assert.match(page, /not\s*\n?\s*against the company/, "the warning text is gone");
});


// THE /rh PAGE MAKES CHECKABLE CLAIMS. CHECK THEM.
//
// It tells a reader that eight named stocks are in ArcStocks' published reserve and that the
// set below was matched by contract address, not by ticker. If the Robinhood quote list ever
// drops one of them, the page keeps asserting it and the evidence quietly stops existing.
// Read the DEPLOYMENT RECORD, not CHAINS: this file pins NEXT_PUBLIC_CHAINS to "arc-mainnet"
// so CHAINS is filtered. The record is the source of truth the /rh page ultimately renders.
const rhChain = JSON.parse(readFileSync(path.join(repo, "web/lib/generated/robinhood.json"), "utf8"));

test("every stock the /rh page credits to ArcStocks' reserve is actually a Robinhood quote", () => {
  const page = readFileSync(path.join(repo, "web/app/(site)/rh/page.tsx"), "utf8");
  const m = page.match(/const ARCSTOCKS_RESERVE = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, "ARCSTOCKS_RESERVE is gone from the /rh page");
  const claimed = [...m[1].matchAll(/"([A-Z]+)"/g)].map((x) => x[1]);
  assert.equal(claimed.length, 8, `the page says "all eight"; the set has ${claimed.length}`);
  const symbols = new Set((rhChain.quotes ?? []).map((q) => q.symbol));
  for (const sym of claimed) {
    assert.ok(symbols.has(sym), `/rh credits ${sym} to ArcStocks' reserve but it is not a Robinhood quote`);
  }
});

test("the ArcStocks reserve stocks are the addresses ArcStocks actually holds", () => {
  // Verified against its published reserve list on 2026-09-21, by ADDRESS. A ticker match is
  // not an asset match - Arc separately carries ten unrelated tokens using these same symbols.
  const want = {
    AAPL: "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9",
    AMZN: "0x12f190a9f9d7d37a250758b26824b97ce941bf54",
    GOOGL: "0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3",
    META: "0xc0d6457c16cc70d6790dd43521c899c87ce02f35",
    NVDA: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
    QQQ: "0xd5f3879160bc7c32ebb4dc785f8a4f505888de68",
    SPY: "0x117cc2133c37b721f49de2a7a74833232b3b4c0c",
    TSLA: "0x322f0929c4625ed5bad873c95208d54e1c003b2d",
  };
  for (const [sym, addr] of Object.entries(want)) {
    const q = (rhChain.quotes ?? []).find((x) => x.symbol === sym);
    assert.ok(q, `${sym} is no longer a Robinhood quote`);
    assert.equal(q.address.toLowerCase(), addr, `${sym} points at a different contract than ArcStocks holds`);
  }
});

test("the /rh stock count excludes things that are not stocks", () => {
  const page = readFileSync(path.join(repo, "web/app/(site)/rh/page.tsx"), "utf8");
  const m = page.match(/const NOT_A_STOCK = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, "NOT_A_STOCK is gone");
  const excluded = new Set([...m[1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]));
  // The base asset and the stablecoins are not equities and must never be counted as such.
  for (const sym of ["WETH", "USDG", "USDe"]) {
    assert.ok(excluded.has(sym), `${sym} would be counted as a tokenized equity`);
  }
  const stocks = (rhChain.quotes ?? []).filter((q) => !excluded.has(q.symbol));
  assert.ok(stocks.length > 80, `only ${stocks.length} stocks left after exclusions`);
  assert.ok(!stocks.some((q) => q.symbol === rhChain.baseSymbol), "the base asset is in the stock count");
});

test("Robinhood's DLMM bin budget matches what /rh tells the reader", () => {
  const d = dlmmFor(withLaunchpad(rhChain));
  assert.ok(d, "the /rh page renders a DLMM section that dlmmFor says does not exist");
  // and the page only renders it when the venue is on
  assert.match(readFileSync(path.join(repo, "web/app/(site)/rh/page.tsx"), "utf8"), /\{hasDlmm\(rh\) && dlmm && \(/);
  // 2n+1 is what the page prints. Robinhood's 2**50 block limit leaves room for 200/side.
  assert.equal(d.maxBinsPerSide * 2 + 1, 401);
});


// ROBINHOOD HAS THE SAME SWAP LAYER AS ARC.
//
// The chain could LAUNCH and not TRADE: hasV3/hasCurve/hasDlmm were all true while
// swapRouter, quoter and cappedSwapRouter were all empty. On the chain carrying ~90
// tokenized equities that meant /swap dead, no live depth on /create, and no 5% cap.
test("Robinhood carries a full swap layer, not just a launcher", () => {
  const c = { ...rhChain, label: "Robinhood Chain" };
  assert.match(swapRouterFor(c), /^0x[0-9a-fA-F]{40}$/, "no swap router");
  assert.match(cappedSwapRouterFor(c), /^0x[0-9a-fA-F]{40}$/, "no capped router");
  assert.match(c.contracts.quoter ?? "", /^0x[0-9a-fA-F]{40}$/, "no quoter");
  // swapRouterFor and cappedSwapRouterFor BOTH require a quoter; a router with nothing to
  // price it executes trades nobody could see the output of first.
  const noQuoter = { ...c, contracts: { ...c.contracts, quoter: undefined } };
  assert.equal(swapRouterFor(noQuoter), "", "a router without a quoter must not be offered");
  assert.equal(cappedSwapRouterFor(noQuoter), "", "a capped router without a quoter must not be offered");
});

const { feeTiersFor, DEFAULT_V3_FEE_TIERS } = await import("../lib/chains.ts");

test("fee tiers come from the chain, not from a constant named after Arc", () => {
  // Both chains happen to enable the same four, which is exactly why this must be per-chain:
  // hardcoded Arc tiers were right on Robinhood by coincidence, and the next chain is where
  // that stops being true.
  assert.deepEqual([...feeTiersFor(rhChain)], [100, 500, 3000, 10000]);
  assert.deepEqual([...feeTiersFor(arc)], [...DEFAULT_V3_FEE_TIERS]);
  const odd = { ...arc, contracts: { ...arc.contracts, feeTiers: [500, 3000] } };
  assert.deepEqual([...feeTiersFor(odd)], [500, 3000], "a chain's own tiers must win");
  const src = readFileSync(path.join(repo, "web/lib/client/arcSwap.ts"), "utf8");
  assert.doesNotMatch(src, /ARC_FEE_TIERS/, "the swap client still hardcodes Arc's tiers");
});

test("the Arc-only RPC repair cannot fire on another chain", async () => {
  // It hands the wallet a hardcoded Arc endpoint. On Robinhood that would replace a working
  // RPC with one that cannot serve the chain - worse than the fault it repairs.
  const { repairArcRpc } = await import("../lib/client/arcSwap.ts");
  for (const key of [...CHAINS.map(chain => chain.key).filter(key => key !== "arc-mainnet"), "typo", "", undefined]) {
    assert.equal(await repairArcRpc(key), false, `Arc RPC repair must refuse ${key}`);
  }
});


// NOT EVERY CHAIN HAS MULTICALL3.
//
// Arc does; Robinhood has ZERO bytes at the canonical address. quoteSwap batched every read
// through it unconditionally, so on Robinhood every quote failed with "Could not price this
// trade" while `cast` answered the same question fine. A multichain launchpad cannot assume
// one chain's infrastructure is present on the next one.
test("the swap client works on a chain with no Multicall3", () => {
  const src = readFileSync(path.join(repo, "web/lib/client/arcSwap.ts"), "utf8");
  assert.match(src, /function hasMulticall/, "the multicall check is gone");
  assert.match(src, /function batchRead/, "the multicall-free fallback is gone");
  // Exactly one direct multicall call may remain: the one INSIDE batchRead.
  const direct = (src.match(/await multicall\(wagmiConfig/g) ?? []).length;
  assert.equal(direct, 1, `${direct} direct multicall calls - every read must go through batchRead`);
  assert.match(src, /Promise\.allSettled/, "the fallback must tolerate per-call failure like allowFailure does");
});

// The swap picker must offer the chain's pairing assets, or the assets that define the chain
// are unreachable. Searching "NVDA" on Robinhood returned "No token matches that" while ~90
// tokenized equities sat in the config with live pools.
test("the swap picker offers the chain's pairing assets", () => {
  const page = readFileSync(path.join(repo, "web/app/(site)/swap/page.tsx"), "utf8");
  assert.match(page, /for \(const q of quotesFor\(cfg\)\)/, "the swap picker no longer lists pairing assets");
  // decimals must come from config, never defaulted - Arc USDC is 6 and cirBTC is 8.
  assert.match(page, /decimals: q\.decimals/, "the picker assumes decimals instead of reading them");
});


// FEE TIERS ARE NOT UNIVERSAL, AND BSC IS THE PROOF.
//
// Uniswap v3 enables 100/500/3000/10000. PancakeSwap v3 enables 100/500/2500/10000 - it has
// a 0.25% tier and NO 0.3% tier. Read off both factories on 2026-09-21. Quoting Uniswap's
// tiers on BSC asks for a pool that cannot exist and skips the one holding the liquidity, so
// every quote silently misses the real market rather than failing loudly.
test("BSC carries PancakeSwap's tiers, not Uniswap's", () => {
  const bsc = CHAINS.find((c) => c.key === "bsc-mainnet")
    ?? JSON.parse(readFileSync(path.join(repo, "web/lib/generated/base.json"), "utf8"));
  const src = readFileSync(path.join(repo, "web/lib/chains.ts"), "utf8");
  const i = src.indexOf('key: "bsc-mainnet"');
  assert.ok(i > 0, "bsc-mainnet is gone from chains.ts");
  const blk = src.slice(i, src.indexOf("quotes: [", i));
  const m = blk.match(/feeTiers: \[([^\]]+)\]/);
  assert.ok(m, "BSC has no explicit feeTiers - it would inherit Uniswap's and miss its pools");
  const tiers = m[1].split(",").map((x) => Number(x.trim()));
  assert.ok(tiers.includes(2500), "PancakeSwap's 0.25% tier is missing");
  assert.ok(!tiers.includes(3000), "3000 does not exist on PancakeSwap v3 and must not be quoted");
});
