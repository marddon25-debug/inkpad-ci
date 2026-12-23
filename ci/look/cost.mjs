// cost.mjs <site behind cdn.mjs> <label> [seconds]: what INK's server spends in computing time, read only: every call on its own with
// nothing remembered, then each page held open by one visitor. The time is what the kernel says the server's processes have used.
import { chromium } from "playwright";
import { readFileSync, readdirSync } from "node:fs";
const [site, label] = process.argv.slice(2), HOLD = Number(process.argv[4] ?? 60), T = "0x99C7A1C652Ee73379b0292318603de5636187743", B = "/launchpad";
const cpu = () => { let t = 0; for (const p of readdirSync("/proc")) if (/^\d+$/.test(p)) try { const cmd = readFileSync(`/proc/${p}/cmdline`, "utf8"), comm = readFileSync(`/proc/${p}/comm`, "utf8"); if (/next-server|next start|next\/dist\/bin\/next/.test(`${cmd.replace(/\0/g, " ")} ${comm}`)) { const f = readFileSync(`/proc/${p}/stat`, "utf8").replace(/^.*\) /, "").split(" "); t += (Number(f[11]) + Number(f[12])) / 100; } } catch { /* it has just ended */ } return t; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms)), counts = async () => (await fetch(`${site}/__count`)).json(), s = (x) => x.toFixed(2).padStart(6);
await counts(); console.log(`== ${label}: every call once, nothing remembered`);
let sum = 0; for (const p of ["/api/health", "/api/tokens?chain=ink-mainnet", "/api/ink-board", "/api/fee-model?app=1", `/api/token/${T}/market?chain=ink-mainnet`, `/api/token/${T}/trades?chain=ink-mainnet`, `/api/token/${T}/candles?chain=ink-mainnet&tf=3600`, `/api/token/${T}?chain=ink-mainnet`, `/api/ink-token/${T}/launched`, "/api/ink-market", `/api/ink-market/${T}`, "/api/dev/price", "/ink", "/ink/terminal", `/ink/token/${T}`, "/ink/launch", "/robots.txt", "/sitemap.xml"]) {
  const a = cpu(), t = Date.now(), r = await fetch(site + B + p, { redirect: "manual" }).catch((e) => ({ status: String(e), headers: new Headers() })); if (r.body) await r.arrayBuffer(); const ms = Date.now() - t; await wait(700); const used = cpu() - a; sum += used;
  console.log(`CALL ${label} ${p.replace(/\?.*/, "").replace(T, "<token>").padEnd(32)} ${String(r.status).padEnd(4)} ${s(used)} s of computing, answered in ${ms} ms, kept: ${r.headers.get("cache-control") ?? "-"}`);
}
console.log(`CALLS ${label} all together ${s(sum)} s`);
{ const a = cpu(); await wait(15_000); console.log(`IDLE ${label} ${s((cpu() - a) * 4)} s a minute with nobody there`); }
const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1440, height: 900 } }), pages = [["home", "/ink"], ["terminal", "/ink/terminal"], ["token", `/ink/token/${T}`], ["launch", "/ink/launch"], ["bridge", "/ink/bridge"]];
for (const [, p] of pages) { const pg = await ctx.newPage(); await pg.goto(site + B + p, { waitUntil: "domcontentloaded" }).catch(() => {}); await wait(6_000); await pg.close(); }
for (const [name, p] of pages) {
  await counts(); const a = cpu(), pg = await ctx.newPage(); await pg.goto(site + B + p, { waitUntil: "domcontentloaded" }).catch(() => {}); await wait(10_000);
  const opened = cpu() - a, first = await counts(), c = cpu(), t = Date.now(); await wait(HOLD * 1000); const min = (Date.now() - t) / 60_000, used = (cpu() - c) / min, held = await counts(); await pg.close();
  const list = (o) => Object.entries(o).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${n} ${k.replace(/^GET /, "")}`).join(", ") || "none";
  console.log(`PAGE ${label} ${name.padEnd(9)} opening ${s(opened)} s; held open ${s(used)} s a minute = ${(used * 43_200 / 3600).toFixed(1)} h a month if somebody is there day and night\n     reached the server on opening: ${list(first)}\n     while open (${min.toFixed(1)} min): ${list(held)}`);
}
await b.close();
