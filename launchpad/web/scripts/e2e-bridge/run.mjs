// Bridge e2e in a real browser: MetaMask-shaped wallet (evm-shim.mjs) on anvil forks (forks.mjs),
// the app on :3112 (launch config launchpad-web-bridgefork). Each scenario: connect, pick the
// network + token, amount, take the selected route, sign everything, and verify on the fork.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire("/Users/shinshi/Desktop/Desktop/pushapp/tenor/web/package.json");
const { chromium } = require("playwright");
const CFG = JSON.parse(fs.readFileSync(new URL("./forks.json", import.meta.url), "utf8"));
const SN = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const NATIVE = "0x0000000000000000000000000000000000000000";
const S = [
  ["BSC", "USDT direct (18 dec)", "0x55d398326f99059fF775485246999027B3197955", "20"],
  ["BSC", "BNB swap first", NATIVE, "0.03"],
  ["BSC", "CAKE swap first", "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", "10"],
  ["BSC", "USDT more than balance", "0x55d398326f99059fF775485246999027B3197955", "5000", "short"],
  ["Base", "ETH direct native", NATIVE, "0.006"],
  ["Base", "USDC direct (6 dec)", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "20"],
  ["Base", "AERO swap first", "0x940181a94A35A4569E4529A3CDfB74e38FD98631", "30"],
  ["Arbitrum One", "USDC direct", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "20"],
  ["Arbitrum One", "ETH direct native", NATIVE, "0.006"],
  ["Arbitrum One", "ARB swap first", "0x912CE59144191C1204E64559FE8253a0e49E6548", "60"],
  ["Ethereum", "USDT direct (approve quirk token)", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "25"],
  ["Ethereum", "ETH direct native", NATIVE, "0.01"],
  ["Ethereum", "LINK swap first", "0x514910771AF9Ca656af840dff83E8264EcF986CA", "2"],
  ["Polygon", "USDC direct", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "20"],
  ["Polygon", "POL swap first", NATIVE, "100"],
  ["Optimism", "ETH direct native", NATIVE, "0.006"],
  ["Optimism", "OP swap first", "0x4200000000000000000000000000000000000042", "40"],
  ["Avalanche", "USDC direct", "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", "20"],
  ["Avalanche", "AVAX swap first", NATIVE, "2"],
  ["Gnosis", "xDAI swap first (Relay)", NATIVE, "25"],
  ["Cronos", "CRO hop to hub (Relay)", NATIVE, "400", "hub"],
];
const only = process.argv[2] ? new RegExp(process.argv[2], "i") : null;
const shimJs = await (await fetch("http://127.0.0.1:3996/w.js", { headers: { origin: "http://127.0.0.1:3112" } })).text();
const browser = await chromium.launch();
const results = [];
for (const [net, label, token, amount, mode] of S) {
  if (only && !only.test(`${net} ${label}`)) continue;
  await fetch("http://127.0.0.1:3996/reset");
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 1100 } });
  await ctx.addInitScript(shimJs);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(e.message.slice(0, 200)));
  page.on("console", (m) => { if (m.text().startsWith("[bridge]")) errs.push(m.text().slice(0, 600)); });
  const t0 = Date.now();
  let outcome = "", detail = "", stepName = "load";
  const st = (n) => { stepName = n; };
  try {
    await page.goto("http://127.0.0.1:3112/starknet#bridge", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.waitForSelector('[aria-label="Amount"]', { timeout: 90000 });
    await page.waitForTimeout(1500);
    st("connect"); await page.getByRole("button", { name: /^Connect wallet$/ }).last().click();
    st("metamask"); await page.getByRole("button", { name: /^MetaMask$/ }).first().click();
    await page.waitForFunction(() => /0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}/.test(document.body.innerText), null, { timeout: 20000 });
    st("network");
    await page.waitForFunction(() => /[2-9][0-9] networks/.test(document.querySelector('[aria-label="Pick a network"]')?.textContent ?? ""), null, { timeout: 60000 });
    await page.locator('[aria-label="Pick a network"]').first().click();
    await page.fill('input[placeholder="Search networks"]', net);
    const picked = await page.evaluate((name) => {
      const box = document.querySelector('input[placeholder="Search networks"]')?.parentElement;
      const b = [...(box?.querySelectorAll("button") ?? [])].find((x) => x.textContent.trim() === name);
      b?.click();
      return !!b;
    }, net);
    if (!picked) throw new Error(`network ${net} not in the picker`);
    await page.waitForTimeout(1500);
    for (let k = 0; k < 5; k++) {
      await page.fill('input[placeholder^="Starknet address"]', SN);
      await page.waitForTimeout(400);
      if ((await page.inputValue('input[placeholder^="Starknet address"]')) === SN) break;
    }
    st("token");
    await page.locator('[aria-label="Amount"]').locator("xpath=..").locator("button").first().click();
    const dlg = page.locator('[role="dialog"]');
    await dlg.locator("input").fill(token);
    const sym = label.split(" ")[0];
    await page.waitForFunction((s) => [...(document.querySelector('[role="dialog"]')?.querySelectorAll("button") ?? [])].slice(1).some((b) => b.textContent.trim().toLowerCase().startsWith(s.toLowerCase())) && document.querySelectorAll('[role="dialog"] button').length < 12, sym, { timeout: 30000 });
    await page.evaluate((s) => [...document.querySelector('[role="dialog"]').querySelectorAll("button")].slice(1).find((b) => b.textContent.trim().toLowerCase().startsWith(s.toLowerCase())).click(), sym);
    await page.waitForTimeout(800);
    await page.fill('[aria-label="Amount"]', amount);
    const box = page.locator('[aria-label="Amount"]').locator("xpath=ancestor::div[contains(@class,'space-y-3')][1]");
    if (mode === "short") {
      await page.waitForFunction(() => /Not enough|Keep some/.test(document.body.innerText), null, { timeout: 60000 });
      outcome = "PASS"; detail = "blocked: " + (await box.innerText()).match(/(Not enough [^\n]+|Keep some [^\n]+)/)?.[0];
    } else {
      await page.waitForSelector('[role="radiogroup"]', { timeout: 90000 }).catch(async () => { throw new Error("no routes: " + (await box.innerText()).replace(/\n+/g, " | ").slice(-200)); });
      // Like a MetaMask-only user: if the leading route needs a Starknet wallet, take the best one
      // that doesn't (the next route that shows a Bridge button).
      const btn = page.getByRole("button", { name: /^Bridge [\d.]/ });
      const radios = page.locator('[role="radio"]');
      for (let k = 0; k < (await radios.count()) && !(await btn.count()); k++) { await radios.nth(k).click(); await page.waitForTimeout(400); }
      const routeTxt = (await page.locator('[role="radio"][aria-checked="true"]').innerText()).replace(/\n+/g, " ");
      if (!(await btn.isEnabled())) throw new Error("bridge button disabled: " + (await btn.innerText()));
      await btn.click();
      const target = mode === "hub" ? /arriving on the hub/ : /bridging…/;
      await page.waitForFunction((re) => new RegExp(re).test(document.querySelector("ol")?.parentElement?.innerText ?? "") || /would fail|failed|reverted|Cancelled|nothing was sent/i.test(document.querySelector("ol")?.parentElement?.innerText ?? ""), target.source, { timeout: 240000 });
      const runTxt = (await page.locator("ol").locator("xpath=..").innerText()).replace(/\n+/g, " | ");
      const log = await (await fetch("http://127.0.0.1:3996/log")).json();
      const sends = log.filter((e) => e.method === "eth_sendTransaction");
      const bad = sends.filter((e) => !/^0x[0-9a-f]{64}$/.test(String(e.out)) || e.sim !== "ok");
      const previews = sends.map((e) => (e.preview?.length ? `${e.preview.length} transfer(s)` : JSON.parse(e.params)[0].value && JSON.parse(e.params)[0].value !== "0x0" ? "native send" : "NO PREVIEW"));
      outcome = target.test(runTxt) && !bad.length ? "PASS" : "FAIL";
      detail = `route [${routeTxt.slice(0, 70)}] | ${sends.length} tx: ${previews.join(", ")}${bad.length ? " | BAD " + JSON.stringify(bad.map((b) => [b.out, b.sim])) : ""}${outcome === "FAIL" ? " | " + runTxt.slice(0, 300) : ""}`;
    }
  } catch (e) {
    outcome = "FAIL";
    detail = `[${stepName}] ` + String(e.message).split("\n")[0].slice(0, 300);
    await page.screenshot({ path: `fail-${net}-${label.replace(/\W+/g, "_")}.png` }).catch(() => {});
    const run = await page.locator("ol").locator("xpath=..").innerText().catch(() => "");
    const log = await (await fetch("http://127.0.0.1:3996/log")).json();
    detail += ` | run: ${run.replace(/\n+/g, " | ").slice(0, 300)} | wallet: ${log.slice(-6).map((e) => `${e.method}${e.out ? "->" + String(e.out).slice(0, 60) : ""}${e.sim ? " sim:" + e.sim.slice(0, 80) : ""}`).join(" ; ")}`;
  }
  if (errs.length && outcome !== "PASS") detail += " | console: " + errs.join(" ; ");
  const line = `${outcome} ${net} / ${label} (${Math.round((Date.now() - t0) / 1000)}s): ${detail}`;
  console.log(line);
  results.push(line);
  await ctx.close();
}
await browser.close();
console.log(`\n${results.filter((r) => r.startsWith("PASS")).length}/${results.length} passed`);
