// What keeps a page busy while nobody touches it: each page is opened once (a phone with a processor 4 times slower, and a
// computer), and its endless movements are switched off or changed one at a time. Reads only.
//   node rest.mjs <out.json>        (run from launchpad/web, the site on :3112)
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(process.cwd() + "/"), { chromium } = require("playwright");
const ROOT = "http://127.0.0.1:3112/launchpad", T99 = "0x99C7A1C652Ee73379b0292318603de5636187743", pause = (ms) => new Promise((r) => setTimeout(r, ms));
// (a wave of ink runs through a heading for 4.5 s and rests for nine: a whole round is measured)
const TRY = {
  "as it is": "",
  "words still": ".lq-wet { animation: none !important; }",
  "everything still": "*, *::before, *::after { animation: none !important; transition: none !important; }",
}, LONG = 13_500;
const PAGES = [["launch", "/ink/launch"], ["token", `/ink/token/${T99}`], ["terminal", "/ink/terminal"], ["home", "/ink"], ["bridge", "/ink/bridge"]];
const browser = await chromium.launch(), said = {};
for (const wide of [false, true]) for (const [name, path] of PAGES) {
  if (wide && name === "bridge") continue;
  const c = await browser.newContext(wide ? { viewport: { width: 1440, height: 900 } } : { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  try {
    const pg = await c.newPage(), cdp = await c.newCDPSession(pg);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 }); await cdp.send("Performance.enable");
    await pg.goto(ROOT + path, { waitUntil: "load", timeout: 90_000 }); await pause(12_000);
    const moves = await pg.evaluate(() => {
      const n = {}; for (const a of document.getAnimations()) if (a.playState === "running" && a.effect?.getComputedTiming().iterations === Infinity) { const k = a.animationName ?? "script"; n[k] = (n[k] ?? 0) + 1; } return n;
    });
    console.log(`${wide ? "computer" : "phone"} ${name}: moving without end: ${JSON.stringify(moves)}`);
    for (const [what, css] of Object.entries(TRY)) {
      await pg.evaluate((css) => { let s = document.getElementById("try"); if (!s) { s = document.createElement("style"); s.id = "try"; document.head.append(s); } s.textContent = css; }, css); await pause(1_500);
      const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
      const a = await read(); await pause(LONG); const b = await read(), ms = (k) => Math.round((b[k] - a[k]) * 1000 * 10_000 / LONG), n = (k) => Math.round((b[k] - a[k]) * 1000 / LONG);
      const r = { all: ms("TaskDuration"), scripts: ms("ScriptDuration"), styles: ms("RecalcStyleDuration"), layout: ms("LayoutDuration"), stylesASecond: n("RecalcStyleCount"), layoutsASecond: n("LayoutCount") };
      (said[`${wide ? "computer" : "phone"} ${name}`] ??= {})[what] = r;
      console.log(`REST ${wide ? "computer" : "phone"} ${name} | ${what}: ${r.all} ms of ten seconds (scripts ${r.scripts}, styles ${r.styles}, layout ${r.layout}), styles made ${r.stylesASecond} times a second`);
    }
  } catch (e) { console.log(`REST ${name}: stopped: ${String(e.message).split("\n")[0]}`); } finally { await c.close(); }
}
await browser.close();
writeFileSync(process.argv[2], JSON.stringify(said, null, 1));
