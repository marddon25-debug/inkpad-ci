#!/usr/bin/env node
// REHEARSE THE REAL /owner "ANTI-SNIPE PAD" CARD IN A BROWSER, against a local fork, as the owner would use it:
// connect the owner wallet -> pick the chain -> read the plan and the gas estimate -> press Deploy -> one wallet
// confirm per step -> the on-chain checks -> the switch manifest. Nothing touches a real chain and no key exists:
// the fork impersonates the owner address, and the injected wallet hands every transaction to the fork unsigned.
//
//   anvil --fork-url <chain rpc> --port 8651                       # in another shell
//   NEXT_DIST_DIR=.next-antisnipe npx next start -p 3977           # a production build of this tree
//   FORK=http://127.0.0.1:8651 APP=http://127.0.0.1:3977 CHAIN=bsc-mainnet OUT=<dir> node scripts/owner-pad-ui-rehearsal.mjs
//
// The page's own RPC reads for that chain are answered by the fork too (request interception), so what the card
// reads is what its transactions changed. Playwright is borrowed from a sibling project (PLAYWRIGHT=<path>).
import fs from "node:fs";
import path from "node:path";

const PW = process.env.PLAYWRIGHT || "/Users/shinshi/Desktop/Desktop/pushapp/sidebet/node_modules/playwright/index.mjs";
const { chromium } = await import(PW);
const FORK = process.env.FORK || "http://127.0.0.1:8651";
const APP = process.env.APP || "http://127.0.0.1:3977";
const CHAIN = process.env.CHAIN || "bsc-mainnet";
const OUT = process.env.OUT || ".";
const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
/** Hosts whose JSON-RPC the page uses for the chain under rehearsal: answered by the fork instead. */
const RPC_HOSTS = { "bsc-mainnet": /bsc|bnb|binance/i, robinhood: /robinhood/i }[CHAIN];
if (!RPC_HOSTS) throw new Error(`CHAIN ${CHAIN}: add its RPC host pattern`);

const rpc = async (method, params = []) => {
  const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
await rpc("anvil_nodeInfo"); // refuses anything that is not a local fork
const chainHex = await rpc("eth_chainId");
await rpc("anvil_impersonateAccount", [OWNER]);
await rpc("anvil_setBalance", [OWNER, "0xde0b6b3a7640000"]); // 1 coin of fork gas
console.log(`fork chain ${parseInt(chainHex, 16)}; owner impersonated and funded on the fork only`);

// The injected wallet: an EIP-6963 + window.ethereum provider that IS the owner account. Signing requests are
// refused (the card needs none); eth_sendTransaction goes to the fork, which accepts it for the impersonated account.
const wallet = `(() => {
  const FORK = ${JSON.stringify(FORK)}, OWNER = ${JSON.stringify(OWNER)}; let chain = ${JSON.stringify(chainHex)};
  window.__TWLOG = []; const listeners = {};
  const emit = (ev, v) => (listeners[ev] || []).forEach((f) => f(v));
  const fork = async (method, params) => { const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params || [] }) }); const j = await r.json(); if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; } return j.result; };
  const provider = {
    isTestWallet: true,
    on: (ev, f) => { (listeners[ev] ||= []).push(f); }, removeListener: (ev, f) => { listeners[ev] = (listeners[ev] || []).filter((x) => x !== f); },
    request: async ({ method, params }) => {
      window.__TWLOG.push(method);
      switch (method) {
        case "eth_chainId": return chain;
        case "net_version": return String(parseInt(chain, 16));
        case "eth_accounts": case "eth_requestAccounts": return [OWNER];
        case "wallet_requestPermissions": case "wallet_getPermissions": return [{ parentCapability: "eth_accounts" }];
        case "wallet_switchEthereumChain": if (params[0].chainId.toLowerCase() !== chain) { const e = new Error("the rehearsal wallet only has the forked chain"); e.code = 4902; throw e; } return null;
        case "wallet_addEthereumChain": return null;
        case "eth_sendTransaction": { const tx = { ...params[0], from: OWNER }; delete tx.maxFeePerGas; delete tx.maxPriorityFeePerGas; delete tx.gasPrice; window.__TXS = (window.__TXS || 0) + 1; return fork("eth_sendTransaction", [tx]); }
        case "personal_sign": case "eth_signTypedData_v4": case "eth_sign": { const e = new Error("User rejected the request."); e.code = 4001; throw e; }
        default: return fork(method, params);
      }
    },
  };
  const info = { uuid: crypto.randomUUID(), name: "Rehearsal Wallet", rdns: "io.rehearsal.wallet", icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Crect width='10' height='10' rx='2' fill='%2399f'/%3E%3C/svg%3E" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce); announce();
  window.ethereum = provider;
})();`;

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 1400 } });
await ctx.addInitScript({ content: wallet });
// the page's own reads for this chain -> the fork
let rerouted = 0;
await ctx.route("**/*", async (route) => {
  const req = route.request();
  const u = new URL(req.url());
  if (req.method() === "POST" && !/^(127\.0\.0\.1|localhost)$/.test(u.hostname) && RPC_HOSTS.test(u.hostname) && (req.postData() || "").includes('"jsonrpc"')) {
    rerouted++;
    const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: req.postData() });
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: await r.text() });
  }
  return route.continue();
});
const p = await ctx.newPage();
const errors = [];
p.on("pageerror", (e) => errors.push(String(e.message).slice(0, 200)));
const shot = (n) => p.screenshot({ path: path.join(OUT, `owner-pad-${CHAIN}-${n}.png`), fullPage: false });
const card = p.locator('[data-card="evm-pad-deploy"]');

