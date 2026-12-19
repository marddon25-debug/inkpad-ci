// Owner 2026-12-19: the STARKStock logo (option B "Candles") on the stocks side; STARKPad keeps its own elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const has = (f) => existsSync(new URL(`../${f}`, import.meta.url));

test("the brand kit is copied into the app (no hotlink to the brand folder)", () => {
  for (const f of ["starkstock-mark.svg", "starkstock-favicon.svg", "starkstock-favicon-32.png", "starkstock-favicon-180.png", "starkstock-banner-1500x500.png"]) assert.ok(has(`public/starkpad/starkstock/${f}`), f);
  for (const f of ["components/starknet/stocks/StarkStockMark.tsx", "components/starknet/stocks/StocksB.tsx", "app/(site)/starknet/page.tsx", "app/(site)/starknet/stocks/page.tsx"]) assert.doesNotMatch(src(f), /["'`][^"'`\n]*starkstock-brand/, f); // a path, not a comment
  assert.match(src("public/starkpad/starkstock/starkstock-mark.svg"), /^<svg /);
});

test("the mark sits on the Stocks tab (row and phone More menu), the stocks hero, and the stocks page's icon and share card", () => {
  const home = src("app/(site)/starknet/page.tsx");
  assert.equal(home.split('{t.key === "stocks" && <StarkStockMark size={16}').length, 3, "tab row + More menu");
  assert.match(home, /import \{ StarkStockMark \} from "@\/components\/starknet\/stocks\/StarkStockMark";/);
  const b = src("components/starknet/stocks/StocksB.tsx");
  assert.match(b, /<StarkStockMark tile size=\{52\} label="STARKStock"/);
  assert.match(b, /STARK<span className="text-\[#EC796B\]">Stock<\/span>/);
  const pg = src("app/(site)/starknet/stocks/page.tsx");
  assert.match(pg, /withBase\("\/starkpad\/starkstock\/starkstock-favicon\.svg"\)/);
  assert.match(pg, /starkstock-banner-1500x500\.png/);
  assert.match(pg, /twitter: \{ card: "summary_large_image"/);
  // STARKPad's own icons stay the site default
  assert.match(src("app/layout.tsx"), /withBase\("\/favicon\.svg"\)/);
});

test("the logo files sit under a folder starkpad.fun serves (u119: /starkstock/* was redirected to the board, so the tile was empty)", () => {
  const cfg = src("next.config.js");
  const rule = cfg.split("\n").find((l) => l.includes('destination: "/starknet"') && l.includes("(?!starknet|"));
  assert.ok(rule, "the starkpad.fun catch-all redirect");
  const allowed = rule.match(/\(\?!([^)]*)\)/)[1].split("|");
  const first = (p) => p.replace(/^\//, "").split("/")[0];
  for (const f of ["components/starknet/stocks/StarkStockMark.tsx", "app/(site)/starknet/stocks/page.tsx"]) {
    for (const m of src(f).matchAll(/["'`]((?:https:\/\/starkpad\.fun\/launchpad)?\/[a-z-]+\/starkstock[^"'`]*)["'`]/g)) {
      const path = m[1].replace("https://starkpad.fun/launchpad", "");
      assert.ok(allowed.some((a) => first(path).startsWith(a)), `${path} is under an allowed prefix`);
    }
  }
  assert.match(src("components/starknet/stocks/StarkStockMark.tsx"), /"\/starkpad\/starkstock\/starkstock-mark\.svg"/);
});

test("owner 2026-12-19: the hero links to $STARKSTOCK with its logo, the tile keeps its size, the page uses a wide screen", () => {
  const b = src("components/starknet/stocks/StocksB.tsx");
  assert.match(b, /FEATURED_EXTRA\.find\(\(f\) => f\.symbol === "STARKSTOCK"\)\?\.token/, "one address, from the featured list");
  assert.match(b, /href=\{`\/terminal\/\$\{STARKSTOCK_TOKEN\}\?chain=starknet`\}[^>]*data-testid="sn-stocks-b-buy-token"/);
  assert.match(b, /<StarkStockMark tile size=\{24\} \/>Buy \$STARKSTOCK/);
  const m = src("components/starknet/stocks/StarkStockMark.tsx");
  assert.doesNotMatch(m, /p-\[\d+%\]/, "no % padding: it resolves against the parent's width");
  assert.match(m, /padding: Math\.round\(size \* 0\.14\)/);
  assert.match(src("app/(site)/starknet/stocks/page.tsx"), /min\(1240px,50vw_-_28px\)/);
  assert.match(b, /min-\[1900px\]:grid-cols-\[340px_minmax\(0,1fr\)_460px\]/);
});

test("owner 2026-12-19: the Stocks tab on the home page is not held to the 1080 px column (the chart was crushed)", () => {
  const home = src("app/(site)/starknet/page.tsx");
  assert.match(home, /tab === "stocks" \? "max-w-none" : "max-w-\[1080px\] min-\[1440px\]:max-w-none"/);
  assert.match(home, /tab !== "board" && tab !== "stocks" && "min-\[1440px\]:mx-auto min-\[1440px\]:max-w-\[1080px\]"/);
});
