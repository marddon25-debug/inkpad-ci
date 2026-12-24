// Buying on Ink with what a wallet holds on Base, in a real browser, CI only (GitHub Actions): paid on one fork, bought on the
// other.
//
// A wallet without ETH on Ink can pay from another network: it confirms one payment there, and Relay runs the pad's own buy
// here, with that wallet as the one who gets the tokens. The site's server asks Relay and checks its answer, so Relay has to
// be played for the server: the site is started with ci/relay-stand-in.mjs and asks the little server in this file. The rest is
// real: Relay's own contract on Base takes the payment, its order is hashed as it hashes them, and the calls of the order run
// on Ink in one transaction of somebody else, as Relay's do.
//
// What it proves, read on the chains and not on the page: the wallet is asked once, for what the page says, and pays Relay's
// own contract for the order that was checked; a token is "Bought" only when it is in the wallet, and stands in the list under
// the buyer's name; a payment outlives a reload and holds back a second one; an order that would pay or serve somebody else
// never reaches the wallet; a no and a dearer price cost nothing; an answer that is lost is looked for; a refund is called one;
// what comes along for the network's fee is enough to sell again.
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import { BASE, emptyChain, giveUsdc, INK, nodeOf, SHIM, USDC, waitFor } from "./inkpad-bridge-e2e.mjs";
const require = createRequire(`${process.cwd()}/package.json`);
const { decodeFunctionData, encodeFunctionData, formatEther, hashStruct, keccak256, numberToHex, padHex, parseAbi, parseEther } = require("viem");

// addresses that belong to nobody (made out of sentences): the forks move their money without a key
export const WHO = "0x353CA36af0fafFb1D3ABd9001D79862C7492f675", PHONE = "0xB493D0d2D877C80C7caA53ed104c51B8dC8Be1f1", STRANGER = "0x864b63DCD5bf91cf68543E4Ae430dD9bEDAA41F5", CARRIER = "0x0a02CCc031763fAfc6a54cdDeD25D6e4105A7b5f";
// two tokens of the live pad: one with its own pool, one on its curve; and the wallet the site's fee goes to
const POOL_TOKEN = "0x99C7A1C652Ee73379b0292318603de5636187743", CURVE_TOKEN = "0x432736fBdE322595f8CbAfa9EC4947aD96611d1B", FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
const ZERO = `0x${"0".repeat(40)}`, WETH = "0x4200000000000000000000000000000000000006", MULTICALL = "0xcA11bde05977b3631167028862bE2a173976CA11";
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(), word = (v) => BigInt(v).toString(16).padStart(64, "0");
/** What comes along for a wallet that has no ETH on Ink. */
const ALONG = 300_000_000_000_000n;

// ---- Relay's server, as it answered on 2026-12-22 ---------------------------------------------------------------------------------
const DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31", ROUTER = "0x0729e2a4716d9f7dd17858d5d504426d228697f7", SOLVER = "0xf70da97812cb96acdf810712aa562db8dfa3dbef";
const NAME = { [INK]: "ink", [BASE]: "base" };
const CHAINS = [[INK, "0xe2035a0d568dec7f37b3267823cd9c919e744594", "0x7f4babd2c7d35221e72ab67ea72cba99573a0089"], [BASE, "0x0000000000002bdbf1bf3279983603ec279cc6df", "0xa5f565650890fba1824ee0f21ebbbf660a179934"]].map(([id, multicaller, relayReceiver]) => ({
  id, name: NAME[id], displayName: NAME[id], vmType: "evm", depositEnabled: true, disabled: false, currency: { symbol: "ETH", decimals: 18 },
  contracts: { multicall3: MULTICALL, multicaller, relayReceiver, erc20Router: ROUTER, approvalProxy: "0x5567954cd026cebfe486062cb75848e0f1c12e58" }, protocol: { v2: { chainId: NAME[id], depository: DEPOSITORY } },
}));
const fields = (s) => s.split(", ").map((x) => { const [type, name] = x.split(" "); return { name, type }; });
const ORDER = {
  Order: fields("string version, string solverChainId, address solver, uint256 salt, Input[] inputs, Output output, Fee[] fees"),
  Input: fields("InputPayment payment, InputRefund[] refunds"),
  InputPayment: fields("string chainId, bytes currency, uint256 amount, uint256 weight"),
  InputRefund: fields("string chainId, bytes recipient, bytes currency, uint256 minimumAmount, uint32 deadline, bytes extraData"),
  Output: fields("string chainId, OutputPayment[] payments, uint32 deadline, bytes[] calls, bytes extraData"),
  OutputPayment: fields("bytes recipient, bytes currency, uint256 minimumAmount, uint256 expectedAmount"),
  Fee: fields("string recipientChainId, bytes recipient, string currencyChainId, bytes currency, uint256 amount"),
};
const small = (x) => (Array.isArray(x) ? x.map(small) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, small(v)])) : typeof x === "string" && x.startsWith("0x") ? x.toLowerCase() : x);
/** The number of an order is its hash: the payment carries nothing else. */
const numberOf = (order) => hashStruct({ types: ORDER, primaryType: "Order", data: small(order) });
/** One call as an order carries it: where to, where the data begins, the value, and (behind one more word) the data. */
const callOf = (t) => { const d = t.data.slice(2), n = d.length / 2; return `0x${word(t.to)}${word(96)}${word(t.value)}${word(32)}${word(n)}${d.padEnd(Math.ceil(n / 32) * 64, "0")}`; };

/** How it answers at the moment. `dear`: what it takes for 100,000 delivered. `spoil`: what is wrong with its answers. `asked`: the
 *  orders it has named, by number. `status`: what became of them. `tired`: whose address has had its share of quotes, the site's
 *  and the visitor's own (its prices have no such end). `price`: the last price it gave. `told`: who asked it for what. */
export const relayState = () => ({ dear: 102_000n, spoil: null, quotes: 0, prices: 0, asked: new Map(), status: new Map(), salt: 0, tired: { site: false, page: false }, price: null, told: [] });
/** Its answer to a question (EXACT_OUTPUT: so much is to arrive, and `txs` are to run there with it; EXACT_INPUT: so much is paid).
 *  `look`: only the figures were asked for, no order. */
