// STARKPad searches Starknet only, on every page (owner 2026-12-16: "it has to be only starknet and for all pages,, no
// search outside it"): the host rule, the pure helpers (lib/terminalSearch.ts) and source pins on the server search,
// its route and every search box. Plus the trending strip's stray "%" (a chip clipped by the strip's edge).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const S = await import("../lib/terminalSearch.ts");
const site = await import("../lib/site.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("STARKPad hosts are the Starknet-only ones; other brands keep every chain", () => {
  for (const h of ["starkpad.fun", "www.starkpad.fun", "starkpad.unipad.club", "STARKPAD.FUN:443"]) assert.equal(site.isStarkpadHost(h), true, h);
  for (const h of ["unipad.club", "elysium.unipad.club", "0xvault.dev", "starkpad.fun.evil.com", "", null]) assert.equal(site.isStarkpadHost(h), false, String(h));
});

test("helpers: ?chain=starknet only on STARKPad; hits cut to Starknet only there", () => {
  assert.equal(S.searchParams("test", true), "q=test&chain=starknet");
  assert.equal(S.searchParams("a b", false), "q=a%20b");
  const hits = [{ chain: "starknet" }, { chain: "solana" }, { chain: "robinhood" }, { chain: "elysium-mainnet" }, { chain: "starknet" }];
  assert.deepEqual(S.starknetOnlyHits(hits, true).map((h) => h.chain), ["starknet", "starknet"]);
  assert.equal(S.starknetOnlyHits(hits, false).length, 5, "other brands: unchanged");
  assert.deepEqual(S.chainChips(S.starknetOnlyHits(hits, true), "starknet").map((c) => c.key), ["all", "starknet"], "no other chain could ever get a chip");
});

test("server: the route picks Starknet-only by host (x-forwarded-host, host) or ?chain=starknet", () => {
  const r = read("app/api/search/route.ts");
  assert.match(r, /import \{ isStarkpadHost \} from "@\/lib\/site"/);
  assert.match(r, /req\.headers\.get\("x-forwarded-host"\) \?\? req\.headers\.get\("host"\)/);
  assert.match(r, /isStarkpadHost\(host\) \|\| url\.searchParams\.get\("chain"\) === "starknet"/);
  assert.match(r, /searchTokens\(q, \{ starknetOnly \}\)/);
});

test("server: the Starknet-only search never asks another chain's source and returns Starknet rows only", () => {
  const s = read("lib/server/tokenSearch.ts");
  const fn = s.slice(s.indexOf("async function runStarknet"), s.indexOf("const cached ="));
  assert.ok(fn.length > 100, "runStarknet exists");
  assert.doesNotMatch(fn, /beyondFeed|tokenInfoAnyChain|ELYSPAD/, "no ElysPad indexer, no EVM token-info lookup");
  assert.match(fn, /fromGeckoTerminal\(q, "starknet-alpha"\)/, "GeckoTerminal scoped to Starknet's network");
  assert.match(fn, /hits: r\.hits\.filter\(\(h\) => h\.chain === "starknet"( && !hidden\.has\(stageKey\(h\.address\)\))?\)/, "only Starknet rows leave");
  assert.match(s, /cached\(opts\.starknetOnly \? STARKNET_KEY \+ key : key\)/, "its own cache entry (never shares the any-chain answer)");
  assert.match(s, /if \(sn\) return runStarknet\(kind, q\);/);
});

test("server: Starknet-only also searches STARKPad's own board (launch index + listed Starknet pads), merged per felt", () => {
  const s = read("lib/server/tokenSearch.ts");
  const board = s.slice(s.indexOf("async function starknetBoard"), s.indexOf("function mergeStarknet"));
  assert.match(board, /import\("\.\/starknet\/launches"\)/, "loaded on demand only");
  assert.match(board, /import\("\.\/starknet\/external"\)/);
  assert.match(board, /chain: "starknet"/);
  assert.doesNotMatch(board, /chain: (?!"starknet")/, "every board row is a Starknet row");
  assert.match(s, /starknetBoard\(q\)\.catch\(\(\) => \[\] as Raw\[\]\)/, "a board read failing never fails the search");
  assert.match(s, /mergeStarknet\(\[\.\.\.board, \.\.\.mine, \.\.\.ds\.v, \.\.\.gt\.v\]\.map\(feltNorm\)\), indexer, SN_MAX\)/);
  const any = s.slice(s.indexOf("async function run("), s.indexOf("function finish("));
  assert.doesNotMatch(any, /starknetBoard/, "other brands' search is unchanged");
});

test("every search box on STARKPad: Starknet only, no chain chips", () => {
  const t = read("components/TerminalSearch.tsx");
  assert.match(t, /const snOnly = useStarknetOnlySearch\(\);/);
  assert.match(t, /\/api\/search\?\$\{searchParams\(s, snOnly\)\}/);
  assert.match(t, /\{all\.length > 0 && !snOnly && \(/, "the chain chips row is hidden");
  assert.match(t, /starknetOnlyHits\(rankHits\(/, "the page's own rows and the server's: Starknet only");
  const p = read("components/SearchPalette.tsx");
  assert.match(p, /export function useStarknetOnlySearch\(\): boolean/);
  assert.match(p, /isStarkpadHost\(window\.location\.hostname\)/);
  assert.match(p, /\/api\/search\?\$\{searchParams\(s, snOnly\)\}/);
  assert.match(p, /starknetOnlyHits\(Array\.isArray\(d\.hits\) \? d\.hits : \[\], snOnly\)/);
  const d = read("components/bundle/DeskTokenPicker.tsx");
  assert.match(d, /\/api\/search\?q=\$\{encodeURIComponent\(q\)\}&chain=starknet/, "the desk picker asks for Starknet only");
});

test("trending strip: edges fade (no stray clipped glyph like a lone '%'), unknown ticker reads '-'", () => {
  const css = read("app/globals.css");
  assert.match(css, /\.sp-marquee \{ -webkit-mask-image: linear-gradient\(to right, transparent, #000 28px/);
  const bar = read("components/starknet/StarkpadTrendingBar.tsx");
  assert.equal((bar.match(/\{i\.symbol \? `\$\$\{i\.symbol\}` : "-"\}/g) ?? []).length, 2);
  assert.doesNotMatch(bar, />\$\{i\.symbol\}</);
});
