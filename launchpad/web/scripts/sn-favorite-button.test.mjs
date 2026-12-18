// The watchlist star on every STARKPad token page (owner 2026-12-14: "on tokens pages, make sure they all show the
// favorites button"): one store (lib/client/watchlist.ts) shared with the board, one button, mounted in each page's
// top row OUTSIDE the market-data branches, so it shows loading, on a read error and loaded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("one watchlist store: the board and the token pages use the same key and hook", () => {
  const store = read("lib/client/watchlist.ts");
  assert.match(store, /WATCH_KEY = "starkpad\.watchlist\.v1"/, "the board's existing key: stars made before keep working");
  assert.match(store, /useSyncExternalStore\(/);
  assert.match(store, /addEventListener\("storage"/, "another tab's star shows here too");
  assert.doesNotMatch(store, /useStarknetWallet|address/, "no wallet needed, as on the board");
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /from "@\/lib\/client\/watchlist"/);
  assert.doesNotMatch(grid, /function useWatchlist|localStorage\.(get|set)Item\(WATCH_KEY/, "no second store");
});

test("the button: existing Star icon, 44px on touch, pressed state, no emoji", () => {
  const b = read("components/starknet/FavoriteButton.tsx");
  assert.match(b, /import \{ Star \} from "@\/components\/icons"/);
  assert.match(b, /aria-pressed=\{on\}/);
  assert.match(b, /\[@media\(pointer:coarse\)\]:h-11 \[@media\(pointer:coarse\)\]:w-11/);
  assert.match(b, /data-favorite/);
  assert.doesNotMatch(b, /\p{Extended_Pictographic}/u);
});

test("terminal page (any Starknet token): star in the top row, before any market-data branch", () => {
  const p = read("app/(site)/terminal/[address]/page.tsx");
  const top = p.indexOf("data-terminal-top");
  const star = p.indexOf("<FavoriteButton token={d?.address ?? address}");
  assert.ok(top > 0 && star > top, "in the top row");
  assert.match(p.slice(top, star), /<TerminalSearch /);
  for (const branch of ["{gone && (", "{q.error && !d && !gone && (", "{!d && !q.error && !gone && (", "{d && ("]) {
    const i = p.indexOf(branch, top);
    assert.ok(i > star, `the star renders before the ${branch} branch, so it is there in that state too`);
  }
  assert.match(p, /\{starknet && !gone && <FavoriteButton /, "every Starknet token (curve or not, indexed or not); not on a not-a-token page");
});

test("curve token page: the same top row loading, on a read error and loaded", () => {
  const p = read("app/(site)/starknet/curve/[token]/page.tsx");
  assert.match(p, /function TopRow\(\{ token, symbol \}[\s\S]*?<FavoriteButton token=\{token\}/);
  const notLoaded = p.slice(p.indexOf("if (!d) return ("), p.indexOf("const l = d.launch;"));
  assert.match(notLoaded, /<TopRow token=\{token\} \/>/, "loading and error state");
  assert.match(notLoaded, /q\.error \?/);
  assert.match(p, /<TopRow token=\{d\.token\} symbol=\{d\.symbol\} \/>/, "loaded");
});
