/**
 * R4-2, THE APP HALF. The chain half is asserted in Solidity against PancakeSwap's own pair
 * (contracts/test/BscGraduation.t.sol); this asserts that the page SAYS what the chain now
 * DOES, by RENDERING the real `components/SafetyPanel.tsx` - the app's own source, transpiled
 * by the app's own toolchain - and reading the strings out of the markup.
 *
 * The point of rendering rather than string-matching the file: a tooltip is chosen by a
 * three-way branch on the venue, and a proof that greps for the sentence would pass just as
 * happily if the branch that selects it were wrong. Here the fixtures are the three venue
 * shapes and the assertion is on what comes out.
 *
 *   node contracts/script/prove-tax-row.mjs
 *
 * Writes nothing, touches no chain, and asks no third party anything. It DOES read one file
 * besides the app's own source: `script/fixtures/backing-bsc-mainnet.json`, a recording of
 * the `aggregate3` traffic one real run of `lib/server/backing.ts` produced. Section 10 runs
 * that producer for real against the recording rather than against a payload pasted in by
 * hand - see the note there, and `script/record-backing.mjs` to re-record it.
 *
 * Section 9 is the one exception and it is deliberate: the inputs it has to prove are NOT
 * published as a verdict are "a DNS failure" and "a connect timeout", so it resolves one
 * name under `.invalid` (the TLD RFC 2606 reserves as guaranteed never to resolve) and opens
 * one TCP connection toward 192.0.2.1 (TEST-NET-1, reserved for documentation and not
 * routable). Neither can reach a real host. The second costs ~5s, which is the probe's own
 * 4s socket timeout being measured rather than assumed.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../../web");
const require = createRequire(path.join(WEB, "package.json"));

// The app's own transpiler (a Next dependency), so nothing here re-types the component. The
// AUTOMATIC jsx runtime, because that is what the app is written against: its components do not
// import React, and the classic runtime would fail on every one of them.
const { transform } = require("sucrase");
require("pirates").addHook(
  (code, filePath) =>
    transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
  { exts: [".ts", ".tsx", ".js", ".jsx"], ignoreNodeModules: true },
);

// Next resolves the "@/..." alias from tsconfig; plain node does not. Teach the loader the
// one rule tsconfig states, rather than editing any app source to suit this script.
const Module = require("node:module");
const tsconfig = require(path.join(WEB, "tsconfig.json"));
const alias = tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*";
const aliasRoot = path.resolve(WEB, alias.replace(/\/\*$/, ""));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return resolve.call(this, req.startsWith("@/") ? path.join(aliasRoot, req.slice(2)) : req, ...rest);
};

// `import "server-only"` is a Next BUILD marker - it exists to make a client bundle fail, and
// there is no bundle here. Answer it with an empty module rather than installing the package
// or editing the app source, which is the same rule the alias hook above follows.
const load = Module._load;
Module._load = function (req, ...rest) {
  return req === "server-only" ? {} : load.call(this, req, ...rest);
};

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { SafetyPanel } = require(path.join(WEB, "components/SafetyPanel.tsx"));
const { FeeOnTransferPanel } = require(path.join(WEB, "components/FeeOnTransferPanel.tsx"));
const { HoldersPanel } = require(path.join(WEB, "components/HoldersPanel.tsx"));
const { MarketStat } = require(path.join(WEB, "components/MarketStat.tsx"));
const { UsdStat } = require(path.join(WEB, "components/ui.tsx"));
// The shared vocabulary both halves of the app import rather than retype. See lib/unread.ts.
const { UNREAD_ANTISNIPE, UNREAD_KYC, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES } = require(path.join(WEB, "lib/unread.ts"));

let pass = 0;
const fails = [];
const ok = (cond, msg) => (cond ? pass++ : fails.push(msg));

/** A token whose only interesting properties are the ones the Tax row branches on. */
const base = {
  address: "0x0000000000000000000000000000000000000001",
  name: "T", symbol: "T", metadataURI: "", creator: "0x0000000000000000000000000000000000000002",
  mode: "CURVE", graduated: false, category: "utility", taxBps: 600, currentTaxBps: 600,
  lpMode: "burn", lockUnlockTime: 0, devHoldsBps: 100, kyc: true, gradV2: false,
};

const render = (t) => renderToStaticMarkup(React.createElement(SafetyPanel, { t }));

/** The `title=` attribute of the row whose label cell is `label`. */
function tipOf(html, label) {
  // Each row is one <li title="...">, and the label is inside it. Take the li that contains it.
  const lis = html.split("<li ").slice(1).map((s) => "<li " + s.split("</li>")[0]);
  const li = lis.find((s) => s.includes(`>${label}</span>`));
  if (!li) return null;
  const m = li.match(/^<li title="([^"]*)"/);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&") : "";
}

const CREATOR_CLAIM = "the creator is not exempt";

// ── 1. A GRADUATED V2 PAIR. Both legs are levied by the token and nobody is exempt, which is
// the statement R4-2 made true. This is the only shape allowed to name the creator.
{
  const html = render({ ...base, mode: "CURVE", graduated: true, gradV2: true });
  const tip = tipOf(html, "Tax");
  ok(tip !== null, "the Tax row is rendered at all on a graduated v2 launch");
  ok(tip.includes(CREATOR_CLAIM), `v2 pair tip must name the creator, got: ${tip}`);
  ok(tip.includes("6.00%"), `v2 pair tip must quote this launch's own rate, got: ${tip}`);
  ok(tip.includes("both legs of the pair"), `v2 pair tip must say both legs, got: ${tip}`);
}

// ── 2. A V3 POOL. The token taxes buys only and the sell tax lives in LaunchRouter, so a
// seller who routes around this app pays nothing. Borrowing the v2 sentence here would be a
// LIE OF EXACTLY THE KIND R4-2 WAS - a true statement about one venue printed under another.
{
  const html = render({ ...base, mode: "V3LP", graduated: false, gradV2: false });
  const tip = tipOf(html, "Tax");
  ok(!tip.includes(CREATOR_CLAIM), `v3 tip must NOT claim the creator is covered, got: ${tip}`);
  ok(tip.includes("router"), `v3 tip must say where the sell tax lives, got: ${tip}`);
  ok(tip.includes("pays nothing"), `v3 tip must disclose the route-around, got: ${tip}`);
}

// ── 3. A BONDING CURVE that has not graduated. There is no token-level tax at all yet: the
// launchpad charges buys AND sells directly and consults no exempt list on that path.
{
  const html = render({ ...base, mode: "CURVE", graduated: false, gradV2: false });
  const tip = tipOf(html, "Tax");
  ok(!tip.includes(CREATOR_CLAIM), `curve tip must not name the pair's rule, got: ${tip}`);
  ok(tip.includes("launchpad charges it directly"), `curve tip must name the charger, got: ${tip}`);
  ok(tip.includes("no exempt list"), `curve tip must say there is no exempt list, got: ${tip}`);
}

// ── 4. THE CAP IS STILL THE THING THE ROW SCORES. The tip changed; the pass/fail did not.
{
  const good = render({ ...base, category: "utility", taxBps: 600, gradV2: true });
  const bad = render({ ...base, category: "meme", taxBps: 600, gradV2: true });
  ok(good.includes("6/6"), "a 6% utility launch still scores every row");
  ok(bad.includes("5/6"), "a 6% MEME launch is still over its 2% cap and still fails a row");
  ok(bad.includes("over the 2% cap"), "and still says why");
}

// ── 4b. AND THE ROWS R4-2 DID NOT TOUCH STILL SAY WHAT THEY SAID. Found the hard way: the
// first version of this proof asserted only on the Tax row, and a mutation that wiped the
// LIQUIDITY row's tip entirely passed 21/21. A panel proof that watches one row is a panel
// proof that lets four rows rot.
{
  const curve = render({ ...base, mode: "CURVE", graduated: false, lpMode: "burn" });
  ok(
    tipOf(curve, "Liquidity").includes("the supply is on the bonding curve"),
    "the Liquidity row still explains a pre-LP curve",
  );
  const v2 = render({ ...base, graduated: true, gradV2: true, lpMode: "lock", lockUnlockTime: 1 });
  ok(
    tipOf(v2, "Liquidity").includes("can only ever pay the creator"),
    "the Liquidity row still distinguishes the v2 locker from the v3 one",
  );
  ok(tipOf(v2, "Supply").includes("no mint function"), "the Supply row is untouched");
  ok(tipOf(v2, "Launch").includes("0xvault.fun factory"), "the Launch row is untouched");
  ok(
    render({ ...base, kyc: false }).includes("identity unknown"),
    "the Creator row still names the risk of an anonymous team",
  );
}

// ── 4c. THE RATE A TRADE PAYS RIGHT NOW - the case this file is named for and did not have.
//
// `Launchpad.MAX_LAUNCH_TAX` is 3000 bps and a launch may sit at it for up to seven days, so
// the Tax row's number is the one figure on this panel a buyer turns straight into money. It
// used to print `taxBps`: a launch charging 30% rendered "Tax 2.00%" with a tick and a 6/6
// score. Reverting line 22 to that reintroduces it, and this harness - the one dedicated to
// the Tax row - stayed 26/26 green, because every fixture in it had a settled tax. Only
// `prove-feed-shape` noticed, with three assertions, in a file about something else.
//
// BOTH AXES, because either can hold the window open on its own: `LaunchToken.currentTaxBps`
// decays over TIME and over BOUGHT VOLUME and takes the higher of the two. A panel that gated
// on `launchTaxLeftSec > 0` would pass a time-axis fixture and be wrong for every launch that
// hit its clock but not its volume, so the two fixtures differ in nothing but the axis and the
// panel has to answer them identically.
// A GRADUATED v2 PAIR, because that is the shape where the tip quotes the rate as well as the
// row, and where the token itself is charging both legs of every trade at it.
const ELEVATED = 3000; // Launchpad.MAX_LAUNCH_TAX
const snipeBase = { ...base, category: "meme", taxBps: 200, currentTaxBps: ELEVATED, graduated: true, gradV2: true };
const byTime = { ...snipeBase, launchTaxLeftSec: 240, launchTaxVolumeLeft: 0 };
const byVolume = { ...snipeBase, launchTaxLeftSec: 0, launchTaxVolumeLeft: 5e7 };
{
  for (const [axis, t] of [["the TIME axis", byTime], ["the BOUGHT-VOLUME axis", byVolume]]) {
    const html = render(t);
    const rows = html.split("<li ").slice(1).map((s) => "<li " + s.split("</li>")[0]);
    const row = rows.find((s) => s.includes(">Tax</span>")) ?? "";
    ok(row.includes("30.00% now"), `${axis}: the row quotes what a trade pays RIGHT NOW, not what it settles at`);
    ok(!/>2\.00%</.test(row), `${axis}: and does not print the steady rate as the rate`);
    ok(row.includes("stepping down to 2.00%"), `${axis}: while still saying where it settles, so 30% is not read as permanent`);
    ok(row.includes("anti-snipe tax"), `${axis}: and naming it, because a disclosed decaying window is not the same as a 30% token`);
    ok(html.includes("5/6"), `${axis}: it costs the row its point - a buy right now really does pay 30%`);
    ok(!html.includes("6/6"), `${axis}: so the panel cannot show a perfect score over a 30% haircut`);
    // The tip is chosen by venue and QUOTES the rate; a tip that quoted the settled rate under
    // a row printing the live one would be the same lie moved into the hover text.
    ok(tipOf(html, "Tax").includes("30.00%"), `${axis}: the v2 tip quotes the live rate too, got: ${tipOf(html, "Tax")}`);
  }
  // THE TWO AXES ARE THE SAME ANSWER. This is the assertion that fails for an implementation
  // reading a clock instead of the rate: nothing about the row may depend on WHICH axis is
  // still holding the window open.
  ok(render(byTime) === render(byVolume), "the panel answers the two axes identically, because it reads the rate and not the clock");
}

// ── 4d. AND THE CONTROLS FOR IT, ON EVERY VENUE THAT CONSUMES THE VALUE ──────────────
//
// This section used to render its controls on ONE fixture, a bonding curve, and that is a
// harness with the exact shape of the bug it exists to catch. ON A CURVE NOTHING CONSUMES
// `liveTaxBps`: the Tax row's value and its risk line are both behind `elevated` (false the
// moment the live rate arrives as the 0 sentinel), and the curve tip does not quote a rate at
// all. So the mutation these controls are for -
//
//     const liveTaxBps = t.currentTaxBps || 0;      // the `Math.max(t.taxBps, ...)` floor dropped
//
// - SURVIVED 47/47 GREEN. The only ungated consumer of `liveTaxBps` is the v2 tip
// ("their exit pays the same 6.00% yours does"), and the graduated-v2 venue was the one venue
// the control never used: it rendered "...the same 0.00% yours does." and no assertion looked.
//
// So the fixture is a LOOP over every venue shape the panel branches on, and the assertion is
// made over the WHOLE rendered panel instead of one string - for a launch whose base is 2%,
// nothing anywhere may print 0.00%, on any venue, whatever the live rate did or did not do.
const VENUES = [
  { name: "a bonding curve", shape: { mode: "CURVE", graduated: false, gradV2: false }, quotesTheRate: false },
  { name: "a graduated v2 pair", shape: { mode: "CURVE", graduated: true, gradV2: true }, quotesTheRate: true },
  { name: "a V3LP launch", shape: { mode: "V3LP", graduated: false, gradV2: false }, quotesTheRate: false },
  { name: "a v3-graduated curve", shape: { mode: "CURVE", graduated: true, gradV2: false }, quotesTheRate: false },
];
{
  const meme = { ...base, category: "meme", taxBps: 200, launchTaxBps: ELEVATED, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0 };
  for (const v of VENUES) {
    const at = (extra) => render({ ...meme, ...v.shape, ...extra });

    // (i) A SETTLED launch. "now" is what makes an elevated rate readable as temporary, so it
    // must not appear over a rate that is not going to move.
    const settled = at({ currentTaxBps: 200 });
    ok(!/ now/.test(settled), `${v.name}: a settled launch says 2.00%, with no "now" to imply it is about to change`);
    ok(settled.includes("6/6"), `${v.name}: and keeps every row`);
    ok(!/anti-snipe tax/.test(settled), `${v.name}: and carries no anti-snipe line`);

    // (ii) THE FLOOR. 0 with nothing saying why (a pad-priced curve, an old summary) must
    // render EXACTLY what a real reading of the base renders - that is what "the base is the
    // floor" means, stated as an equality so it cannot be satisfied by one string in one row.
    // THIS IS THE ASSERTION THAT KILLS THE DROPPED FLOOR, and it kills it on every venue at
    // once rather than on whichever one someone happened to pick.
    const floored = at({ currentTaxBps: 0 });
    ok(floored === settled, `${v.name}: an unread-but-unnamed 0 renders identically to a real reading of the base`);
    ok(!/\b0\.00%/.test(floored), `${v.name}: the 0 sentinel never reaches the screen as a rate`);
    ok(floored.includes("2.00%"), `${v.name}: it falls back to the base, which is the floor the contract guarantees`);
    ok(floored.includes("6/6"), `${v.name}: and the base being the floor is not itself a failure`);

    // (iii) ELEVATED, on every venue - the row is venue-independent and was only ever checked
    // on v2, so a panel that gated `elevated` on the venue would have passed 4c.
    const hot = at({ currentTaxBps: ELEVATED });
    const rows = hot.split("<li ").slice(1).map((s) => "<li " + s.split("</li>")[0]);
    const row = rows.find((s) => s.includes(">Tax</span>")) ?? "";
    ok(row.includes("30.00% now"), `${v.name}: the row quotes what a trade pays right now`);
    ok(row.includes("stepping down to 2.00%"), `${v.name}: and where it settles`);
    ok(hot.includes("5/6") && !hot.includes("6/6"), `${v.name}: a live 30% costs the row its point`);
    ok(!/\b0\.00%/.test(hot), `${v.name}: and nothing prints 0.00% here either`);
    const tip = tipOf(hot, "Tax");
    ok(
      v.quotesTheRate ? tip.includes("30.00%") : !tip.includes("30.00%"),
      `${v.name}: the tip quotes the live rate iff this venue's tip talks about a rate at all, got: ${tip}`,
    );

    // (iv) AND THE NAMED UNREAD, on every venue: not graded, and still no sentinel on screen.
    const blind = at({ currentTaxBps: 0, unread: [UNREAD_ANTISNIPE] });
    ok(!/\b0\.00%/.test(blind), `${v.name}: an unread rate does not print the sentinel`);
    ok(/did not read/.test(blind), `${v.name}: it says the live rate did not read`);
    ok(blind.includes("5/5"), `${v.name}: and the row leaves the fraction entirely`);
  }
}

