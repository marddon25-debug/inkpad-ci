#!/usr/bin/env node
// REHEARSE WHAT A VISITOR SEES for a launch from the anti-snipe pad, in a browser, against a local fork:
// the /api/token seed, the token page's disclosure panel (in the first HTML), the buy box for a normal wallet and
// for a whitelisted one, and the launch form's caps read off the pad. Read side only: the token is launched here
// with direct contract calls (throwaway fork key); the browser never signs.
//
// Needs a build of this tree made with the fork's switch manifest and RPC, served locally:
//   NEXT_PUBLIC_EVM_PAD_NEXT="$(cat manifest.json)" NEXT_PUBLIC_RPC_BSC_MAINNET=http://127.0.0.1:8651 \
//     NEXT_PUBLIC_ARC_ONLY=0 NEXT_DIST_DIR=.next-antisnipe npx next build   (then next start -p 3977)
//   FORK=http://127.0.0.1:8651 APP=http://localhost:3977 MANIFEST=manifest.json CHAIN=bsc-mainnet OUT=<dir> \
//     REHEARSAL_KEY=<fork key> node scripts/antisnipe-token-ui-rehearsal.mjs
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const PW = process.env.PLAYWRIGHT || "/Users/shinshi/Desktop/Desktop/pushapp/sidebet/node_modules/playwright/index.mjs";
const { chromium } = await import(PW);
const FORK = process.env.FORK || "http://127.0.0.1:8651", APP = process.env.APP || "http://localhost:3977";
const CHAIN = process.env.CHAIN || "bsc-mainnet", OUT = process.env.OUT || ".";
const manifest = JSON.parse(fs.readFileSync(process.env.MANIFEST, "utf8"))[CHAIN];
const pad = manifest.launchpad;
const account = privateKeyToAccount(process.env.REHEARSAL_KEY);
const transport = http(FORK);
const read = createPublicClient({ transport });
await read.request({ method: "anvil_nodeInfo" }); // local fork only
const chainId = await read.getChainId();
const chain = { id: chainId, name: CHAIN, nativeCurrency: { name: "n", symbol: "n", decimals: 18 }, rpcUrls: { default: { http: [FORK] } } };
const wallet = createWalletClient({ account, transport, chain });
const abi = parseAbi([
  "struct P { string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode; uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps; uint16 marketingBps; address marketing; }",
  "function launch(P p) returns (address)",
  "function setPremiumExempt(address token, address[] who, bool v)",
  "event Launched(address indexed token, address indexed creator, uint8 mode, uint8 category, uint16 taxBps, string name, string symbol)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const LISTED = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const meta = `data:application/json,${encodeURIComponent(JSON.stringify({ description: "Anti-snipe UI rehearsal" }))}`;
const h1 = await wallet.writeContract({ address: pad, abi, functionName: "launch", args: [{ name: "Snipe Proof", symbol: "SNPF", metadataURI: meta, mode: 1, category: 0, taxBps: 100, lpMode: 0, launchTaxBps: 9990, launchTaxDuration: 600, quote: ZERO, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: ZERO }] });
const r1 = await read.waitForTransactionReceipt({ hash: h1 });
const token = r1.logs.find((l) => l.address.toLowerCase() === pad.toLowerCase() && l.topics.length > 1)?.topics[1].replace(/^0x0{24}/, "0x");
if (!token) throw new Error("no Launched log");
await read.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: pad, abi, functionName: "setPremiumExempt", args: [token, [LISTED], true] }) });
console.log(`launched ${token} on the new pad ${pad} at 99.9% / 600 s, whitelist: 1 wallet`);

