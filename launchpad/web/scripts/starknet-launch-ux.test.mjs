// STARKPad launch-flow redesign (AUDIT-2026-12-07-launch-ux.md): the checks a visitor sees while typing (before any
// wallet), their plain-language copy, and the layout rules (Simple first, same basics in both modes, short main path,
// one "What it costs" box, Advanced below the button, the hero button / #launch reaching the form, the phone tab bar).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const R = await import("../lib/starknet/launchRules.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("name and ticker: checked while typing, plain copy; empty is 'not yet', not an error", () => {
  assert.equal(R.nameError(""), "");
  assert.equal(R.nameError("Moon Cat 2"), "");
  assert.equal(R.nameError("x".repeat(33)), "Use up to 32 plain letters, numbers or spaces for the name.");
  assert.equal(R.nameError("Café"), R.COPY.name, "non-ASCII refused (the server refuses it too)");
  assert.equal(R.nameError("a<b>"), R.COPY.name, "angle brackets refused");
  assert.equal(R.nameError("   "), R.COPY.name);
  assert.equal(R.tickerError(""), "");
  assert.equal(R.tickerError("MOON1"), "");
  assert.equal(R.tickerError("MO ON"), "Ticker: up to 11 letters or numbers, no spaces.");
  assert.equal(R.tickerError("A".repeat(12)), R.COPY.ticker);
});

test("supply: 1,000 to 1e15, checked on the digits (no float rounding past 2^53)", () => {
  assert.equal(R.supplyError("1000000000"), "");
  assert.equal(R.supplyError("1000"), "");
  assert.equal(R.supplyError("1000000000000000"), "");
  for (const bad of ["", "1", "999", "1000000000000001", "99999999999999999999999999"]) assert.equal(R.supplyError(bad), "Supply must be between 1,000 and 1,000,000,000,000,000.", bad);
});

test("starting price: at least the minimum (owner's lower one too), at most $1B", () => {
  assert.equal(R.startCapError("5000", 1000), "");
  assert.equal(R.startCapError("500", 1000), "Starting price must be at least $1,000.");
  assert.equal(R.startCapError("", 1000), "Starting price must be at least $1,000.");
  assert.equal(R.startCapError("50", 100), "Starting price must be at least $100.");
  assert.equal(R.startCapError("2000000000", 1000), "Starting price can be at most $1,000,000,000.");
});

test("first buy: the 5% cap before connecting, on the fresh-pool math; the suggested max stays under the cap", () => {
  const m = R.firstBuyMath({ capQuote: 61_315, pooledPct: 100, poolFee: 0.02, appFeeBps: 30, maxPct: 5 });
  assert.equal(m.pctOf(0), 0);
  // max typed: q = V0 * 0.05/0.95, grossed up for the pool fee and the app fee, 1% margin
  const exact = (61_315 * (0.05 / 0.95)) / (0.98 * 0.997);
  assert.ok(Math.abs(m.maxTyped - exact * 0.99) < 1e-6);
  assert.ok(m.pctOf(m.maxTyped) < 5 && m.pctOf(m.maxTyped) > 4.9, "the max buys just under 5%");
  assert.ok(m.pctOf(exact * 1.01) > 5);
  // 95% pooled: the share is of the total supply
  const t = R.firstBuyMath({ capQuote: 10_000, pooledPct: 95, poolFee: 0.01, appFeeBps: 0, maxPct: 5 });
  assert.ok(Math.abs(t.pctOf(t.maxTyped / 0.99) - 5) < 1e-9);
  // unread price: no cap claimed
  assert.equal(R.firstBuyMath({ capQuote: 0, pooledPct: 100, poolFee: 0.01, appFeeBps: 0, maxPct: 5 }).maxTyped, Infinity);
  assert.equal(R.COPY.firstBuy(5, "3,270", "STRK"), "That buys more than 5% of supply. The most you can buy now is about 3,270 STRK.");
  assert.equal(R.floorSig(3270.987), "3270");
  assert.equal(R.floorSig(12.3456), "12.34");
  assert.equal(R.floorSig(0.0012349), "0.001234");
});