// ── 4e. A READ THAT DID NOT COME BACK IS NOT A ROW THAT PASSED ───────────────────────
//
// 4d asserts what the panel does with `currentTaxBps: 0` when nothing says why - it floors at
// the base, which is right, and it keeps its point, which was right only because 0 could also
// mean "a pad-priced curve". It cannot mean more than that, because the number is all the
// panel was ever given: `read.ts` published the BASE rate when `antiSnipe()` failed, so the
// floor and a real reading of the base were the same bytes and the row scored a launch that
// might have been charging 30% at 6/6.
//
// `lib/unread.ts` is the missing half. The producer now NAMES the read, and a row resting on
// one is not graded at all - the rule `/scan` has applied to its own reads for two rounds.
// The fixtures are hand-built here on purpose: the producer half is measured against a real
// chain in `prove-reader-unread.mjs`, and what this file is for is what the PANEL does with
// the answer.
{
  const meme = { ...base, category: "meme", taxBps: 200, launchTaxBps: ELEVATED };
  const read = render({ ...meme, currentTaxBps: 200, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0 });
  const blind = render({ ...meme, currentTaxBps: 0, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0, unread: [UNREAD_ANTISNIPE] });
  const denom = (html) => Number((html.match(/(\d)\/(\d)/) ?? [0, 0, 0])[2]);
  const score = (html) => Number((html.match(/(\d)\/(\d)/) ?? [0, 0, 0])[1]);

  ok(read.includes("6/6"), "a launch whose live rate READ as the base still scores every row");
  ok(!blind.includes("6/6"), "an unread live rate does not");
  ok(denom(blind) === denom(read) - 1, `the undecided row leaves the DENOMINATOR, it is not failed (${denom(blind)} vs ${denom(read)})`);
  ok(score(blind) === score(read) - 1, "and it takes its pass with it, so the fraction cannot be gamed either way");
  ok(/did not read/.test(blind), "the row says the live rate did not read");
  ok(/up to 30%/.test(blind), "and what that leaves open, because the ceiling is what makes it matter");
  ok(/floor/.test(blind) && /not the price/.test(blind), "and that the base rate is a floor rather than the price");
  ok(!/2\.00% now/.test(blind), "it never prints the base rate as the live one");
  ok(!/\b0\.00%/.test(blind), "nor the 0 sentinel as a rate");
  // The tip is chosen by venue and is unaffected: an unread RATE says nothing about which
  // venue charges it, and greying that out would be the over-correction.
  ok(tipOf(blind, "Tax").startsWith("Capped on-chain:"), "the venue tip is untouched - the rate is unread, not the venue");

  // THE OTHER FIELD WITH THE SAME SHAPE. `kyc: false` is a claim about a PERSON, and it is
  // what an unreachable attestation registry produced for every creator on the feed.
  const anon = render({ ...meme, currentTaxBps: 200, kyc: false });
  const unknownKyc = render({ ...meme, currentTaxBps: 200, kyc: false, unread: [UNREAD_KYC] });
  ok(/identity unknown/.test(anon), "an anonymous creator is still called one");
  ok(!/identity unknown/.test(unknownKyc), "but an unread REGISTRY is not");
  ok(/did not answer/.test(unknownKyc), `it says the registry did not answer (${unknownKyc.match(/the KYC registry[^<]*/)?.[0] ?? "(not found)"})`);
  ok(/not checked/.test(unknownKyc), "and the row's value says the check did not happen");
  ok(denom(unknownKyc) === denom(anon) - 1, `and that row leaves the denominator too (${denom(unknownKyc)} vs ${denom(anon)})`);
  ok(score(unknownKyc) === score(anon), "without changing the passes, because an anonymous creator was never a pass");
}

// ── 5. EVERY SHAPE PRINTS EXACTLY ONE TIP, so no branch can silently fall through to
// undefined and leave the row with nothing to say.
for (const t of [
  { ...base, gradV2: true, graduated: true },
  { ...base, mode: "V3LP" },
  { ...base },
  { ...base, mode: "CURVE", graduated: true, gradV2: false },
]) {
  const tip = tipOf(render(t), "Tax");
  ok(typeof tip === "string" && tip.length > 40, `every venue shape has a tip, got: ${tip}`);
  ok(tip.startsWith("Capped on-chain: 2% meme, 6% utility."), `the cap stays first, got: ${tip}`);
}

