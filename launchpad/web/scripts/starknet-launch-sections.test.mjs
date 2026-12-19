// STARKPad launch, minimal page (2026-12-13; simple redesign 2026-12-07): the Advanced toggle's pure logic (lib/starknet/launchSections.ts)
// and its wiring in the form: a blocking reason opens its section, "N changed" counts, closed-section summaries read
// "-" when unknown, the review checklist; the plan request, the dry run and the receipt-gated success are unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const S = await import("../lib/starknet/launchSections.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const DEF = { holdersPct: 50, buybackPct: 0, marketingBps: 0, feeWallet: "", platformBps: 100, supply: "1000000000", customPrice: false, wallets: 0, kind: "meme", taxPct: 0, burnPct: 0, protection: "standard", startPreset: "pump", tier: "1", firstBuy: "" };

test("changedCounts: defaults count 0; only Advanced's own settings count (tax, cap and split are up front)", () => {
  assert.deepEqual(S.changedCounts(DEF, DEF), { advanced: 0 });
  const c = S.changedCounts({ ...DEF, holdersPct: 75, feeWallet: "0x1", customPrice: true, startPreset: "", wallets: 3, taxPct: 2, protection: "off", tier: "0.3", firstBuy: "20" }, DEF);
  assert.equal(c.advanced, 3, "wallets, protection, first buy; not holders, fee wallet, cap, tax or tier");
  assert.equal(S.changedCounts({ ...DEF, kind: "utility", supply: "21000000" }, DEF).advanced, 2);
  assert.equal(S.changedCounts({ ...DEF, supply: " 1000000000 ", firstBuy: "0" }, DEF).advanced, 0, "spaces and a 0 buy are not a change");
});

test("sectionErrors / openSections: Advanced's own reasons open it, never close it; fee reasons stay in the Fees step", () => {
  const e = S.sectionErrors({ supply: "bad supply", team: "over", feeWallet: "bad wallet", split: "" });
  assert.deepEqual(e, { advanced: "bad supply" });
  assert.equal(S.sectionErrors({ firstBuy: "over 5%", cap: "too low" }).advanced, "over 5%", "the first buy first");
  assert.equal(S.sectionErrors({ wallet: "wallet 2" }).advanced, "wallet 2");
  assert.equal(S.sectionErrors({ snipe: "x" }).advanced, "x");
  assert.equal(S.sectionErrors({ feeWallet: "bad wallet", split: "split" }).advanced, "", "the Fees step is always open");
  assert.deepEqual(S.openSections({}, e), { advanced: true });
  assert.equal(S.openSections({ advanced: false }, e).advanced, true, "stays open while it holds a reason");
  assert.deepEqual(S.openSections({}, S.sectionErrors({})), { advanced: false }, "closed by default");
  assert.deepEqual([...S.SECTION_ORDER], ["advanced"]);
});

test("sectionSummaries: one plain line, '-' for anything unknown", () => {
  const s = S.sectionSummaries(DEF, { startUsd: 5000, quote: "STRK", protectMins: 5, v2: true });
  assert.equal(s.advanced, "No first buy · bot limits 5 min");
  const t = S.sectionSummaries({ ...DEF, supply: "", wallets: 1, kind: "utility", protection: "off", firstBuy: "20" }, { quote: "STARKPAD", protectMins: 0, v2: true });
  assert.equal(t.advanced, "First buy 20 STARKPAD · - supply · 1 wallet · utility token · no bot limits");
  assert.equal(S.sectionSummaries({ ...DEF, supply: "21000000" }, { quote: "", protectMins: 5, v2: false }).advanced, "No first buy · 21M supply");
  assert.equal(S.sectionSummaries({ ...DEF, firstBuy: "5" }, { quote: "", protectMins: 5, v2: false }).advanced, "First buy 5 -");
  assert.equal(S.usdShort(1_200_000), "$1.2M");
  assert.equal(S.usdShort("x"), "-");
  assert.equal(S.supplyShort("21000000"), "21M");
  assert.equal(S.supplyShort("1500"), "1.5K");
  assert.equal(S.supplyShort("x"), "-");
  assert.equal(S.usdOrDash(""), "-");
  assert.equal(S.usdOrDash(12500), "$12,500");
  for (const v of [...Object.values(s), ...Object.values(t)]) assert.doesNotMatch(v, /[–—]|\p{Emoji_Presentation}/u);
});