test("server refusals said plainly; unknown text passes through", () => {
  assert.equal(R.humanizeLaunchError("name: 1-32 plain letters, digits, spaces or punctuation"), R.COPY.name);
  assert.equal(R.humanizeLaunchError("symbol: 1-11 letters or digits"), R.COPY.ticker);
  assert.equal(R.humanizeLaunchError("supply: a whole number from 1,000 to 1,000,000,000,000,000"), R.COPY.supply);
  assert.equal(R.humanizeLaunchError("opening buy: at most 5% of the supply - about 3227 STRK at this starting cap"), "That buys more than 5% of supply. The most you can buy now is about 3227 STRK.");
  assert.equal(R.humanizeLaunchError("slow down"), "Too many tries. Wait a minute and try again.");
  assert.equal(R.humanizeLaunchError("Check failed: unknown reason"), "This launch would fail on Starknet: the dry run didn't say why. Nothing was sent.");
  assert.match(R.humanizeLaunchError("Check failed: u256_sub Overflow insufficient balance"), /^Not enough funds/);
  assert.equal(R.humanizeLaunchError("something new"), "something new");
  assert.equal(R.COPY.teamOver(12, 5), "Team wallets add up to 12%, but only 5% is outside the pool. Lower a share or pool less.");
  assert.equal(R.COPY.wallet(3), "Wallet 3 isn't a valid Starknet address.");
});

test("share links: the page's ?token= link (redirects to the token page) and an X intent", () => {
  const s = R.shareLinks({ pageUrl: "https://starkpad.fun/launchpad/starknet", token: "0xabc", symbol: "MOON" });
  assert.equal(s.link, "https://starkpad.fun/launchpad/starknet?token=0xabc");
  assert.equal(s.x, `https://x.com/intent/tweet?text=${encodeURIComponent("$MOON is live on STARKPad")}&url=${encodeURIComponent(s.link)}`);
});

test("launch: every token launches directly on DeFi (an Ekubo pool), no bonding curve or graduation on the page (owner 2026-12-07)", () => {
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /\{tab === "launch" && <LaunchForm /);
  assert.doesNotMatch(pg, /<LaunchModes|<CurveBoard|Bonding-curve launches/);
});

test("both modes: the shared TokenBasics (image, name, ticker, description, links), a cost box, Advanced below the button", () => {
  const tb = read("components/starknet/TokenBasics.tsx");
  for (const s of ["Add an image", "Tap, drop or paste", "onDrop=", "\"paste\"", "Cropped to a square from the centre.", "Animated GIFs become still images.", "+ Add links (optional)", "aria-label=\"Description\""]) assert.ok(tb.includes(s), s);
  const lf = read("components/starknet/LaunchForm.tsx");
  const cl = read("components/starknet/curve/CurveLaunch.tsx");
  for (const [n, src, adv] of [["direct", lf, "sp-launch-advanced"], ["curve", cl, "sp-curve-advanced"]]) {
    assert.match(src, /<TokenBasics /, n);
    assert.match(src, /<CostBox (title="Summary" )?rows=/, n);
    assert.match(src, /"To launch", fundsLine/, n);
    assert.match(src, /"Network fee only: -"/, `${n}: unknown network fee reads -`);
    assert.match(src, n === "curve" ? /Advanced settings <span className="font-normal text-mut">\(optional\)<\/span>/ : /<Section k="advanced" open=\{open\.advanced\}/, n);
    assert.ok(src.indexOf("onClick={launch}") < src.indexOf(`id="${adv}"`), `${n}: Advanced sits below the button`);
    assert.ok(src.indexOf("<CostBox") < src.indexOf("onClick={launch}"), `${n}: costs above the button`);
    assert.match(src, /label=\{COPY\.connect\}/, n);
    assert.match(src, /COPY\.needName/, n);
    assert.match(src, /<LaunchSuccess /, n);
    assert.doesNotMatch(src, /Platform fee · every trade|Trading fee \(Ekubo pool\)|buy\/sell fee/, `${n}: one name for the fee`);
    assert.doesNotMatch(src, /\p{Emoji_Presentation}/u, n);
  }
  // the curve keeps its logo/links in the curve's signed off-chain profile (no contract change)
  assert.match(cl, /action: "profile", token, profile: s\.prof/);
});

