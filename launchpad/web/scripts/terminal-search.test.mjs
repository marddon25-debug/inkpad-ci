// The terminal's token switcher and the simple terminal layout (2026-12-07, owner: "the change button there needs to be
// like dexscreener or pump.fun", "things should look simple"). lib/terminalSearch.ts rules + source pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const S = await import("../lib/terminalSearch.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("hotkeys: '/' only outside a field, Cmd/Ctrl+K anywhere", () => {
  assert.equal(S.searchHotkey({ key: "/" }, false), "slash");
  assert.equal(S.searchHotkey({ key: "/" }, true), null, "typing a slash in a field stays a slash");
  assert.equal(S.searchHotkey({ key: "k", metaKey: true }, true), "mod-k");
  assert.equal(S.searchHotkey({ key: "K", ctrlKey: true }, false), "mod-k");
  assert.equal(S.searchHotkey({ key: "k" }, false), null);
  assert.equal(S.searchHotkey({ key: "k", metaKey: true, altKey: true }, false), null);
});

test("chain chips: All first, the page's chain next, then by count; the page's chain is picked when it has hits", () => {
  const hits = [{ chain: "base-mainnet" }, { chain: "solana" }, { chain: "solana" }, { chain: "starknet" }];
  assert.deepEqual(S.chainChips(hits, "starknet").map((c) => `${c.key}:${c.count}`), ["all:4", "starknet:1", "solana:2", "base-mainnet:1"]);
  assert.deepEqual(S.chainChips(hits, "ton").map((c) => c.key), ["all", "solana", "base-mainnet", "starknet"], "no empty chip for the page's chain");
  assert.equal(S.activeChip("auto", hits, "starknet"), "starknet");
  assert.equal(S.activeChip("auto", hits, "ton"), "all", "no hit on the page's chain: every chain");
  assert.equal(S.activeChip("solana", hits, "starknet"), "solana", "a picked chip wins");
  assert.equal(S.filterByChip(hits, "solana").length, 2);
  assert.equal(S.filterByChip(hits, "all").length, 4);
});

test("arrow keys clamp; 24h move prints '-' when unknown, never 0%", () => {
  assert.equal(S.moveSel(0, 3, -1), 0);
  assert.equal(S.moveSel(2, 3, 1), 2);
  assert.equal(S.moveSel(1, 3, 1), 2);
  assert.equal(S.moveSel(0, 0, 1), 0);
  assert.equal(S.fmtChange(null), "-");
  assert.equal(S.fmtChange(undefined), "-");
  assert.equal(S.fmtChange(NaN), "-");
  assert.equal(S.fmtChange(3.456), "+3.46%");
  assert.equal(S.fmtChange(-12.34), "-12.3%");
  assert.equal(S.fmtChange(2935.7), "+2,936%");
});

test("a pasted Starknet contract no index knows opens its STARKPad page; others use the server's link", () => {
  const felt = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  assert.equal(S.directOpen(` ${felt} `, null), `/terminal/${felt}?chain=starknet`);
  assert.equal(S.directOpen("0xd8309816135605eD7d36Af455C78523619692266", "/terminal?address=x"), "/terminal?address=x");
  assert.equal(S.directOpen("pepe", null), null);
});

test("search answers carry the 24h move from both indexers (signed, null when missing)", () => {
  const src = read("lib/server/tokenSearch.ts");
  assert.match(src, /change24hPct: pctOf\(p\?\.priceChange\?\.h24\)/);
  assert.match(src, /change24hPct: pctOf\(a\.price_change_percentage\?\.h24\)/);
  assert.match(read("lib/tokenSearch.ts"), /change24hPct\?: number \| null;/);
});