test("form (owner 2026-12-13, even simpler): token, pair, tax, cap slider, Fees, Launch, ONE closed Advanced; same plan request; success only after the receipt", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  const form = lf.slice(lf.indexOf('<div className="sp-form'), lf.indexOf("/** The form fields a reward preset sets"));
  assert.doesNotMatch(lf, /CurveChart|milestones/);
  // main path: token (image, name, ticker), pair, tax, starting cap, Fees, Launch; then Advanced
  const at = ['title="Your token"', '<TokenBasics id="sp-direct"', '<PairSelect id="sp-pair"', 'aria-label="Tax"', "data-mcap-slider", "data-fees-step", 'label="Fee tier"', "data-fee-split", 'aria-label="Wallet your fees go to"', "onClick={launch}", '<Section k="advanced"'].map((x) => form.indexOf(x));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  assert.equal((form.match(/<Section k=/g) ?? []).length, 1, "one toggle");
  // Advanced holds the rest: first buy, supply, pool share, team wallets, token type, bot protection, the anti-snipe tax
  const adv = form.slice(form.indexOf('id="sp-launch-advanced"'));
  for (const x of ['aria-label="First buy"', '<Field label="Supply">', "In the pool:", "data-team-wallets", 'aria-label="Token type"', 'aria-label="Bot protection"', "<SnipeTaxControls"]) assert.ok(adv.includes(x), x);
  // no typed cap, no preset cards, no style picker (the style follows the choices), no fee-rate picker
  assert.doesNotMatch(form, /Custom starting price|aria-label="Launch preset"|<LaunchStylePicker|STARKPad&apos;s part of the trading fee/);
  // the cap is a slider on fixed stops; tax steps are a slider too
  assert.match(form, /<input type="range" min=\{0\} max=\{Math\.max\(0, stops\.length - 1\)\} step=\{1\} value=\{mcapIdx\} onChange=\{\(e\) => set\("startMcapUsd", String\(stops\[Number\(e\.target\.value\)\] \?\? stops\[0\]\)\)\}/);
  assert.match(lf, /const stops = mcapStops\(minMcap\);/);
  assert.match(form, /onClick=\{\(\) => chooseTax\(on\)\}/);
  // the summary card beside the form on desktop; one line above the button on phones (the review shows every figure)
  assert.match(form, /<aside className="hidden self-start lg:sticky lg:top-24 lg:block" aria-label="Launch summary" data-launch-preview>/);
  assert.ok(form.indexOf("data-phone-summary") < form.indexOf("onClick={launch}"));
  for (const r of ['["Opens at", mcapOk && capUsd > 0 ? fmtUsd(capUsd) : "-"]', '["To launch", fundsLine', '["You get", getLine]', '["Every trade", tradeLine]']) assert.ok(lf.includes(r), r);
  assert.match(lf, /const summaryCard = \(\s*<CostBox title="Summary" rows=\{\[/);
  assert.match(lf, /const open = openSections\(userOpen, secErr\);/);
  assert.match(form, /<Section k="advanced" open=\{open\.advanced\} onToggle=\{toggle\} summary=\{summary\.advanced\} changed=\{changed\.advanced\} attention=\{!!secErr\.advanced\}>/);
  for (const r of ["supplyError(f.supply)", "startCapError(f.startMcapUsd, minMcap)", "COPY.teamOver(", "COPY.wallet(badAlloc + 1)", "COPY.feeWallet", "split: splitErr", "firstBuy: buyErr"]) assert.ok(lf.slice(lf.indexOf("const secErr = sectionErrors({"), lf.indexOf("const open = openSections")).includes(r), r);
  assert.match(lf, /const formErr = basicsErr \|\| advErr \|\| buyErr \|\| splitErr;/);
  assert.match(lf, /postJson<Plan>\("\/api\/starknet\/launch", \{ creator: address, \.\.\.f, supply: Number\(f\.supply\), startMcapUsd: Number\(f\.startMcapUsd\), allocations, expectV2: v2,/);
  assert.match(lf, /if \(!p \|\| !p\.sim\.ok\) return;/);
  const land = lf.indexOf("const r = await waitStarknetTx(tx);"), ok = lf.indexOf("setDone({ token: p.token");
  assert.ok(land > 0 && land < ok, "success state only after the receipt");
  assert.equal((lf.match(/onClick=\{launch\}/g) ?? []).length, 1);
  assert.doesNotMatch(lf, /\p{Emoji_Presentation}|[–—]/u);
  assert.doesNotMatch(read("lib/starknet/launchSections.ts"), /\p{Emoji_Presentation}|[–—]/u);
});

test("pair dropdown: logos, symbol and a note on every option; no bare '-' (unmeasured depth is left out)", () => {
  assert.equal(S.pairNote("Starknet", "deep"), "Starknet · Deep pool");
  assert.equal(S.pairNote("USD Coin", null), "USD Coin");
  assert.equal(S.pairNote("", "thin"), "Thin pool");
  assert.equal(S.pairNote(" ", null), "");
  const ps = read("components/starknet/PairSelect.tsx");
  // closed: the selected pair's logo + symbol; open: a listbox, each option logo + symbol + note
  assert.match(ps, /role="combobox" aria-haspopup="listbox" aria-expanded=\{open\}/);
  assert.match(ps, /\{sel \? <PairAssetLogo chain="starknet" address=\{sel\.address\} symbol=\{sel\.symbol\}/);
  assert.match(ps, /role="option" aria-selected=\{i === cur\}/);
  assert.match(ps, /<PairAssetLogo chain="starknet" address=\{o\.address\} symbol=\{o\.symbol\} size=\{24\} \/>/);
  for (const k of ["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape"]) assert.ok(ps.includes(`"${k}"`), k);
  assert.match(ps, /min-h-\[40px\] w-full items-center gap-2 rounded-lg border/, "same height and shape as the 1% / 0.3% tier buttons");
  assert.doesNotMatch(ps, /<select|\p{Emoji_Presentation}|[–—]/u);
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /options=\{pairRows\(LAUNCH_PAIRS, STARKPAD_TOKEN\)\.map\(\(q\) => \(\{ \.\.\.q, depth: q\.disabled \|\| q\.symbol\.toUpperCase\(\) === "STARKPAD" \? null : tierOf\(q\.address\) \}\)\)\}/);
  assert.doesNotMatch(lf, /<option key=\{q\.address\}|TIER_LABEL\[t\] : "-"/, "the native select with its bare '-' is gone");
});

test("Discover first, always (owner 2026-12-07); Launch lazy-loaded; old #launch / ?tab=launch links still open it", () => {
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /const \[tab, setTab\] = useState<Tab>\("board"\);/, "Discover is the default for everyone");
  const tabs = pg.slice(pg.indexOf("const TABS:"), pg.indexOf("const PHONE_MORE"));
  assert.ok(tabs.indexOf('key: "board", label: "Discover"') < tabs.indexOf('key: "launch", label: "Launch"') && tabs.indexOf('key: "launch"') < tabs.indexOf('key: "trade"'), "Discover, Launch, Trade");
  assert.doesNotMatch(pg, /import \{ LaunchForm \} from/, "no static import: Discover's first load carries none of the form");
  assert.match(pg, /const LaunchForm = dynamic\(\(\) => import\("@\/components\/starknet\/LaunchForm"\)\.then\(\(m\) => m\.LaunchForm\), \{ ssr: false,/);
  assert.match(pg, /new URLSearchParams\(search\)\.get\("tab"\)/);
  assert.match(pg, /const asked = e \? tabOfHash\(raw\) : tabOfUrl\(raw, window\.location\.search\);/);
  assert.doesNotMatch(pg, /localStorage/, "no saved tab can override the default");
  assert.doesNotMatch(pg, /go\("launch", true\)/, "no intro banner button: the header's Launch link and the Launch tab open the form");
  const nav = read("components/Nav.tsx");
  assert.match(nav, /\(!hash && frag === \(stocksHere \? "stocks" : "board"\)\)/, "no hash lights Discover in the header (Stocks where Stocks is open, owner 2026-12-19)");
  const links = nav.slice(nav.indexOf('{ href: "/starknet#board"'));
  assert.ok(links.indexOf("#board") < links.indexOf("#launch") && links.indexOf("#launch") < links.indexOf("#trade"));
});

test("Stocks and Mirror: always listed, greyed, a Soon pill with a lock, not clickable; their links land on Discover", () => {
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /\{ key: "stocks", label: "Stocks", wide: true, soon: true \}/);
  assert.match(pg, /\{ key: "mirror", label: "Mirror", wide: true, soon: true \}/);
  assert.match(pg, /const ALL_TABS: Tab\[\] = \[\.\.\.TABS\.filter\(\(t\) => !t\.soon\)\.map\(\(t\) => t\.key\), "tools"\];/, "a soon tab can never be opened");
  assert.match(pg, /TABS\.filter\(\(t\) => t\.soon\)\.map\(\(t\) => \[t\.key, "board" as Tab\]\)/, "#stocks / #mirror fall back to Discover");
  // the row and the phone More: aria-disabled, "Coming soon" tooltip, no click handler, the pill
  // (the row maps `tabs`: TABS, with Stocks opened only on starkpad.fun once its gate is on; scripts/starknet-stocks-b-ui.test.mjs)
  const row = pg.slice(pg.indexOf("{tabs.map((t) => t.soon ? ("), pg.indexOf(") : (", pg.indexOf("{tabs.map((t) => t.soon ? (")));
  assert.match(row, /aria-disabled="true" title="Coming soon"/);
  assert.match(row, /<SoonPill \/>/);
  assert.doesNotMatch(row, /onClick/);
  const more = pg.slice(pg.indexOf("{phoneTabs.map((t) => t.soon"), pg.indexOf(": <button key={t.key} type=\"button\" role=\"menuitem\""));
  assert.match(more, /aria-disabled="true" title="Coming soon"/);
  assert.doesNotMatch(more, /onClick/);
  assert.match(pg, /const SoonPill = \(\) => <span[^\n]*<Lock size=\{9\} \/>[^\n]*Soon<\/span>;/);
  assert.doesNotMatch(pg, /\p{Emoji_Presentation}/u);
  // UniPad's shared nav is untouched (its /stocks links stay live)
  assert.match(read("components/Nav.tsx"), /\{ href: "\/stocks", label: "Stocks" \}/);
});