// ── 6. THE FEE-ON-TRANSFER PANEL, ON EVERY VENUE ─────────────────────────────────────
//
// The machine feed has published `tax.feeOnTransferLegs` for two rounds - "none" on a curve,
// "buy" on a v3 pool, "both" on a v2 pair - and the human page rendered its panel under
// `token.gradV2 &&`, so an aggregator was told a V3LP launch withholds on buys and a reader
// was not. The panel now derives the venue the way `tokenInfo.ts` derives the field, and this
// is the assertion that the two stay the same derivation.
//
// The v3 half is the one worth having. Its failure is QUIETER than v2's, and quieter is worse:
// a v2 sell through a plain router reverts and makes the trader look for a reason, while a v3
// buy through an aggregator SUCCEEDS with its slippage guard cleared and simply pays short.
// `prove-feed-shape.mjs` measured that through the real `SwapRouter02` on BNB Chain with
// `amountOutMinimum` set to the router's own quote: guard 90636197733520736950677160 cleared,
// recipient credited 88823473778850322211663617, short by exactly 200 bps.
const V2_ONLY = ["every transfer into and out of", "creator is not on it", "swapExactTokensForTokensSupportingFeeOnTransferTokens"];
const V3_ONLY = ["not evidence of a full fill", "amountOutMinimum", "only checks the money going"];
{
  const fot = (t) => renderToStaticMarkup(React.createElement(FeeOnTransferPanel, { t, v2Dex: "PancakeSwap" }))
    .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const meme = { ...base, category: "meme", taxBps: 200, currentTaxBps: 200 };

  for (const v of VENUES) {
    const html = fot({ ...meme, ...v.shape });
    const onCurve = v.shape.mode === "CURVE" && !v.shape.graduated;
    if (onCurve) {
      // A curve has `pair == address(0)`: the launchpad charges the curve's own legs and an
      // ordinary transfer is untaxed, so there is no fee-on-transfer claim to make and making
      // one would be a warning about a property this token does not yet have.
      ok(html === "", `${v.name}: renders nothing - there is no venue and no transfer tax yet`);
      continue;
    }
    ok(html !== "", `${v.name}: the panel renders at all - this is the gate that was \`token.gradV2 &&\``);
    const wanted = v.shape.gradV2 ? V2_ONLY : V3_ONLY;
    const forbidden = v.shape.gradV2 ? V3_ONLY : V2_ONLY;
    for (const s of wanted) ok(html.includes(s), `${v.name}: the panel must say "${s}"`);
    // AND MUST NOT BORROW THE OTHER VENUE'S SENTENCES, which is the failure mode a copied
    // paragraph creates: every claim in V2_ONLY is FALSE on v3 and every claim in V3_ONLY is
    // false on v2, so a panel carrying both is worse than the one that showed neither.
    for (const s of forbidden) ok(!html.includes(s), `${v.name}: must not borrow the other venue's claim "${s}"`);
    ok(html.includes("2% tax"), `${v.name}: it quotes this launch's own live rate`);
  }

  // THE V3 PANEL SAYS WHICH LEG IS WHICH. "Fee-on-transfer" alone would read as "both", which
  // is the v2 case; on v3 the sell leg is not levied by the token at all and the router charges
  // it instead, so a seller routing around this app pays nothing - the same fact SafetyPanel's
  // Tax row tip carries, and the two must not drift.
  const v3 = fot({ ...meme, mode: "V3LP", graduated: false, gradV2: false });
  ok(v3.includes("Fee-on-transfer buys"), "the v3 heading names the leg, so it is not read as a both-legs token");
  ok(/levies\s*<b>nothing<\/b>\s*on the way in/.test(v3.replace(/\s+/g, " ")), "and the panel says the sell leg is not levied");
  ok(v3.includes("pays no tax at all"), "and that a seller routing around this app pays nothing");
  ok(fot({ ...meme, mode: "CURVE", graduated: true, gradV2: true }).includes("Fee-on-transfer token"), "the v2 heading still claims the whole token");

  // AND THE PAGE DOES NOT RE-GATE IT. Everything above is about the component, and the defect
  // was in the CALLER: `{token.gradV2 && <FeeOnTransferPanel …>}`, so a V3LP launch rendered
  // none of it while `/api/token-info` told an aggregator the same launch withholds on buys.
  // The venue branch belongs inside the component (it is the thing the proof can render), so
  // the page must hand it the token and no condition.
  const tokenPage = readFileSync(path.join(WEB, "app/token/[address]/page.tsx"), "utf8");
  ok(/<FeeOnTransferPanel\b/.test(tokenPage), "the token page renders the panel");
  ok(!/\{[^{}\n]*\bgradV2\b[^{}\n]*&&\s*[\s\S]{0,40}?<FeeOnTransferPanel\b/.test(tokenPage),
    "and does not gate it on gradV2, which is what hid the whole v3 case");

  // AND THE RATE IS STILL A READ. Same rule as the Safety panel: 0 is the sentinel, the base is
  // the floor, and a named unread stops printing a number instead of printing the sentinel.
  for (const shape of [{ mode: "V3LP", graduated: false, gradV2: false }, { mode: "CURVE", graduated: true, gradV2: true }]) {
    const which = shape.gradV2 ? "the v2 panel" : "the v3 panel";
    const floored = fot({ ...meme, ...shape, currentTaxBps: 0 });
    ok(!/\b0%/.test(floored), `${which}: an unread-but-unnamed 0 never prints as "0% tax"`);
    ok(floored === fot({ ...meme, ...shape, currentTaxBps: 200 }), `${which}: it renders identically to a real reading of the base`);
    const blind = fot({ ...meme, ...shape, currentTaxBps: 0, unread: [UNREAD_ANTISNIPE] });
    ok(!/\b0%/.test(blind), `${which}: a named unread never prints the sentinel either`);
    ok(blind.includes("rate unread just now; at least 2%"), `${which}: it says the rate did not read, and what the floor is`);
    ok(fot({ ...meme, ...shape, currentTaxBps: 3000 }).includes("30% tax"), `${which}: and an elevated live rate is the one it quotes`);
  }
}

// ── 7. UNREAD IS NOT ZERO, ON THE SURFACE A BUYER LOOKS AT FIRST ─────────────────────
//
// `lib/server/marketdata.ts` sourced holders, wallet ages and concentration from Blockscout
// and returned 0 for every one of them when the chain has none. BNB CHAIN HAS NONE -
// `lib/chains.ts` says so in as many words - and BNB Chain is the only chain whose graduation
// venue is a v2 pair. `HoldersPanel` guarded on the falsy value and rendered "-"; the six-stat
// header on the SAME page called `fmtCompact(0)` and rendered "0". One page, one question, two
// answers, and the wrong one is the one in the biggest type.
//
// Same fix as everywhere else this round: the producer NAMES the source that did not answer
// and both surfaces read the name. These are the two surfaces.
{
  const md = (extra) => ({
    priceBase: 1, priceUsd: 1, quoteUsd: 1, quoteSymbol: "WBNB", mcapUsd: 1e6, mcapBase: 1e6,
    liquidityUsd: 5000, liquidityBase: 5, holders: 0, avgHolderAgeDays: 0, youngHolderPct: 0,
    topHolderPct: 0, volume24hUsd: 0, volume24hBase: 0, txns24h: 0, buys24h: 0, sells24h: 0,
    priceChange24hPct: 0, sampledHolders: 0, topHolders: [], unread: [], ...extra,
  });
  // The reason lives in a `title=` attribute and the vocabulary has an apostrophe in it, so the
  // entities have to come back out before any of this is compared against the shared constant.
  const unesc = (h) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const statOf = (market, source, read) =>
    unesc(renderToStaticMarkup(React.createElement(MarketStat, { label: "Holders", market, source, read })));
  const holdersOf = (market) => unesc(renderToStaticMarkup(React.createElement(HoldersPanel, { market })));
  /** The header's LIQUIDITY stat, exactly as the token page builds it. */
  const liqOf = (market) =>
    unesc(renderToStaticMarkup(React.createElement(UsdStat, {
      label: "Liquidity", market, source: UNREAD_LIQUIDITY,
      usd: (m) => m.liquidityUsd, base: (m) => m.liquidityBase,
    })));

  // THE HEADER. Three states, and the third used to collapse into the second.
  const readable = md({ holders: 412 });
  const blind = md({ unread: [UNREAD_HOLDERS] });
  ok(statOf(null, UNREAD_HOLDERS, () => "x").includes("…"), "before the payload arrives the stat is still loading, not zero");
  ok(statOf(readable, UNREAD_HOLDERS, (m) => String(m.holders)).includes("412"), "a source that answered prints its number");
  ok(!statOf(blind, UNREAD_HOLDERS, (m) => String(m.holders)).includes("0"), "a source that did NOT answer never prints 0");
  ok(statOf(blind, UNREAD_HOLDERS, (m) => String(m.holders)).includes(">-<"), "it prints the same '-' the panel below it prints");
  ok(statOf(blind, UNREAD_HOLDERS, (m) => String(m.holders)).includes(UNREAD_HOLDERS), "with the reason on it, named by the shared vocabulary");
  // A READ ZERO IS STILL A ZERO. The fix must not turn "nobody has traded today" into "we do
  // not know", which is the same lie facing the other way.
  ok(statOf(md({ txns24h: 0 }), UNREAD_TRADES, (m) => String(m.txns24h)).includes(">0<"), "a genuinely empty 24h still reads 0");

  // THE PANEL, which was already half-right and could not say which half.
  const panelBlind = holdersOf(blind);
  ok(panelBlind.includes(UNREAD_HOLDERS), "the panel names the source that did not answer");
  ok(/none of it means the token has no holders/.test(panelBlind), "and says what its dashes do NOT mean");
  ok(!/>0</.test(panelBlind), "and prints no zero anywhere");
  const panelRead = holdersOf(md({ holders: 412, avgHolderAgeDays: 30, topHolderPct: 4.2 }));
  ok(panelRead.includes("412") && panelRead.includes("4.2%"), "a panel with real data still renders it");
  ok(!panelRead.includes(UNREAD_HOLDERS), "and carries no unread notice");
  // The bundling warning is a claim about wallets, so it must not fire off an unread sample.
  ok(!/bundling or sniping tell/.test(holdersOf(md({ unread: [UNREAD_HOLDERS], youngHolderPct: 100, sampledHolders: 5 }))), "the young-wallet warning does not fire on an unread sample");
  ok(/bundling or sniping tell/.test(holdersOf(md({ youngHolderPct: 100, sampledHolders: 5 }))), "but still fires on a read one");

  // ── 7b. THE DOLLAR SIGN, which is a SECOND read and used to be nobody's ──────────────
  //
  // The assertion that stood here read:
  //
  //     ok(statOf(md({ liquidityUsd: 0 }), UNREAD_LIQUIDITY, (m) => (m.liquidityUsd ? "x" : "$0"))
  //          .includes("$0"), "and a genuinely empty pool still reads $0")
  //
  // and it was WORSE THAN NO ASSERTION. Its `read` thunk hands back the literal "$0", so all
  // it ever proved was that `MarketStat` calls the thunk - it could not tell an empty pool
  // from a pool priced against a quote asset with no USD rate, which is the difference it
  // claims to be about. And what it left on the record was the sentence "a $0 liquidity
  // figure is intended", under which a WBNB launch holding 17.244 WBNB published
  // "Liquidity $0" beside a live chart with nothing unread, on the chain being deployed to.
  //
  // The real rule has FOUR states because a dollar figure is `<quote units> * <USD rate>`.
  // These render the actual `UsdStat` the page builds, through the actual formatters.
  const empty = md({ liquidityUsd: 0, liquidityBase: 0 });
  ok(liqOf(empty).includes("$0"), "a genuinely empty pool, priced against a live rate, still reads $0");
  ok(liqOf(md({ liquidityUsd: 5000, liquidityBase: 5 })).includes("$5.0K"), "and a pool with money in it reads the money");
  ok(liqOf(null).includes("…"), "before the payload arrives it is still loading");
  ok(liqOf(md({ unread: [UNREAD_LIQUIDITY] })).includes(">-<"), "a pool whose RESERVES did not read prints the dash, not a dollar figure");
  // THE DEFECT ITSELF, in the two shapes it takes. Neither may produce "$0", and neither may
  // throw away the reserves reading that DID come back.
  const noRate = md({ quoteUsd: 0, liquidityUsd: 0, liquidityBase: 17.244 });
  ok(!liqOf(noRate).includes("$"), "a quote asset with NO USD reference prints no dollar figure at all");
  ok(liqOf(noRate).includes("17.244 WBNB"), "it prints what was read, in quote units - the fallback TokenCard already made");
  const blindRate = md({ unread: [UNREAD_QUOTE_USD], liquidityUsd: 51_700, liquidityBase: 17.244 });
  ok(!blindRate.unread.includes(UNREAD_LIQUIDITY), "(the reserves in this fixture read perfectly - only the rate is missing)");
  ok(!liqOf(blindRate).includes("$51.7K"), "a rate served from the fixed anchor is never published as a dollar figure");
  ok(liqOf(blindRate).includes("17.244 WBNB"), "that stat also falls back to quote units");
  ok(liqOf(blindRate).includes(UNREAD_QUOTE_USD), "and names the reference that did not read");
  ok(!liqOf(blindRate).includes(">-<"), "but does NOT dash out a figure it actually has");
}

// ── 7c. THE NINE OTHER SURFACES, which had no branch at all ──────────────────────────
//
// Everything in 7b is `UsdStat`, and `UsdStat` was right. It was right ALONE. The same four
// states are printed by both cards, the board header, /scan, /u, /chains, /portfolio and the
// OG PNG, and every one of them rendered `<the figure> * <the quote asset's USD price>` with
// a `$` in front of it and no test on the second half. Measured on one fork, in one second,
// with CoinGecko refused at the resolver:
//
//     token page      MARKET CAP 45.872 WBNB     <- the surface that had the branch
//     board header    $73.4K MARKET CAP
//     board card      $27.5K
//     board card      $600.00                    <- ./server/prices' ANCHOR CONSTANT ITSELF,
//                                                   rendered as a market cap
//     OG share card   PRICE $0.000029  MARKET CAP $29.0K
//
// `lib/usd.ts` owns the decision now and `UsdStat` is one of its callers. So these assertions
// are not "the components were fixed", they are "there is one rule and these are the surfaces
// under it" - rendered, through the real components, off payloads in the real shapes.
{
  const { TokenCard } = require(path.join(WEB, "components/TokenCard.tsx"));
  const { BoardCard } = require(path.join(WEB, "components/BoardCard.tsx"));
  const { readUsd, usdState, totalUsd } = require(path.join(WEB, "lib/usd.ts"));
  const { ogStats } = require(path.join(WEB, "lib/ogStats.ts"));
  const unesc = (h) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

  // The numbers are the ones actually measured on the fork: a graduated WBNB launch at
  // 45.872 WBNB market cap, times the 600 anchor, is the $27.5K a card printed.
  const ANCHOR = 600;
  const MCAP_BASE = 45.872;
  const PRICE_BASE = MCAP_BASE / 1e9;
  const summary = (unread) => ({
    address: "0x0000000000000000000000000000000000000001", name: "T", symbol: "T", description: "",
    creator: "0x0000000000000000000000000000000000000002", mode: "CURVE", graduated: false, pool: "",
    priceBase: PRICE_BASE, mcapBase: MCAP_BASE, priceUsd: PRICE_BASE * ANCHOR, mcapUsd: MCAP_BASE * ANCHOR,
    progressBps: 4000, realBase: 3, createdAt: 0, spark: [], category: "meme", taxBps: 200,
    launchTaxBps: 0, launchTaxDurationSec: 0, currentTaxBps: 200, launchTaxLeftSec: 0,
    launchTaxVolumeLeft: 0, lpMode: "lock", sector: "meme", utilityUrl: "", utilityLive: "none",
    quote: "0x0000000000000000000000000000000000000003", quoteSymbol: "WBNB", socials: {}, pitch: "",
    logo: "", lockUnlockTime: 0, vault: "0x0000000000000000000000000000000000000000",
    devHoldsBps: 0, kyc: false, unread,
  });
  const card = (t, metrics = null) => ({
    address: t.address, name: t.name, symbol: t.symbol, logo: "", sector: "meme", mode: t.mode,
    graduated: t.graduated, lane: "climbing", priceUsd: t.priceUsd, priceBase: t.priceBase,
    quoteSymbol: t.quoteSymbol, mcapUsd: t.mcapUsd, mcapBase: t.mcapBase, progressBps: t.progressBps,
    realBase: t.realBase, createdAt: 0, graduatedAt: 0, spark: [], kyc: false, devHoldsBps: 0,
    lpMode: "lock", lockUnlockTime: 0, taxBps: 200, currentTaxBps: 200, utilityUrl: "",
    utilityLive: "none", enriched: metrics !== null, metrics, risk: "ok", flags: [], unread: t.unread,
  });
  const metrics = {
    volume24hUsd: 12 * ANCHOR, volume24hBase: 12, liquidityBase: 17.244, liquidityUsd: 17.244 * ANCHOR,
    txns24h: 9, buys24h: 5, sells24h: 4, priceChange24hPct: 1.5, holders: 30, topHolderPct: 3,
    youngHolderPct: 0, sampledHolders: 5,
  };
  const tokenCardOf = (t) => unesc(renderToStaticMarkup(React.createElement(TokenCard, { t, baseSymbol: "WBNB" })));
  const boardCardOf = (c) => unesc(renderToStaticMarkup(React.createElement(BoardCard, { c, baseSymbol: "WBNB" })));

  const readT = summary([]);
  const blindT = summary([UNREAD_QUOTE_USD]);

  // ── THE CONTROL FIRST, because a fix that just stops printing dollars is not a fix.
  const readCard = tokenCardOf(readT);
  ok(readCard.includes("$27.5K"), `a rate that WAS read still prints the dollar market cap (TokenCard)`);
  ok(!readCard.includes(UNREAD_QUOTE_USD), "and carries no caveat, because nothing failed");
  const readBoard = boardCardOf(card(readT, metrics));
  ok(readBoard.includes("$27.5K"), "same on the board card");
  ok(readBoard.includes("$7.2K"), "and its 24h volume tile");

  // ── THE DEFECT. The figure that was READ is 45.872 WBNB; 27,523.20 is that times a constant.
  // A dollar sign ALONE is not the tell - both cards render the ticker as "$SYMBOL". What may
  // not appear is a dollar sign in front of a DIGIT, which is the only shape a price takes.
  const money = /\$\d/;
  const blindCard = tokenCardOf(blindT);
  ok(!blindCard.includes("$27.5K"), "TokenCard does not publish the anchored product as a market cap");
  ok(!money.test(blindCard), "and prints no dollar figure anywhere on the card");
  ok(blindCard.includes("45.872 WBNB"), "it prints what was actually read, in quote units");
  ok(blindCard.includes(UNREAD_QUOTE_USD), "and names the reference that did not read");

  const blindBoard = boardCardOf(card(blindT, metrics));
  ok(!blindBoard.includes("$27.5K"), "the board card does not either");
  ok(!money.test(blindBoard), "no dollar figure on it at all");
  ok(blindBoard.includes("45.872 WBNB"), "same fallback, same unit");
  ok(blindBoard.includes(UNREAD_QUOTE_USD), "same reason, in the shared vocabulary");
  // THE ONE THAT NAMES THIS ROUND: the anchor is 600 and a card rendered "$600.00" as a
  // market cap, which is the constant with a dollar sign on it and nothing else.
  ok(!blindBoard.includes("$600.00"), "and never renders the anchor constant itself as a figure");
  // The 24h tile sits three lines under the headline. One card, two answers, was the whole
  // defect the round before this one.
  ok(!blindBoard.includes("$7.2K"), "the 24h volume tile falls back with it");
  ok(blindBoard.includes("12 WBNB"), "to the volume in quote units");

  // ── UNKNOWN IS STILL NOT ZERO, and this fix must not blur the two. A card the background
  // pass has not covered has no metrics at all, and that is a different sentence.
  const cold = boardCardOf(card(readT, null));
  ok(cold.includes("$27.5K"), "a card with no market data yet still prints the market cap it does have");
  ok(!cold.includes("$0"), "and never prints $0 volume for a token nobody has measured");

  // ── A REAL ZERO IS STILL A ZERO, the same lie facing the other way.
  const zeroT = { ...readT, priceBase: 0, mcapBase: 0, priceUsd: 0, mcapUsd: 0 };
  ok(boardCardOf(card(zeroT, { ...metrics, volume24hUsd: 0, volume24hBase: 0 })).includes("$0"), "a genuinely empty 24h against a live rate still reads $0");

  // ── THE TOTALS, which is where it is easiest to lose: one anchored row anchors the SUM.
  const rows = [card(readT, null), card(blindT, null)];
  const mixed = readUsd(totalUsd(rows, (c) => c.mcapUsd, (c) => c.mcapBase));
  ok(mixed.state === "quote-units", `one unfounded row makes the whole total unfounded (${mixed.state})`);
  ok(mixed.text === "91.744 WBNB", `and the total falls back to the unit every row shares (${mixed.text})`);
  const allRead = readUsd(totalUsd([card(readT, null), card(readT, null)], (c) => c.mcapUsd, (c) => c.mcapBase));
  ok(allRead.text === "$55.0K", `CONTROL: a total whose rows all read still prints dollars (${allRead.text})`);
  // ACROSS CHAINS there is no shared unit, so there is nothing honest left to print. This is
  // the /chains hero and the only place a DASH is the right answer to a missing rate.
  const crossChain = readUsd(
    totalUsd(
      [{ unread: [], quoteSymbol: "WETH", mcapUsd: 1000, mcapBase: 0.5 }, { unread: [UNREAD_QUOTE_USD], quoteSymbol: "WBNB", mcapUsd: 600, mcapBase: 1 }],
      (c) => c.mcapUsd,
      (c) => c.mcapBase,
    ),
  );
  ok(crossChain.state === "no-unit", `a total spanning two quote assets has no unit to fall back to (${crossChain.state})`);
  ok(crossChain.text === "-", "so it is withheld");
  ok(crossChain.title.includes(UNREAD_QUOTE_USD), "with the reason still stated");

  // ── THE PNG, where no caveat is possible at all. `ogStats` is the route's own decision,
  // lifted out of the metadata route so it can be called without rendering an image.
  const og = (t) => ogStats(t).map((s) => `${s.k} ${s.v}`).join(" | ");
  ok(og(readT).includes("MARKET CAP $27.5K"), `a card with a read rate still carries the dollar figure (${og(readT)})`);
  ok(!og(blindT).includes("$"), `and one without it carries no dollar sign into the raster (${og(blindT)})`);
  ok(og(blindT).includes("MARKET CAP 45.872 WBNB"), "it states the reading instead - a complete sentence needing no caveat");
  ok(og(blindT).includes("PRICE 0.0000000459 WBNB"), `and the price with it, in the same unit (${og(blindT)})`);
  ok(!/[₀-₉]/.test(og(blindT)), "with no subscript digits, which satori's bundled font cannot draw");
  ok(og(null).length === 0, "and a card for a token that was not found states nothing at all");

  // ── AND THE COMPLETENESS RULE. See section 7d - it is long enough to be its own block.

  // ── The five states, stated once, so the branch table itself is pinned rather than only
  // its rendering. `rate` beats the product when a caller has it, and that is deliberate.
  const st = (o) => usdState(o);
  ok(st({ data: null, usd: 1, base: 1, quoteSymbol: "WBNB" }) === "pending", "no payload yet is `pending`");
  ok(st({ data: { unread: [UNREAD_LIQUIDITY] }, usd: 0, base: 0, quoteSymbol: "WBNB", source: UNREAD_LIQUIDITY }) === "unread", "the figure's own source failing is `unread`");
  ok(st({ data: { unread: [UNREAD_QUOTE_USD] }, usd: 1, base: 1, quoteSymbol: "WBNB" }) === "quote-units", "the RATE failing is `quote-units`");
  ok(st({ data: { unread: [] }, usd: 0, base: 17.2, quoteSymbol: "WBNB" }) === "quote-units", "so is a quote asset with no reference at all, derived from the product");
  ok(st({ data: { unread: [] }, usd: 0, base: 0, quoteSymbol: "WBNB", rate: 1 }) === "usd", "an empty pool against a LIVE rate is `usd`, and prints $0");
  ok(st({ data: { unread: [] }, usd: 0, base: 0, quoteSymbol: "WBNB", rate: 0 }) === "quote-units", "the same numbers against a rate of 0 are not - the branch is on the rate when there is one");
}

// ── 7d. THE FRONT DOOR, which was never in the list at all ───────────────────────────
//
// Section 7c proved ten surfaces and then declared itself complete. `components/TrendingRail
// .tsx` and `app/chain/[key]/page.tsx` were not among the ten, so a round later, on one fork,
// in one second, with CoinGecko refused, ONE launch (mcap 4.47005 WBNB, 24h volume 1 WBNB)
// rendered like this on the page every visitor lands on FIRST:
//
//     /board card                              4.47 WBNB          correct
//     / TrendingRail   MCAP $2.7K  24H VOL $600.00  LIQUIDITY $1.2K   WRONG
//     / TokenCard, same page, 150 lines lower  4.47 WBNB          correct
//
// `$600.00` is `1 x 600`: ./server/prices' anchor constant itself, to the cent, published as
// a dollar volume - between two correct renderings of the same launch.
//
// The rail could not have been fixed in the consumer alone: `lib/server/trending.ts` carried
// `quoteSymbol` and NOTHING else - no `unread` channel, no base twins - so the payload could
// not state the case, exactly as `MarketData` could not before it was fixed. These assertions
// run against the real producer's real shape and the real cards.
{
  const { TrendCard, FeaturedCard } = require(path.join(WEB, "components/TrendingRail.tsx"));
  const { readTotalUsd } = require(path.join(WEB, "lib/usd.ts"));
  const unesc = (h) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const money = /\$\d/; // a `$` in front of a DIGIT. `$SYMBOL` is the ticker convention.

  const ANCHOR = 600;
  const MCAP_BASE = 4.47005;
  const VOL_BASE = 1; // ...whose product with the anchor IS the anchor. That is the fixture.
  const row = (unread, extra = {}) => ({
    rank: 1, address: "0x0000000000000000000000000000000000000001", name: "T", symbol: "T", logo: "",
    sector: "meme", mode: "CURVE", graduated: false, kyc: false, devHoldsBps: 0,
    priceUsd: (MCAP_BASE / 1e9) * ANCHOR, priceBase: MCAP_BASE / 1e9, quoteSymbol: "WBNB",
    mcapUsd: MCAP_BASE * ANCHOR, mcapBase: MCAP_BASE, progressBps: 4000,
    vol1hUsd: 0, volume24hUsd: VOL_BASE * ANCHOR, liquidityUsd: 2 * ANCHOR,
    vol1hBase: 0, volume24hBase: VOL_BASE, liquidityBase: 2,
    quoteUsd: ANCHOR, unread, txns24h: 3, traders24h: 2, priceChange24hPct: 1.2, holders: 5,
    enriched: true, score: 12.3,
    parts: [{ key: "vol24h", label: "24h volume", raw: VOL_BASE * ANCHOR, norm: 0.5, weight: 0.18, points: 9 }],
    penalties: [], ...extra,
  });
  const trendOf = (t) => unesc(renderToStaticMarkup(React.createElement(TrendCard, { t })));
  const featOf = (t) => unesc(renderToStaticMarkup(React.createElement(FeaturedCard, { t, curated: true })));

  // ── THE CONTROL FIRST: a rate that WAS read still prints dollars, on both cards.
  const readRow = row([]);
  ok(trendOf(readRow).includes("$600.00"), "a rate that was read still prints the 24h volume in dollars (TrendCard)");
  ok(featOf(readRow).includes("$2.7K"), `and the featured card still prints the dollar market cap (${featOf(readRow).match(/\$[\d.]+K/)?.[0]})`);
  ok(!featOf(readRow).includes(UNREAD_QUOTE_USD), "with no caveat, because nothing failed");

  // ── THE DEFECT, on the exact numbers that were measured.
  const blindRow = row([UNREAD_QUOTE_USD]);
  const blindTrend = trendOf(blindRow);
  const blindFeat = featOf(blindRow);
  ok(!blindTrend.includes("$600.00"), "TrendCard never renders the anchor constant itself as a 24h volume");
  ok(!money.test(blindTrend), "and prints no dollar figure anywhere on the card");
  ok(blindTrend.includes("1 WBNB"), "it prints the volume that was actually read, in quote units");
  ok(blindTrend.includes(UNREAD_QUOTE_USD), "and names the reference that did not read");
  ok(!blindFeat.includes("$2.7K"), "the featured card does not publish the anchored market cap either");
  ok(!money.test(blindFeat), "no dollar figure on it at all");
  ok(blindFeat.includes("4.47 WBNB"), "it prints 4.47 WBNB - the SAME string /board and TokenCard printed for this launch");
  ok(blindFeat.includes("2 WBNB"), "and the liquidity with it, in the same unit");

  // ── THE HOVER BREAKDOWN takes the same branch. It is a `title=`, so it is published too -
  // "24h volume: $600.00" in a tooltip is the same constant in a quieter place.
  ok(trendOf(readRow).includes("24h volume: $600.00"), "CONTROL: the breakdown quotes dollars when the rate read");
  ok(blindTrend.includes("24h volume: 1 WBNB"), "and quote units when it did not");

  // ── UNKNOWN IS STILL NOT ZERO. `marketData` throwing means the reserves, the sweep and the
  // holder index all failed - which `trending.ts` now NAMES, so these render as the same "-"
  // every other unreadable figure on the site gets, rather than as $0 or as a bare gate.
  const coldRow = row([UNREAD_LIQUIDITY, UNREAD_TRADES, UNREAD_HOLDERS], {
    enriched: false, volume24hUsd: 0, volume24hBase: 0, liquidityUsd: 0, liquidityBase: 0,
  });
  const cold = trendOf(coldRow);
  // `$0` and not `$0.0₅268`: a sub-cent PRICE legitimately starts with those two characters,
  // and the claim here is about a standalone zero magnitude, not about the digit 0.
  ok(!/\$0(?![\d.])/.test(cold), "a token whose market data could not be read never prints $0 volume");
  ok(cold.includes(UNREAD_TRADES), "it names the sweep that did not answer");
  ok(cold.includes(UNREAD_LIQUIDITY), "and the reserves that did not answer");
  ok(featOf(coldRow).includes("$2.7K"), "while its market cap - read off the launch record, which survived - still prints");

  // ── THE TWO HEROES, which are the same SUM as /board's header and printed a different
  // answer to it. Both pages are hooks-driven client routes that no proof can render, so the
  // rule they now share lives in `lib/usd.ts` and is asserted there rather than by grep.
  const feedRow = (unread) => ({ unread, quoteSymbol: "WBNB", mcapUsd: 57.8 * ANCHOR, mcapBase: 57.8 });
  const hero = (rows) => readTotalUsd(rows, (t) => t.mcapUsd, (t) => t.mcapBase, { pendingText: "-" });
  ok(hero(null).text === "-", "a feed that has not arrived is a dash, not $0");
  ok(hero(null).state === "pending", "and it is `pending`, which is a different claim from an empty chain");
  ok(hero([]).text === "$0", "a chain with no launches on it really does have $0 of market cap");
  ok(hero([feedRow([]), feedRow([])]).text === "$69.4K", `CONTROL: rows that all read print the dollar total (${hero([feedRow([]), feedRow([])]).text})`);
  const blindHero = hero([feedRow([]), feedRow([UNREAD_QUOTE_USD])]);
  ok(blindHero.text === "115.6 WBNB", `ONE anchored row makes the whole hero unfounded (${blindHero.text})`);
  ok(blindHero.title.includes(UNREAD_QUOTE_USD), "with the reason available on hover");
}

// ── 7e. THE COMPLETENESS RULE THAT LET 7d SHIP ───────────────────────────────────────
//
// 7c ended with a hand-written list of ten files and a negative control that read, verbatim:
// "the check does catch a file that imports one (app/page.tsx, which is outside this round's
// scope and still does)". Using the site's HOME PAGE as the negative control for your own
// completeness assertion is a completeness assertion that has already lost. Two of the three
// surfaces in 7d were simply not in the list, and nothing could have told anyone that.
//
// So the rule ENUMERATES rather than lists: it walks every file under `app/` and
// `components/` and requires that any file reaching a raw dollar formatter be a DECLARED
// exception with a stated reason. A new surface is covered the moment it exists, and the
// control is an inline fixture rather than a shipped page.
{
  const SRC_EXT = /\.(tsx?|jsx?)$/;
  const SKIP_DIR = new Set(["node_modules", ".next", "__tests__", "__snapshots__"]);
  function walk(rel) {
    const out = [];
    for (const e of readdirSync(path.join(WEB, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!SKIP_DIR.has(e.name)) out.push(...walk(child));
      } else if (SRC_EXT.test(e.name)) out.push(child);
    }
    return out;
  }
  const FILES = [...walk("app"), ...walk("components")].sort();
  const src = new Map(FILES.map((f) => [f, readFileSync(path.join(WEB, f), "utf8")]));

  /**
   * Every specifier a file imports from the app's formatter module, HOWEVER IT IS SPELLED:
   * the `@/` alias or a relative path, `{ a, b }` or `{ a as b }`, one line or five,
   * `import type` or not, and `* as fmt` (which answers "*", because a namespace import
   * reaches everything in it). Returns names only, so a mention in PROSE is not a hit - and
   * that matters, because two of the files repaired this round now discuss `fmtUsdCompact`
   * in their comments and a word-grep would fail them for explaining themselves.
   */
  function importsFrom(text, modTest) {
    const out = [];
    const re = /import\s+([\s\S]*?)\s+from\s*["']([^"']+)["']/g;
    for (let m; (m = re.exec(text)); ) {
      if (!modTest.test(m[2])) continue;
      const clause = m[1];
      if (/\*\s+as\s+[A-Za-z_$][\w$]*/.test(clause)) { out.push("*"); continue; }
      const braces = clause.match(/\{([\s\S]*)\}/);
      if (!braces) continue;
      for (const piece of braces[1].split(",")) {
        const name = piece.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (name) out.push(name);
      }
    }
    return out;
  }
  const formatImports = (text) => importsFrom(text, /(^|\/)(lib\/)?format$/);
  const RAW_USD = /^fmtUsd(Compact)?$/;
  const usesRawUsd = (text) => formatImports(text).some((n) => n === "*" || RAW_USD.test(n));

  /** The other way to publish a dollar figure: build the string by hand. `$${x}` alone is the
   *  app's TICKER convention (`$WBNB`), so this only fires on a NUMBER being formatted. */
  const HAND_ROLLED = /`\$\$\{[^}]*\.(toFixed|toLocaleString)\(/;

  // ── THE CONTROL, and it is a fixture rather than a shipped page. A detector that matches
  // everything proves nothing, and a detector that matches nothing proves less, so both
  // directions are pinned - including the two shapes that would have slipped past a
  // `\bfmtUsd\b` grep (an alias, a namespace) and the one that would have false-flagged
  // a file for merely naming the formatter in a comment.
  const CATCHES = {
    "the plain import": `import { fmtUsdCompact } from "@/lib/format";`,
    "one name among several": `import { shortAddr, fmtUsd, timeAgo } from "@/lib/format";`,
    "an alias, which hides the name at every call site": `import { fmtUsd as money } from "@/lib/format";`,
    "a namespace import, which reaches everything": `import * as fmt from "@/lib/format";`,
    "a relative path instead of the alias": `import { fmtUsd } from "../lib/format";`,
    "a multi-line clause": `import {\n  fmtAge,\n  fmtUsdCompact,\n} from "@/lib/format";`,
  };
  for (const [why, text] of Object.entries(CATCHES)) ok(usesRawUsd(text), `CONTROL: the detector catches ${why}`);
  const MISSES = {
    "a file importing only unit-free formatters": `import { fmtCompact, fmtAge, shortAddr } from "@/lib/format";`,
    "a file that went through the doctrine": `import { readUsd, totalUsd } from "@/lib/usd";`,
    "a file that merely NAMES the formatter in prose": `// \`Market cap\` was a plain fmtUsdCompact, so it printed the anchor.\nimport { fmtCompact } from "@/lib/format";`,
    "a formatter from somewhere else entirely": `import { fmtUsd } from "@/lib/legacy/report";`,
  };
  for (const [why, text] of Object.entries(MISSES)) ok(!usesRawUsd(text), `CONTROL: and does NOT flag ${why}`);
  ok(HAND_ROLLED.test("const s = `$${a.toFixed(2)}`;"), "CONTROL: the hand-rolled detector catches a formatted number");
  ok(!HAND_ROLLED.test("const t = `$${symbol.toUpperCase()}`;"), "CONTROL: and not the $TICKER convention");

  // ── THE DECLARED EXCEPTIONS. Not "files we have not got to" - a CATEGORY: the figure is
  // denominated in dollars where it is entered or fixed, so there is no quote asset, no
  // conversion, and no second read to lose. Nothing here is a `<figure> * <a USD price>`.
  const USD_AT_SOURCE = {
    "app/kol/page.tsx": "a KOL's self-reported rate card, typed in dollars",
    "components/KolCard.tsx": "the same rate on the card",
    "components/CampaignPanel.tsx": "a campaign budget, typed in dollars",
    "components/KycFeePanel.tsx": "the fixed $199 fee and the quote derived FROM it - dollars to asset, the opposite direction",
    "components/BadgeAdmin.tsx": "usdAtPayment, from a rate kycPayments REFUSES to anchor: assetUsd throws rather than price a real fee off the constant",
    "components/AssetBridge.tsx": "LI.FI's own quote, which arrives already denominated in USD",
  };
  // ── AND THE DEBT, NAMED. `/ops`' fee table still converts gas and trade volume itself.
  // Its gas figure is already honest (feeModel publishes 0 rather than anchoring, and the
  // panel falls back to native units), but `creationFeeUsd` and the per-launch volume/fee
  // rows go through the blind `quoteUsd` getter. It is an operator page rather than the
  // front door, and it is one of nobody's files this round - so it is written down here,
  // loudly, instead of being invisible by omission, which is the failure this section is.
  const NOT_MIGRATED = {
    "components/FeePanel.tsx": "converts gas + volume itself; creationFeeUsd and the ledger rows still use the blind quoteUsd getter",
  };

  const offenders = FILES.filter((f) => usesRawUsd(src.get(f)) || HAND_ROLLED.test(src.get(f)));
  ok(FILES.length > 60, `the rule enumerates the tree rather than a list (${FILES.length} files under app/ and components/)`);
  for (const f of offenders) {
    ok(f in USD_AT_SOURCE || f in NOT_MIGRATED,
      `${f} publishes a dollar figure without lib/usd.ts and is not a declared exception - route it through the doctrine or say why it needs none`);
  }
  // A LIST THAT CANNOT SHRINK IS A LIST THAT GROWS. Every declared exception must still exist
  // and must still be an offender, so an entry outlives its reason for exactly one edit.
  for (const [f, why] of Object.entries({ ...USD_AT_SOURCE, ...NOT_MIGRATED })) {
    ok(src.has(f), `declared exception ${f} is still a file under app/ or components/`);
    ok(offenders.includes(f), `declared exception ${f} still needs one (drop it from the list now that it does not) - "${why}"`);
  }
  ok(Object.keys(NOT_MIGRATED).length === 1,
    `exactly one surface is still unmigrated, and it is named (${Object.keys(NOT_MIGRATED).join(", ") || "none"})`);
  console.log(`  USD surfaces: ${FILES.length} files walked, ${offenders.length} declared (${Object.keys(NOT_MIGRATED).length} unmigrated), the rest route through lib/usd.ts`);

  // ── THE POSITIVE HALF. The negative rule alone is satisfied by a file that prints nothing,
  // so the surfaces that DO carry a converted figure are required to reach the doctrine.
  // Every one of these was, at some point, a surface that printed the anchor.
  const THROUGH_THE_DOCTRINE = [
    "app/page.tsx", "app/chain/[key]/page.tsx", "app/board/page.tsx", "app/chains/page.tsx",
    "app/portfolio/page.tsx", "app/scan/page.tsx", "app/u/[address]/page.tsx",
    "app/token/[address]/page.tsx", "components/TrendingRail.tsx", "components/TokenCard.tsx",
    "components/BoardCard.tsx", "components/ui.tsx", "components/BuyTicker.tsx",
    "components/PnlPanel.tsx", "components/WalletLeaderboard.tsx", "components/SmartMoneyRail.tsx",
  ];
  for (const f of THROUGH_THE_DOCTRINE) {
    ok(src.has(f), `${f} exists`);
    ok(/from\s*["']@\/lib\/usd["']/.test(src.get(f) ?? ""), `${f} reaches its dollar figures through lib/usd.ts`);
  }

  // ── AND THE PRODUCERS, because the rail could not have been fixed in the consumer alone.
  // A payload that publishes only `<figure> * <rate>` forces every consumer to invent a rule,
  // and the rule it invents is `$`. These four carry both halves plus the named failure.
  const PRODUCERS = {
    "lib/server/trending.ts": ["mcapBase", "volume24hBase", "liquidityBase", "quoteUsd", "unread"],
    "lib/server/recentBuys.ts": ["baseAmount", "quoteSymbol", "quoteUsd", "unread"],
    "lib/server/profiles.ts": ["realizedQuote", "volumeQuote", "feeEstQuote", "quoteSymbol", "unread"],
    "lib/server/wallets.ts": ["realizedQuote", "volumeQuote", "quoteSymbol", "unread"],
  };
  for (const [f, fields] of Object.entries(PRODUCERS)) {
    const text = readFileSync(path.join(WEB, f), "utf8");
    for (const field of fields) ok(new RegExp(`\\b${field}\\b`).test(text), `${f} publishes \`${field}\`, so its consumers can state the case`);
    // AND IT ASKS FOR THE RATE THROUGH A GETTER THAT CAN SAY WHERE IT CAME FROM. `quoteUsd`'s
    // own docstring says it "cannot say where it came from", which is the whole question; the
    // `unread` field above is unsettable by a caller that only has the number.
    ok(!importsFrom(text, /(^|\/)prices$/).includes("quoteUsd"),
      `${f} does not import the blind rate getter (quoteUsd), which cannot report an anchored price`);
  }
  // AND THE RAIL'S MAPPING IS PINNED, because a base twin wired to the WRONG source is the
  // one way to satisfy every assertion above and still publish a false figure: the payload
  // would carry a `liquidityBase` and a `volume24hBase`, both present, both finite, and the
  // card would print the depth as the volume with a perfectly good unit on it. A transposition
  // is invisible to a type checker - all four are `number`.
  {
    const t = readFileSync(path.join(WEB, "lib/server/trending.ts"), "utf8");
    for (const [field, from] of [
      ["mcapBase", "num(t.mcapBase)"],
      ["vol1hBase", "num(m.vol1hBase)"],
      ["volume24hBase", "num(m.volume24hBase)"],
      ["liquidityBase", "num(m.liquidityBase)"],
    ]) {
      ok(t.includes(`${field}: ${from}`), `trending.ts publishes \`${field}\` from \`${from}\` and not from a sibling`);
    }
    for (const [field, from] of [
      ["volume24hBase", "num(md.volume24hBase)"],
      ["liquidityBase", "num(md.liquidityBase)"],
      ["vol1hBase", "sw.vol1hBase"],
    ]) {
      ok(t.includes(`${field}: ${from}`), `and fills \`${field}\` from \`${from}\` at the call site`);
    }
  }

  // ...which is only an assertion if the blind getter still exists and this would catch it.
  ok(importsFrom(`import { ethUsdInfo, quoteUsd } from "./prices";`, /(^|\/)prices$/).includes("quoteUsd"),
    "CONTROL: the blind-getter check catches an import of it");
  ok(!importsFrom(`import { quoteUsdInfo } from "./prices";`, /(^|\/)prices$/).includes("quoteUsd"),
    "CONTROL: and is not satisfied by the prefix of quoteUsdInfo");
}

// ── 7f. A REFUSAL THE PAYER CANNOT READ IS NOT A REFUSAL ─────────────────────────────
//
// `apiFail` surfaces an error's own message on a 4xx and replaces every 5xx with a bare
// "<scope> failed", because a 5xx there is a viem/RPC error whose text carries the node URL
// and the request body. `/api/kyc-fee` threw two AUTHOR-WRITTEN sentences as 503s:
//
//     "could not read a live ETH price - try again"       -> reached the payer as
//     "payments are not configured on this deployment"        "kyc-fee failed"
//
// Both are constants with no infrastructure in them, and both exist to tell someone about to
// send $199 what happened and whether retrying will work. The trade path learned this in a
// previous round (lib/server/actions.ts, the `tax.measured` refusal) and uses 400.
//
// This runs the REAL refusal through the REAL `apiFail` and reads the response body, rather
// than grepping for a number: the status is only half of it, and the half that matters is
// what a caller can actually read. CoinGecko is refused for the block; nothing reaches the
// network, and the refusal is the input under test.
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    throw new Error(`prove-tax-row refuses off-chain fetch: ${typeof input === "string" ? input : input?.url}`);
  };
  try {
    const { apiFail } = require(path.join(WEB, "lib/server/apiError.ts"));
    const { quoteFee } = require(path.join(WEB, "lib/server/kycPayments.ts"));

    // ── THE CONTROL, stated first: a 5xx really is replaced, so this is a live rule and not
    // a formality. `apiFail` is the app's own, imported here rather than reimplemented.
    const bodyOf = async (e) => {
      const res = apiFail("kyc-fee", e);
      return { status: res.status, ...(await res.json()) };
    };
    // `apiFail` logs every 5xx server-side, which is exactly what it should do and exactly
    // what makes this control print a stack trace in the middle of a passing proof. Muted for
    // the one call, and only that call.
    const quiet = console.error;
    console.error = () => {};
    const five = await bodyOf(Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:8545"), { status: 503 }));
    console.error = quiet;
    ok(five.error === "kyc-fee failed", `CONTROL: a 5xx is replaced with a bare scope message (${five.error})`);
    ok(!five.error.includes("10.0.0.7"), "which is the point - the node's address does not leave the process");

    // ── THE REFUSAL ITSELF, thrown by the real pricing path with the feed refused.
    let thrown = null;
    await quoteFee("ETH").then(
      (q) => { thrown = new Error(`quoteFee answered instead of refusing: ${JSON.stringify(q)}`); },
      (e) => { thrown = e; },
    );
    ok(thrown instanceof Error && !/answered instead/.test(thrown.message),
      `pricing a real fee off ./prices' anchor is refused outright (${thrown?.message})`);
    const seen = await bodyOf(thrown);
    ok(seen.status < 500, `and it is answered with a status apiFail will surface (${seen.status})`);
    ok(seen.error.includes("live ETH price"), `so the payer reads the written reason (${seen.error})`);
    ok(seen.error !== "kyc-fee failed", "rather than the generic replacement it used to get");

    // ── AND NO OTHER REFUSAL ON THIS PATH CARRIES A 5xx. `bad()` defaults to 400, so this is
    // the whole surface: an explicit status argument is the only way to reach the 5xx branch.
    const src = readFileSync(path.join(WEB, "lib/server/kycPayments.ts"), "utf8");
    const explicit = [...src.matchAll(/\bbad\((?:[^()]|\([^()]*\))*?,\s*(\d{3})\s*\)/g)].map((m) => Number(m[1]));
    ok(explicit.length > 0, `the refusals with an explicit status are found at all (${explicit.join(", ")})`);
    ok(explicit.every((s) => s < 500), `and every one of them is a status apiFail will surface (${explicit.join(", ")})`);
    ok(/const bad = \(msg: string, status = 4\d\d\)/.test(src), "and the default is a 4xx, so a new refusal is readable unless it opts out");
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── 8. THE MAPPING, which is where the $0 was really born ────────────────────────────
//
// Every assertion above is about a SURFACE. The defect was one layer behind them: for a
// quote asset that no branch of `quoteUsdInfo` matched, it answered `{ usd: 0, live: true }`
// - "there is no USD reference, and that is a real answer". True of an asset with no market.
// False, and expensively so, of WBNB: the DEFAULT quote on bsc-mainnet, where it made every
// USD figure `x * 0` while reporting the rate as live, so no `unread` entry could ever fire.
//
// So this asserts the RULE rather than the fixture: every quote asset of every chain the repo
// ships or intends to launch on resolves to a nonzero USD reference. A new chain with a new
// pairing asset fails here, at the table, instead of silently on its own token pages.
//
// CoinGecko is refused for the whole block, which is the point: a referenced asset must still
// answer `usd > 0, live: false` (the anchor, openly marked) rather than fall through to the
// no-reference branch. Nothing here reaches the network.
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    throw new Error(`prove-tax-row refuses off-chain fetch: ${typeof input === "string" ? input : input?.url}`);
  };
  const { quoteUsdInfo } = require(path.join(WEB, "lib/server/prices.ts"));
  const { CHAINS, MAINNET_TARGET_KEYS, mainnetTarget, quotesFor } = require(path.join(WEB, "lib/chains.ts"));

  const configs = [...CHAINS, ...MAINNET_TARGET_KEYS.map((k) => mainnetTarget(k))].filter(Boolean);
  ok(configs.length > 0, `there are chains to check (${configs.length})`);
  ok(configs.some((c) => c.key === "bsc-mainnet"), "including bsc-mainnet, the chain this round is deploying to");

  const symbols = new Set();
  for (const c of configs) {
    symbols.add(c.baseSymbol);
    for (const q of quotesFor(c)) symbols.add(q.symbol);
  }
  const unreferenced = [];
  for (const s of [...symbols].sort()) {
    const { usd } = await quoteUsdInfo(s);
    if (!(usd > 0)) unreferenced.push(s);
  }
  console.log(`  quote assets across ${configs.length} chain configs: ${[...symbols].sort().join(", ")}`);
  ok(unreferenced.length === 0, `every shipped quote asset has a USD reference (unreferenced: ${unreferenced.join(", ") || "none"})`);

  // THE ANCHOR IS NOT A MEASUREMENT, and that is the whole reason a reference may be added
  // without a fourth `unread` constant: a refused feed is already a nameable failure.
  const wbnb = await quoteUsdInfo("WBNB");
  ok(wbnb.usd > 0, `WBNB resolves to a USD reference (${wbnb.usd})`);
  ok(wbnb.live === false, "and with the feed refused it is openly NOT live, which is what sets UNREAD_QUOTE_USD");
  // "BNB-shaped, not ETH-shaped" USED TO BE `wbnb.usd < 5000`, AND THAT PASSES AT 3000.
  //
  // 3000 is the ETH anchor. So the one assertion written expressly to prove the anchors are
  // per asset was satisfied by the exact substitution it was written to forbid: replacing the
  // BNB anchor with the ETH one changed nothing, in a file whose own comment says one
  // ETH-shaped constant applied to BNB is ~5x out and to XPL is ~40,000x out. A bound that a
  // wrong value sits inside is not a bound.
  //
  // The rule that does discriminate is the ORDER, which is a fact about the world rather than
  // a fixture: ETH has been worth several times BNB, and BNB many times XPL, for the entire
  // existence of all three. Any single shared constant collapses all three comparisons at
  // once, whichever value it takes.
  const weth = await quoteUsdInfo("WETH");
  const wxpl = await quoteUsdInfo("WXPL");
  console.log(`  anchors with the feed refused: ETH ${weth.usd} / BNB ${wbnb.usd} / XPL ${wxpl.usd}`);
  ok(weth.live === false && wxpl.live === false, "all three answer the anchor, openly not live");
  ok(new Set([weth.usd, wbnb.usd, wxpl.usd]).size === 3, `the three anchors are three DIFFERENT numbers (${weth.usd}/${wbnb.usd}/${wxpl.usd})`);
  ok(weth.usd > wbnb.usd, `the ETH anchor is above the BNB one (${weth.usd} > ${wbnb.usd})`);
  ok(weth.usd / wbnb.usd > 1.5, `and by the multiple the market has always put between them (${(weth.usd / wbnb.usd).toFixed(2)}x)`);
  ok(wbnb.usd > wxpl.usd * 100, `the BNB anchor is orders above the XPL one (${wbnb.usd} vs ${wxpl.usd})`);
  ok(wbnb.usd < 5000, `and each is in its own asset's magnitude (${wbnb.usd}) - a plausible-looking wrong number is the kind that survives review`);
  const usdt0 = await quoteUsdInfo("USDT0");
  ok(usdt0.usd === 1 && usdt0.live === true, `USDT0 is a dollar stablecoin, pegged by definition (${JSON.stringify(usdt0)})`);
  // THE HONEST-ABSENCE BRANCH STILL EXISTS. It is not a dumping ground, but it is not gone:
  // an asset nobody quotes answers 0, and the surfaces show quote units.
  const nothing = await quoteUsdInfo("NOTACOIN");
  ok(nothing.usd === 0 && nothing.live === true, `an asset with genuinely no reference still answers 0, not a failure (${JSON.stringify(nothing)})`);
  globalThis.fetch = realFetch;
}

// ── 8b. THE RESOLVER'S OWN FAILURES, none of which had a test behind them ────────────
//
// Everything above asks `quoteUsdInfo` a question and grades the answer. This asks what it
// DOES: which requests it sends, how many, and what it stops sending after a failure. Three
// claims lived in `lib/server/prices.ts` as comments with nothing measuring them, and one
// missing word defeated both of the file's freshness rules.
//
// Each case gets a FRESH copy of the module, because the whole subject is module state - a
// cache, a backoff clock and an in-flight map. Reusing one instance across cases would let an
// earlier case's cache answer a later one's question, which is the failure mode being tested.
// Nothing here reaches the network: every request is answered by the stub it is handed.
{
  const realFetch = globalThis.fetch;
  const PRICES = require.resolve(path.join(WEB, "lib/server/prices.ts"));
  const freshPrices = () => {
    delete require.cache[PRICES];
    return require(PRICES);
  };
  /** A 200 with a JSON body, in the shape CoinGecko answers with. */
  const json200 = (body) => ({ ok: true, status: 200, json: async () => body });
  const idOf = (url) => new URL(String(url)).searchParams.get("ids");
  /** Run `fn` with `handler` answering every fetch, and hand back what the handler saw. */
  const withFetch = async (handler, fn) => {
    const seen = [];
    globalThis.fetch = async (input, init) => {
      seen.push({ url: String(typeof input === "string" ? input : input?.url), init: init ?? {} });
      return handler(String(typeof input === "string" ? input : input?.url), init);
    };
    try {
      return { seen, out: await fn(freshPrices(), seen) };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  // ── BLOCKER: ONE WORD, AND IT IS THE ONE THAT MAKES THE OTHER TWO RULES MEAN ANYTHING.
  //
  // Next patches `fetch` and, without `cache: "no-store"`, PERSISTS the response body - on
  // disk, at `revalidate: 900` under `next start` and `31536000` under `next dev`. Both timers
  // in this module are then decorative: `TTL` and `LIVE_MAX_AGE` are compared against `hit.at`,
  // and `hit.at` is stamped `Date.now()` when the call RETURNS, so a fifteen-minute-old body is
  // recorded as a fresh measurement and reported `live: true`.
  //
  // That is not a display problem. `lib/server/kycPayments.ts` rejects `!live` precisely
  // because the acceptance band on the fee is 3% and ETH clears that in minutes - so it was
  // enforcing a five-minute rule against a fifteen-minute number, and would have priced a real
  // payment off it. The request options are the only place this is observable from outside a
  // Next server, and they are exactly where the defect was.
  {
    const { seen } = await withFetch(
      () => json200({ ethereum: { usd: 4321 } }),
      (p) => p.quoteUsdInfo("WETH"),
    );
    ok(seen.length === 1, `the resolver sent one request (${seen.length})`);
    ok(seen[0].url.includes("api.coingecko.com"), "to the price feed");
    ok(seen[0].init.cache === "no-store", `and told the framework not to cache the body (cache=${JSON.stringify(seen[0].init.cache)})`);
  }

  // ── A 200 THAT DOES NOT CARRY THE ID IS A FAILURE, AND IT IS THE ONE A WRONG ID PRODUCES.
  // Without a backoff on this branch it is the only failure mode with none: every token in the
  // feed re-asks, every one is served the anchor, and the request that can never succeed is the
  // one we send most often. Two calls, one request.
  {
    const { seen, out } = await withFetch(
      () => json200({ some_other_coin: { usd: 5 } }),
      async (p) => [await p.quoteUsdInfo("WBNB"), await p.quoteUsdInfo("WBNB")],
    );
    ok(out[0].live === false, `a 200 without the requested id is not a live reading (${JSON.stringify(out[0])})`);
    ok(out[0].usd > 0, "the anchor still answers, so the page renders");
    ok(seen.length === 1, `and the second ask does NOT re-send it - the failure backs off like any other (${seen.length} requests for 2 calls)`);
    ok(out[1].live === false, "and the second answer is still openly not live");
  }
  // THE CONTROL for it: a 200 that DOES carry the id must not back anything off, or the fix
  // would have turned every healthy asset into a once-per-TTL asset by another route.
  {
    const { out } = await withFetch(
      (url) => json200({ [idOf(url)]: { usd: 4321 } }),
      (p) => p.quoteUsdInfo("WETH"),
    );
    ok(out.usd === 4321 && out.live === true, `CONTROL: a 200 that carries the id is a live reading (${JSON.stringify(out)})`);
  }

  // ── SINGLE-FLIGHT IS PER ASSET. The feed summarises every token concurrently, so the
  // collapsing is real and necessary - but collapsing on ONE promise hands a BNB caller the
  // ETH fetch, and the answer is a number in the right column with nothing wrong with its
  // shape. Both assets are asked for at once here and each must get its own.
  {
    const RATE = { ethereum: 4321, binancecoin: 765 };
    const { seen, out } = await withFetch(
      async (url) => {
        await new Promise((r) => setTimeout(r, 20)); // keep both in flight at once
        const id = idOf(url);
        return json200({ [id]: { usd: RATE[id] } });
      },
      (p) => Promise.all([p.quoteUsdInfo("WETH"), p.quoteUsdInfo("WBNB")]),
    );
    ok(out[0].usd === RATE.ethereum, `concurrent callers get their OWN asset's rate - ETH (${out[0].usd})`);
    ok(out[1].usd === RATE.binancecoin, `and BNB (${out[1].usd})`);
    ok(out[0].live && out[1].live, "both live");
    ok(seen.length === 2, `one request per asset, not per caller and not one for both (${seen.length})`);
    ok(new Set(seen.map((s) => idOf(s.url))).size === 2, "and the two requests asked for two different ids");
  }
  // ── AND SO IS THE BACKOFF. A shared failure clock silences a perfectly healthy asset for
  // FAIL_TTL because a DIFFERENT one was rate-limited - on a multichain launchpad that is one
  // chain's outage blanking another chain's figures.
  {
    const { out } = await withFetch(
      (url) => (idOf(url) === "ethereum" ? { ok: false, status: 429 } : json200({ [idOf(url)]: { usd: 765 } })),
      async (p) => [await p.quoteUsdInfo("WETH"), await p.quoteUsdInfo("WBNB")],
    );
    ok(out[0].live === false, `the asset that was rate-limited is not live (${JSON.stringify(out[0])})`);
    ok(out[1].live === true && out[1].usd === 765, `the one that answered still is (${JSON.stringify(out[1])})`);
  }
  // ── AND THE CACHE IS PER ASSET TOO: a hit for one must not answer for another.
  {
    const { seen, out } = await withFetch(
      (url) => json200({ [idOf(url)]: { usd: idOf(url) === "ethereum" ? 4321 : 765 } }),
      async (p) => [await p.quoteUsdInfo("WETH"), await p.quoteUsdInfo("WETH"), await p.quoteUsdInfo("WBNB")],
    );
    ok(seen.length === 2, `a repeat ask for the same asset is served from cache, a different one is not (${seen.length} requests for 3 calls)`);
    ok(out[0].usd === 4321 && out[1].usd === 4321 && out[2].usd === 765, `and each answer is its own asset's (${out.map((o) => o.usd).join("/")})`);
  }
  globalThis.fetch = realFetch;
}

// ── 9. A NEGATIVE CLAIM ABOUT SOMEBODY ELSE'S PRODUCT, MADE FROM OUR OWN EGRESS ──────
//
// Every other section here is about a number we read off our own chain. This one is about a
// sentence we publish about a THIRD PARTY: the red "Utility offline" chip, with the matching
// aria-label, on a launch's link to its own product.
//
// `checkUtilityLive` answered a BOOLEAN, and `false` was the answer to all of: a genuinely
// closed port, a connect timeout, a DNS failure, a TLS error, a refused connection, and a
// host our own SSRF guard declined to probe. Only the first is a fact about them. The chip
// branched on `utilityLive === "live"`, so it also fired on `"none"` - the state every
// summary is BORN with, before the probe has run at all. A live product could be labelled
// offline on our storefront because our own network hiccuped, or because nothing had looked
// yet. Same disease as the KYC "anonymous" claim: a sentence about somebody else, emitted
// from a read WE could not make.
//
// Three assertions, in the three places the claim can be born: the status the host sent, the
// transport that never got one, and the markup that turns either into words.
//
// WHAT THIS CANNOT REACH, said plainly: the socket path's LIVE and DOWN legs need a real
// public host to answer, and this harness sends no HTTP anywhere (the SSRF guard blocks
// loopback by design, so a local server cannot stand in for one - that guard IS one of the
// inputs under test). What decides live/down is `utilityStateForStatus`, which is exported
// for exactly this reason and is asserted below status by status.
{
  const { probeUtility, probeUtilityState, utilityStateForStatus } = require(path.join(WEB, "lib/server/read.ts"));
  const { UtilityStatus } = require(path.join(WEB, "components/ui.tsx"));

  // ── 9a. THE ANSWER THEY SENT. A negative verdict needs one, and needs it to MEAN this.
  const table = [
    [200, "live"], [204, "live"], [301, "live"], [399, "live"],
    [404, "down"], [410, "down"], [500, "down"], [503, "down"], [599, "down"],
    [0, "none"], [400, "none"], [401, "none"], [402, "none"], [403, "none"], [405, "none"], [429, "none"], [451, "none"],
  ];
  for (const [status, want] of table) {
    ok(utilityStateForStatus(status) === want, `HTTP ${status} means "${want}" (got "${utilityStateForStatus(status)}")`);
  }
  // The two the old boolean got wrong in the OTHER direction, and the control beside them.
  ok(utilityStateForStatus(403) !== "down", "a bot wall (403) is a host that is UP and refusing US - never published as their product being offline");
  ok(utilityStateForStatus(429) !== "down", "and neither is a rate limit (429), which is a fact about our request rate");
  ok(utilityStateForStatus(404) === "down", "CONTROL: a 404 is an answer, and it says nothing is served at that URL - that one is theirs");
  ok(utilityStateForStatus(503) === "down", "CONTROL: so is a 5xx, which is their own server failing");

  // ── 9b. NO ANSWER AT ALL. Every one of these is a fact about US.
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const nothingLearned = [
    ["http://localhost/", "a host our SSRF guard declines by name"],
    ["http://127.0.0.1:80/", "a loopback address"],
    ["http://169.254.169.254/latest/meta-data/", "the cloud metadata endpoint"],
    ["http://10.11.12.13/", "an RFC1918 address"],
    ["http://[::1]/", "loopback over IPv6"],
    ["http://example.com:8080/", "a non-standard port we refuse to probe"],
    ["ftp://example.com/", "a scheme we do not speak"],
    ["", "no link at all"],
    [`http://${nonce}.invalid/`, "a hostname that cannot resolve"],
    // THE ONE THAT REACHES THE `catch`. Every entry above it leaves the probe's loop by a
    // `break` - the guard, the port rule, the scheme rule, and `hostIsSafe` swallowing its
    // own DNS error - so none of them exercises the branch where the SOCKET throws, which is
    // where "a timeout, a TLS error, a refused connection" all arrive. Found by mutation:
    // setting `state = "down"` in that catch left this section entirely green until this
    // line existed. 192.0.2.1 is TEST-NET-1: it passes the SSRF guard (it is not a private
    // range) and nothing can answer, so the probe times out for real, in ~4s.
    ["http://192.0.2.1/", "a connect that times out"],
  ];
  for (const [url, why] of nothingLearned) {
    // Both probes at once: each forces a fresh check, and the last fixture really does sit on
    // a 4s socket timeout, so serialising them would pay for it twice.
    const [state, gate] = await Promise.all([probeUtilityState(url), probeUtility(url)]);
    ok(state !== "down", `${why}: never becomes "Utility offline" (got "${state}")`);
    ok(state === "none", `${why}: is reported as nothing-learned (got "${state}")`);
    // AND THE OTHER WAY TO BE WRONG. "We could not tell" must not become a PASS either: the
    // launch gate in app/api/launch/route.ts requires a utility token to ship a reachable
    // link, and it asks the boolean. Only a confirmed "live" may open it.
    ok(gate === false, `${why}: still fails the launch gate, which needs a CONFIRMED live link`);
  }

  // ── 9c. THE MARKUP. A correct state that the chip renders as red is still a page that lies.
  const chipFor = (utilityLive, over = {}) =>
    renderToStaticMarkup(React.createElement(UtilityStatus, { sector: "ai", utilityUrl: "https://product.example", utilityLive, ...over }));
  const live = chipFor("live");
  const down = chipFor("down");
  const none = chipFor("none");

  ok(live.includes("Utility live"), "a confirmed-live product says so");
  ok(live.includes('aria-label="Utility live - open product"'), "and says it to a screen reader too");
  ok(live.includes("text-up"), "in the affirmative tone");
  ok(down.includes("Utility offline"), "a product that ANSWERED and is not serving is still called offline");
  ok(down.includes("text-down"), "in the negative tone, which is what makes it a claim worth gating");
  ok(down.includes('aria-label="Utility offline - open product"'), "and the aria-label matches the chip");

  // THE DEFECT ITSELF.
  ok(!/offline/i.test(none), `a state we could not establish never prints "offline" (${none.match(/>([^<]*Utility[^<]*)/)?.[1] ?? none})`);
  ok(none.includes("Utility unconfirmed"), "it says the status is unconfirmed instead");
  ok(!/text-down|bg-down/.test(none), "and is not painted as a failure");
  ok(none.includes("text-mut"), "it is muted - the tone of a thing we have not established");
  ok(!/aria-label="[^"]*offline/i.test(none), "the screen-reader label does not accuse them either");
  ok(/not the same as it being down/.test(none), "and the tooltip says what the chip does NOT mean");
  ok(none !== down, "THE FIX: the two states are no longer the same markup");
  ok(none !== live, "and 'unconfirmed' does not quietly claim the product is up, either");

  // The un-probed default is the SAME state, which is why this matters before any probe runs:
  // `read.ts` builds every summary with `utilityLive: "none"` and fills it in asynchronously.
  ok(chipFor("none") === none, "a launch nobody has probed yet renders the same uncommitted chip");

  // The branches around it are untouched - the first version of this block asserted only on
  // the three states and would have passed with `no link` deleted.
  ok(chipFor("live", { utilityUrl: "" }).includes("no link"), "a utility token with no link still says so");
  ok(chipFor("live", { utilityUrl: "javascript:alert(1)" }).includes("bad link"), "and a non-http(s) link is still refused rather than opened");
  ok(chipFor("down", { sector: "meme" }) === "", "a meme token has no product to be offline, and gets no chip at all");
}


// ── 10. THE BACKING PICKER: DEPTH THE VAULT CAN ACTUALLY REACH ───────────────────────
// The create page offers a payout asset, and the row a creator picks becomes an IMMUTABLE
// dividend, so the only number worth putting on that row is one an adapter this pad ships can
// really execute.
//
// THIS SECTION HAS BEEN INVERTED, AND THE REASON IS A MEASUREMENT. The version it replaces
// asserted that AAPLB, NVDAB, QQQB, GOOGLB, MSFTB and METAB were UNPAYABLE - true of the v2
// adapter, which asks `factory.getPair(base, token)`, hops once, and otherwise reverts
// `NoRoute()`, and none of those six has a PancakeSwap v2 pair at all. It was false about the
// market: they pair against USDT, not WBNB, and NVDAB/USDT alone carries ~$535k with $13.1M
// of 24h volume. This repo now also ships `V3DividendRouter`, which knows BOTH v3 venues,
// each with its own fee ladder, and whose two legs may sit on DIFFERENT venues - so the
// question "can the dividend reach this asset" has a second, affirmative answer.
//
// ── AND THIS SECTION NOW RUNS THE PRODUCER, WHICH IS THE WHOLE OF R4 ────────────────
// What used to be here was `BSC_LIVE`, a 24-asset payload pasted in by hand and described as
// "the literal output of lib/server/backing.ts". It was a COPY of that output, and a copy
// cannot fail when the thing it copied changes: `lib/server/backing.ts` is 1,685 lines and
// this file never imported it. DELETING `payV3` FROM `BACKING_VENUES["bsc-mainnet"]` - i.e.
// restoring the v2-only payable model, the exact mutation an earlier report claimed had been
// killed here - left this proof at 643 passed, 0 failed.
//
// So `BSC_LIVE` is now the RETURN VALUE of `backingFor("bsc-mainnet", "0.05")`, computed by
// the app's own producer, in this process. The chain is not called: `backing.ts` reaches it
// through exactly one call shape (`aggregate3` on Multicall3, in `runProbes` and `readMany`),
// and `script/fixtures/backing-bsc-mainnet.json` is a recording of that traffic made once by
// `script/record-backing.mjs`. Everything between the transport and the markup - the venue
// table, the asset list, the batching, the three-valued unread/reverted discipline, the cost
// curve, the banding, the availability gate, the route strings, the adapter choice - is the
// app's own code executing.
//
// A cassette MISS is a hard failure rather than a fallback, because a producer that asks a
// question the recording does not answer is a producer this fixture no longer describes.
//
// Measured at the recorded block, converting 0.05 WBNB:
//
//   NVDAB   Uniswap v3 0.01% -> USDT -> Uniswap v3 0.05%          1 bps
//   AAPLB   Uniswap v3 0.01% -> USDT -> Uniswap v3 0.05%          0 bps
//   TSLAB   Uniswap v3 0.01% -> USDT -> PancakeSwap v3 0.25%     15 bps
//   METAB   Uniswap v3 0.01% -> USDT -> PancakeSwap v3 0.25%      1 bps
//   QQQB    Uniswap v3 0.01% -> USDT -> PancakeSwap v3 0.01%      2 bps
//
// Every one of those is a CROSS-VENUE route: leg one on Uniswap, leg two on PancakeSwap for
// four of the five. No single-venue adapter and no packed single-quoter path can express it.
//
// The gate is still a gate in the other direction, which is the half that must not be lost:
// TSLAon, MSTRx and TSLAx are still refused, with a measured cost above the floor, and SPYx
// is still refused as unpayable because nothing on either venue quotes it at all.
//
// This section renders the real `components/DividendPicker.tsx` against that payload and the
// payloads either side of it. The picker takes its list from `usePoll`, i.e. from fetch, so
// the hook hands the measurement over - everything else in the panel (the parsing, the
// grouping, the gate, the route cell, the copy) is the app's own code.
{
const CASSETTE = JSON.parse(readFileSync(path.join(HERE, "fixtures", "backing-bsc-mainnet.json"), "utf8"));
/** The cassette key: the `aggregate3` argument list itself, so the same batch always asks the
 *  same question. Must match `script/record-backing.mjs`. */
const cassetteKey = (args) =>
  createHash("sha256")
    .update(JSON.stringify(args, (_, v) => (typeof v === "bigint" ? v.toString() : v)))
    .digest("hex")
    .slice(0, 32);
let cassetteHits = 0;
const replayClient = {
  async readContract(req) {
    const hit = CASSETTE.calls[cassetteKey(req.args)];
    if (!hit) throw new Error(`cassette miss: re-record with script/record-backing.mjs (${req.args?.[0]?.length ?? 0} calls)`);
    cassetteHits++;
    return hit;
  },
};
// PATCH THE TRANSPORT, NOT THE PRODUCER. The real `clientsFor` still supplies the chain
// config, the base asset and its decimals; only `publicClient` is swapped, and only before
// `backing.ts` is first required so its import binding picks this up.
const clientPath = require.resolve(path.join(WEB, "lib/server/client.ts"));
const realClient = require(clientPath);
require.cache[clientPath].exports = {
  ...realClient,
  clientsFor: (k) => ({ ...realClient.clientsFor(k), publicClient: replayClient }),
};
const { backingFor } = require(path.join(WEB, "lib/server/backing.ts"));
const BSC_LIVE = await backingFor(CASSETTE.chain, CASSETTE.sizeBase);
ok(cassetteHits > 0, `the producer really ran - ${cassetteHits} multicalls replayed from the fixture`);
ok(BSC_LIVE.assets.length > 15, `and it priced the whole curated list (${BSC_LIVE.assets.length} assets)`);

  // `usePoll` is the one thing between the picker and its payload, so the hook hands the
  // measurement over. It answers on the URL, because the panel now makes two calls: the list,
  // and the custom address priced through the SAME endpoint and the SAME floor.
  //
  // Handed over through `Module._load`, not through a file: this script still writes nothing.
  // The identity half of the custom check (`checkDividendToken`) talks to wagmi, which wants a
  // browser; it is a different subsystem and not what this section is about, so it is answered
  // rather than run. Everything else in the panel is the app's own code.
  const idle = { data: null, error: "", loading: false, updatedAt: 0, refresh: async () => {} };
  const STUBS = {
    "@/lib/client/poll": {
      usePoll: (url) => (url && String(url).includes("&token=") ? (globalThis.__DIV_CUSTOM__ ?? idle) : (globalThis.__DIV_POLL__ ?? idle)),
    },
    "@/lib/client/exec": {
      checkDividendToken: async () => ({ ok: true, symbol: "X", decimals: 18, route: ["WBNB", "X"], reason: "", warnings: [] }),
    },
  };
  const prevLoad = Module._load;
  Module._load = function (req, ...rest) {
    return Object.prototype.hasOwnProperty.call(STUBS, req) ? STUBS[req] : prevLoad.call(this, req, ...rest);
  };
  const DividendPicker = require(path.join(WEB, "components/DividendPicker.tsx"));
  const Picker = DividendPicker.default;
  const { capacityOf, customPasses, depthLabel } = DividendPicker;
  Module._load = prevLoad;

  const render = (payload, over = {}) => {
    globalThis.__DIV_POLL__ = { data: payload, error: "", loading: false, updatedAt: payload ? Date.now() : 0, refresh: async () => {} };
    return renderToStaticMarkup(
      React.createElement(Picker, {
        chain: "bsc-mainnet",
        quoteSymbol: "WBNB",
        quoteAddress: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
        available: true,
        unavailableReason: "",
        // A token in `value` is what opens the stock panel on mount, which is the only way to
        // reach the list without a click. It is also the restored-choice path.
        value: { token: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", blocked: false, symbol: "WBNB" },
        onChange: () => {},
        ...over,
      }),
    );
  };
  /** The row block for one ticker, so an assertion is about THAT row and not the whole page.
   *  Split on `role="option"`, which React emits before the aria state and the class list, so
   *  every segment carries exactly one row's own attributes. */
  const rowOf = (html, sym) => {
    const parts = html.split('role="option"');
    const seg = parts.find((p) => p.includes(`>${sym}</span>`)) ?? "";
    // Cut at the row's own closing tag. A row holds spans and svgs and no nested <div>, so the
    // first `</div>` is its end - without this the LAST row in the list drags the panel footer
    // in with it, and an assertion about that row silently reads the summary line instead.
    const end = seg.indexOf("</div>");
    return end === -1 ? seg : seg.slice(0, end + 6);
  };
  /** bps -> the string the panel prints, so an assertion can be about the PRODUCER'S number
   *  instead of a literal that has to be re-pasted every time the market moves. */
  const pctOfBps = (bps) => `${(bps / 100).toFixed(2)}%`;
  /** Which heading a ticker sits under. The headings are the recommendation. */
  const groupOf = (html, sym) => {
    const heads = [...html.matchAll(/tracking-\[0\.12em\][^>]*>([^<]+)</g)].map((m) => ({ at: m.index, head: m[1] }));
    const at = html.indexOf(`>${sym}</span>`);
    let cur = "";
    for (const h of heads) if (h.at < at) cur = h.head;
    return cur;
  };

  const live = render(BSC_LIVE);

  // ── 10a. THE ROWS THAT WERE REFUSED AS UNPAYABLE ARE PAYABLE, ON A NAMED ROUTE ──────
  // The correction. Every one of these has real, deep, USDT-paired liquidity on BNB Chain and
  // NO PancakeSwap v2 pair - which is why the v2-only picker called them unpayable. The v3
  // adapter reaches all of them, and the row now has to say through which venues.
  for (const sym of ["AAPLB", "NVDAB", "QQQB", "GOOGLB", "MSFTB", "METAB"]) {
    const row = rowOf(live, sym);
    ok(row !== "", `${sym} is rendered at all`);
    ok(row.includes('aria-disabled="false"'), `${sym} is selectable now that an adapter reaches it`);
    ok(!row.includes("no route"), `${sym} no longer claims there is no route to it`);
    ok(groupOf(live, sym) !== "No adapter this pad ships can buy these", `${sym} is not under the refusal heading (${groupOf(live, sym)})`);
    // The route, not just the price. A cross-venue two-leg conversion has to name BOTH ends
    // or the number above it is unverifiable.
    const r = BSC_LIVE.assets.find((a) => a.symbol === sym).route;
    ok(/->/.test(r) && /USDT/.test(r), `${sym} routes through USDT and says so ("${r}")`);
    ok(row.includes("USDT"), `${sym}'s row shows the hop on screen`);
    ok(BSC_LIVE.assets.find((a) => a.symbol === sym).adapter === "v3", `${sym} is reached by the v3 adapter, and the row says which`);
  }
  // THE CROSS-VENUE CLAIM, which is the one no single-venue adapter and no packed
  // single-quoter path can make: leg one on one venue, leg two on the other.
  const crossed = BSC_LIVE.assets.filter((a) => {
    const m = (a.route ?? "").split(" -> ");
    return m.length === 3 && m[0].split(" ")[0] !== m[2].split(" ")[0];
  });
  ok(crossed.length >= 4, `at least four rows convert across TWO venues (${crossed.map((a) => a.symbol).join(", ")})`);
  ok(crossed.some((a) => a.symbol === "TSLAB"), "TSLAB is one of them - Uniswap for the hop, PancakeSwap for the asset");

  // ── 10b. AND THE GATE STILL REFUSES, WHICH IS THE HALF THAT MUST NOT BE LOST ────────
  // Being able to reach an asset is not the same as being able to pay through it. These four
  // are still refused: three on a measured cost over the floor, one because nothing on either
  // venue quotes it at all.
  const selectable = BSC_LIVE.assets.filter((a) => a.available).map((a) => a.symbol);
  for (const s of ["TSLAon", "MSTRx", "TSLAx", "SPYx"]) {
    ok(!selectable.includes(s), `${s} is still refused`);
    ok(rowOf(live, s).includes('aria-disabled="true"'), `${s} cannot be clicked`);
    ok(rowOf(live, s).includes("cursor-not-allowed"), `${s} does not even look clickable`);
  }
  ok(groupOf(live, "SPYx") === "No adapter this pad ships can buy these", `SPYx is refused for ROUTING, which no liquidity fixes (${groupOf(live, "SPYx")})`);
  ok(rowOf(live, "SPYx").includes("no route"), "and it says so rather than showing a price");
  ok(groupOf(live, "TSLAon") === "Pool too thin to pay through", `TSLAon is refused for COST, which can change (${groupOf(live, "TSLAon")})`);
  // The NUMBER comes from the producer, not from this file. A literal here would be a second
  // copy of the measurement and would need editing every time the market moved - which is the
  // habit that let the whole payload rot into a fixture in the first place.
  const tslaonCost = pctOfBps(BSC_LIVE.assets.find((a) => a.symbol === "TSLAon").costBps);
  ok(rowOf(live, "TSLAon").includes(tslaonCost), `and the cost that refused it is on the row (${tslaonCost})`);
  ok(selectable.length > 0, "the panel is not empty either");
  for (const s of selectable) ok(rowOf(live, s).includes('aria-disabled="false"'), `${s} IS selectable`);

  // ── 10b-bis. STABLECOINS ARE FIRST-CLASS, NOT BURIED ────────────────────────────────
  // Fifteen rows on this chain now read 0.00% at the probe size, so cost stopped separating
  // anything and USDT/USDC ended up in the middle of a wall of stock tickers. The stables get
  // their own heading, above every other group, because the reason to prefer them is RISK and
  // the cost column cannot show risk.
  for (const s of ["USDT", "USDC", "USD1", "FDUSD", "DAI"]) {
    ok(groupOf(live, s) === "Stablecoins - what most launches should pay in", `${s} is under the stablecoin heading (${groupOf(live, s)})`);
  }
  ok(
    live.indexOf("Stablecoins - what most launches should pay in") < live.indexOf("Free to buy, but the price moves under your holders"),
    "and that heading is ABOVE the rest of the free rows",
  );
  ok(live.includes("A stablecoin or a stock"), "the mode button names them too, rather than offering only 'A stock'");
  for (const s of ["NVDAB", "TSLAB", "AAPLB"]) {
    ok(groupOf(live, s) !== "Stablecoins - what most launches should pay in", `${s} is not filed as a stablecoin`);
  }

  // ── 10c. THE ROUTE IS SHOWN, AND IT IS THE ROUTE THE CONVERSION WOULD TAKE ──────────
  ok(rowOf(live, "USDC").includes("PancakeSwap v3 0.01%"), `USDC shows the pool the conversion would drive (${rowOf(live, "USDC").match(/>([^<]*v3[^<]*)</)?.[1] ?? "?"})`);
  ok(rowOf(live, "FDUSD").includes("USDT"), "FDUSD shows the USDT hop it would ACTUALLY route through");
  // FDUSD is the row that proves the hop matters: its direct WBNB pair costs 79% and its USDT
  // route costs nothing, so a hop-blind or venue-blind panel does not blur it, it inverts it.
  // The bound is loose ON PURPOSE: what it distinguishes is 0.27% from 79%, and pinning it any
  // tighter would be pinning a market rather than a routing decision.
  ok(BSC_LIVE.assets.find((a) => a.symbol === "FDUSD").costBps <= 200, `and its cost is the hop's (${BSC_LIVE.assets.find((a) => a.symbol === "FDUSD").costBps} bps), not the dead direct pair's 7,900`);
  ok(live.includes("every venue an adapter this pad ships can reach"), "the panel says whose depth these numbers are");
  ok(live.includes("PancakeSwap v2 + PancakeSwap v3 + Uniswap v3"), "and names all three, not just the v2 one");

  // ── 10d. THE FLOOR IS THE SERVER'S, RENDERED FROM THE PAYLOAD ───────────────────────
  ok(live.includes("Anything over 5.00% cannot be picked"), "the sentence quotes the floor the server actually gated on");
  const moved = render({ ...BSC_LIVE, floorBps: 250 });
  ok(moved.includes("Anything over 2.50% cannot be picked"), "and follows it when it moves, rather than restating a second copy");

  // ── 10e. THE SIZE IS THE SERVER'S TOO ───────────────────────────────────────────────
  // The panel used to ask for 1 BNB by default while the server's own default was 0.25, and
  // print "1 BNB" under numbers measured at neither. 0.05 is one buy at
  // `V2Launcher.MAX_QUOTE_SKIM_BPS` - the largest single conversion this pad can make.
  ok(/Measured [^<]*at 0\.05 WBNB/.test(live), "the caption names the size the SERVER measured at");
  ok(live.includes("0.05 WBNB is one buy at the largest dividend skim this pad allows"), "and says where that size comes from");
  const other = render({ ...BSC_LIVE, sizeBase: "0.25" });
  ok(/Measured [^<]*at 0\.25 WBNB/.test(other), "a server that measured a different size is reported as that size");

  // ── 10f. THE ALL-ZERO CASE, which is what a chain with nothing on it looks like ─────
  // Every equity dead, every pool empty, nothing selectable. The panel must not render this
  // as a list of free options, and must not render an empty pool as a free one.
  const zeroed = {
    ...BSC_LIVE,
    assets: BSC_LIVE.assets.map((a) =>
      a.symbol === "WBNB"
        ? a
        : { ...a, costBps: null, available: false, band: "unpayable", reason: "No PancakeSwap v2 pair, so the dividend vault's swapper has no route to it and every conversion would fail.", depthBase: undefined, curve: [] },
    ),
  };
  const zero = render(zeroed);
  // WBNB survives on purpose: the pairing asset needs no conversion and is the vault's own
  // fallback, so it is the one row that can never break. Everything else must be refused.
  const zeroRows = zeroed.assets.filter((a) => a.symbol !== "WBNB").map((a) => a.symbol);
  for (const s of zeroRows) ok(!/0\.00%/.test(rowOf(zero, s)), `${s} prints no 0.00% in an all-dead list`);
  for (const s of zeroRows) ok(groupOf(zero, s) !== "Free to buy, but the price moves under your holders", `${s} is not filed under 'free to buy'`);
  ok(groupOf(zero, "WBNB") === "Free to buy, but the price moves under your holders", `only the pairing asset is, and it really is free (${groupOf(zero, "WBNB")})`);
  ok((zero.match(/aria-disabled="true"/g) ?? []).length === zeroed.assets.length - 1, "every row but the pairing asset is disabled");
  ok(zero.includes("No adapter this pad ships can buy these"), "the heading says no shipped adapter can buy them");
  ok(!/>0 WBNB</.test(zero), "and no row claims a pool of exactly 0 that nobody measured");

  // ── 10g. UNREAD IS NOT ZERO AND NOT SELECTABLE ──────────────────────────────────────
  // `depthBase: null` is "we could not read it". It renders as a dash. The row it belongs to
  // must not become pickable on the strength of a cost that arrived without a depth.
  const unread = {
    ...BSC_LIVE,
    assets: [{ ...BSC_LIVE.assets.find((a) => a.symbol === "USDC"), depthBase: null }, ...BSC_LIVE.assets.filter((a) => a.symbol !== "USDC")],
  };
  const un = render(unread);
  // The visible cell is now the ROUTE, and the depth moved into that cell's title - because a
  // reserve is only the depth for a single v2 pair, and most rows now convert through a
  // concentrated-liquidity pool via USDT. The three-valued discipline moved with it: this
  // asserts the dash is what an unread depth renders as, wherever it is rendered.
  ok(/Depth: -/.test(rowOf(un, "USDC")), "an unread depth renders as a dash");
  ok(!rowOf(un, "USDC").includes("0 WBNB"), "never as 0 WBNB");
  ok(rowOf(un, "USDC").includes("it is not being shown as zero"), "and the title says so in words");
  ok(depthLabel({ depthBase: null, band: "cheap", curve: [] }, "WBNB") === "-", "depthLabel says so directly");
  ok(depthLabel({ depthBase: undefined, band: "cheap", curve: [] }, "WBNB") === "2 pools", "a two-legged route says so rather than inventing one number");
  ok(depthLabel({ depthBase: 0, band: "cheap", curve: [] }, "WBNB") === "0 WBNB", "and a pool MEASURED at zero is still allowed to say zero");

  // ── 10h. A SERVER THAT CONTRADICTS ITSELF LOSES TO THE STRICTER ANSWER ──────────────
  // `band: "unpayable"` with `available: true` is the shape a half-deployed server sends. The
  // client is the last gate before an immutable choice, so it takes the refusal.
  const contradictory = {
    ...BSC_LIVE,
    assets: BSC_LIVE.assets.map((a) => (a.symbol === "SPYx" ? { ...a, available: true, costBps: 2 } : a)),
  };
  const contra = render(contradictory);
  ok(rowOf(contra, "SPYx").includes('aria-disabled="true"'), "an unpayable row flagged available is still refused");
  ok(groupOf(contra, "SPYx") === "No adapter this pad ships can buy these", `and still sits under the heading that says why (${groupOf(contra, "SPYx")})`);
  const thinButFlagged = {
    ...BSC_LIVE,
    assets: BSC_LIVE.assets.map((a) => (a.symbol === "TSLAon" ? { ...a, available: true } : a)),
  };
  ok(rowOf(render(thinButFlagged), "TSLAon").includes('aria-disabled="true"'), "and a too-thin row flagged available is refused as well");

  // ── 10h-bis. A PAIR THAT EXISTS AND CANNOT FILL IS A FOURTH ANSWER, not a 0.00% ────
  // Reachable whenever the adapter's direct pair has been created and drained: `getPair`
  // answers, so it is not "no route", and the quote reverts, so there is no percentage. The
  // cost cell used to fall through to `pctOf(costBps ?? 0)` and print "0.00%" in red.
  const drained = {
    ...BSC_LIVE,
    assets: BSC_LIVE.assets.map((a) =>
      a.symbol === "DAI"
        ? { ...a, costBps: null, available: false, band: "unavailable", depthBase: 0, curve: a.curve.map((p) => ({ ...p, costBps: null })), reason: "The pair the vault's swapper would use cannot fill 0.05 WBNB." }
        : a,
    ),
  };
  const drainedHtml = render(drained);
  ok(!rowOf(drainedHtml, "DAI").includes("0.00%"), "a drained pair does not print 0.00% next to its refusal");
  ok(rowOf(drainedHtml, "DAI").includes("no fill"), "it says the pool cannot fill the conversion");
  ok(rowOf(drainedHtml, "DAI").includes("0 WBNB"), "and a depth genuinely MEASURED at zero is still allowed to read zero");
  ok(groupOf(drainedHtml, "DAI") === "Pool too thin to pay through", "filed as a depth problem, not as 'not measured' - it was measured");
  ok(rowOf(drainedHtml, "DAI").includes('aria-disabled="true"'), "and it cannot be picked");

  // ── 10h-ter. `costBps: null` IS NOT ZERO EITHER, and this one was already shipping ──
  // `Number(null)` is 0, so the parser's `Number(a.costBps)` turned every unpriced row into a
  // free one. It stayed invisible only because a refused row printed the word "unavailable"
  // where its cost belonged. The server sends `costBps: null` for most assets on this chain.
  const nulled = {
    ...BSC_LIVE,
    // `available: true` as well, because that is the shape that decides a launch: a row the
    // server never priced must not become the cheapest option in the list.
    assets: BSC_LIVE.assets.map((a) => (a.symbol === "BTCB" ? { ...a, costBps: null, available: true, band: "unknown", depthBase: null } : a)),
  };
  const nul = render(nulled);
  ok(!rowOf(nul, "BTCB").includes("0.00%"), `an unpriced row does not read 0.00% (${rowOf(nul, "BTCB").match(/>([\d.]+%)</)?.[1] ?? "no percentage"})`);
  ok(rowOf(nul, "BTCB").includes("unread"), "it says unread");
  ok(rowOf(nul, "BTCB").includes('aria-disabled="true"'), "and it cannot be picked, whatever the flag next to it said");
  ok(groupOf(nul, "BTCB") !== "Free to buy, but the price moves under your holders", "and it is certainly not filed under 'free to buy'");

  // ── 10i. THE CLIFF, for the assets that ARE selectable and thin ─────────────────────
  // Reaching an asset does not make it deep, and the correction made this MORE important
  // rather than less: GOOGLon costs 2.94% at the conversion size - under the floor, so it is
  // selectable - and 98.19% at the top rung. NVDAon reads 0.07% and is over 1% by 1 WBNB. A
  // creator shown only the first number has been told the true thing that misleads.
  const cliff = BSC_LIVE.assets.find((a) => a.symbol === "GOOGLon");
  ok(cliff.available === true, "GOOGLon is the thin-but-selectable case the floor is meant to allow through");
  ok(capacityOf(cliff.curve) === null, "it cannot absorb even the smallest rung under 1%");
  ok(capacityOf(BSC_LIVE.assets.find((a) => a.symbol === "BTCB").curve) === "10", "BTCB absorbs the whole ladder");
  ok(capacityOf(BSC_LIVE.assets.find((a) => a.symbol === "NVDAon").curve) === "0.25", "NVDAon is fine at the conversion size and not far past it");
  ok(capacityOf([{ sizeBase: "0.05", costBps: 10 }, { sizeBase: "0.25", costBps: null }, { sizeBase: "1", costBps: 10 }]) === "0.05", "an unread rung STOPS the scan - capacity is never certified across a gap");
  const picked = render(BSC_LIVE, { value: { token: cliff.address, blocked: false, symbol: "GOOGLon" } });
  ok(picked.includes("Holders will be paid in") && picked.includes("GOOGLon"), "picking it says so");
  // Guarded rather than indexed blind: an asset the producer could not route has an EMPTY
  // curve, and a proof that throws there reports a crash where it should report a failure.
  const topRung = cliff.curve[cliff.curve.length - 1];
  ok(!!topRung, "GOOGLon was priced across the whole size ladder");
  ok(
    !!topRung && picked.includes(`costs ${pctOfBps(topRung.costBps)} at ${topRung.sizeBase} WBNB`),
    `and states the cliff at the top of the ladder (${picked.match(/costs [\d.]+% at [\d.]+ WBNB/)?.[0] ?? "absent"})`,
  );
  ok(picked.includes("already over 1% at the smallest conversion"), "an asset with NO safe rung says that out loud rather than staying quiet for want of a reassuring number");
  // ...and the route it would take is named on the same line, so the cost above is checkable
  // against a venue rather than being a number from nowhere.
  ok(picked.includes("through Uniswap v3 0.01% -&gt; USDT -&gt; PancakeSwap v3 1%"), `and the chosen row names the route (${picked.match(/through [^.]{0,70}/)?.[0] ?? "absent"})`);
  const deep = render(BSC_LIVE, { value: { token: BSC_LIVE.assets.find((a) => a.symbol === "NVDAon").address, blocked: false, symbol: "NVDAon" } });
  ok(deep.includes("stays under 1% up to 0.25 WBNB"), "and one with a safe rung names it");

  // ── 10i-bis. THE STEP THE LAUNCH DOES NOT TAKE ─────────────────────────────────────
  // `V2Launcher._wireVault` records the asset and sets no swapper, on purpose. A creator who
  // picks a stock and reads nothing else would ship believing the conversion is live.
  ok(deep.includes("does not wire a venue for it"), "picking a stock says the launch wires no venue for it");
  ok(deep.includes("pay out in WBNB instead"), "and says what happens meanwhile");
  ok(deep.includes("nothing is lost"), "without overstating it - the fallback loses nothing");
  ok(deep.includes("starts converting the moment a venue exists"), "and it says the wait is not permanent");
  // WHICH adapter, not just "an adapter". The two this pad ships reach different sets - the
  // v2 one has no route to NVDAB, AAPLB, QQQB, METAB or MSFTB at all - so "connect a venue"
  // without naming one is advice a creator can follow and still end up with a dividend that
  // never converts.
  ok(deep.includes("V3DividendRouter"), "and it names the adapter that actually reaches this asset");
  ok(deep.includes("then setSwapper"), "and the call that wires it");
  const v2picked = render(BSC_LIVE, { value: { token: BSC_LIVE.assets.find((a) => a.symbol === "USDC").address, blocked: false, symbol: "USDC" } });
  ok(/V3DividendRouter|UniV2RewardSwapper/.test(v2picked), "a row reached by either adapter names the one it needs");
  ok(!render(BSC_LIVE, { value: { token: "", blocked: false } }).includes("does not wire a venue"), "and a creator who stayed on the pairing asset is not warned about a venue they do not need");

  // ── 10j. A CHOICE THAT LOST ITS ROUTE IS TAKEN BACK, NOT LEFT SITTING ───────────────
  const stale = render(BSC_LIVE, { value: { token: BSC_LIVE.assets.find((a) => a.symbol === "SPYx").address, blocked: false, symbol: "SPYx" } });
  ok(stale.includes("lost its route since you picked it"), "a restored pick that is now unpayable is called out");
  ok(stale.includes("Pick another"), "and the creator is told to choose again");

  // ── 10k. THE CUSTOM ADDRESS CLEARS THE SAME GATE ────────────────────────────────────
  // It used to clear a much weaker one: `checkDividendToken` asks whether a v2 pair EXISTS,
  // and the panel said in as many words that nothing had measured its depth.
  const usdc = BSC_LIVE.assets.find((a) => a.symbol === "USDC");
  ok(customPasses(true, usdc) === true, "a typed address with real depth passes");
  ok(customPasses(true, BSC_LIVE.assets.find((a) => a.symbol === "SPYx")) === false, "SPYx typed by hand is refused exactly as SPYx clicked in the list is");
  ok(customPasses(true, BSC_LIVE.assets.find((a) => a.symbol === "TSLAon")) === false, "and so is the too-expensive one");
  // ...and the correction cuts the other way too: an asset the v2-only gate refused as
  // unpayable now passes, by the SAME expression, because an adapter really does reach it.
  ok(customPasses(true, BSC_LIVE.assets.find((a) => a.symbol === "NVDAB")) === true, "NVDAB typed by hand passes, because the v3 adapter reaches it");
  ok(customPasses(true, null) === false, "a measurement that has not come back is refused, not waved through");
  ok(customPasses(false, usdc) === false, "and depth alone is not enough either - both halves or neither");
  ok(!live.includes("Nothing measured its depth"), "the sentence that admitted the hole is gone");
}


console.log(`${pass} assertions passed, ${fails.length} failed`);
for (const f of fails) console.log("  FAIL " + f);
process.exit(fails.length ? 1 : 0);
