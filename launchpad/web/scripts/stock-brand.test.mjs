// Owner 2026-12-19: the STARKStock logo (option B "Candles") on the stocks side; STARKPad keeps its own elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const has = (f) => existsSync(new URL(`../${f}`, import.meta.url));

test("the brand kit is copied into the app (no hotlink to the brand folder)", () => {
  for (const f of ["starkstock-mark.svg", "starkstock-favicon.svg", "starkstock-favicon-32.png", "starkstock-favicon-180.png", "starkstock-banner-1500x500.png"]) assert.ok(has(`public/starkstock/${f}`), f);
  for (const f of ["components/starknet/stocks/StarkStockMark.tsx", "components/starknet/stocks/StocksB.tsx", "app/(site)/starknet/page.tsx", "app/(site)/starknet/stocks/page.tsx"]) assert.doesNotMatch(src(f), /["'`][^"'`\n]*starkstock-brand/, f); // a path, not a comment
  assert.match(src("public/starkstock/starkstock-mark.svg"), /^<svg /);
});

test("the mark sits on the Stocks tab (row and phone More menu), the stocks hero, and the stocks page's icon and share card", () => {
  const home = src("app/(site)/starknet/page.tsx");
  assert.equal(home.split('{t.key === "stocks" && <StarkStockMark size={16}').length, 3, "tab row + More menu");
  assert.match(home, /import \{ StarkStockMark \} from "@\/components\/starknet\/stocks\/StarkStockMark";/);
  const b = src("components/starknet/stocks/StocksB.tsx");
  assert.match(b, /<StarkStockMark tile size=\{52\} label="STARKStock"/);
  assert.match(b, /STARK<span className="text-\[#EC796B\]">Stock<\/span>/);
  const pg = src("app/(site)/starknet/stocks/page.tsx");
  assert.match(pg, /withBase\("\/starkstock\/starkstock-favicon\.svg"\)/);
  assert.match(pg, /starkstock-banner-1500x500\.png/);
  assert.match(pg, /twitter: \{ card: "summary_large_image"/);
  // STARKPad's own icons stay the site default
  assert.match(src("app/layout.tsx"), /withBase\("\/favicon\.svg"\)/);
});
