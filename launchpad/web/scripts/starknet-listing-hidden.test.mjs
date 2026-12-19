// Starknet tokens hidden by the owner, FULL hide (2026-12-19: "hide starstock from all pages, like at all"): STARKStock
// $STARSTOCK is in ONE list, lib/server/starknet/external.ts HIDDEN_TOKENS. Its token page / terminal / token-check say
// "no longer listed", and it is off every list, STARKPad's own launches included (the staged-launch hidden set reads it).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const S = await import("../lib/starknet/launchStage.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const STARSTOCK = "0x005aced0bff85802a406af54c6fff4135ee06cc1c7bf793bdaa30fc59d9eb39b";
const ext = read("lib/server/starknet/external.ts");
const list = /HIDDEN_TOKENS: string\[\] = \[([\s\S]*?)\];/.exec(ext)?.[1] ?? "";

test("one list: STARSTOCK in external.ts HIDDEN_TOKENS, nowhere else", () => {
  assert.ok(list.includes(`"${STARSTOCK}"`));
  for (const f of ["lib/feedHidden.ts", "lib/starknet/launchStage.ts", "lib/server/starknet/launchStage.ts", "lib/server/tokenSearch.ts", "app/api/starknet/launches/route.ts"]) {
    assert.doesNotMatch(read(f), /5aced0bff85802a406af54c6fff4135ee06cc1c7bf793bdaa30fc59d9eb39b/i, `${f}: no second copy`);
  }
});

test("pages: terminal, terminal API and token-check refuse it (no longer listed)", () => {
  assert.match(read("lib/server/terminal.ts"), /HIDDEN_TOKENS\.some\(\(h\) => BigInt\(h\) === BigInt\(a\)\)\) throw Object\.assign\(new Error\("This token is no longer listed on STARKPad\."\)/);
  assert.match(read("app/api/terminal/[address]/route.ts"), /chain === "starknet" && HIDDEN_TOKENS\.some\(\(h\) => BigInt\(h\) === BigInt\(key\)\)/);
  assert.match(read("app/api/starknet/token-check/route.ts"), /HIDDEN_TOKENS\.some\(\(h\) => BigInt\(h\) === BigInt\(a\)\)\) return NextResponse\.json\(\{ error: "This token is no longer listed on STARKPad\." \}, \{ status: 404 \}\)/);
});

test("lists: STARKPad's own launches honour it through the hidden set (board, trending, pickers, token list, sitemap, curve board)", () => {
  const srv = read("lib/server/starknet/launchStage.ts");
  assert.match(srv, /import \{ HIDDEN_TOKENS \} from "\.\/external";/);
  assert.match(srv, /export const ownerHidden = \(\): string\[\] => HIDDEN_TOKENS\.map\(stageKey\)\.filter\(Boolean\);/);
  assert.match(srv, /if \(!stagedOn\(\)\) return new Set\(ownerHidden\(\)\);/, "with the staged flag off too");
  assert.match(srv, /if \(!got\.read\) return new Set\(ownerHidden\(\)\);/, "and when the store doesn't answer");
  assert.match(srv, /\.\.\.ownerHidden\(\)\]\);/);
  const rows = [{ token: STARSTOCK }, { token: "0x1" }];
  assert.deepEqual(S.onlyListed(rows, new Set([S.stageKey(STARSTOCK)])).map((r) => r.token), ["0x1"], "onlyListed drops it");
  // the users of the hidden set (each filters STARKPad's own launches with it)
  const b = read("app/api/starknet/launches/route.ts");
  assert.match(b, /const hidden = await hiddenLaunches\(\);/);
  assert.match(b, /const all = onlyListed\(/);
  assert.match(b, /featured: FEATURED_TOKENS\.filter\(\(t\) => !hidden\.has\(stageKey\(t\)\)\)/);
  assert.match(read("lib/server/starknet/tokenList.ts"), /onlyListed\(nat0\.value\.launches, hidden\.value\)/);
  assert.match(read("lib/server/starknet/tokens.ts"), /const index = onlyListed\(/);
  assert.match(read("app/sitemap.ts"), /onlyListed\(l, await hiddenLaunches\(\)\)/);
  assert.match(read("lib/server/starknet/curve.ts"), /onlyListed\(all, await hiddenLaunches\(\)\)/);
  // outside tokens: externalTokens and router.ts's picker already drop HIDDEN_TOKENS
  assert.match(ext, /const hidden = \(t: string\) => HIDDEN_TOKENS\.some/);
  assert.match(read("lib/server/starknet/router.ts"), /!HIDDEN_TOKENS\.some\(\(h\) => BigInt\(h\) === BigInt\(t\.address\)\)/);
});

test("search and live feeds: every search query drops it; live swaps and big-buy alerts too", () => {
  const s = read("lib/server/tokenSearch.ts");
  assert.match(s, /: new Set<string>\(stg\.ownerHidden\(\)\);/, "an address paste drops it too");
  assert.match(s, /hiddenLaunches\(\)\.catch\(\(\) => new Set<string>\(stg\.ownerHidden\(\)\)\)/);
  assert.match(s, /!hidden\.has\(stageKey\(h\.address\)\)/);
  assert.match(read("app/api/starknet/recent-swaps/route.ts"), /snRecentSwaps\(\)\.filter\(\(x\) => !HIDDEN_TOKENS\.some/);
  assert.match(read("app/api/starknet/big-buys/route.ts"), /snBigBuys\(min, since\)\.filter\(\(b\) => !HIDDEN_TOKENS\.some/);
  assert.doesNotMatch(read("lib/feedHidden.ts"), /starknet/i, "the Arc feed hide is back as it was");
});

test("the bundle desk still reads a hidden token (owner 2026-12-19: \"i need to have access in the bundle\"); public pages do not", () => {
  const route = read("app/api/terminal/[address]/route.ts");
  assert.match(route, /const desk = sp\.get\("desk"\) === "1";/);
  assert.match(route, /if \(!desk && chain === "starknet" && HIDDEN_TOKENS\.some/);
  assert.match(read("lib/server/terminal.ts"), /if \(!o\?\.desk && HIDDEN_TOKENS\.some/);
  assert.match(read("lib/server/tradeIndexer.ts"), /terminalFor\(chain, st\.token, \{ desk: true \}\)/, "the store keeps its trades for the desk");
  assert.match(read("components/bundle/DeskChart.tsx"), /\/api\/terminal\/\$\{token\}\?chain=starknet&desk=1/);
  // only the desk's own files ask with desk=1: the terminal page, the board and search never do
  for (const f of ["components/TerminalSearch.tsx", "components/starknet/TerminalBoard.tsx", "components/starknet/MarketGrid.tsx", "components/starknet/PhoneBoard.tsx"]) assert.doesNotMatch(read(f), /desk=1/, f);
});
