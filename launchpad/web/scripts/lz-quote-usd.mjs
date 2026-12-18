// Turn the "QUOTE <from> <to> <wei>" lines of contracts/test/crosschain/lz/UniLzQuotes.t.sol into USD (Kraken spot).
//   cd ../contracts && forge test --match-path 'test/crosschain/lz/UniLzQuotes.t.sol' -vv | node ../web/scripts/lz-quote-usd.mjs
import fs from "node:fs";

const NAMES = { 5042: "Arc", 8453: "Base", 56: "BNB Chain", 4663: "Robinhood", 143: "Monad", 999: "HyperEVM" };
const NATIVE = { 5042: "USDC", 8453: "ETH", 56: "BNB", 4663: "ETH", 143: "MON", 999: "HYPE" };
const KRAKEN = { ETH: "XETHZUSD", BNB: "BNBUSD", MON: "MONUSD", HYPE: "HYPEUSD" };

const input = fs.readFileSync(0, "utf8");
const rows = [...input.matchAll(/QUOTE (\d+) (\d+) (\d+)/g)].map((m) => ({ from: Number(m[1]), to: Number(m[2]), wei: BigInt(m[3]) }));
const px = { USDC: 1 };
for (const [sym, pair] of Object.entries(KRAKEN)) {
  const j = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pair}`).then((r) => r.json()).catch(() => null);
  const v = j?.result && Object.values(j.result)[0]?.c?.[0];
  px[sym] = v ? Number(v) : null;
}
console.log(`prices: ${Object.entries(px).map(([k, v]) => `${k} ${v ?? "-"}`).join(", ")}`);
for (const r of rows) {
  const n = NATIVE[r.from];
  const amt = Number(r.wei) / 1e18;
  const usd = px[n] == null ? "-" : `$${(amt * px[n]).toFixed(3)}`;
  console.log(`${NAMES[r.from]} -> ${NAMES[r.to]}: ${amt.toPrecision(4)} ${n} = ${usd}`);
}
