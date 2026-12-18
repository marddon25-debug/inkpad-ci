// Summarizes a starkpad-dex-replay.mjs run: bps of STARKPad DEX (D as shipped, and DL its local route
// alone) against the Ekubo app (E), AVNU (A), StarkPad Router v1 (R1) and the best of the three,
// from what each route's dry run actually delivered. Gross = tokens received; net = minus the dry
// run's gas, valued at the pool graph's spot. A route whose dry run failed counts as 0 for itself.
//   node scripts/starkpad-dex-replay-report.mjs run.jsonl
import { readFileSync } from "node:fs";

const rows = readFileSync(process.argv[2], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.sim);
const val = (r, k, net) => {
  const s = k === "D" ? r.D : r.sim[k];
  if (!s?.ok) return 0n;
  const out = BigInt(s.out);
  return net && s.gasOut ? out - BigInt(s.gasOut) : out;
};
const bps = (a, b) => (b > 0n ? Number(((a - b) * 1_000_000n) / b) / 100 : null);
const q = (xs, p) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
const fmt = (x) => (x === null || x === undefined ? "-" : (x >= 0 ? "+" : "") + x.toFixed(2));
const BUCKETS = [["< $1k", 0, 1e3], ["$1k-10k", 1e3, 1e4], ["$10k-50k", 1e4, 5e4], [">= $50k", 5e4, Infinity]];

function table(net) {
  const lines = [`### ${net ? "Net of gas" : "Gross output"} (bps; + = STARKPad DEX better)`, "", "| vs | trades | wins | ties (|d|<0.5) | losses | mean | median | p5 | worst | best |", "|---|---|---|---|---|---|---|---|---|---|"];
  for (const [who, base] of [["D vs Ekubo app", "E"], ["D vs AVNU", "A"], ["D vs Router v1", "R1"], ["D vs best of the three", "B"], ["DL (local only) vs best of the three", "BL"]]) {
    const ds = [];
    for (const r of rows) {
      const d = base === "BL" ? val(r, "DL", net) : val(r, "D", net);
      const b = base === "B" || base === "BL" ? [val(r, "E", net), val(r, "A", net), val(r, "R1", net)].reduce((m, x) => (x > m ? x : m), 0n) : val(r, base, net);
      const x = bps(d, b);
      if (x !== null && d > 0n) ds.push(x);
    }
    const w = ds.filter((x) => x >= 0.5).length, t = ds.filter((x) => Math.abs(x) < 0.5).length, l = ds.filter((x) => x <= -0.5).length;
    const mean = ds.length ? ds.reduce((s, x) => s + x, 0) / ds.length : null;
    lines.push(`| ${who} | ${ds.length} | ${w} | ${t} | ${l} | ${fmt(mean)} | ${fmt(q(ds, 0.5))} | ${fmt(q(ds, 0.05))} | ${fmt(ds.length ? Math.min(...ds) : null)} | ${fmt(ds.length ? Math.max(...ds) : null)} |`);
  }
  lines.push("", `| size | trades | D vs best (mean) | D vs best (worst) | DL vs best (mean) |`, "|---|---|---|---|---|");
  for (const [name, lo, hi] of BUCKETS) {
    const rs = rows.filter((r) => r.usd >= lo && r.usd < hi);
    const one = (k) => rs.map((r) => { const b = [val(r, "E", net), val(r, "A", net), val(r, "R1", net)].reduce((m, x) => (x > m ? x : m), 0n); const d = val(r, k, net); return d > 0n ? bps(d, b) : null; }).filter((x) => x !== null);
    const d = one("D"), dl = one("DL");
    lines.push(`| ${name} | ${rs.length} | ${fmt(d.length ? d.reduce((s, x) => s + x, 0) / d.length : null)} | ${fmt(d.length ? Math.min(...d) : null)} | ${fmt(dl.length ? dl.reduce((s, x) => s + x, 0) / dl.length : null)} |`);
  }
  return lines.join("\n");
}

const ok = (k) => rows.filter((r) => (k === "D" ? r.D?.ok : r.sim[k]?.ok)).length;
const loc = rows.map((r) => r.ms?.local).filter((x) => typeof x === "number");
const tot = rows.map((r) => r.ms?.total).filter((x) => typeof x === "number");
const chosen = {};
for (const r of rows) chosen[r.D?.via ?? "none"] = (chosen[r.D?.via ?? "none"] ?? 0) + 1;
// local quote accuracy: quoted vs simulated
const acc = rows.filter((r) => r.quotes?.DL && r.sim.DL?.ok).map((r) => bps(BigInt(r.sim.DL.out), BigInt(r.quotes.DL)));
console.log([
  `## STARKPad DEX replay: ${rows.length} trades (blocks ${Math.min(...rows.map((r) => r.block))}-${Math.max(...rows.map((r) => r.block))})`, "",
  `Dry runs that succeeded: E ${ok("E")}, A ${ok("A")}, R1 ${ok("R1")}, DL ${ok("DL")}, D ${ok("D")} of ${rows.length}. D chose: ${JSON.stringify(chosen)}.`,
  `Warm quote time (server, this Mac): local route p50 ${q(loc, 0.5)} ms, p95 ${q(loc, 0.95)} ms; with floors p50 ${q(tot, 0.5)} ms, p95 ${q(tot, 0.95)} ms.`,
  `Local quote vs its own dry run: median ${fmt(q(acc, 0.5))} bps, worst ${fmt(acc.length ? Math.min(...acc) : null)} bps.`, "",
  table(false), "", table(true),
].join("\n"));
