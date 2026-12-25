// INK Launcher's site rules, offline: its name, hosts and paths, the shared site-name switch, tabs, the board, portfolio and
// referral helpers, and brand rules over every INK Launcher file. The pages themselves run in a real browser on an Ink fork
// in ci/inkpad-e2e.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const WEB = fileURLToPath(new URL("../", import.meta.url));
const src = (p) => readFileSync(join(WEB, p), "utf8");
const walk = (d) => readdirSync(join(WEB, d)).flatMap((f) => (statSync(join(WEB, d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const FILES = [...walk("app/(inkpad)"), ...walk("components/inkpad"), ...walk("lib/inkpad")].filter((f) => !/\.woff2$/.test(f));

const I = await import("../lib/inkpad/site.ts");
const S = await import("../lib/site.ts");
const B = await import("../lib/inkpad/board.ts");
const P = await import("../lib/inkpad/portfolio.ts");
const R = await import("../lib/inkpad/referral.ts");

test("the name and the chain: INK Launcher on Ink mainnet", () => {
  assert.equal(I.INKPAD.name, "INK Launcher");
  assert.equal(I.INKPAD.chainKey, "ink-mainnet");
  assert.equal(I.INKPAD.chainId, 57073);
  assert.equal(I.INKPAD.home, "/ink");
  assert.equal(I.INKPAD.explorer, "https://explorer.inkonchain.com");
});

test("hosts: one setting; only plain hostnames count", () => {
  assert.deepEqual(I.inkpadHosts(""), ["inkpad.localhost"]);
  assert.deepEqual(I.inkpadHosts(" InkPad.example , www.inkpad.example,*.evil.com,https://x.com,a.com:80,"), ["inkpad.localhost", "inkpad.example", "www.inkpad.example"]);
  assert.ok(I.isInkpadHost("inkpad.example:443", I.inkpadHosts("inkpad.example")));
  assert.ok(!I.isInkpadHost("unipad.club", I.inkpadHosts("inkpad.example")));
});

test("paths: /ink and below, with or without the basePath; not /inky", () => {
  for (const p of ["/ink", "/ink/", "/launchpad/ink", "/launchpad/ink/token/0xabc?x=1", "/ink/docs#a"]) assert.ok(I.isInkpadPath(p), p);
  for (const p of ["/", "/inky", "/launchpad/inkwell", "/zk", "/launchpad/starknet"]) assert.ok(!I.isInkpadPath(p), p);
});

test("the shared site name: INK Launcher on /ink pages and its own hosts, the others unchanged", () => {
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/ink"), "INK Launcher");
  assert.equal(S.siteNameFor("inkpad.localhost", "/"), "INK Launcher");
  assert.equal(S.siteNameFor("starkpad.fun", "/"), "STARKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/zk"), "ZKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad"), "UniPad");
  // lib/site.ts takes no imports, and its copy of INK Launcher's host and path tests agrees with lib/inkpad/site.ts
  assert.doesNotMatch(src("lib/site.ts"), /^import /m);
  for (const p of ["/ink", "/launchpad/ink/x", "/inky", "/"]) assert.equal(S.isInkpadPathHere(p), I.isInkpadPath(p), p);
  for (const h of ["inkpad.localhost", "x.com"]) assert.equal(S.isInkpadHostHere(h), I.isInkpadHost(h), h);
});

test("tabs and token links", () => {
  assert.deepEqual(I.inkLinks("0x" + "1".repeat(40), "1").map((l) => l.label), ["Discover", "Terminal", "Launch", "Portfolio", "Bridge", "Tools", "Referrals", "Docs"]);
  // a switched-off feature has no tab at all
  assert.deepEqual(I.inkLinks("", "1").map((l) => l.label), ["Discover", "Terminal", "Launch", "Portfolio", "Bridge", "Tools", "Referrals", "Docs"]);
  assert.deepEqual(I.inkLinks("", "").map((l) => l.label), ["Discover", "Terminal", "Launch", "Portfolio", "Bridge", "Tools", "Docs"]);
  assert.deepEqual(I.inkLinks("", "0").map((l) => l.label), ["Discover", "Terminal", "Launch", "Portfolio", "Bridge", "Tools", "Docs"]);
  assert.equal(I.inkReferralsOn(undefined), false);
  assert.deepEqual(I.inkLinks(undefined).map((l) => l.label), I.INKPAD_LINKS.map((l) => l.label));
  assert.equal(I.inkActiveTab("/ink/token/0xabc"), "/ink");
  assert.equal(I.inkActiveTab("/ink/portfolio/"), "/ink/portfolio");
  assert.equal(I.inkActiveTab("/ink/launch?x"), "/ink/launch");
  assert.equal(I.inkActiveTab("/ink/airdrop"), "/ink/tools");
  assert.equal(I.inkActiveTab("/ink/bundle?token=0x1"), "/ink/tools");
  assert.equal(I.inkActiveTab("/ink/tools"), "/ink/tools");
  assert.equal(I.inkActiveTab("/ink/wallets"), "/ink/launch");
  assert.equal(I.inkTokenHref("0x" + "a".repeat(40)), `/ink/token/0x${"a".repeat(40)}`);
  assert.equal(I.inkTokenHref("0x12"), null);
  assert.match(I.INKPAD_PREPAINT, /data-inkpad/);
  for (const l of I.INKPAD_LINKS) {
    const dir = l.href === "/ink" ? "app/(inkpad)/ink" : `app/(inkpad)${l.href}`;
    assert.ok(statSync(join(WEB, dir, "page.tsx")).isFile(), `${l.href} has a page`);
  }
});

test("board: search, order, progress", () => {
  const rows = [
    { address: "0x" + "1".repeat(40), name: "Alpha", symbol: "ALP", createdAt: 10, mode: "CURVE", graduated: false, progressBps: 5000, mcapUsd: 100, mcapBase: 1, stats: { volume24hUsd: 5, holders: 3, createdAt: 10 } },
    { address: "0x" + "2".repeat(40), name: "Beta", symbol: "BET", createdAt: 20, mode: "CURVE", graduated: true, progressBps: 10000, mcapUsd: 10, mcapBase: 1, stats: { volume24hUsd: 50, holders: 9, createdAt: 20 } },
  ];
  assert.deepEqual(B.inkFilter(rows, "bet").map((r) => r.symbol), ["BET"]);
  assert.deepEqual(B.inkFilter(rows, "0x1111").map((r) => r.symbol), ["ALP"]);
  assert.equal(B.inkSort(rows, "new")[0].symbol, "BET");
  assert.ok(B.INK_SORTS.some((s) => s.label === "Trending"));
  assert.equal(B.inkSort(rows, "top")[0].symbol, "ALP");
  assert.equal(B.inkSort(rows, "volume")[0].symbol, "BET");
  assert.equal(B.inkProgressPct(rows[0]), 50);
  assert.equal(B.inkProgressPct(rows[1]), null);
});

test("board: change and trade windows come from recorded prices and landed trades only", () => {
  assert.equal(B.inkChangePct([]), null);
  assert.equal(B.inkChangePct([5]), null);
  assert.equal(B.inkChangePct([0, NaN]), null);
  assert.equal(B.inkChangePct([2, 3]), 50);
  assert.equal(B.inkChangePct([4, 9, 2]), -50);
  assert.ok(!B.INK_SORTS.some((s) => /graduat/i.test(s.label)), "no graduation order on a pool-only pad");
  const now = 100_000;
  const t = (ago, side, base, tok) => ({ time: now - ago, side, baseAmount: base, tokenAmount: tok });
  const trades = [t(90_000, "buy", 1, 100), t(7_000, "buy", 2, 100), t(1_800, "sell", 3, 100), t(60, "buy", 6, 100)];
  const w = Object.fromEntries(B.inkWindows(trades, now).map((x) => [x.k, x]));
  assert.deepEqual([w["5M"].buys, w["5M"].sells], [1, 0]);
  assert.equal(Math.round(w["5M"].changePct), 100, "5M: against the last price before the window (0.03 to 0.06)");
  assert.deepEqual([w["1H"].buys, w["1H"].sells], [1, 1]);
  assert.equal(Math.round(w["1H"].changePct), 200, "1H: 0.02 to 0.06");
  assert.deepEqual([w["24H"].buys, w["24H"].sells], [2, 1]);
  assert.equal(Math.round(w["24H"].changePct), 500, "24H: 0.01 to 0.06");
  const quiet = B.inkWindows([t(90_000, "buy", 1, 100)], now);
  assert.ok(quiet.every((x) => x.buys === 0 && x.sells === 0 && x.changePct === 0), "no trade in a window: the price has not moved (the page said nothing here while the board said 0%)");
  assert.ok(B.inkWindows([], now).every((x) => x.changePct === 0));
  // a phone whose clock runs ten minutes behind still counts the trade that has just landed
  const slow = now - 600, fresh = [t(5, "buy", 1, 100)];
  assert.equal(B.inkWindows(fresh, slow)[0].buys, 0, "the fault: a trade in the clock's future is not counted");
  assert.equal(B.inkWindows(fresh, B.inkNow(slow, fresh))[0].buys, 1);
  assert.deepEqual([B.inkNow(0, fresh), B.inkNow(now, []), B.inkNow(now, fresh)], [0, now, now], "unknown stays unknown, and a right clock stays as it is");
  // a trade's own price is the pool's right after it, not the average it was filled at: the board counts it so too
  const big = [{ ...t(300, "buy", 1, 100), priceBase: 0.012 }, { ...t(60, "sell", 4, 200), priceBase: 0.015 }];
  assert.equal(Math.round(B.inkWindows(big, now).find((x) => x.k === "24H").changePct), 25, "0.012 to 0.015, where the fills read 0.01 to 0.02");
});

test("portfolio: what did not read is '-', never 0; tokens largest value first", () => {
  const v = P.inkPortfolioRows({
    address: "0x", ethBalance: 1.5, wethBalance: 0.5, more: 2,
    holdings: [
      { address: "0x" + "1".repeat(40), symbol: "A", name: "A", balance: 10, priceUsd: 1 },
      { address: "0x" + "2".repeat(40), symbol: "B", name: "B", balance: 1, priceUsd: 100 },
      { address: "0x" + "3".repeat(40), symbol: "C", name: "C", balance: 5 },
      { address: "0x" + "4".repeat(40), symbol: "Z", name: "Z", balance: 0 },
    ],
  });
  assert.equal(v.eth, "2 ETH", "all of it is ETH to its owner"); assert.equal(v.waits, 0.5, "and the part that is still to be collected is known");
  assert.deepEqual(v.rows.map((r) => r.symbol), ["B", "A", "C"]);
  assert.equal(v.rows[2].valueUsd, null);
  assert.equal(v.more, 2);
  const u = P.inkPortfolioRows({ address: "0x", ethBalance: null, wethBalance: null, holdings: [], unread: ["native", "holdings"] });
  assert.equal(u.eth, "-");
  assert.equal(u.unreadHoldings, true);
});

test("referrals: the link lands on INK Launcher; owed amounts listed largest first", () => {
  const w = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  assert.equal(R.inkReferralLink("https://inkpad.example", "/launchpad/ink", w), `https://inkpad.example/launchpad/ink?ref=${w.toLowerCase()}`);
  assert.equal(R.inkReferralLink("https://inkpad.example", "/ink", "0x12"), "");
  assert.equal(R.inkReferralLink("javascript:alert(1)", "/ink", w), "");
  assert.deepEqual(R.inkOwedLines({ USDC: 1, ETH: 2, X: 0, Y: -1 }), ["2 ETH", "1 USDC"]);
  assert.deepEqual(R.inkOwedLines(null), []);
});

test("a launch shows only after its receipt; trades come from the landed history", () => {
  const form = src("components/inkpad/InkLaunchForm.tsx");
  assert.match(form, /waitForTransactionReceipt|waitForReceipt|receipt/);
  assert.match(form, /data-ink-launched/);
  const page = src("components/inkpad/InkTokenPage.tsx");
  assert.match(page, /\/trades/);
});

test("brand rules on every INK Launcher file: no other site's name in what a visitor reads, no emoji, no long dash", () => {
  const OTHER = new RegExp("\\b(UniPad|STARKPad|ZKPad|ElysPad|" + "ARC" + "Pad|ZKsync)\\b");
  for (const f of FILES) {
    const s = src(f);
    // visible text: JSX text and string literals, not comments
    const code = s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    assert.doesNotMatch(code, OTHER, `${f} names another site`);
    assert.doesNotMatch(s, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `${f} has an emoji`);
    assert.doesNotMatch(code, /—/, `${f} has a long dash in its text`);
  }
});

test("the letters: one small file with the page, the rare ones apart, no other face fetched", () => {
  const dir = "app/(inkpad)/ink/fonts", lay = src("app/(inkpad)/ink/layout.tsx"), css = src("app/(inkpad)/ink/ink-motion.css");
  const faces = [...lay.matchAll(/localFont\(\{ src: "\.\/fonts\/([\w-]+\.woff2)", variable: "(--[\w-]+)"([\s\S]*?)"unicode-range", value: "([^"]+)"/g)].map((m) => ({ file: m[1], name: m[2], ahead: !m[3].includes("preload: false"), range: m[4].split(", ").map((r) => r.slice(2).split("-").map((x) => parseInt(x, 16))) }));
  assert.equal(faces.length, 4);
  assert.deepEqual(faces.map((f) => f.ahead), [true, false, false, false], "only the first comes with the page");
  const seen = new Set();
  for (const f of faces) {
    const b = readFileSync(join(WEB, dir, f.file));
    assert.equal(b.subarray(0, 4).toString("latin1"), "wOF2", f.file);
    for (const [from, to = from] of f.range) for (let c = from; c <= to; c++) { assert.ok(!seen.has(c), `${c.toString(16)} stands in two files: both would be fetched`); seen.add(c); }
    assert.ok(css.includes(`var(${f.name})`), `${f.name} is in the face's list`);
  }
  for (let c = 32; c < 127; c++) assert.ok(faces[0].range.some(([from, to = from]) => c >= from && c <= to), `the first file has ${String.fromCharCode(c)}`);
  assert.ok(statSync(join(WEB, dir, faces[0].file)).size < 66_000, "the first file stays small");
  assert.match(src(`${dir}/LICENSE.txt`), /Mona Sans Project Authors[\s\S]*SIL Open Font License, Version 1\.1/);
  assert.match(css, /html\[data-inkpad\] body \{ --font-sans: ui-sans-serif/, "what stands outside the shell does not call the shared app's faces");
  assert.doesNotMatch(lay, /next\/font\/google/);
});

test("the first questions leave before the scripts are here, and the page's own reads pick them up", async () => {
  const { inkEarlyScript } = await import("../lib/inkpad/early.ts");
  const T = `0x${"aB".repeat(20)}`, asked = [], run = (urls, search, fetch) => { const w = {}; new Function("window", "location", "fetch", inkEarlyScript(urls))(w, { search }, fetch); return w; };
  const say = async (u, o) => { asked.push([u, o.cache]); return { ok: true, status: 200, text: async () => "{}" }; };
  const w = run(["/launchpad/api/tokens?x=1", "/launchpad/api/token/{t}?x=1"], `?t=${T}`, say), t = T.toLowerCase();
  assert.deepEqual(asked, [["/launchpad/api/tokens?x=1", "no-store"], [`/launchpad/api/token/${t}?x=1`, "no-store"]]);
  assert.deepEqual(await w.__pre["/launchpad/api/tokens?x=1"].p, { ok: true, status: 200, text: "{}" });
  // no token in the link: nothing is asked for one; an address that is none is not put into a question
  for (const s of ["", "?t=0x12", `?t=${T}0`, "?t=\"><script>"]) { asked.length = 0; run(["/a/{t}"], s, say); assert.deepEqual(asked, [], s); }
  // a question that fails before anybody waits for it is no error of the page, and the read that takes it still learns of it
  let loose = 0; const on = () => loose++; process.on("unhandledRejection", on);
  const bad = run(["/a"], "", async () => { throw new Error("away"); });
  await new Promise((r) => setTimeout(r, 20)); process.off("unhandledRejection", on);
  assert.equal(loose, 0); await assert.rejects(bad.__pre["/a"].p, /away/);
  assert.doesNotMatch(inkEarlyScript(["/</script><b>"]), /<\/script>/);
  // each page names the very addresses its parts read
  const page = (f) => src(`app/(inkpad)/ink/${f}`), asks = (f, ...x) => { for (const y of x) assert.ok(src(f).includes(y), `${f} reads ${y}`); };
  assert.match(page("layout.tsx"), /<InkEarly urls=\{\[inkApi\.tokens\(\), withBase\("\/api\/ink-board"\)\]\} \/>/); asks("components/inkpad/InkToken.tsx", "inkApi.tokens()", 'withBase("/api/ink-board")');
  assert.match(page("terminal/page.tsx"), /withBase\("\/api\/ink-market"\), inkApi\.token\("\{t\}"\), withBase\("\/api\/ink-market\/\{t\}"\)/); asks("components/inkpad/useInkMarket.ts", 'withBase("/api/ink-market")', "withBase(`/api/ink-market/${address.toLowerCase()}`)");
  assert.match(page("token/[address]/page.tsx"), /inkApi\.token\(address\), \.\.\.\(known \? \[inkApi\.trades\(address\), inkApi\.market\(address\)\] : \[withBase\(`\/api\/ink-market\/\$\{address\.toLowerCase\(\)\}`\)\]\)/); asks("components/inkpad/InkTokenPage.tsx", "inkApi.token(address)", "inkApi.trades(address)", "inkApi.market(address)");
  assert.match(src("lib/client/poll.ts"), /const early = force \? null : takePre\(rec\.url\)/);
});

test("external links open safely", () => {
  for (const f of FILES.filter((f) => f.endsWith(".tsx"))) {
    const s = src(f);
    for (const m of s.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) assert.match(m[0], /rel="[^"]*\bnoreferrer\b[^"]*"|rel="[^"]*\bnoopener\b[^"]*"/, `${f}: ${m[0].slice(0, 80)}`);
  }
});

test("every wallet prompt on INK Launcher names INK Launcher (patches/web-shared.patch)", () => {
  // referral bind: the browser signs "INK Launcher referral" on INK Launcher pages; the server accepts that label and the old one
  const client = src("lib/client/referral.ts");
  assert.match(client, /siteNameFor\(window\.location\.host, window\.location\.pathname\) === "INK Launcher" \? "INK Launcher"/);
  const server = src("lib/server/referrals.ts");
  assert.match(server, /REFERRAL_LABELS = \["0xvault\.fun", "INK Launcher"\]/);
  const route = src("app/api/referral/route.ts");
  assert.doesNotMatch(route, /referralBindMessage\(/, "every bind check goes through verifyBind (both labels)");
  assert.equal((route.match(/await verifyBind\(/g) ?? []).length, 4);
  // the phone-wallet connect sheet (WalletConnect metadata)
  assert.match(src("lib/wagmi.ts"), /name: "INK Launcher", description: "Launch and trade on Ink"/);
});

test("the Bundler's signature: INK Launcher's own text, never to change, its wallets listed apart from the earlier ones", async () => {
  const { INK_BUNDLE_TEXT, inkSetKey } = await import("../lib/inkpad/bundleText.ts");
  const { createHash } = await import("node:crypto");
  // (the signature of this text IS every visitor's wallets: one changed letter would open an empty set for all of them)
  assert.equal(createHash("sha256").update(INK_BUNDLE_TEXT).digest("hex"), "048942f4b211d91d6e8982117f9eaf8723dedf61b4999c5c1912e3896e368756");
  assert.match(INK_BUNDLE_TEXT, /^INK Launcher bundle wallets\n/);
  const { BUNDLE_DERIVE_MESSAGE } = await import("../lib/bundleDerive.ts");
  assert.notEqual(INK_BUNDLE_TEXT, BUNDLE_DERIVE_MESSAGE);
  const { setKey } = await import("../lib/bundleWalletSet.ts");
  const key = setKey("ink-mainnet", "0x" + "11".repeat(20), "0x" + "22".repeat(20));
  assert.notEqual(inkSetKey(key), key);
  // the desk: INK's text for its own set, the shared text only behind "Earlier wallets" (or ?old=1)
  const desk = src("components/bundle/MultiChainBundle.tsx");
  // (asked for through lib/inkpad/bundleSeed.ts, which sees to it that the wallet signs the same every time)
  assert.match(desk, /: only \? await inkSeed\(\)/);
  assert.match(desk, /text: old \? BUNDLE_DERIVE_MESSAGE : INK_BUNDLE_TEXT/);
  assert.match(desk, /const own = only && !old;/);
  assert.match(desk, /\(hasOld \|\| old\) && <button[^>]*data-bundle-old/);
  // a cached signature is never handed out for another text
  const seed = src("lib/client/bundleDerive.ts");
  assert.equal((seed.match(/cache\.message === message/g) ?? []).length, 2);
});

test("INK's own wallet window, and no row that speaks for another product (patches/web-zzzz-ink-wallet.patch)", () => {
  assert.match(src("components/wallet/WalletHost.tsx"), /siteNameHere\(\) === "INK Launcher"\s*\n?\s*\? import\("@\/components\/inkpad\/InkWalletSheet"\)/);
  assert.match(src("components/bridge/FeeWalletFree.tsx"), /site === "INK Launcher"/);
  assert.match(src("components/UnifiedBridge.tsx"), /INKPAD_SITE \? PICKER_CHAINS\.filter\(\(c\) => c\.chainId !== ELYSIUM_ID\) : PICKER_CHAINS/);
  assert.match(src("components/BulkBridge.tsx"), /filter\(\(\[m\]\) => !\(INKPAD_SITE && m === "arc"\)\)/);
});

test("the pool venue and its fee are worded from chain readings only", async () => {
  const V = await import("../lib/inkpad/venue.ts");
  assert.equal(V.inkPoolVenue(true, "Uniswap"), "Uniswap v4");
  assert.equal(V.inkPoolVenue(false, "Uniswap"), "Uniswap v2");
  assert.equal(V.inkPoolVenue(false, "Uniswap v2"), "Uniswap v2");
  assert.equal(V.inkPoolVenue(null, "Uniswap"), "the pool");
  assert.equal(V.inkPoolFeeText(0), "0%");
  assert.equal(V.inkPoolFeeText(3000), "0.3%");
  assert.equal(V.inkPoolFeeText(null), "-");
  assert.equal(V.inkPoolFeeText(-1), "-");
  // the facts hook reads the venue's own lock and fee and never assumes them
  const hook = readFileSync(new URL("../components/inkpad/useInkPad.ts", import.meta.url), "utf8");
  assert.match(hook, /function LOCK_DURATION\(\) view returns \(uint64\)/);
  assert.match(hook, /function LP_FEE\(\) view returns \(uint24\)/);
  assert.match(hook, /v4Venue: null, poolFeePpm: null/);
});

test("liquidity and creator-tax lines say what the contracts do (review P1 to P4)", async () => {
  const V = await import("../lib/inkpad/venue.ts");
  // owner 2026-12-18: the pages say nothing about a liquidity lock or what happens after it; the lines are gone
  for (const gone of ["inkLockLine", "inkLpAfterLine", "INK_LP_AFTER_PLATFORM"]) assert.equal(V[gone], undefined);
  // the platform's share of creator tax is stated, with the figure only when it was read
  assert.equal(V.inkCreatorTaxNote(0), "Paid to you. The platform can take a share of it (none of it now), or pay it to another wallet.");
  assert.equal(V.inkCreatorTaxNote(2500), "Paid to you. The platform can take a share of it (25% of it now), or pay it to another wallet.");
  assert.equal(V.inkCreatorTaxNote(null), "Paid to you. The platform can take a share of it, or pay it to another wallet.");
  const page = src("components/inkpad/InkTokenPage.tsx");
  assert.doesNotMatch(page, /Liquidity">|unlockTimeOf|Locked for|platform can withdraw/);
  const form = src("components/inkpad/InkLaunchForm.tsx");
  assert.match(form, /inkCreatorTaxNote\(facts\.creatorTaxPlatformBps\)/);
  assert.doesNotMatch(form, /paid to you\./);
  // the lock shown is the venue's, not the v3 locker's MIN_LOCK
  const hook = src("components/inkpad/useInkPad.ts");
  assert.match(hook, /minLockSec: venue\.v4 === true \? 90 \* 86_400/);
  assert.match(hook, /function platformShareBps\(\) view returns \(uint16\)/);
  for (const f of ["components/inkpad/InkLaunchForm.tsx", "components/inkpad/InkPadFacts.tsx", "components/inkpad/InkDiscover.tsx", "components/inkpad/InkTokenPage.tsx", "app/(inkpad)/ink/docs/page.tsx", "app/(inkpad)/ink/launch/page.tsx", "lib/inkpad/site.ts", "lib/inkpad/venue.ts"]) {
    assert.doesNotMatch(src(f), /released to the creator|held by the platform|platform can withdraw|locked for \d+ days|Locked until|Liquidity lock|liquidity is locked|liquidity locked/i, f);
  }
});

test("INK Launcher's own domain is the one in ci/inkpad.env, and the site answers to it", () => {
  // the overlay keeps ci/ beside web/; the CI checkout keeps it at the repository root
  const at = ["../../ci/inkpad.env", "../../../ci/inkpad.env"].map((p) => new URL(p, import.meta.url)).find((u) => { try { return statSync(u).isFile(); } catch { return false; } });
  assert.ok(at, "ci/inkpad.env not found");
  const env = readFileSync(at, "utf8");
  const hosts = /^INKPAD_HOSTS=(.+)$/m.exec(env)?.[1] ?? "";
  assert.equal(hosts, "inklauncher.fun,www.inklauncher.fun");
  const list = I.inkpadHosts(hosts);
  for (const h of ["inklauncher.fun", "www.inklauncher.fun", "inklauncher.fun:443"]) assert.ok(I.isInkpadHost(h, list), h);
  for (const h of ["inklauncher.fun.evil.com", "xinklauncher.fun", "starkpad.fun"]) assert.ok(!I.isInkpadHost(h, list), h);
});

test("orders: an Ink order opens on INK Launcher's token page, other chains keep theirs", () => {
  const t = "0x" + "ab".repeat(20);
  assert.equal(I.inkOrderPath("ink-mainnet", t), `/ink/token/${t}`);
  assert.equal(I.inkOrderPath("arc-mainnet", t), null);
  assert.equal(I.inkOrderPath("ink-mainnet", "nope"), null);
  assert.equal(I.inkOrderPath(null, t), null);
  // the token page offers the order tabs and lists the wallet's orders; the layout carries the alert, where orders are on
  const page = readFileSync(new URL("../components/inkpad/InkTokenPage.tsx", import.meta.url), "utf8");
  assert.ok(!/orders=\{false\}/.test(page), "the trade box keeps its order tabs");
  assert.match(page, /TokenOrdersPanel maker=\{me\}/);
  const layout = readFileSync(new URL("../app/(inkpad)/ink/layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /\{LIVE_ORDERS_ENABLED \? <OrderAlerts \/> : null\}/);
});

test("ETH to collect: all of it, and no row for dust", async () => {
  const { inkUnwrapAmount, INK_UNWRAP_DUST } = await import("../lib/inkpad/unwrap.ts");
  assert.equal(inkUnwrapAmount(11_610_348_000_000_000n), 11_610_348_000_000_000n);
  assert.equal(inkUnwrapAmount(INK_UNWRAP_DUST), INK_UNWRAP_DUST);
  assert.equal(inkUnwrapAmount(INK_UNWRAP_DUST - 1n), 0n);
  assert.equal(inkUnwrapAmount(0n), 0n);
});

test("board figures: what read is shown, what did not read is null, never zero", async () => {
  const { inkBoardStat } = await import("../lib/inkpad/boardStats.ts");
  const m = { volume24hUsd: 68.2, holders: 2, priceChange24hPct: -0.98, tradesUnread: false, holdersUnread: false };
  assert.deepEqual(inkBoardStat(m, 1797637331), { volume24hUsd: 68.2, changePct: -0.98, holders: 2, createdAt: 1797637331 });
  assert.deepEqual(inkBoardStat({ ...m, tradesUnread: true }, null), { volume24hUsd: null, changePct: null, holders: 2, createdAt: null });
  assert.equal(inkBoardStat({ ...m, holdersUnread: true }, 0).holders, null);
  assert.equal(inkBoardStat({ ...m, holders: 0 }, 0).holders, 0, "a token nobody has bought yet has no holders: counted, not unread");
  assert.deepEqual(inkBoardStat(null, null), { volume24hUsd: null, changePct: null, holders: null, createdAt: null });
  assert.equal(inkBoardStat({ ...m, volume24hUsd: 0 }, null).volume24hUsd, 0, "a read volume of zero is zero");
});

test("the token page's 24 h volume counts the trades it lists", async () => {
  const B = await import("../lib/inkpad/board.ts");
  const now = 1_800_000_000;
  const trades = [{ time: now - 90_000, baseAmount: 5 }, { time: now - 3600, baseAmount: 0.25 }, { time: now - 10, baseAmount: 0.5 }, { time: now - 5, baseAmount: 0 }];
  assert.equal(B.inkTapeVolume24h(trades, now), 0.75);
  assert.equal(B.inkTapeVolume24h(trades, 0), 0);
  assert.equal(B.inkTapeVolume24h([], now), 0);
});

test("the board's 24 h figures from the trades themselves: a day with no trade is a read zero", async () => {
  const { inkSpan, INK_DAY_S } = await import("../lib/inkpad/board.ts");
  const now = 1_800_000_000, day = 86_400, of = (l) => { const { volumeBase, changePct } = inkSpan(l, now - INK_DAY_S, now); return { volumeBase, changePct }; };
  assert.deepEqual(of([]), { volumeBase: 0, changePct: 0 });
  assert.deepEqual(of([{ time: now - 2 * day, priceBase: 1, baseAmount: 9 }]), { volumeBase: 0, changePct: 0 });
  const r = of([{ time: now - 2 * day, priceBase: 2, baseAmount: 9 }, { time: now - 60, priceBase: 4, baseAmount: 0.25 }, { time: now - 10, priceBase: 3, baseAmount: 0.5 }]);
  assert.equal(r.volumeBase, 0.75);
  assert.equal(r.changePct, 50, "from the last price before the window to the newest");
  assert.equal(of([{ time: now - 60, priceBase: 4, baseAmount: 1 }, { time: now - 10, priceBase: 3, baseAmount: 1 }]).changePct, -25, "with none before it, from the first in it");
});

test("the token header's price is the newest one known: the token's own read, or the newest landed trade when that read is behind it", async () => {
  const { inkSpot, INK_READ_AGE_S } = await import("../lib/inkpad/board.ts");
  const now = 1_000_000;
  const at = (ago, priceBase) => ({ time: now - ago, priceBase });
  assert.equal(inkSpot(null, [], now), 0, "nothing known");
  assert.equal(inkSpot(5, [], now), 5, "no trade yet: the token's own read");
  assert.equal(inkSpot(null, [at(9_000, 4)], now), 4, "the token could not be read: the newest trade");
  assert.equal(inkSpot(0, [at(9_000, 4), at(8_000, 0)], now), 4, "a trade without a price is passed over");
  assert.equal(inkSpot(5, [at(9_000, 5), at(8_000, 6)], now), 6, "the read is the price an earlier trade left: it is behind, however old both are");
  assert.equal(inkSpot(6, [at(9_000, 5), at(8_000, 6)], now), 6);
  assert.equal(inkSpot(7, [at(9_000, 5), at(INK_READ_AGE_S + 1, 6)], now), 7, "the read is later than the list: it saw a trade the list does not have");
  assert.equal(inkSpot(4, [at(20, 5)], now), 5, "the only trade is seconds old: the read is still the opening price");
  assert.equal(inkSpot(4, [at(20, 5)], 0), 4, "before the clock is known only a match counts");
});

test("after a trade every list says what the token's page says: its figures are lent for a minute, and only read ones", async () => {
  const L = await import("../lib/inkpad/lent.ts");
  const A = "0x00000000000000000000000000000000000000Aa", B1 = "0x00000000000000000000000000000000000000bb", T0 = 1e12;
  const rows = [
    { address: A, symbol: "A", priceBase: 2, priceUsd: 6000, mcapBase: 200, mcapUsd: 600_000, stats: { volume24hUsd: 5, holders: 9, createdAt: 7, changePct: 1 } },
    { address: B1, symbol: "B", priceBase: 0, priceUsd: 0, mcapBase: 0, mcapUsd: 0, stats: null },
  ];
  assert.equal(L.withInkLent(rows, T0), rows, "nothing lent: the very same list");
  let told = 0; const stop = L.onInkLent(() => { told++; });
  const e0 = L.inkLentEdition();
  L.inkLend(A.toLowerCase(), { price: 3, cap: 300, quoteUsd: 3100, changePct: 50, volume24hUsd: 0 }, T0);
  assert.equal(told, 1); assert.notEqual(L.inkLentEdition(), e0);
  const [a, b] = L.withInkLent(rows, T0 + 1000);
  assert.deepEqual([a.priceBase, a.priceUsd, a.mcapBase, a.mcapUsd], [3, 9300, 300, 930_000]);
  assert.deepEqual(a.stats, { volume24hUsd: 0, holders: 9, createdAt: 7, changePct: 50 }, "a read zero is a figure; what the page does not lend stays");
  assert.equal(b, rows[1]); assert.equal(rows[0].priceBase, 2, "the feed's own list is left as it is");
  // the same figures again: later, but nothing to draw
  L.inkLend(A, { price: 3, cap: 300, quoteUsd: 3100, changePct: 50, volume24hUsd: 0 }, T0 + 30_000); assert.equal(told, 1);
  assert.notEqual(L.withInkLent(rows, T0 + 80_000), rows); assert.equal(L.withInkLent(rows, T0 + 30_000 + L.INK_LENT_MS + 1), rows, "a minute later the list's own read is back");
  // unread figures: never lent, and never in place of the list's
  L.inkLend(A, { price: 4, cap: 400, quoteUsd: 0, changePct: null, volume24hUsd: null }, T0 + 200_000);
  const [c] = L.withInkLent(rows, T0 + 200_001);
  assert.deepEqual([c.priceUsd, c.mcapUsd, c.stats.volume24hUsd, c.stats.changePct], [12_000, 1_200_000, 5, 1]);
  for (const bad of [0, NaN, -1, Infinity]) L.inkLend(B1, { price: bad, cap: 5, quoteUsd: 1 }, T0 + 200_000);
  L.inkLend(B1, { price: 5, cap: 5, quoteUsd: 1 }, T0 + 200_000);
  assert.equal(L.withInkLent(rows, T0 + 200_001)[1], rows[1], "a list without a price is not given one");
  stop(); L.inkLend(A, { price: 9, cap: 900, quoteUsd: 1 }, T0 + 200_002); assert.equal(told, 3);
});

test("portfolio values: the token feed's prices, and no total while a value is unknown", async () => {
  const P = await import("../lib/inkpad/portfolio.ts");
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), Q = "the quote's USD price";
  const row = (address, priceUsd, priceBase, more = {}) => ({ address, priceUsd, priceBase, quoteSymbol: "WETH", ...more });
  const p = P.inkPrices([row(A.toUpperCase().replace("0X", "0x"), 0.002, 0.000001), row(B, 9, 1, { unread: [Q] })], Q);
  assert.deepEqual(Object.keys(p.usd), [A], "a price whose USD reference did not read is left out");
  assert.equal(Math.round(p.ethUsd), 2000);
  const w = { address: "0x", ethBalance: 1, wethBalance: 0, holdings: [{ address: A, symbol: "A", name: "A", balance: 1000 }] };
  const v = P.inkPortfolioRows(w, p);
  assert.equal(v.rows[0].valueUsd, 2); assert.equal(v.tokensUsd, 2); assert.equal(Math.round(v.ethUsd), 2000);
  const u = P.inkPortfolioRows({ ...w, holdings: [...w.holdings, { address: B, symbol: "B", name: "B", balance: 1 }] }, p);
  assert.equal(u.rows.find((r) => r.address === B).valueUsd, null); assert.equal(u.tokensUsd, null);
  assert.equal(P.inkPortfolioRows({ ...w, unread: ["holdings"] }, p).tokensUsd, null);
  assert.equal(P.inkPortfolioRows({ ...w, holdings: [] }, p).tokensUsd, 0, "no tokens is a read zero");
});

test("a page never promises more wallets than the code takes, nor fewer", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const num = (f, name) => Number((new RegExp(`${name}\\s*=\\s*(\\d+)`).exec(read(f)) ?? [])[1]);
  const bundle = num("lib/arcWalletBundle.ts", "BUNDLE_MAX_WALLETS"), send = num("lib/inkpad/airdrop.ts", "INK_AIRDROP_MAX");
  assert.ok(bundle > 0 && send > 0, `limits read as ${bundle} and ${send}`);
  const home = read("components/inkpad/InkDeployer.tsx"), tools = read("app/(inkpad)/ink/tools/page.tsx");
  for (const [name, text] of [["the home's tiles", home], ["the Tools page", tools]]) for (const n of [bundle, send]) assert.ok(text.includes(`"Up to ${n} wallets"`), `${name}: up to ${n}`);
  assert.ok(read("components/inkpad/InkBundle.tsx").includes(`"Up to ${bundle} wallets"`), "the Bundler's page");
  const said = [...`${home}\n${tools}\n${read("components/inkpad/InkHome.tsx")}\n${read("app/(inkpad)/ink/airdrop/page.tsx")}`.matchAll(/Up to (\d+) wallets/g)].map((x) => Number(x[1]));
  for (const n of said) assert.ok(n === bundle || n === send, `"Up to ${n} wallets" matches no limit`);
});

// 2026-12-22: browsers and wallets ask for these four by themselves, whatever the page names, and got other brands' marks
test("the icons nobody links to are INK's own: its purple, its white bars, and nothing of another brand in public/", async () => {
  const sharp = (await import("sharp")).default, pub = join(WEB, "public");
  const purple = async (bytes, what) => {
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let ink = 0, white = 0, other = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
      if (a < 128) continue;
      if (Math.abs(r - 0x71) + Math.abs(g - 0x32) + Math.abs(b - 0xf5) < 30) ink++;
      else if (r > 235 && g > 235 && b > 235) white++;
      else if (!(b >= r && r >= g - 6)) other++; // (between purple and white, blue leads and green trails)
    }
    const all = info.width * info.height;
    assert.ok(ink / all > 0.3 && white / all > 0.1 && other === 0, `${what}: ${Math.round((100 * ink) / all)}% purple, ${Math.round((100 * white) / all)}% white, ${other} dots of another colour`);
  };
  for (const f of ["favicon-16.png", "favicon-32.png", "apple-touch-icon.png", "inkpad-32.png", "inkpad-180.png", "inkpad-512.png"]) await purple(readFileSync(join(pub, f)), f);
  const ico = readFileSync(join(pub, "favicon.ico"));
  assert.equal(ico.readUInt16LE(2), 1, "favicon.ico is an icon file");
  const n = ico.readUInt16LE(4), sizes = [];
  for (let i = 0; i < n; i++) {
    const at = 6 + 16 * i, bytes = ico.subarray(ico.readUInt32LE(at + 12), ico.readUInt32LE(at + 12) + ico.readUInt32LE(at + 8));
    sizes.push(ico[at]);
    await purple(bytes, `favicon.ico at ${ico[at]} px`);
  }
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 32, 48]);
  // Next serves a picture that lies right in app/ at an address of its own (/icon.svg), whether a page names it or not
  const byItself = readdirSync(join(pub, "../app")).filter((f) => /^(icon|apple-icon|favicon|opengraph-image|twitter-image|manifest)\d*\./.test(f));
  assert.deepEqual(byItself, ["icon.svg"]);
  assert.ok(readFileSync(join(pub, "../app/icon.svg")).equals(readFileSync(join(pub, "inkpad-icon.svg"))), "/icon.svg is INK's own mark");
  // what the build carries is what it serves, on INK's own domain
  const foreign = readdirSync(pub).filter((f) => !f.startsWith(".") && !/^(ink-icons|ink-stills|logos|chains|(inkpad-|favicon|apple-touch-icon).*)$/.test(f));
  assert.deepEqual(foreign, [], "public/ holds INK's own files, coin and network logos, and nothing else");
  assert.deepEqual(readdirSync(join(pub, "logos")).filter((f) => !f.startsWith(".")).sort(), ["chains", "tokens"]);
});