export function relayAnswer(R, q, look = false) {
  if (look) R.prices++; else R.quotes++;
  const from = Number(q.originChainId), to = Number(q.destinationChainId), native = q.originCurrency === ZERO, gives = q.tradeType === "EXACT_INPUT", out = gives ? (BigInt(q.amount) * 100_000n) / R.dear : BigInt(q.amount), least = gives ? out - out / 500n : out, bad = (what) => R.spoil === what;
  if (!NAME[from] || !NAME[to] || !(gives ? native : q.tradeType === "EXACT_OUTPUT")) return { status: 400, body: { message: "no routes found", errorCode: "NO_SWAP_ROUTES_FOUND" } };
  // ($3,000 for an ETH, where it is paid in dollars of six digits)
  const paid = gives ? BigInt(q.amount) : native ? (out * R.dear) / 100_000n : (out * R.dear * 3_000n) / (100_000n * 10n ** 12n) + 1n, till = Math.floor(Date.now() / 1000) + 7 * 86_400, extraData = padHex(ROUTER, { size: 32 });
  const txs = (q.txs ?? []).map((t, i, l) => (bad("buyer") && i === l.length - 1 ? { ...t, to: same(t.to, q.recipient) ? STRANGER : t.to, data: t.data.toLowerCase().replaceAll(q.recipient.slice(2).toLowerCase(), STRANGER.slice(2).toLowerCase()) } : t));
  const order = {
    version: "v1", solverChainId: "base", solver: SOLVER, salt: keccak256(numberToHex(++R.salt, { size: 32 })),
    inputs: [{
      payment: { chainId: NAME[from], currency: q.originCurrency, amount: String(paid), weight: "1" },
      refunds: [{ chainId: NAME[from], recipient: bad("refund") ? STRANGER : q.user, currency: q.originCurrency, minimumAmount: "0", deadline: till, extraData }, { chainId: NAME[to], recipient: q.recipient, currency: q.destinationCurrency, minimumAmount: "0", deadline: till, extraData }],
    }],
    // (with calls to run Relay's own router is paid, without them the receiver)
    output: { chainId: NAME[to], payments: [{ recipient: bad("receiver") ? STRANGER : txs.length ? ROUTER : q.recipient, currency: q.destinationCurrency, minimumAmount: String(least), expectedAmount: String(out) }], calls: txs.map(callOf), deadline: till, extraData },
    fees: [],
  };
  const id = numberOf(order), named = bad("number") ? keccak256(id) : id;
  const pays = { from: q.user, to: bad("contract") ? STRANGER : DEPOSITORY, value: native ? String(bad("amount") ? paid * 2n : paid) : "0", chainId: from, data: native ? `0x49290c1c${word(q.user)}${named.slice(2)}` : `0xe8017952${word(q.user)}${word(q.originCurrency)}${word(paid)}${named.slice(2)}` };
  const step = (name, data) => ({ id: name, kind: "transaction", requestId: id, items: [{ status: "incomplete", data }] });
  const steps = [...(native ? [] : [step("approve", { from: q.user, to: q.originCurrency, value: "0", chainId: from, data: `0x095ea7b3${word(DEPOSITORY)}${word(paid)}` })]), step("deposit", pays)];
  if (look) R.price = { ...q, paid, out }; else if (!R.spoil) R.asked.set(id, { ...q, paid, out });
  const usd = (wei) => String((Number(wei) / 1e18) * 3_000), coin = (chainId, address, usdc) => ({ chainId, address, symbol: usdc ? "USDC" : "ETH", decimals: usdc ? 6 : 18 });
  return { status: 200, body: {
    ...(look ? {} : { steps, protocol: { v2: { orderId: id, orderData: order } } }),
    fees: { gas: { amount: "218155148919", amountUsd: "0.0003" }, relayer: { amount: "0", amountUsd: "0.02" }, app: { amount: "0", amountUsd: "0" } },
    details: {
      recipient: q.recipient, timeEstimate: 1, currencyIn: { currency: coin(from, q.originCurrency, !native), amount: String(paid), amountUsd: usd((out * R.dear) / 100_000n), minimumAmount: String(paid) },
      currencyOut: { currency: coin(to, q.destinationCurrency), amount: String(out), amountUsd: usd(out), minimumAmount: String(least) },
    },
  } };
}
/** Relay's server. `who` asks: "site" (the site's own server) or "page" (a visitor's browser). */
export function relaySays(R, who, url, text) {
  const u = new URL(url, "http://relay");
  try {
    if (u.pathname === "/chains") return { status: 200, body: { chains: CHAINS } };
    if (u.pathname === "/quote" || u.pathname === "/price") {
      const look = u.pathname === "/price"; R.told.push(`${who} ${u.pathname.slice(1)}`);
      return !look && R.tired[who] ? { status: 429, body: { message: "Too many requests", errorCode: "RATE_LIMITED" } } : relayAnswer(R, JSON.parse(text), look);
    }
    if (u.pathname.startsWith("/intents/status")) { const id = String(u.searchParams.get("requestId")).toLowerCase(); return { status: 200, body: R.status.get(id) ?? { status: R.asked.has(id) ? "waiting" : "unknown" } }; }
    return { status: 404, body: { message: "Not found" } };
  } catch (e) { return { status: 500, body: { message: String(e?.message ?? e) } }; }
}
export const relayServer = (R) => http.createServer(async (req, res) => {
  let text = "";
  for await (const c of req) text += c;
  const a = relaySays(R, "site", req.url, text);
  res.writeHead(a.status, { "content-type": "application/json" }); res.end(JSON.stringify(a.body));
});

const COIN = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)"]);
const RUN = parseAbi(["struct Call { address target; bool allowFailure; uint256 value; bytes callData; }", "struct Result { bool success; bytes returnData; }", "function aggregate3Value(Call[] calls) payable returns (Result[] returnData)"]);
const BUY = parseAbi(["function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)", "function bundleBuyCurveMin(address token, address[] to, uint256[] amounts, uint256[] minOut, uint16 feeBps, uint256 deadline) payable"]);
/** The least that has to arrive, and for whom, as the last buying call of an order says it. */
export const promised = (q) => {
  for (const t of [...q.txs].reverse()) {
    try {
      const { functionName, args } = decodeFunctionData({ abi: BUY, data: t.data });
      return functionName === "buy" ? { least: args[2], who: args[3], spent: args[1] } : { least: args[3][0], who: args[1][0], spent: args[2][0] };
    } catch { /* another call */ }
  }
  return null;
};