test("terminal: search bar on top, compact header + stats, More folds the rarely used panels, phone Buy/Sell bar", () => {
  const ui = read("components/TerminalSearch.tsx");
  assert.match(ui, /placeholder = SEARCH_PLACEHOLDER[\s\S]*placeholder=\{placeholder\}/, "the default hint (a page may pass a shorter one)");
  assert.equal(S.SEARCH_PLACEHOLDER, "Search any token by name, ticker or contract");
  assert.match(ui, /data-search-hint>\/<\/kbd>/, "the / shortcut, visible");
  assert.match(ui, /fetch\(withBase\(`\/api\/search\?(?:q=|\$\{searchParams\()/); // STARKPad hosts add &chain=starknet (scripts/starkpad-search-starknet-only.test.mjs)
  assert.match(ui, /window\.addEventListener\("keydown", onKey, true\)/, "capture phase: the site palette does not also open");
  assert.match(ui, /role="combobox"/);
  assert.match(ui, /aria-label="Filter by chain"/);
  const p = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(p, /<TerminalSearch prefer=\{logoKey\}/);
  assert.ok(p.indexOf("<TerminalSearch") < p.indexOf("data-terminal-header"), "the search sits above the header");
  assert.match(p, /data-terminal-stats/);
  assert.match(p, /\["Vol 24h", [^\n]*\n\s+\["Holders", holders!\.status === "ok" \? fmtCompact\(holders!\.count\) : "-"\],\n\s+\["Txns", /, "one line: MC, Liq, Vol 24h, Holders, Txns");
  assert.match(p, /id="sp-buybar"[^\n]*lg:hidden/);
  assert.match(p, /pb-24 lg:pb-0/, "the fixed bar never covers the last rows");
  const m = p.indexOf("{more && (");
  assert.ok(m > 0);
  for (const c of ["<SnComments", "<LocksCard", "<CreatorFeesStarknet", "<ClaimCreatorFees", "<RewardsCard", "<ReceiversCard", "<LaunchCard", "<KycApplyPanel", "<GetListedPanel", 'id="holders"']) {
    assert.ok(p.indexOf(c) > m, `${c} is behind More (mounted only when opened)`);
  }
  assert.ok(p.indexOf("data-trade-tabs") < m && p.indexOf("<MirrorCard") < m, "the trade box and mirror notice stay in view");
  assert.ok(p.indexOf("<TradePanel") < m, "EVM trade panel stays in view");
});

test("token page swap box: fixed token chips instead of two pickers, no flip arrow (pump.fun style)", () => {
  const s = read("components/starknet/SwapBox.tsx");
  // (the pay side is the "Pay with" pill on both the token page and the Trade tab: the panel shows the pick)
  assert.match(s, /\s<Fixed t=\{sell\} \/>\n/);
  assert.match(s, /\{token \? <Fixed t=\{buy\} \/> : <TokenPicker list=\{list\} value=\{buy\}/);
  assert.match(s, /\{!token && <div className="relative z-10 -my-3 flex justify-center">/);
  assert.match(s, /<PayPicker mode=\{payable \? "pay" : "receive"\} value=\{value\} onPick=\{pick\} snList=\{list\}/, "the Pay with pill (search over every Starknet token) still picks any asset");
});

test("STARKPad home: one search bar above the tabs", () => {
  const h = read("app/(site)/starknet/page.tsx");
  assert.match(h, /<TerminalSearch prefer="starknet"/);
  assert.ok(h.indexOf("<TerminalSearch") < h.indexOf('id="sp-tabs"'));
});

const hit = (address, symbol, name, o = {}) => ({ chain: "starknet", address, symbol, name, ours: false, priceUsd: null, mcapUsd: null, liquidityUsd: null, change24hPct: null, logo: "", href: `/terminal/${address}?chain=starknet`, flags: [], score: 0, vol24hUsd: null, txns24h: null, ...o });

test("ranking: ours first, then exact contract, exact ticker, prefix, contained, fuzzy; 'wolf' finds SWOLF", () => {
  assert.equal(S.matchTier({ address: "0x1", symbol: "SWOLF", name: "Space Wolf" }, "wolf"), 2);
  assert.equal(S.matchTier({ address: "0x1", symbol: "WOLF", name: "x" }, "$wolf"), 4);
  assert.equal(S.matchTier({ address: "0x1", symbol: "WOLFY", name: "x" }, "wolf"), 3);
  assert.equal(S.matchTier({ address: "0x1", symbol: "WXOXLXF", name: "x" }, "wolf"), 1, "fuzzy: letters in order");
  assert.equal(S.matchTier({ address: "0x1", symbol: "CAT", name: "x" }, "wolf"), -1);
  const felt = "0x0" + "ab".repeat(31);
  assert.equal(S.matchTier({ address: felt, symbol: "Z", name: "z" }, "0x" + "ab".repeat(31)), 5, "contract, any leading zeros");
  const list = [
    hit("0x11", "WOLFY", "Wolfy"), hit("0x12", "SWOLF", "S Wolf"), hit("0x13", "WOLF", "Wolf"), hit("0x14", "CAT", "Cat"),
    hit("0x15", "SWOLF2", "ours", { ours: true }), hit("0x16", "W-O-L-F", "w"),
  ];
  const r = S.rankHits(list, "wolf", new Set(list.map((h) => `starknet:${S.addrKey(h.address)}`)));
  // (audit 2026-12-07 B1: an exact ticker beats ours; ours still leads every weaker match)
  assert.deepEqual(r.map((h) => h.symbol), ["WOLF", "SWOLF2", "WOLFY", "SWOLF", "W-O-L-F"]);
  // the server's hits and the page's own tokens merge into one row per token
  const m = S.mergeHits([hit("0x012", "SWOLF", "S Wolf", { priceUsd: 2 })], [hit("0x12", "SWOLF", "S Wolf", { mcapUsd: 9, vetted: true })]);
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].priceUsd, m[0].mcapUsd, m[0].vetted], [2, 9, true]);
});

test("a pasted contract always gets a row (unknown figures '-'), once; empty state tells to paste the contract", () => {
  const felt = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  const p = S.pastedHit(` ${felt} `, [], null);
  assert.equal(p.href, `/terminal/${felt}?chain=starknet`);
  assert.equal(p.chain, "starknet");
  assert.deepEqual([p.priceUsd, p.mcapUsd, p.change24hPct], [null, null, null]);
  assert.equal(S.pastedHit(felt, [{ address: felt.replace("0x0", "0x") }], null), null, "already a result: not twice");
  assert.equal(S.pastedHit("0xd8309816135605eD7d36Af455C78523619692266", [], "/terminal?address=x").href, "/terminal?address=x");
  assert.equal(S.pastedHit("pepe", [], null), null);
  assert.equal(S.SEARCH_EMPTY, "No token found. Paste the contract address to open it.");
  const ui = read("components/TerminalSearch.tsx");
  assert.match(ui, /const hits = useMemo\(\(\) => \(pasted \? \[pasted, \.\.\.shown\] : shown\)/);
  assert.match(ui, /const h = hits\[sel\] \?\? hits\[0\];/, "Enter opens the top result");
  assert.match(ui, /data-search-skeleton/);
  assert.match(ui, /max-sm:fixed max-sm:inset-0/, "full screen on a phone");
});

test("terminal polish: icon-only header links, one-line stats, slim chart, tape filters, brief notices", () => {
  const p = read("app/(site)/terminal/[address]/page.tsx");
  const head = p.slice(p.indexOf("data-terminal-header"), p.indexOf("data-terminal-stats"));
  assert.doesNotMatch(head, /> explorer|> site<|\{so\.type\}\n?\s*<\/a>/, "links are icons with tooltips, no text chips");
  assert.match(head, /aria-label="Explorer" title="Explorer"/);
  assert.doesNotMatch(p.slice(p.indexOf("data-terminal-stats"), p.indexOf("data-terminal-stats") + 1500), /"Supply"/, "Supply moved under More");
  assert.ok(p.indexOf("data-more-supply") > p.indexOf("{more && ("));
  assert.match(p, /<PriceChart marksDefault=\{!starknet\} slim /);
  assert.match(p, /\[\["all", "All"\], \["buy", "Buys"\], \["sell", "Sells"\], \["mine", "Mine"\]\]/);
  assert.doesNotMatch(p, /<th className="py-1 pr-2 font-semibold">Price<\/th>/);
  assert.doesNotMatch(p, /Pools, lockers, burns and platform wallets are left out\.<\/p>/);
  const pc = read("components/PriceChart.tsx");
  assert.match(pc, /const SLIM_TFS: readonly string\[\] = \["1m", "5m", "15m", "1h", "1d"\];/);
  assert.match(pc, /<SpSelect compact label="More timeframes"/);
  assert.match(pc, /data-chart-units/);
  const sb = read("components/starknet/SwapBox.tsx");
  assert.match(sb, /data-swap-receive/);
  assert.match(sb, /\{!token && sell && sellRaw !== undefined && sellRaw > 0n && \(\(\) => \{/, "no slider on a token page");
});

test("audit 2026-12-07 B1: a flagged look-alike launch never takes the top row for the real ticker", () => {
  const list = [hit("0xa1", "STRK2", "Starknet", { ours: true, flags: ["look-alike"] }), hit("0xa2", "STRKDOG", "dog", { ours: true }), hit("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "STRK", "Starknet Token")];
  const r = S.rankHits(list, "STRK");
  assert.deepEqual(r.map((h) => h.symbol), ["STRK", "STRKDOG", "STRK2"]);
});

test("terminal header on phones: name row never overlaps the price, links on their own 40px row, stats never clipped", () => {
  const p = read("app/(site)/terminal/[address]/page.tsx");
  const head = p.slice(p.indexOf("data-terminal-header"), p.indexOf("data-terminal-stats") + 200);
  assert.match(head, /<h1 className="min-w-0 max-w-full truncate /, "the name truncates with an ellipsis");
  assert.match(head, /shrink-0 whitespace-nowrap text-right" data-terminal-price/, "the price column never shrinks");
  assert.ok(head.indexOf("data-terminal-price") < head.indexOf("data-terminal-links"), "icon links sit below the name / price row");
  const links = head.slice(head.indexOf("data-terminal-links"), head.indexOf("data-terminal-stats"));
  assert.match(head, /flex flex-wrap items-center gap-1" data-terminal-links/);
  assert.equal((links.match(/grid h-10 w-10 shrink-0/g) || []).length, 4, "copy, explorer, site, socials: 40px taps");
  assert.match(head, /grid grid-cols-3 [^"]*sm:flex sm:flex-wrap[^"]*" data-terminal-stats/);
  assert.doesNotMatch(head, /overflow-x-auto whitespace-nowrap[^"]*" data-terminal-stats/, "no clipped one-line stats");
});