test("direct mode: simple main path (token, pair, tax, cap slider, Fees, Launch); the rest in the one Advanced; STARKPad fee fixed at the minimum", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  const go = lf.indexOf("onClick={launch}"), adv = lf.indexOf('id="sp-launch-advanced"');
  assert.ok(lf.indexOf('<Step n={1} title="Your token"') > 0 && lf.indexOf('<Step n={1} title="Your token"') < go);
  assert.ok(lf.indexOf('id="sp-pair"') < go, "pair on the main path");
  assert.ok(go < adv);
  // (owner 2026-12-13 "even simpler": tax, a cap slider and the Fees step before the button; first buy in Advanced)
  for (const x of ['aria-label="Tax"', "data-mcap-slider", 'label="Fee tier"', "data-fee-split"]) assert.ok(lf.indexOf(x) > 0 && lf.indexOf(x) < go, `${x} before the button`);
  assert.ok(lf.indexOf('aria-label="First buy"') > adv, "first buy in Advanced");
  assert.doesNotMatch(lf, /<LaunchStylePicker|Custom starting price|STARKPad&apos;s part of the trading fee/, "no style picker, no typed cap, no fee picker");
  // STARKPad's fee is fixed at the minimum (no picker)
  assert.match(lf, /platPick \?\? onchainFee\.minBps/);
  assert.match(lf, /const \[platPick\] = useState<number \| null>\(null\);/);
  assert.match(lf, /data-platform-fee-fixed>/);
  // BUG-6: the phone line and the summary card agree ("-" under the minimum)
  assert.match(lf, /data-phone-summary>Opens at <span className="num text-fg">\{mcapOk && capUsd > 0 \? fmtUsd\(capUsd\) : "-"\}<\/span>/);
  assert.match(lf, /\["Opens at", mcapOk && capUsd > 0 \? fmtUsd\(capUsd\) : "-"\]/);
  // a first buy over the cap opens Advanced by itself and is named above the button
  assert.match(lf, /snipe: snipeErr, firstBuy: buyErr,/);
  assert.match(lf, /\{!err && \(advErr \|\| buyErr \|\| splitErr\) && \(/);
  // BUG-7 / BUG-8: supply bounds and the first-buy cap before connecting
  assert.match(lf, /supplyError\(f\.supply\)/);
  assert.match(lf, /COPY\.firstBuy\(MAX_DEV_BUY_PCT, floorSig\(buy\.maxTyped\), f\.quote\)/);
  assert.match(lf, />Use max</);
  // the plan request and calls are unchanged in shape (UI only)
  assert.match(lf, /postJson<Plan>\("\/api\/starknet\/launch", \{ creator: address, \.\.\.f, supply: Number\(f\.supply\)/);
  assert.match(lf, /tx = await executeStarknet\(conn, p\.calls\);/);
});

test("curve mode: the floor is computed (no hard-coded $1,000), the dev-buy max on the exact curve math", () => {
  const cl = read("components/starknet/curve/CurveLaunch.tsx");
  assert.doesNotMatch(cl, /Never below ≈ \$1,000/);
  assert.match(cl, /const floorUsd = capsFor\(floor, supplyBps\)\.openQuote \* strkUsd;/);
  assert.match(cl, /Lowest start: \{fmtUsdCompact\(floorUsd\)\}/);
  assert.match(cl, /COPY\.firstBuy\(MAX_OPENING_PCT, floorSig\(maxDev\), "STRK"\)/);
  assert.doesNotMatch(cl, /coming with the next pad version/);
  assert.match(cl, /platformBps \?\? v2\.minPlatformBps/);
});

test("page: the Launch tab and #launch reach the form; phone tab bar fits (Mirror, Portfolio in More)", () => {
  const pg = read("app/(site)/starknet/page.tsx");
  // (owner 2026-12-09, "this is not needed": the intro banner and its Launch button left; the Launch tab and the
  // header's Launch link open the form: scripts/starknet-launch-sections.test.mjs)
  assert.doesNotMatch(pg, /go\("launch", true\)/);
  assert.match(pg, /onClick=\{\(\) => go\(t\.key\)\}/, "every tab, Launch included, opens its panel");
  assert.match(pg, /\{ key: "launch", label: "Launch"/);
  assert.match(pg, /if \(asked && \(!e \|\| !\(e as CustomEvent\)\.detail\?\.quiet\)\) scrollToTabs\(\);/, "the initial read scrolls too");
  assert.match(pg, /"launch-curve": "launch"/);
  assert.match(pg, /\{ key: "mirror", label: "Mirror", wide: true, soon: true \}/);
  assert.match(pg, /\{ key: "portfolio", label: "Portfolio", wide: true \}/);
  assert.match(pg, /t\.wide && "hidden sm:block"/);
  assert.match(pg, /<div className="sm:hidden">\s*\{phoneTabs\.map/);
});

test("latest launches: an unread price reads -, and no multiplier while nothing is sold", () => {
  const lb = read("components/starknet/LaunchBoard.tsx");
  assert.match(lb, /const priced = mcap >= 0\.01;/);
  assert.match(lb, /const noBuys = !!l\.live && sold < 0\.05;/);
  assert.match(lb, /\{l\.live && !priced \? "-" : fmtUsdCompact\(mcap\)\}/);
});