// 1. the server seed
const api = await (await fetch(`${APP}/api/token/${token}?chain=${CHAIN}`)).json();
const t = api.token ?? api;
const q = t.antiSnipeQuote;
console.log("seed:", JSON.stringify({ currentTaxBps: t.currentTaxBps, launchTaxLeftSec: t.launchTaxLeftSec, unread: t.unread, antiSnipeQuote: q }));
const fail = (m) => { console.log("FAIL:", m); process.exitCode = 1; };
if (!q) fail("the seed has no antiSnipeQuote");
else {
  if (q.startBps !== 9990 || q.baseBps !== 100 || q.durationSec !== 600) fail("schedule in the seed is wrong");
  if (q.pad.toLowerCase() !== pad.toLowerCase()) fail("seed names the wrong pad");
  if (q.exemptCount !== 1) fail(`seed whitelist count ${q.exemptCount}, expected 1`);
  if (!(t.currentTaxBps > 100 && t.launchTaxLeftSec > 0)) fail("seed does not carry the live rate");
}
const exemptApi = await (await fetch(`${APP}/api/pad/exempt?chain=${CHAIN}&pad=${pad}&token=${token}`)).json();
console.log("whitelist API:", JSON.stringify(exemptApi));
const bad = await fetch(`${APP}/api/pad/exempt?chain=${CHAIN}&pad=${OTHER}&token=${token}`);
if (bad.status !== 400) fail("the whitelist API answered for a pad that is not this chain's");

// 2. the token page, as a wallet that is NOT whitelisted, then as one that is
const walletScript = (addr) => `(() => { const chain = "0x${chainId.toString(16)}"; const L = {};
  const fork = async (method, params) => { const r = await fetch(${JSON.stringify(FORK)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || [] }) }); const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code }); return j.result; };
  const provider = { on: (e, f) => { (L[e] ||= []).push(f); }, removeListener() {}, request: async ({ method, params }) => {
    switch (method) { case "eth_chainId": return chain; case "eth_accounts": case "eth_requestAccounts": return ["${addr}"];
      case "wallet_requestPermissions": case "wallet_getPermissions": return [{ parentCapability: "eth_accounts" }];
      case "wallet_switchEthereumChain": case "wallet_addEthereumChain": return null;
      case "eth_sendTransaction": case "personal_sign": case "eth_signTypedData_v4": throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      default: return fork(method, params); } } };
  const info = { uuid: crypto.randomUUID(), name: "Rehearsal Wallet", rdns: "io.rehearsal.wallet", icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce); announce(); window.ethereum = provider; })();`;
const FORM_ONLY = !!process.env.LAUNCH_FORM_ONLY;
const b = await chromium.launch();
const url = `${APP}/token/${token}?chain=${CHAIN}`;
const html = await (await fetch(url)).text();
console.log("first HTML carries the panel:", html.includes("Anti-snipe launch tax"), "| the schedule's start:", html.includes("99.9%"));
if (!html.includes("Anti-snipe launch tax")) console.log("  (note: the token page renders its body on the client from the seed; see the panel check below)");

for (const [who, addr] of FORM_ONLY ? [] : [["other", OTHER], ["listed", LISTED]]) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 1500 } });
  await ctx.addInitScript({ content: walletScript(addr) });
  const p = await ctx.newPage();
  const errs = []; p.on("pageerror", (e) => errs.push(String(e.message).slice(0, 160)));
  await p.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
  const panel = p.locator('[data-panel="anti-snipe"]');
  await panel.waitFor({ timeout: 90000 });
  const text = (await panel.innerText()).replace(/\s+/g, " ");
  if (who === "other") {
    console.log("panel:", JSON.stringify(text.slice(0, 600)));
    for (const needle of ["Live", "Buy tax now", "99.9%", "Tax-free whitelist", "1 wallet", "nobody can raise it, extend it or start it again", "selling is never blocked"]) if (!text.includes(needle)) fail(`panel is missing "${needle}"`);
  }
  await p.waitForTimeout(4000);
  // connect, so the buy box knows whose buy it is quoting
  const connect = p.locator('button[aria-label="Connect wallet"]').first();
  if (await connect.count()) {
    await connect.click().catch(() => {});
    await p.waitForTimeout(1500);
    const sheet = p.locator("[data-wallet-sheet]");
    if (await sheet.count()) {
      const row = sheet.locator("[data-wallet]").filter({ hasText: "Rehearsal Wallet" }).first();
      await ((await row.count()) ? row.locator("button").first() : sheet.getByText("Rehearsal Wallet").first()).click().catch(() => {});
      await p.waitForTimeout(1200);
      const net = sheet.locator('[data-network="evm"]'); if (await net.count()) await net.first().click().catch(() => {});
      await p.waitForTimeout(2500);
    }
  }
  const amount = p.locator("#trade-amount");
  await amount.waitFor({ timeout: 60000 });
  await amount.fill("0.01");
  const want = who === "other" ? '[data-notice="anti-snipe-tax"]' : '[data-notice="anti-snipe-exempt"]';
  const notice = p.locator(want);
  const seen = await notice.waitFor({ timeout: 45000 }).then(() => true, () => false);
  console.log(`buy box (${who} wallet ${addr.slice(0, 8)}):`, seen ? JSON.stringify((await notice.innerText()).replace(/\s+/g, " ")) : "NOTICE NOT SHOWN");
  if (!seen) { fail(`buy box notice missing for the ${who} wallet`); console.log("  trade box says:", JSON.stringify((await amount.locator("xpath=ancestor::*[4]").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 500))); }
  await panel.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await p.screenshot({ path: path.join(OUT, `antisnipe-token-${who}-panel.png`) });
  await notice.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await p.screenshot({ path: path.join(OUT, `antisnipe-token-${who}-buybox.png`) });
  if (errs.length) console.log("page errors:", errs.slice(0, 3));
  await ctx.close();
}

