// inkpad-live-look.mjs: a browser without a wallet looks at the live site: every page on a phone and on a computer, what the
// terminal opens with, and whether tokens that take most of the money are still sold. Reads only: it types an amount into the
// trade box to see the price, and presses nothing that could send anything (there is no wallet in this browser).
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";
// live = only tell; one = what the protective update brings must be there; two = what the one after it brings, too; three = the faster version
const WHICH = "three";
const SITE = "https://inklauncher.fun", B = `${SITE}/launchpad`;
// [name, address, is it sold: with update one, with update two, with update three]: true = Buy is on, false = Buy is off or the buy is
// blocked, "off" = Buy is off, "warned" = off, blocked, or on with a note about the loss beside it, null = only tell
const TOKENS = [
  ["a copy of $I/ACC", "0x321c7ebad5730981235cca5ae6c92c414798487a", "warned", "warned", "warned"],
  ["$HELIOS", "0x96af7312e1738eac77c41a6d4a1b8dab9c4dc280", false, true, true],
  ["$IINK", "0x9e46c3be1376edf31ddc2a4141b264731c2f6683", true, true, true],
  ["$SQUID", "0xd2041d0186daa6d7f0452b53e2b0fc4f3daaa857", false, true, true],
  ["$HKT", "0xcf010ba185fd6ee6027b141e2c32614d673f8258", true, true, true],
  ["$kHYPE", "0xad09cd20e513e4d8cb78036f77ab9afde8555929", true, true, true],
  ["$INKLAUNCH", "0x17057D3237Fb4848aF4b5822300b90eb253f7beF", true, true, true],
  ["$WIZARDS", "0x8118bc8445abe90b340ef8f52360163b8ab5a8f3", "warned", false, false],
  ["$TSTRAT", "0x6658a4c63d0cc8dcb7998f6282da3194f878d108", null, false, false],
  ["$TEMPLARS", "0x63e52e59014a9481fc1ca2ce86bc8df6573bb6c3", null, false, false],
  // (launched on 2026-12-26 at 02:30 and 01:00 UTC, of the same make as the three before them)
  ["$CIC", "0x716641361a88a78823de67577f28bd405d773348", null, null, false],
  ["$INKIES", "0x087a716a9cc724ff77873aa2843402019ac024dc", null, null, false],
];
const PAGES = ["", "/terminal", "/launch", "/bundle", "/airdrop", "/bridge", "/portfolio", "/tools", "/docs", ...(WHICH === "two" || WHICH === "three" ? ["/wallets"] : [])];
let ok = 0, no = 0;
const check = (good, what) => { if (good) ok++; else no++; console.log(`${good ? "PASS" : "FAIL"} ${what}`); };
const note = (what) => console.log(`     ${what}`), pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await pause(500)) { const x = await fn().catch(() => null); if (x) return x; } return null; };
mkdirSync("shots", { recursive: true });
const health = await fetch(`${B}/api/health`).then((r) => r.json()).catch(() => ({}));
console.log(`build of the live site: ${health.build ?? "-"} (looked for: ${WHICH})`);
// nobody should have to wait for a server that has just started: the list is asked for before anybody looks
for (let i = 0; i < 3; i++) { const t0 = Date.now(), r = await fetch(`${B}/api/ink-market`).then((x) => x.json()).catch(() => null); note(`the list: ${r?.rows?.length ?? "-"} tokens after ${((Date.now() - t0) / 1000).toFixed(1)} s${r?.part ? ", not complete yet" : ""}`); if (r && !r.part) break; await pause(20_000); }

