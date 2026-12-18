// Compares our Starknet chart (/api/starknet/chart on a dev server) with GeckoTerminal's OHLCV of the token's main pool.
// node scripts/sn-chart-vs-gt.mjs [base=http://127.0.0.1:3994] -- prints per token/timeframe: buckets compared, median
// and worst |close| error, buckets over 5%, and the worst high/close ratio (a spike). GT answers are cached in
// $SN_GT_CACHE (default: os tmpdir) for 10 minutes and asked 3 s apart: GT rate-limits this machine's IP.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.argv[2] ?? "http://127.0.0.1:3994";
const CACHE = process.env.SN_GT_CACHE ?? join(tmpdir(), "sn-gt-cache");
mkdirSync(CACHE, { recursive: true });
const TOKENS = [
  { sym: "STARKPAD", token: "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779", pool: "0x025169b3ce1dde49d9a7e80b224a3b8dc598413478e01fd76cb97b009a757ba9" },
  { sym: "SWOLF", token: "0x010a6fbba46f86e9aa2490b2f8df4715f147986fc545787657c05e1082334564", pool: null },
  { sym: "QI", token: "0x042ef227cd6f4bf8f22f967b5e1e166415d4bcb69cdd423678aa1da04fb4348b", pool: null },
];
const TF = { "15m": ["minute", 15, 900], "1h": ["hour", 1, 3600] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gt(path) {
  const f = join(CACHE, path.replace(/[^a-z0-9]+/gi, "_") + ".json");
  if (existsSync(f) && Date.now() - statSync(f).mtimeMs < Number(process.env.SN_GT_CACHE_MS ?? 600_000)) return JSON.parse(readFileSync(f, "utf8"));
  let r;
  for (let i = 0; i < 6; i++) {
    await sleep(i ? 45_000 : 3000); // a 429: back off (45 s steps), never hammer
    r = await fetch(`https://api.geckoterminal.com/api/v2${path}`, { headers: { accept: "application/json" } });
    if (r.status !== 429) break;
  }
  if (!r.ok) throw new Error(`GT ${r.status} ${path}`);
  const j = await r.json();
  writeFileSync(f, JSON.stringify(j));
  return j;
}

const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
let bad = 0;
for (const t of TOKENS) {
  if (!t.pool) {
    const j = await gt(`/networks/starknet-alpha/tokens/${t.token}/pools?page=1`);
    t.pool = [...j.data].sort((a, b) => Number(b.attributes.reserve_in_usd ?? 0) - Number(a.attributes.reserve_in_usd ?? 0))[0].attributes.address;
  }
  for (const [tf, [unit, agg, step]] of Object.entries(TF)) {
    const ours = (await (await fetch(`${BASE}/api/starknet/chart?token=${t.token}&tf=${tf}`)).json()).candles ?? [];
    const g = await gt(`/networks/starknet-alpha/pools/${t.pool}/ohlcv/${unit}?aggregate=${agg}&limit=200&currency=usd&token=${t.token}`);
    const gm = new Map(g.data.attributes.ohlcv_list.map(([ts, o, h, l, c]) => [ts, { o, h, l, c }]));
    const now = Date.now() / 1000;
    // the two newest buckets are still trading (ours vs a GT answer cached minutes ago)
    const cmp = ours.filter((c) => gm.has(c.time) && c.time < now - 2 * step);
    const errC = cmp.map((c) => Math.abs(c.close / gm.get(c.time).c - 1));
    const errH = cmp.map((c) => Math.abs(c.high / gm.get(c.time).h - 1));
    const spike = Math.max(0, ...ours.slice(-200).map((c) => c.high / Math.max(c.open, c.close)));
    const over = errC.filter((e) => e > 0.05).length;
    // the recent part (last 3 h): drawn from our own main-pool fills wherever the server's stored GT answer ends sooner
    const rec = cmp.filter((c) => c.time >= now - 3 * 3600).map((c) => Math.abs(c.close / gm.get(c.time).c - 1));
    const recOver = rec.filter((e) => e > 0.05).length;
    if (over || recOver || spike > 2.5) bad++;
    console.log(`${t.sym.padEnd(9)} ${tf.padEnd(4)} ours=${String(ours.length).padStart(4)} compared=${String(cmp.length).padStart(4)} close med ${(med(errC) * 100).toFixed(2)}% worst ${(Math.max(0, ...errC) * 100).toFixed(2)}% >5%: ${over}  high med ${(med(errH) * 100).toFixed(2)}%  max high/body ${spike.toFixed(2)}x | last 3h: ${rec.length} med ${(med(rec) * 100).toFixed(2)}% worst ${(Math.max(0, ...rec) * 100).toFixed(2)}%`);
  }
}
process.exit(bad ? 1 : 0);
