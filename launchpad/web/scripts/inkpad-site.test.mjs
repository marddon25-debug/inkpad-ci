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
const FILES = [...walk("app/(inkpad)"), ...walk("components/inkpad"), ...walk("lib/inkpad")];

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
  assert.ok(quiet.every((x) => x.buys === 0 && x.sells === 0 && x.changePct === null), "no trade in a window: no figure");
  assert.ok(B.inkWindows([], now).every((x) => x.changePct === null));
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
  assert.equal(v.eth, "2 ETH (incl. wrapped)");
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
  assert.match(desk, /own \? cachedBundleSeed\(INK_BUNDLE_TEXT\) \?\? \(await getBundleSeed\(INK_BUNDLE_TEXT\)\)/);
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
  assert.equal(V.inkCreatorTaxNote(0), "Paid to you. The platform can take a share of it (none of it now), at most half.");
  assert.equal(V.inkCreatorTaxNote(2500), "Paid to you. The platform can take a share of it (25% of it now), at most half.");
  assert.equal(V.inkCreatorTaxNote(null), "Paid to you. The platform can take a share of it, at most half.");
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
  // the token page offers the order tabs and lists the wallet's orders; the layout carries the alert
  const page = readFileSync(new URL("../components/inkpad/InkTokenPage.tsx", import.meta.url), "utf8");
  assert.ok(!/orders=\{false\}/.test(page), "the trade box keeps its order tabs");
  assert.match(page, /TokenOrdersPanel maker=\{me\}/);
  const layout = readFileSync(new URL("../app/(inkpad)/ink/layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /<OrderAlerts \/>/);
});

test("unwrap: all of the wrapped ETH, nothing for dust", async () => {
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

test("terminal: the token asked for opens when listed, else the first of the list as sorted", async () => {
  const T = await import("../lib/inkpad/terminal.ts");
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);
  const row = (address, name, vol, createdAt) => ({ address, name, symbol: name.toUpperCase(), createdAt, mode: "V3LP", graduated: true, progressBps: 0, mcapUsd: 1, stats: { volume24hUsd: vol, holders: null, createdAt } });
  const rows = [row(A, "alpha", 5, 100), row(B, "beta", 50, 200), row(C, "gamma", null, 300)];
  assert.equal(T.inkTerminalPick("0x" + "A".repeat(40)), A);
  assert.equal(T.inkTerminalPick("nope"), "");
  assert.equal(T.inkTerminalPick(null), "");
  assert.equal(T.inkTerminalView(null, "", "volume", A).open, A, "before the list is read the asked token is opened");
  assert.equal(T.inkTerminalView(rows, "", "volume", "").open, B, "most traded first");
  assert.equal(T.inkTerminalView(rows, "", "new", "").open, C, "newest first");
  assert.equal(T.inkTerminalView(rows, "", "volume", A).open, A);
  assert.equal(T.inkTerminalView(rows, "", "volume", "0x" + "d".repeat(40)).open, B, "an unlisted address falls back to the list");
  const v = T.inkTerminalView(rows, "gam", "volume", A);
  assert.deepEqual(v.rows.map((t) => t.address), [C], "the search narrows the list");
  assert.equal(v.open, A, "and does not change the open token");
  assert.equal(T.inkTerminalView([], "", "volume", "").open, "");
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
  const { inkTape24h } = await import("../lib/inkpad/boardStats.ts");
  const now = 1_800_000_000, day = 86_400;
  assert.deepEqual(inkTape24h([], now), { volumeBase: 0, changePct: 0 });
  assert.deepEqual(inkTape24h([{ time: now - 2 * day, priceBase: 1, baseAmount: 9 }], now), { volumeBase: 0, changePct: 0 });
  const r = inkTape24h([{ time: now - 10, priceBase: 3, baseAmount: 0.5 }, { time: now - 2 * day, priceBase: 2, baseAmount: 9 }, { time: now - 60, priceBase: 4, baseAmount: 0.25 }], now);
  assert.equal(r.volumeBase, 0.75);
  assert.equal(r.changePct, 50, "from the last price before the window to the newest");
  assert.equal(inkTape24h([{ time: now - 60, priceBase: 4, baseAmount: 1 }, { time: now - 10, priceBase: 3, baseAmount: 1 }], now).changePct, -25, "with none before it, from the first in it");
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
  const home = read("components/inkpad/InkHome.tsx");
  assert.ok(home.includes(`"Up to ${bundle} wallets"`), "the Bundler's tile");
  assert.ok(read("components/inkpad/InkBundle.tsx").includes(`"Up to ${bundle} wallets"`), "the Bundler's page");
  const said = [...`${home}\n${read("app/(inkpad)/ink/airdrop/page.tsx")}`.matchAll(/Up to (\d+) wallets/g)].map((x) => Number(x[1]));
  for (const n of said) assert.ok(n === bundle || n === send, `"Up to ${n} wallets" matches no limit`);
});