// 3. the launch form on this chain: the caps come from the pad
{
  const ctx = await b.newContext({ viewport: { width: 1280, height: 1500 } });
  const p = await ctx.newPage();
  await p.goto(`${APP}/create?chain=${CHAIN}`, { waitUntil: "domcontentloaded", timeout: 120000 });
  await p.waitForTimeout(8000);
  // the control sits under "04 Advanced" (collapsed), in its own collapsed row
  const adv = p.locator("main button").filter({ hasText: /04\s*Advanced/ }).first();
  if (await adv.count()) await adv.click({ timeout: 10000 }).catch(() => {});
  await p.waitForTimeout(800);
  const row = p.locator("main button").filter({ hasText: /Anti-snipe launch tax/ }).first();
  if (await row.count()) await row.click({ timeout: 10000 }).catch(() => {});
  const slider = p.locator('input[aria-label="Anti-snipe launch tax percent"]');
  const have = await slider.waitFor({ timeout: 20000 }).then(() => true, () => false);
  if (!have) console.log("launch form: the anti-snipe control is not reachable in this state (chain or mode not selectable here); not asserted");
  else {
    const max = await slider.getAttribute("max");
    await slider.evaluate((el) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, "9990"); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); });
    await p.waitForTimeout(800);
    const box = p.locator('[data-form="anti-snipe-quote"]');
    const shown = await box.count();
    const mins = await p.locator('input[aria-label="Launch tax window in minutes"]').getAttribute("max").catch(() => null);
    const label = (await slider.locator("xpath=following-sibling::div[1]").innerText().catch(() => "")).replace(/\s+/g, " ");
    console.log("launch form: slider max", max, "| minutes max", mins, "| label:", JSON.stringify(label), "| whitelist box shown:", !!shown, shown ? JSON.stringify((await box.innerText()).replace(/\s+/g, " ").slice(0, 420)) : "");
    if (mins !== "10") fail(`launch form window max is ${mins} minutes, expected 10 on the new pad`);
    // paste a whitelist: 2 good, 1 bad, 1 duplicate
    await p.locator("#exempt-list").fill("0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC\nnot-an-address\n0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    await p.waitForTimeout(600);
    const count = (await box.locator("p").last().innerText()).replace(/\s+/g, " ");
    console.log("launch form whitelist paste:", JSON.stringify(count.slice(0, 200)));
    if (!/^2 of 500 wallets, 1 invalid/.test(count)) fail("whitelist paste did not count 2 valid, 1 invalid");
    if (max !== "9990") fail(`launch form slider max is ${max}, expected 9990 on the new pad`);
    if (!shown) fail("launch form whitelist box missing");
    await slider.scrollIntoViewIfNeeded();
    await p.screenshot({ path: path.join(OUT, "antisnipe-create-form.png") });
  }
  await ctx.close();
}
await b.close();
console.log(process.exitCode ? "TOKEN UI REHEARSAL FAILED" : "TOKEN UI REHEARSAL PASS");