const browser = await chromium.launch();
try {
  for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["computer", { width: 1440, height: 900 }]]) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...(size === "phone" ? { hasTouch: true, isMobile: true } : {}) }), page = await ctx.newPage(), errors = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
    for (const p of PAGES) {
      errors.length = 0;
      const r = await page.goto(`${B}/ink${p}`, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch((e) => ({ status: () => String(e).slice(0, 90) }));
      await pause(p === "/terminal" ? 9_000 : 4_000);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth).catch(() => -1), title = await page.title().catch(() => "-");
      check(r.status() === 200 && errors.length === 0 && wide <= 1, `${size} /ink${p}: ${r.status()}, "${title.slice(0, 60)}", ${errors.length} errors${errors.length ? ` (${errors[0]})` : ""}${wide > 1 ? `, ${wide} px too wide` : ""}`);
      await page.screenshot({ path: `shots/${size}${p.replace("/", "-") || "-home"}.png` }).catch(() => {});
      if (p === "/terminal") {
        const rows = await page.locator("[data-ink-term-row]").evaluateAll((x) => x.slice(0, 12).map((n) => `${(n.textContent || "").trim().replace(/\s+/g, " ").slice(0, 26)}${n.querySelector("[data-ink-trap]") ? " [marked]" : ""}`)).catch(() => []);
        note(`${size}: the terminal has ${await page.locator("[data-ink-term-row]").count().catch(() => 0)} rows; the first: ${rows.slice(0, 6).join(" | ") || "-"}`);
        note(`${size}: opened with ${(await page.locator("[data-ink-token]").first().getAttribute("data-ink-token").catch(() => null)) ?? "-"}`);
        if (WHICH === "three" && size === "computer") check(rows.length > 0 && !rows.some((x) => /487a/.test(x) && !/marked/.test(x)), "the copy of $I/ACC does not stand unmarked among the first twelve of the terminal");
      }
      if (p === "/bundle" && size === "computer") {
        const rule = (await fetch(`${B}/ink/bundle`)).headers.get("content-security-policy") ?? "", strict = /connect-src/.test(rule) && !/connect-src[^;]*\*[ ;]/.test(rule);
        if (WHICH === "live") note(`the Bundler's page rule names the addresses it may talk to: ${strict ? "yes" : "no"}`); else check(strict, "the Bundler's page may only talk to the addresses named in its rule");
      }
    }
    for (const [name, address, one, two, three] of size === "phone" ? TOKENS.slice(0, 2) : TOKENS) {
      errors.length = 0;
      const r = await page.goto(`${B}/ink/token/${address}`, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch((e) => ({ status: () => String(e).slice(0, 90) }));
      const box = page.locator("#trade-amount").first(), shut = page.locator("[data-ink-closed]").first(), none = page.locator("[data-ink-no-trade]").first(), stop = page.locator("[data-ink-loss]").first();
      const words = async (l) => ((await l.count()) && (await l.isVisible()) ? (await l.innerText()).trim().replace(/\s+/g, " ").slice(0, 220) : "");
      // (everything said beside the box, the small lines too)
      const said = async () => [...new Set((await page.locator('#trade-panel [role="alert"], #trade-panel [role="note"], [data-ink-warn]').allInnerTexts().catch(() => [])).map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean))].join(" | ").slice(0, 330) || "nothing said";
      await until(async () => (await box.count()) || (await none.count()), 40_000);
      if (await box.count()) await box.fill("0.01").catch(() => {});
      const seen = await until(async () => { const a = (await words(shut)) || (await words(none)); if (a) return { sold: false, says: a }; if ((await page.locator('#trade-panel[data-priced="yes"]').count())) { await pause(3_000); const again = await words(shut); return again ? { sold: false, says: again } : { sold: true, says: await said() }; } return null; }, 60_000);
      const line = `${size} ${name} ${address.slice(0, 8)}: ${!seen ? "nothing to be seen after a minute" : seen.sold ? `Buy is on for 0.01 ETH (${seen.says})` : `Buy is off ("${seen.says}")`}`, want = WHICH === "three" ? three : WHICH === "two" ? two : one, NOTE = /moves the price against you|lose about|worth of|blocked/;
      if (WHICH === "live" || want === null) note(line); else check(!!seen && r.status() === 200 && errors.length === 0 && (want === "warned" ? !seen.sold || NOTE.test(seen.says) : want === "off" ? !seen.sold : seen.sold === want || (want === false && /blocked/.test(seen.says))), `${line}${errors.length ? `, error: ${errors[0]}` : ""}`);
      if (seen?.sold && name === "$HKT" && size === "computer") {
        await box.fill("60"); const w = await until(async () => { const x = await words(stop); return x || null; }, 30_000);
        if (WHICH === "live") note(`60 ETH of it: ${w ?? await said()}`); else check(/blocked|moves the price against you|lose about/.test(w ?? ""), `60 ETH of it is blocked or asked about ("${w ?? "nothing said"}")`);
      }
      await page.screenshot({ path: `shots/${size}-token-${address.slice(0, 6)}.png` }).catch(() => {});
    }
    await ctx.close();
  }
} finally { await browser.close(); }
console.log(`${ok} passed, ${no} failed`);
process.exit(no ? 1 : 0);
