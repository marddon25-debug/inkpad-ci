import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

// owner 2026-12-09: "don't want the stock to buy through unipad.club, all should be within starkpad.fun"
test("STARKPad pages never send a stock buyer to another site", () => {
  for (const f of ["app/(site)/starknet/page.tsx", "app/(site)/starknet/curve/[token]/page.tsx", "components/starknet/StocksTab.tsx"]) {
    const s = read(f);
    assert.doesNotMatch(s, /BuyStocksButton|<BuyStocks\b/, `${f}: the off-site Buy stocks flow is gone`);
    assert.doesNotMatch(s, /https:\/\/unipad\.club/, `${f}: no unipad.club link`);
  }
  const tab = read("components/starknet/StocksTab.tsx");
  assert.match(tab, /\{hasDesk && <StockRoutePanel ack=\{ack\} \/>\}/, "real stocks are bought in the tab, through the on-site route");
  assert.match(tab, /data-testid="sn-stocks-soon"/);
});