async function main() {
  const { chromium } = require("playwright");
  const APP = process.env.APP_URL || "http://127.0.0.1:3113", SITE = `${APP}/launchpad`, SHOTS = process.env.SHOTS || "/tmp/shots";
  const RPCS = { [INK]: process.env.INK_FORK_RPC || "http://127.0.0.1:8641", [BASE]: process.env.BASE_FORK_RPC || "http://127.0.0.1:8651" };
  fs.mkdirSync(SHOTS, { recursive: true });
  const LOG = `${process.env.RUNNER_TEMP || "/tmp"}/paid-e2e.log`, log = (...a) => { const l = a.join(" "); console.log(l); fs.appendFileSync(LOG, `${l}\n`); };
  let failures = 0;
  const check = (ok, what) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; }, speed = (what, ms) => log(`SPEED ${what}: ${Math.round(ms)} ms`), pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const rpc = async (chain, method, params = []) => {
    const r = await (await fetch(RPCS[chain], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (r.error) throw new Error(`${method} on ${chain}: ${r.error.message}`);
    return r.result;
  };
  const eth = async (chain, who) => BigInt(await rpc(chain, "eth_getBalance", [who, "latest"])), count = async (chain, who) => Number(await rpc(chain, "eth_getTransactionCount", [who, "latest"]));
  const ask = async (chain, to, functionName, args) => BigInt(await rpc(chain, "eth_call", [{ to, data: encodeFunctionData({ abi: COIN, functionName, args }) }, "latest"])), coins = (chain, coin, who) => ask(chain, coin, "balanceOf", [who]);
  for (const chain of [INK, BASE]) {
    for (const a of [WHO, PHONE, CARRIER]) await rpc(chain, "anvil_impersonateAccount", [a]);
    await rpc(chain, "evm_mine", []); // (the time on the fork is the time now)
    for (const a of [WHO, PHONE, CARRIER, STRANGER]) { await rpc(chain, "anvil_setCode", [a, "0x"]); await rpc(chain, "anvil_setBalance", [a, a === CARRIER ? "0x56bc75e2d63100000" : a !== STRANGER && chain === BASE ? "0xde0b6b3a7640000" : "0x0"]); }
  }
  await giveUsdc(rpc, BASE, WHO, 250_000_000n);

  const R = relayState(), relay = relayServer(R);
  await new Promise((ok, no) => { relay.once("error", no); relay.listen(Number(new URL(process.env.RELAY_STAND_IN || "http://127.0.0.1:3199").port), "127.0.0.1", ok); });
  /** What Relay does once it has seen a payment: the order's calls on Ink, all in one transaction of its own. */
  const deliver = async (id, hash) => {
    const q = R.asked.get(id), calls = (q.txs ?? []).map((t) => ({ target: t.to, allowFailure: false, value: BigInt(t.value), callData: t.data }));
    // (money alone it sends straight to the recipient)
    const tx = await rpc(INK, "eth_sendTransaction", [calls.length ? { from: CARRIER, to: MULTICALL, gas: "0x7a1200", value: numberToHex(calls.reduce((n, c) => n + c.value, 0n)), data: encodeFunctionData({ abi: RUN, functionName: "aggregate3Value", args: [calls] }) } : { from: CARRIER, to: q.recipient, value: numberToHex(q.out) }]);
    const r = await waitFor(() => rpc(INK, "eth_getTransactionReceipt", [tx]), 30_000, "Relay's transaction on Ink");
    if (r.status !== "0x1") throw new Error(`the order's calls failed on Ink (${tx})`);
    R.status.set(id, { status: "success", inTxHashes: [hash], txHashes: [tx] });
    return tx;
  };
  /** The newest transaction of a wallet on Base, by its place in the wallet's own count. */
  const paidBy = async (who, place) => {
    for (let b = Number(await rpc(BASE, "eth_blockNumber")), n = 0; n < 12; n++) {
      const t = (await rpc(BASE, "eth_getBlockByNumber", [numberToHex(b - n), true])).transactions.find((x) => same(x.from, who) && Number(x.nonce) === place);
      if (t) return t.hash;
    }
    return null;
  };

  const browser = await chromium.launch(), errors = [];
  /** A browser of its own, its wallet on Base. Ink's and Base's nodes are the forks, all others are empty chains. */
  const visitor = async (me, opts) => {
    const ctx = await browser.newContext({ serviceWorkers: "block", ...opts });
    await ctx.addInitScript(SHIM, { me, first: "0x2105", rpcs: { "0xdef1": RPCS[INK], "0x2105": RPCS[BASE] } });
    const give = (route, status, body) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: typeof body === "string" ? body : JSON.stringify(body) }).catch(() => {});
    // (Relay as this browser reaches it by itself; the two other bridges never have a route here)
    await ctx.route((u) => u.host === "api.relay.link", (route) => { const a = relaySays(R, "page", route.request().url(), route.request().postData() ?? ""); return give(route, a.status, a.body); });
    await ctx.route((u) => ["app.across.to", "li.quest"].includes(u.host), (route) => give(route, 400, { type: "AcrossApiError", code: "ROUTE_NOT_ENABLED", message: "No available quotes for the requested transfer" }));
    // (the one question about every balance on Ink: hundreds of contracts a fork would have to fetch one by one)
    await ctx.route((u) => u.href.startsWith(RPCS[INK]), (route) => (/"method":"eth_call","params":\[\{"data":"0x6370a0823160e01b/.test((route.request().postData() ?? "").slice(0, 200)) ? give(route, 200, { jsonrpc: "2.0", id: JSON.parse(route.request().postData()).id, result: "0x" }) : route.fallback()));
    await ctx.route((u) => nodeOf(u.host) !== null, async (route) => {
      const chain = nodeOf(new URL(route.request().url()).host), said = route.request().postData() ?? "";
      if (chain === BASE) return give(route, 200, await (await fetch(RPCS[BASE], { method: "POST", headers: { "content-type": "application/json" }, body: said })).text().catch(() => "{}"));
      const q = JSON.parse(said || "{}"), one = (x) => ({ jsonrpc: "2.0", id: x.id, result: emptyChain(chain, x) });
      return give(route, 200, Array.isArray(q) ? q.map(one) : one(q));
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    return page;
  };
  /** What a visitor does with the trade box, and sees of it. */
  const hands = (pg) => {
    const go = pg.locator("[data-ink-trade-go]"), panel = pg.locator("#trade-panel"), tidy = (t) => t.replace(/\s+/g, " ").trim(), read = async (l) => ((await l.count()) ? tidy(await l.first().innerText().catch(() => "")) : "");
    const h = {
      pg, go, panel, label: () => read(go), words: () => read(panel), line: () => read(pg.locator("[data-ink-paid]")), page: async () => tidy(await pg.evaluate(() => document.body.innerText)),
      state: async () => `the button says "${await h.label()}", the box "${(await h.words()).slice(0, 420)}"`,
      says: (re, ms = 60_000) => waitFor(async () => { const t = await h.label(); return re.test(t) ? t : null; }, ms, `the button to say ${re}`, h.state),
      /** The page says so somewhere: in the box, or in a pop-up that is gone after a few seconds. */
      hears: (re, ms = 60_000) => waitFor(async () => re.exec(await h.page())?.[0], ms, `the page to say ${re}`, h.state),
      /** There is a price, and the button can be pressed. */
      ready: (coin = "ETH") => waitFor(async () => (await h.label()) === `Pay with ${coin} on Base` && (await go.isEnabled()), 60_000, `a price in ${coin} on Base`, h.state),
      alive: (sel) => pg.waitForFunction((s) => { const b = document.querySelector(s); return !!b && Object.keys(b).some((k) => k.startsWith("__reactProps")); }, sel, { timeout: 90_000 }),
      type: async (v) => { await pg.locator("#trade-amount").click(); await pg.keyboard.press("ControlOrMeta+A"); await pg.keyboard.press("Delete"); await pg.keyboard.type(v, { delay: 15 }); },
      side: (s) => panel.getByRole("group", { name: "Trade side" }).getByRole("button", { name: s }).click(),
      from: async (currency) => { await pg.locator("[data-pay-source] > button").click(); await pg.locator(`[role="option"][data-pay="${BASE}:${currency.toLowerCase()}"]`).click(); },
      asked: () => pg.evaluate(() => window.__inkAsked.slice()), forget: () => pg.evaluate(() => { window.__inkAsked.length = 0; window.__inkRejectAt = []; }),
      wallet: (n = 1) => waitFor(async () => { const a = await h.asked(); return a.length >= n ? a : null; }, 90_000, `the wallet to be asked ${n} time(s)`, h.state),
      connect: async () => {
        const pick = pg.getByRole("button", { name: /MetaMask/ }).first();
        await panel.getByRole("button", { name: /Connect wallet/i }).first().click();
        await waitFor(async () => { if (await go.count()) return true; if (await pick.isVisible().catch(() => false)) await pick.click({ timeout: 5_000 }).catch(() => {}); return false; }, 60_000, "the wallet to be connected");
        await waitFor(async () => !(await pg.locator("[data-ink-wallet-sheet]").count()), 20_000, "the wallet window to close");
      },
      open: async (token) => { await pg.goto(`${SITE}/ink/token/${token}`, { waitUntil: "domcontentloaded" }); await h.alive("#trade-panel button"); },
      shot: (name) => pg.screenshot({ path: `${SHOTS}/${name}.png` }).catch(() => {}),
    };
    return h;
  };
  /** The payment the wallet was asked for: which order it is for, and what is wrong with it ("" = it is what was checked). */
  const payment = (x, who) => {
    const id = `0x${x.data.slice(-64)}`.toLowerCase(), q = R.asked.get(id);
    if (!q) return { id, q: null, wrong: `it names an order nobody gave out (${id.slice(0, 12)})` };
    const native = q.originCurrency === ZERO, data = native ? `0x49290c1c${word(who)}${id.slice(2)}` : `0xe8017952${word(who)}${word(q.originCurrency)}${word(q.paid)}${id.slice(2)}`;
    const wrong = x.net !== BASE ? `on network ${x.net}` : !same(x.to, DEPOSITORY) ? `to ${x.to}` : BigInt(x.value) !== (native ? q.paid : 0n) ? `value ${x.value}` : !same(x.data, data) ? `data ${x.data.slice(0, 80)}` : !same(q.recipient, who) || !same(q.user, who) ? `for ${q.recipient}` : "";
    return { id, q, wrong };
  };
  const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`.toLowerCase();
  /** The trade stands in the page's list, under the buyer's name and not Relay's. */
  const listed = async (h, who, what) => {
    const rows = async () => (await h.pg.locator('[aria-labelledby="ink-tape"] tbody tr').allInnerTexts()).map((r) => r.replace(/\s+/g, " ").toLowerCase());
    const mine = await waitFor(async () => (await rows()).find((r) => r.includes(short(who))), 30_000, "its row", async () => (await rows()).slice(0, 3).join(" | ")).catch((e) => String(e.message));
    const others = (await rows()).filter((r) => r.includes(short(CARRIER)) || r.includes(short(MULTICALL)));
    check(mine.includes(short(who)) && /buy/.test(mine) && !others.length, `${what}: the trade stands in the list under the buyer's own name (${(others[0] ?? mine).slice(0, 220)})`);
  };

  const page = await visitor(WHO, { viewport: { width: 1280, height: 900 } }), h = hands(page);
  const section = async (name, fn, who = h) => {
    log(`-- ${name}`);
    try { await fn(); } catch (e) {
      check(false, `${name}: ${String(e?.message ?? e).split("\n")[0].slice(0, 700)}`);
      await who.shot(`fail-paid-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
      R.spoil = null; R.dear = 102_000n; R.tired = { site: false, page: false };
    }
  };

  await section("Offered", async () => {
    await h.open(POOL_TOKEN);
    await h.connect();
    await h.type("0.01");
    await h.says(/^Not enough ETH$/);
    const offer = page.locator(`[data-ink-pay-from="${BASE}"]`);
    await offer.waitFor({ state: "visible", timeout: 60_000 });
    check((await offer.innerText()).trim() === "Pay from Base", "Offered: a wallet without ETH on Ink is offered to pay with what it holds on Base");
    const t0 = Date.now();
    await offer.click();
    await h.ready();
    speed("paid from Base: chosen to a price", Date.now() - t0);
    await page.getByRole("button", { name: "Fee breakdown" }).click();
    const all = (await page.locator("[data-fee-breakdown]").innerText()).replace(/\s+/g, " "), charged = Number(/Charged on Base ([\d.]+) ETH/.exec(all)?.[1]), q = R.price, whole = (Number(formatEther(q.paid - q.out)) * 3_000), named = Number(/Relay fee \$([\d.]+)/.exec(all)?.[1]);
    check(Math.abs(charged - Number(formatEther(q.paid))) < 0.00006 && /For your network fees on Ink 0\.0003 ETH/.test(all) && Math.abs(named - whole) < 0.011, `Offered: it says what is charged on Base, all that Relay keeps of it ($${whole.toFixed(2)}), and what comes along for the network's fee (${all.slice(0, 260)})`);
    check(R.quotes === 0 && R.told.length > 0, `Offered: only Relay's price was asked for, the scarce question is kept for the press (${R.told.join(", ")})`);
    await page.keyboard.press("Escape");
    check((await h.asked()).length === 0, "Offered: the wallet was asked for nothing yet");
    await h.shot("paid-offered");
  });

  await section("Paid from Base", async () => {
    await h.ready();
    await h.forget();
    const place = await count(BASE, WHO), before = await eth(BASE, DEPOSITORY), t0 = Date.now();
    await h.go.click();
    const [x] = await h.wallet(), { id, q, wrong } = payment(x, WHO);
    speed("paid from Base: pressed to the wallet's question", x.at - t0);
    check(!wrong, `Paid from Base: the wallet is asked for ${q ? formatEther(q.paid) : "-"} ETH on Base, to Relay's own contract, for the order that was checked${wrong ? ` (${wrong})` : ""}`);
    const line = await waitFor(async () => { const t = await h.line(); return /^Paid on Base\. Buying \$?\S+ on Ink…/.test(t) ? t : null; }, 60_000, "the page to say that it is paid", h.state);
    const hash = await paidBy(WHO, place);
    check(!!hash && (await count(BASE, WHO)) === place + 1 && (await eth(BASE, DEPOSITORY)) === before + q.paid && (await h.asked()).length === 1, `Paid from Base: one confirmation, one transaction, and Relay's contract holds the money ("${line}")`);
    check(!(await h.go.isEnabled()) && !/Bought/.test(await h.page()), "Paid from Base: no second payment is offered meanwhile, and nothing is called bought");
    await h.shot("paid-on-its-way");
    await page.reload({ waitUntil: "domcontentloaded" });
    await h.alive("#trade-panel button");
    const still = await waitFor(async () => { const t = await h.line(); return /^Paid on Base/.test(t) ? t : null; }, 60_000, "the payment after a reload", h.state);
    await h.type("0.01");
    await page.locator(`[data-ink-pay-from="${BASE}"]`).click({ timeout: 60_000 });
    await h.says(/^Pay with ETH on Base$/);
    R.status.set(id, { status: "pending", inTxHashes: [hash] });
    await pause(4_000);
    check(!(await h.go.isEnabled()) && !/Bought/.test(await h.page()) && (await coins(INK, POOL_TOKEN, WHO)) === 0n, `Paid from Base: a reload forgets nothing: it is still followed, and still no second payment ("${still.slice(0, 60)}")`);
    const fee = await eth(INK, FEE_WALLET), tokenForm = await coins(INK, WETH, FEE_WALLET), t1 = Date.now();
    await deliver(id, hash);
    await h.hears(/Bought \S+ . confirmed/, 30_000);
    speed("paid from Base: delivered to told so", Date.now() - t1);
    const got = await coins(INK, POOL_TOKEN, WHO), want = promised(q);
    check(same(want.who, WHO) && want.least > 0n && got >= want.least, `Paid from Base: the tokens are in the wallet, no fewer than the page promised (${formatEther(got)} of at least ${formatEther(want.least)})`);
    check((await eth(INK, WHO)) === ALONG, `Paid from Base: 0.0003 ETH came along for the network's fee (${formatEther(await eth(INK, WHO))})`);
    check((await eth(INK, FEE_WALLET)) - fee === (parseEther("0.01") * 30n) / 10_000n && want.spent === parseEther("0.01") - (parseEther("0.01") * 30n) / 10_000n, "Paid from Base: the site's fee is exactly 0.3% of what is bought for, in ETH");
    check((await coins(INK, WETH, FEE_WALLET)) === tokenForm, "Paid from Base: none of the fee is wrapped");
    check(await waitFor(async () => (await h.line()) === "", 10_000, "the line to go").then(() => true, () => false), "Paid from Base: the line about the payment goes once it is bought");
    await listed(h, WHO, "Paid from Base");
    await h.shot("paid-bought");
  });

  await section("Selling with what came along", async () => {
    await h.side("sell");
    await h.panel.getByRole("button", { name: "Max", exact: true }).click();
    await waitFor(async () => /^Sell /.test(await h.label()) && (await h.go.isEnabled()), 60_000, "a price for the sale", h.state);
    await h.forget();
    await h.go.click();
    await waitFor(async () => (await coins(INK, POOL_TOKEN, WHO)) === 0n, 120_000, "the sale on Ink", h.state);
    await h.hears(/Sold [\d.,KMB]+ \S+ . confirmed/);
    const a = await h.asked(), left = await eth(INK, WHO);
    check(a.length <= 3 && a.every((x) => x.net === INK) && left > ALONG, `Selling with what came along: 0.0003 ETH paid the network for all ${a.length} steps of a first sale (${formatEther(left)} ETH now)`);
  });

  await section("A no in the wallet", async () => {
    await h.side("buy");
    await h.from(ZERO);
    await h.type("0.002");
    await h.ready();
    await h.forget();
    const place = await count(BASE, WHO);
    await page.evaluate(() => { window.__inkRejectAt = [1]; });
    await h.go.click();
    const said = await h.hears(/Cancelled in your wallet\. Nothing was sent\./);
    await h.ready();
    check((await count(BASE, WHO)) === place && (await h.line()) === "", `A no in the wallet: nothing was paid, nothing is followed, and it can be tried again ("${said}")`);
  });

  await section("A dearer price at the press", async () => {
    await h.type("0.0021");
    await h.ready();
    await h.forget();
    R.dear = 103_500n; // (a percent and a half more than what stands on the page)
    await h.go.click();
    const said = await h.hears(/The price moved since your quote: it now costs more\./);
    check((await h.asked()).length === 0 && (await h.line()) === "", `A dearer price at the press: the wallet is not asked ("${said}")`);
    R.dear = 102_000n;
  });

  await section("An order that is not what was asked for", async () => {
    let n = 0;
    for (const [spoil, what] of [["receiver", "pays somebody else on Ink"], ["buyer", "buys for somebody else"], ["number", "is not the one the payment names"], ["refund", "would pay a refund to somebody else"], ["amount", "takes more than it says"], ["contract", "is paid to a contract that is not Relay's"]]) {
      // (the price on the page is a good one, the order that would be signed is another)
      await h.type(`0.002${++n + 1}`);
      await h.ready();
      await waitFor(async () => !/didn't check out/.test(await h.page()), 30_000, "the words about the one before to go", h.state);
      await h.forget();
      R.spoil = spoil;
      await h.go.click();
      const said = await h.hears(/the (?:Relay|swap) route didn't check out \([^)]*\)[^.]*sent/);
      check((await h.asked()).length === 0 && (await h.line()) === "", `An order that is not what was asked for: one that ${what} is refused before the wallet hears of it ("${said}")`);
      R.spoil = null;
    }
  });

  await section("Relay has no time for the site", async () => {
    // the site's address has had its share of quotes: the visitor's own browser asks, and the site checks what it brings
    await h.type("0.0033");
    await h.ready();
    await waitFor(async () => !/didn't check out/.test(await h.page()), 30_000, "the words about the one before to go", h.state);
    await h.forget();
    R.tired.site = true; R.told.length = 0;
    const place = await count(BASE, WHO), had = await coins(INK, POOL_TOKEN, WHO);
    await h.go.click();
    const [x] = await h.wallet(), { id, q, wrong } = payment(x, WHO), quoted = R.told.filter((t) => /quote/.test(t));
    check(!wrong && quoted.at(-1) === "page quote" && quoted.filter((t) => t === "page quote").length === 1, `Relay has no time for the site: this browser asks it once, and the wallet is asked for exactly the order that was checked (${quoted.join(", ")})${wrong ? ` (${wrong})` : ""}`);
    await waitFor(async () => /^Paid on Base\./.test(await h.line()), 60_000, "the page to say that it is paid", h.state);
    await deliver(id, await paidBy(WHO, place));
    await h.hears(/Bought \S+ . confirmed/, 30_000);
    const got = (await coins(INK, POOL_TOKEN, WHO)) - had, want = promised(q);
    check(same(want.who, WHO) && want.least > 0n && got >= want.least, `Relay has no time for the site: the tokens are in the wallet (${formatEther(got)} of at least ${formatEther(want.least)})`);
    // and a wrong order is refused on this way too
    await waitFor(async () => (await h.line()) === "", 20_000, "the line to go", h.state);
    await h.type("0.0034");
    await h.ready();
    await h.forget();
    R.spoil = "buyer";
    await h.go.click();
    const no = await h.hears(/the (?:Relay|swap) route didn't check out/);
    check((await h.asked()).length === 0, `Relay has no time for the site: an answer that the browser brings is checked like any other ("${no}")`);
    R.spoil = null;
    // nobody has time: the press waits and says so, and goes on by itself
    await h.type("0.0035");
    await h.ready();
    await h.forget();
    R.tired.page = true;
    await page.evaluate(() => { window.__inkRejectAt = [1]; });
    await h.go.click();
    const wait = await h.says(/^Relay is busy\. Asking again…$/);
    check((await h.asked()).length === 0, `Relay has no time for anybody: the box waits and says so ("${wait}")`);
    await h.shot("paid-busy");
    R.tired.page = false;
    await h.wallet();
    check(!payment((await h.asked())[0], WHO).wrong, "Relay has no time for anybody: once it answers the wallet is asked, without another press");
    await h.hears(/Cancelled in your wallet\. Nothing was sent\./);
    R.tired.site = false;
  });

  await section("The bridge, where only Relay has a way", async () => {
    const GO = "[data-ink-bridge-go]", see = async (sel) => ((await page.locator(sel).count()) ? (await page.locator(sel).first().innerText().catch(() => "")).replace(/\s+/g, " ").trim() : ""), says = (re, ms = 60_000) => waitFor(async () => { const t = await see(GO); return re.test(t) ? t : null; }, ms, `the bridge's button to say ${re}`, async () => `it says "${await see(GO)}", under it "${await see(".ib-say")}"`);
    const track = async () => ((await page.locator("[data-ink-bridge-track]").count()) ? page.locator("[data-ink-bridge-track]").first().getAttribute("data-ink-bridge-track") : null), type = async (v) => { await page.locator("[data-ink-bridge-amount]").first().click(); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.press("Delete"); await page.keyboard.type(v, { delay: 15 }); };
    await page.goto(`${SITE}/ink/bridge?from=8453:ETH&to=57073:ETH`, { waitUntil: "domcontentloaded" });
    await h.alive("[data-ink-bridge] button");
    R.told.length = 0; R.tired = { site: false, page: true }; // (this visitor has asked too often; the site's own address has not)
    const amount = parseEther("0.05");
    await type("0.05");
    await says(/^Bridge 0\.05 ETH$/, 90_000);
    await pause(14_000);
    check((await see(GO)) === "Bridge 0.05 ETH" && R.told.length >= 2 && R.told.every((t) => t === "page price"), `The bridge, where only Relay has a way: its figure stands there by the price alone (${R.told.join(", ")})`);
    await h.shot("bridge-relay-ready");
    await h.forget();
    const place = await count(BASE, WHO), before = await eth(BASE, DEPOSITORY), had = await eth(INK, WHO);
    await page.locator(GO).first().click();
    const [x] = await waitFor(async () => { const a = await h.asked(); return a.length ? a : null; }, 90_000, "the wallet to be asked", async () => see(GO)), { id, q, wrong } = payment(x, WHO), quoted = R.told.filter((t) => /quote/.test(t));
    // (after a refusal the site leaves Relay alone for twenty seconds: then the page asks a few times)
    check(!wrong && q.paid === amount && quoted[0] === "page quote" && quoted.at(-1) === "site quote" && quoted.filter((t) => t === "site quote").length === 1, `The bridge, where only Relay has a way: this browser is turned away, the site asks for it, and the wallet is asked for exactly 0.05 ETH, for the order that was checked (${quoted.join(", ")})${wrong ? ` (${wrong})` : ""}`);
    await waitFor(async () => (await track()) === "crossing", 60_000, "it to be on its way", async () => String(await track()));
    const hash = await paidBy(WHO, place);
    check(!!hash && (await count(BASE, WHO)) === place + 1 && (await eth(BASE, DEPOSITORY)) === before + amount && (await h.asked()).length === 1, "The bridge, where only Relay has a way: one confirmation, one transaction, and Relay's contract holds the money");
    await deliver(id, hash);
    await waitFor(async () => (await track()) === "arrived", 90_000, "it to arrive", async () => String(await track()));
    check((await eth(INK, WHO)) === had + q.out, `The bridge, where only Relay has a way: "Arrived" after ${formatEther(q.out)} ETH came in on Ink`);
    await h.shot("bridge-relay-arrived");
    R.tired = { site: false, page: false };
    await h.open(POOL_TOKEN);
    await waitFor(() => h.go.count(), 60_000, "the wallet to be back on the token's page");
    await h.from(ZERO);
  });

  await section("An answer that is lost, and a refund", async () => {
    await h.type("0.0031");
    await h.ready();
    await h.forget();
    const place = await count(BASE, WHO), had = await coins(INK, POOL_TOKEN, WHO);
    await page.evaluate(() => { window.__inkLose = true; });
    await h.go.click();
    const [x] = await h.wallet(), { id } = payment(x, WHO);
    const line = await waitFor(async () => { const t = await h.line(); return /^(Looking for your payment on Base…|Paid on Base)/.test(t) ? t : null; }, 60_000, "the page to look for the payment", h.state);
    const hash = await waitFor(() => paidBy(WHO, place), 30_000, "the payment on Base");
    check(!(await h.go.isEnabled()) && !/Nothing was sent/.test(await h.page()), `An answer that is lost: the page looks for the payment and offers no second one ("${line}")`);
    R.status.set(id, { status: "pending", inTxHashes: [hash] });
    const seen = await waitFor(async () => { const t = await h.line(); return /^Paid on Base\./.test(t) ? t : null; }, 30_000, "the page to know that it was paid", h.state);
    check(true, `An answer that is lost: once Relay has seen the money it is a payment like any other ("${seen}")`);
    R.status.set(id, { status: "refund", inTxHashes: [hash] });
    const said = await h.hears(/Nothing was bought: .{10,120}Your ETH is sent back to you on Base\./, 30_000);
    await h.shot("paid-refunded");
    await h.ready();
    check((await count(BASE, WHO)) === place + 1 && (await coins(INK, POOL_TOKEN, WHO)) === had && !/Bought/.test(await h.page()), `A refund: it is called one, nothing is called bought, and it can be tried again ("${said}")`);
  });

  await section("Paid in USDC", async () => {
    await h.from(USDC[BASE]);
    await h.type("0.004");
    await h.ready("USDC");
    await h.forget();
    const place = await count(BASE, WHO), before = await coins(BASE, USDC[BASE], DEPOSITORY);
    await h.go.click();
    const [first, x] = await h.wallet(2), { id, q, wrong } = payment(x, WHO);
    check(first.net === BASE && same(first.to, USDC[BASE]) && q && same(first.data, `0x095ea7b3${word(DEPOSITORY)}${word(q.paid)}`) && !wrong, `Paid in USDC: two confirmations on Base, the first allows Relay's contract exactly the price and no more (${q ? Number(q.paid) / 1e6 : "-"} USDC)${wrong ? ` (${wrong})` : ""}`);
    await waitFor(async () => /^Paid on Base\./.test(await h.line()), 60_000, "the page to say that it is paid", h.state);
    const hash = await paidBy(WHO, place + 1);
    check(!!hash && (await coins(BASE, USDC[BASE], DEPOSITORY)) === before + q.paid && (await ask(BASE, USDC[BASE], "allowance", [WHO, DEPOSITORY])) === 0n, "Paid in USDC: the money is with Relay's contract and no allowance is left behind");
    await deliver(id, hash);
    await h.hears(/Bought \S+ . confirmed/, 30_000);
    const got = await coins(INK, POOL_TOKEN, WHO), want = promised(q);
    check(got >= want.least && want.least > 0n && q.txs.every((t) => !same(t.to, WHO)), `Paid in USDC: the tokens are in the wallet (${formatEther(got)} of at least ${formatEther(want.least)}); a wallet with ETH on Ink gets none along`);
  });

  await section("A token on its curve", async () => {
    await h.open(CURVE_TOKEN);
    await h.says(/^(Buy|Not enough)/);
    await h.from(ZERO);
    await h.type("0.001");
    await h.ready();
    await h.forget();
    const place = await count(BASE, WHO), had = await coins(INK, CURVE_TOKEN, WHO);
    await h.go.click();
    const [x] = await h.wallet(), { id, q, wrong } = payment(x, WHO);
    await waitFor(async () => /^Paid on Base\./.test(await h.line()), 60_000, "the page to say that it is paid", h.state);
    await deliver(id, await paidBy(WHO, place));
    await h.hears(/Bought \S+ . confirmed/, 30_000);
    const got = (await coins(INK, CURVE_TOKEN, WHO)) - had, want = promised(q);
    check(!wrong && (await h.asked()).length === 1 && same(want.who, WHO) && want.least > 0n && got >= want.least, `A token on its curve: one confirmation on Base, and the tokens are in the wallet (${formatEther(got)} of at least ${formatEther(want.least)})${wrong ? ` (${wrong})` : ""}`);
    await listed(h, WHO, "A token on its curve");
  });
  await page.close();

  const phone = await visitor(PHONE, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }), k = hands(phone);
  /** Buy or Sell of the bar at the foot, and the box is up. */
  const up = async (side) => { await phone.locator("[data-ink-dock]").getByRole("button", { name: side, exact: true }).tap(); await phone.locator('#ink-trade[data-sheet="on"]').waitFor({ timeout: 10_000 }); await pause(500); };
  /** Can be pressed where it stands: on the screen, with nothing over it. */
  const inReach = (sel) => phone.evaluate((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return !!r && r.top >= 0 && r.bottom <= innerHeight && !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(s); }, sel);

  await section("On a phone", async () => {
    await phone.goto(`${SITE}/ink/token/${POOL_TOKEN}`, { waitUntil: "domcontentloaded" });
    await k.alive("[data-ink-dock] button");
    await up("Buy");
    await k.connect();
    await phone.locator("#trade-amount").tap();
    await phone.keyboard.type("0,01");
    await phone.keyboard.press("Enter");
    const offer = phone.locator(`[data-ink-pay-from="${BASE}"]`);
    await offer.waitFor({ state: "visible", timeout: 60_000 });
    await pause(700);
    const seen = await inReach(`[data-ink-pay-from="${BASE}"]`);
    await k.shot("paid-phone-offered");
    await offer.tap();
    await k.ready();
    check(seen && (await inReach("[data-ink-trade-go]")), `On a phone: the offer to pay from Base and the button for it are both on the screen${seen ? "" : " (the offer is NOT)"}`);
    await k.shot("paid-phone-ready");
    const place = await count(BASE, PHONE);
    await k.go.tap();
    const [x] = await k.wallet(), { id, q, wrong } = payment(x, PHONE);
    await waitFor(async () => /^Paid on Base\./.test(await k.line()), 60_000, "the page to say that it is paid", k.state);
    check(!wrong && (await inReach("[data-ink-paid]")), `On a phone: one tap, one confirmation, and the box says what is going on${wrong ? ` (${wrong})` : ""}`);
    await k.shot("paid-phone-on-its-way");
    await deliver(id, await paidBy(PHONE, place));
    await k.hears(/Bought \S+ . confirmed/, 30_000);
    const got = await coins(INK, POOL_TOKEN, PHONE), want = promised(q);
    check(got >= want.least && want.least > 0n && (await eth(INK, PHONE)) === ALONG, `On a phone: the tokens are in the wallet, with 0.0003 ETH for the network's fee (${formatEther(got)} of at least ${formatEther(want.least)})`);
  }, k);

  await section("ETH for the fee of a sale", async () => {
    await rpc(INK, "anvil_setBalance", [PHONE, "0x0"]); // (tokens, and nothing to pay the network with)
    await phone.reload({ waitUntil: "domcontentloaded" });
    await k.alive("[data-ink-dock] button");
    await up("Sell");
    await waitFor(() => k.go.count(), 60_000, "the wallet to be back");
    await k.panel.getByRole("button", { name: "Max", exact: true }).tap({ timeout: 60_000 });
    const bring = phone.locator(`[data-ink-bring-gas="${BASE}"]`);
    await bring.waitFor({ state: "visible", timeout: 60_000 });
    const text = (await bring.innerText()).replace(/\s+/g, " ").trim(), place = await count(BASE, PHONE);
    await k.shot("paid-phone-bring");
    await k.forget();
    await bring.tap();
    const [x] = await k.wallet(), { id, q, wrong } = payment(x, PHONE);
    const way = await waitFor(async () => { const t = await bring.innerText().catch(() => ""); return /On its way to Ink/.test(t) ? t.trim() : null; }, 60_000, "it to be on its way", k.state);
    check(text === "Bring 0.0003 ETH from Base" && !wrong && !q?.txs?.length && q.out === ALONG && !(await bring.isEnabled()), `ETH for the fee of a sale: "${text}" is one confirmation on Base, then "${way}" and no second one is offered${wrong ? ` (${wrong})` : ""}`);
    await deliver(id, await paidBy(PHONE, place));
    await k.hears(/0\.0003 ETH arrived on Ink\. You can sell now\./, 30_000);
    check((await eth(INK, PHONE)) === ALONG, "ETH for the fee of a sale: it is in the wallet when the page says so");
    await waitFor(async () => /^Sell /.test(await k.label()) && (await k.go.isEnabled()), 60_000, "a price for the sale", k.state);
    await k.go.tap();
    await waitFor(async () => (await coins(INK, POOL_TOKEN, PHONE)) === 0n, 120_000, "the sale on Ink", k.state);
    check((await eth(INK, PHONE)) > ALONG, `ETH for the fee of a sale: and with it everything could be sold (${formatEther(await eth(INK, PHONE))} ETH now)`);
  }, k);

  check(errors.length === 0, `No page errors${errors.length ? ` (${[...new Set(errors)].slice(0, 5).join(" | ").slice(0, 600)})` : ""}`);
  log(`NOTE Relay was asked for ${R.prices} prices and ${R.quotes} quotes`);
  await browser.close();
  relay.close();
  for (const chain of [INK, BASE]) for (const a of [WHO, PHONE, CARRIER]) await rpc(chain, "anvil_stopImpersonatingAccount", [a]).catch(() => {});
  log(failures ? `${failures} FAILED` : "ALL PASSED");
  process.exit(failures ? 1 : 0);
}
if (typeof process !== "undefined" && /inkpad-paid-e2e\.mjs$/.test(process.argv?.[1] ?? "")) main().catch((e) => { console.error(`FAIL ${e?.stack ?? e}`); process.exit(1); });
