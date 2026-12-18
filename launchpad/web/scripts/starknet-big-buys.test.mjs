// Owner big-buy alerts (slice 3, 2026-12-06): snBigBuys reads stored Starknet tapes only, counts buys
// of $1,000+ in the window, drops blended outlier fills, and the panel is owner-only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");

test("snBigBuys: $1,000+ buys in the window, newest first; sells, small buys, old fills and blended outliers never ring", () => {
  const dir = mkdtempSync(join(tmpdir(), "bigbuys-"));
  try {
    const probe = `
const S = await import(${JSON.stringify(WEB + "lib/server/tradeStore.ts")});
const I = await import(${JSON.stringify(WEB + "lib/server/tradeIndexer.ts")});
const now = Math.floor(Date.now() / 1000);
const TOK = "0x0123";
const st = S.ensureStream("term", "starknet", TOK);
S.putStream({ ...st, synced: Date.now() });
S.snapPut(st.id, { info: { symbol: "TEST" } });
const P = 0.0001, pool = "main";
const mk = (i, side, usd, price = P, t = now - 3600 + i * 60) => ({ tx: "0x" + (1000 + i).toString(16), li: 0, side, t, b: i, amt: String(i), j: { time: t, side, priceUsd: price, tokenAmount: usd / price, quoteAmount: usd, valueUsd: usd, trader: "0xabc", txHash: "0x" + (1000 + i).toString(16), pool } });
const rows = [];
for (let i = 0; i < 20; i++) rows.push(mk(i, "buy", 50));
rows.push(mk(20, "buy", 1500));             // big buy
rows.push(mk(21, "sell", 5000));            // big SELL: never
rows.push(mk(22, "buy", 999));              // under the line
rows.push(mk(23, "buy", 80000, P * 50));    // blended outlier (50x the market): never
rows.push(mk(24, "buy", 2500));             // big buy, newest
rows.push(mk(25, "buy", 4000, P, now - 2 * 86400)); // outside the window
for (let i = 26; i < 32; i++) rows.push(mk(i, "buy", 40));
S.appendTrades(st.id, rows);
const got = I.snBigBuys(1000, now - 86400);
console.log(JSON.stringify(got.map((b) => [b.symbol, b.trade.side, b.trade.valueUsd])));`;
    const out = execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], {
      cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", TRADE_STORE_PATH: join(dir, "t.sqlite"), TRADE_INDEXER: "off" },
    }).trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(out), [["TEST", "buy", 2500], ["TEST", "buy", 1500]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("big-buys API: clamped to $1,000+ and the last 24 h, rate-limited; panel owner-only and read-only", () => {
  const route = read("app/api/starknet/big-buys/route.ts");
  assert.match(route, /rateLimit\(`sn:bigbuys:\$\{callerIp\(req\)\}`, 30, 60_000\)/);
  assert.match(route, /Math\.max\(BIG_BUY_MIN_USD,/);
  assert.match(route, /Math\.max\(now - DAY_S,/);
  const idx = read("lib/server/tradeIndexer.ts");
  assert.match(idx, /now - hit\.at < 15_000/, "one scan per 15 s at most");
  assert.match(idx, /BIG_BUYS_MAX_STREAMS = 64/);
  const ui = read("components/owner/OwnerBigBuys.tsx");
  assert.match(ui, /const isOwner = !!address && sameAddress\(address, V2\.platformRecipient\)/);
  assert.match(ui, /if \(!isOwner\) return null;/);
  assert.match(ui, /usePoll<[^>]+>\(isOwner \? /, "no request unless the owner is connected");
  assert.doesNotMatch(ui, /executeStarknet|signMessage|wallet_addInvokeTransaction/);
  assert.match(read("app/(site)/starknet/layout.tsx"), /<OwnerBigBuys \/>/);
  assert.match(read("app/(site)/owner/page.tsx"), /<OwnerBigBuys \/>/);
});