await p.goto(`${APP}/owner`, { waitUntil: "domcontentloaded", timeout: 120000 });
await card.waitFor({ timeout: 60000 });
await card.scrollIntoViewIfNeeded();
console.log("card copy:", JSON.stringify((await card.locator("p").first().innerText()).replace(/\s+/g, " ")));
await p.waitForTimeout(3000); // hydration, as below
await card.locator("select").selectOption(CHAIN);
// connect: the card shows the site's Connect button until a wallet is connected (a wallet that already answers
// eth_accounts may be picked up on its own, so wait for either the plan or the button)
const planShown = () => card.getByText("1. What the new pad will be").waitFor({ timeout: 20000 }).then(() => true, () => false);
if (!(await planShown())) {
  console.log("card state:", JSON.stringify((await card.innerText()).slice(-300)));
  const connect = card.locator("button").filter({ hasText: /connect/i }).first();
  if (await connect.count()) await connect.click();
  else await p.locator('button[aria-label="Connect wallet"]').first().click();
  await p.waitForTimeout(1500);
  const sheet = p.locator("[data-wallet-sheet]");
  if (await sheet.count()) {
    const row = sheet.locator("[data-wallet]").filter({ hasText: "Rehearsal Wallet" }).first();
    const btn = (await row.count()) ? row.locator("button").first() : sheet.getByText("Rehearsal Wallet").first();
    await btn.click();
    await p.waitForTimeout(1200);
    const net = sheet.locator('[data-network="evm"]');
    if (await net.count()) await net.first().click();
  }
}
await card.getByText("1. What the new pad will be").waitFor({ timeout: 90000 });
await card.getByText(/2\. Gas estimate/).waitFor({ timeout: 90000 });
await shot("1-plan-and-gas");
console.log("plan + gas shown before any transaction:", JSON.stringify((await card.getByText(/Estimated total/).locator("..").innerText()).replace(/\s+/g, " ")));
if ((await p.evaluate(() => window.__TXS || 0)) !== 0) throw new Error("a transaction was sent before Deploy was pressed");

const t0 = Date.now();
await card.getByRole("button", { name: /3\. (Deploy the pad|Continue the deploy)/ }).click();
// the checks appear only after every step landed
await card.getByText(/4\. On-chain checks/).waitFor({ timeout: 600000 });
await p.waitForTimeout(1500);
const txs = await p.evaluate(() => window.__TXS || 0);
const checksText = (await card.getByText(/4\. On-chain checks/).innerText()).trim();
console.log(`deploy: ${txs} wallet transactions in ${((Date.now() - t0) / 1000).toFixed(0)} s; ${checksText}`);
await card.scrollIntoViewIfNeeded();
await shot("2-checks");
const fails = await card.locator("span.text-down", { hasText: "Fail" }).count();
const manifest = await card.locator("pre").first().innerText().catch(() => "");
const verified = await card.getByText("Verified", { exact: true }).count();
await card.locator("pre").first().scrollIntoViewIfNeeded().catch(() => {});
await shot("3-switch");
fs.writeFileSync(path.join(OUT, `owner-pad-${CHAIN}-manifest.json`), manifest || "{}");
console.log("failed checks:", fails, "| Verified badge:", verified, "| RPC calls answered by the fork:", rerouted, "| page errors:", errors.length ? errors : "none");
console.log("switch manifest shown:", manifest.replace(/\s+/g, " ").slice(0, 400));

// reload: the card must find the deploy finished (resume from the chain + its saved addresses), send nothing more
await p.reload({ waitUntil: "domcontentloaded" });
await card.waitFor({ timeout: 60000 });
await p.waitForTimeout(5000); // let the page hydrate: a select changed before that is not seen by React
await card.locator("select").selectOption(CHAIN);
await card.getByText(/2\. Gas estimate \(0 transactions left\)/).waitFor({ timeout: 45000 }).catch(async () => {
  console.log("after reload, card says:", JSON.stringify((await card.innerText()).replace(/\s+/g, " ").slice(-700)));
  console.log("saved state:", await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("evmPadDeploy")).map((k) => k + "=" + localStorage.getItem(k).slice(0, 120))));
  throw new Error("resume check failed");
});
const txs2 = await p.evaluate(() => window.__TXS || 0);
console.log("after reload: 0 transactions left, nothing re-sent:", txs2 === 0);
await b.close();
const m = manifest ? JSON.parse(manifest) : {};
if (fails || !verified || !m[CHAIN]?.launchpad || txs2 !== 0) { console.log("UI REHEARSAL FAILED"); process.exit(1); }
console.log("UI REHEARSAL PASS");
