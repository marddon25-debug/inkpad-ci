// ROBINHOOD CHAIN + BNB CHAIN ON A MAINNET FORK (opt-in: LAUNCH_FORK=robinhood | bsc-mainnet; anvil + network).
// The proof behind NEXT_PUBLIC_LAUNCH_EXTRA (lib/arcOnly.ts): every launchpad flow on the pads ALREADY DEPLOYED there,
// through the app's own code - the create page's launch calls (lib/client/exec.ts, presale.ts, allowlist.ts), the trade
// box's tradeClient, the token page's API route handlers (token / candles / trades / market), the order watcher's price
// and trigger (lib/server/live, lib/live), and the bundle desk's adapter (lib/client/bundle/evmAdapter.ts → padRoute.ts).
// The wallet is a THROWAWAY address (generated per run) on an `anvil --auto-impersonate` fork; the app talks to it through
// a real wagmi config with wagmi's mock connector, so every write goes through wagmi/actions exactly as in the browser.
// Every JSON-RPC POST is answered by the local fork; any other POST is refused (nothing can leave for a real chain).
//   LAUNCH_FORK=robinhood node --experimental-strip-types --test --test-force-exit scripts/launch-extra-fork.test.mjs
//   LAUNCH_FORK=bsc-mainnet LAUNCH_FORK_RPC=<archive rpc> node --experimental-strip-types --test --test-force-exit scripts/launch-extra-fork.test.mjs
// Robinhood's official RPC keeps only ~9-17 min of state: the fork is taken at the head when the run starts and the run
// is kept short; run it again rather than reusing an old fork.
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register, registerHooks } from "node:module";
import { spawn } from "node:child_process";
import net from "node:net";
import { createPublicClient, encodeFunctionData, erc20Abi, formatEther, getAddress, http as vhttp, numberToHex, parseAbi, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const CHAIN = process.env.LAUNCH_FORK || "";
const PRESETS = {
  robinhood: { rpc: "https://rpc.mainnet.chain.robinhood.com", id: 4663, env: "NEXT_PUBLIC_RPC_ROBINHOOD", native: "ETH" },
  "bsc-mainnet": { rpc: "https://bsc-rpc.publicnode.com", id: 56, env: "NEXT_PUBLIC_RPC_BSC_MAINNET", native: "BNB" },
};
const P = PRESETS[CHAIN];
const skip = P ? false : "set LAUNCH_FORK=robinhood | bsc-mainnet (forks that chain with anvil)";
const FORK_RPC = process.env.LAUNCH_FORK_RPC || P?.rpc;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil, ANVIL = "http://127.0.0.1:1";
if (P) {
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
  ANVIL = `http://127.0.0.1:${port}`;
  // the app reads this chain through its per-chain RPC override (lib/chains.ts RPC_ENV), set before any app module loads
  process.env[P.env] = ANVIL;
  process.env.NEXT_PUBLIC_CHAINS = `arc-mainnet,elysium-mainnet,${CHAIN}`;
  process.env.NEXT_PUBLIC_LAUNCH_EXTRA = CHAIN; // the opt-in switch, as a build that lists this chain sets it
}
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
// NOTHING OF THIS RUN TOUCHES THE TREE'S OWN STORES: the trade indexer's sqlite and the local KV (.data) live in a fresh
// temp dir. (2026-11-12: a first run without this let the indexer follow Arc / Elysium through the fork and write the
// fork's block numbers into .data/trades.sqlite as their cursors - repaired by hand, never again.)
if (P) {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/launch-extra-fork-`);
  process.env.TRADE_STORE_PATH = `${dir}/trades.sqlite`;
  process.chdir(dir);
}

registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  if (s === "@/lib/wagmi") return { url: "data:text/javascript,export const wagmiConfig = globalThis.__forkWagmi;", shortCircuit: true };
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const origFetch = globalThis.fetch;
const outside = new Set();
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
if (P) {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const method = String(init.method ?? (typeof input === "object" ? input.method : undefined) ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? init.body : "";
    if (url.startsWith(ANVIL)) return origFetch(input, init);
    // another chain's RPC (the indexer follows every served chain): refused, never answered by this chain's fork
    if (method === "POST" && body.includes('"jsonrpc"')) throw new Error(`refused: JSON-RPC to ${url} (only ${CHAIN}'s fork answers in this run)`);
    if (method !== "GET") throw new Error(`refused: a ${method} to ${url} would leave the fork`);
    outside.add(new URL(url).host);
    return origFetch(input, init);
  };
}

const ME = privateKeyToAccount(generatePrivateKey()).address; // throwaway: anvil impersonates it, nothing is ever signed with a real key
const OTHER = privateKeyToAccount(generatePrivateKey()).address;
const LISTED = privateKeyToAccount(generatePrivateKey()).address;
const results = []; // [flow, status, note]
const record = (flow, ok, note = "") => { results.push([flow, ok, note]); console.log(`[fork ${CHAIN}] ${ok} ${flow}${note ? ` - ${note}` : ""}`); };

let C, X, A, PS, AL, cfg, pub, wagmi;
before(async () => {
  if (skip) return;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", FORK_RPC, "--chain-id", String(P.id), "--port", ANVIL.split(":").pop(), "--silent", "--no-rate-limit", "--auto-impersonate", "--retries", "8"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await raw("eth_blockNumber"); break; } catch { if (i > 240) throw new Error("anvil did not start"); await sleep(250); } }
  console.log(`[fork ${CHAIN}] forked ${FORK_RPC} at block ${BigInt(await raw("eth_blockNumber"))}`);
  for (const a of [ME, OTHER, LISTED]) await raw("anvil_setBalance", [a, numberToHex(parseEther("2000"))]);
  const W = await import("wagmi");
  const { mock } = await import("wagmi/connectors/mock");
  const actions = await import("wagmi/actions");
  const chain = { id: P.id, name: CHAIN, nativeCurrency: { name: P.native, symbol: P.native, decimals: 18 }, rpcUrls: { default: { http: [ANVIL] } } };
  globalThis.__forkWagmi = W.createConfig({ chains: [chain], connectors: [mock({ accounts: [ME] })], transports: { [P.id]: W.http(ANVIL) } });
  await actions.connect(globalThis.__forkWagmi, { connector: globalThis.__forkWagmi.connectors[0] });
  wagmi = actions;
  C = await import("../lib/chains.ts");
  X = await import("../lib/client/exec.ts");
  PS = await import("../lib/client/presale.ts");
  AL = await import("../lib/client/allowlist.ts");
  A = await import("../lib/arcOnly.ts");
  cfg = C.getChain(CHAIN);
  assert.equal(cfg.key, CHAIN);
  assert.equal(cfg.rpcUrl, ANVIL, "the app reads the fork");
  pub = createPublicClient({ transport: vhttp(ANVIL) });
});
process.on("exit", () => anvil?.kill());
after(() => {
  anvil?.kill();
  globalThis.fetch = origFetch;
  if (!skip) {
    console.log(`\n[fork ${CHAIN}] RESULTS`);
    for (const [f, ok, n] of results) console.log(`  ${ok.padEnd(7)} ${f}${n ? `  (${n})` : ""}`);
    console.log(`[fork ${CHAIN}] outside GETs: ${[...outside].join(", ") || "none"}`);
  }
});

const LOCK = 90 * 86400;
const meta = (d) => `data:application/json;utf8,${JSON.stringify({ description: d, sector: "meme", utilityUrl: "" })}`;
const PAD = parseAbi(["function getLaunch(address) view returns ((uint8 mode,bool graduated,address pool,address quote,uint256 virtualBase,uint256 virtualToken,uint256 realBase))"]);
const bal = (t, a) => pub.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [a] });
let curveToken, v3Token;

async function launchState(token) {
  // through the app's own owner-pad lookup (current or legacy pad)
  const { tokenPad } = await import("../lib/client/tokenPad.ts");
  const o = await tokenPad(cfg, token);
  return o?.launch;
}

test("listing switch: this chain is a launch chain", { skip }, () => {
  assert.ok(A.LAUNCH_EXTRA_KEYS.includes(CHAIN));
  assert.ok(A.isLaunchChain(cfg), "pad deployed + listed");
  record(`listed by NEXT_PUBLIC_LAUNCH_EXTRA=${CHAIN}`, "passed");
});

test("create: curve launch with a 1% tax and the 30% launch tax for 10 min", { skip, timeout: 300_000 }, async () => {
  const r = await X.launchClient(CHAIN, {
    name: "Fork Curve", symbol: "FCRV", metadataURI: meta("fork curve"), mode: 1, category: 0,
    taxBps: 100, lpMode: 0, launchTaxBps: 3000, launchTaxDuration: 600, quote: "", lockDuration: LOCK,
    holdersBps: 0, marketingBps: 0, marketing: "",
  });
  curveToken = r.token;
  const L = await launchState(curveToken);
  assert.equal(Number(L.mode), 1);
  assert.equal(L.graduated, false);
  const tax = await pub.readContract({ address: curveToken, abi: parseAbi(["function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)"]), functionName: "antiSnipe" }).catch(() => null);
  record("create: curve launch, tax 1% + launch tax 30%/600 s", "passed", `${curveToken}${tax ? ` antiSnipe=${tax.slice(0, 3).join("/")}` : ""}`);
});

test("trade: buy and sell on the curve (tradeClient), balances move only with receipts", { skip, timeout: 300_000 }, async () => {
  assert.ok(curveToken);
  const b0 = await bal(curveToken, ME);
  const buy = await X.tradeClient(CHAIN, curveToken, "buy", "0.01", { slippageBps: 3000 });
  const rb = await pub.getTransactionReceipt({ hash: buy.txHash });
  assert.equal(rb.status, "success");
  const b1 = await bal(curveToken, ME);
  assert.ok(b1 > b0, "tokens arrived");
  const sell = await X.tradeClient(CHAIN, curveToken, "sell", formatEther(b1 / 2n), { slippageBps: 3000 });
  assert.equal((await pub.getTransactionReceipt({ hash: sell.txHash })).status, "success");
  assert.ok((await bal(curveToken, ME)) < b1);
  record("buy on curve", "passed", `got ${formatEther(b1 - b0)} tokens; app fee ${buy.appFee}`);
  record("sell on curve", "passed", `sold ${formatEther(b1 / 2n)}`);
});

test("token page data: /api/token, /candles, /trades, /market (holders note)", { skip, timeout: 300_000 }, async () => {
  assert.ok(curveToken);
  const call = async (mod, path) => {
    const { GET } = await import(mod);
    const res = await GET(new Request(`http://localhost/api/token/${curveToken}${path}?chain=${CHAIN}`), { params: Promise.resolve({ address: curveToken }) });
    return { status: res.status, body: await res.json() };
  };
  const tok = await call("../app/api/token/[address]/route.ts", "");
  assert.equal(tok.status, 200, JSON.stringify(tok.body).slice(0, 300));
  const t = tok.body.token ?? tok.body;
  assert.equal(String(t.address ?? t.token ?? curveToken).toLowerCase(), curveToken.toLowerCase());
  record("token page: /api/token summary", "passed", `mode ${t.mode ?? "?"}, priceBase ${t.priceBase ?? t.price ?? "?"}`);
  let tr = null;
  for (let i = 0; i < 30; i++) { // the tape is the indexer's sweep of the fork; give it a moment
    tr = await call("../app/api/token/[address]/trades/route.ts", "");
    const n = (tr.body.trades ?? []).length;
    if (n >= 2) break;
    await sleep(2_000);
  }
  const trades = tr.body.trades ?? [];
  assert.ok(trades.length >= 2, `tape shows the landed buy and sell (${JSON.stringify(tr.body).slice(0, 200)})`);
  record("token page: tape", "passed", `${trades.length} trades (both landed with success receipts)`);
  const cd = await call("../app/api/token/[address]/candles/route.ts", "");
  assert.equal(cd.status, 200);
  const candles = cd.body.candles ?? cd.body.all ?? [];
  assert.ok(candles.length >= 1, JSON.stringify(cd.body).slice(0, 200));
  record("token page: chart candles", "passed", `${candles.length} candles`);
  const mk = await call("../app/api/token/[address]/market/route.ts", "");
  const m = mk.body.market ?? mk.body;
  assert.ok(m.unread.includes("the chain's holder index"), "holders are unread, not a number");
  assert.match(String(m.holdersNote), /need an explorer API key/);
  record("token page: holders show - with the explorer-key note", "passed", m.holdersNote);
});

test("orders: SL / TP trigger on the watcher's own price for this token, one-tap fill lands", { skip, timeout: 300_000 }, async () => {
  assert.ok(curveToken);
  const L = await import("../lib/live/conditionTypes.ts");
  const S = await import("../lib/server/live/conditions.ts");
  const q = await S.conditionQuote(CHAIN, curveToken).catch((e) => ({ error: e.message }));
  if (!q || q.error || !(q.priceUsd > 0)) { record("orders: watcher price", "failed", JSON.stringify(q)); assert.fail(`no watcher price: ${JSON.stringify(q)}`); }
  const base = { maker: ME, chain: CHAIN, token: curveToken, symbol: "FCRV", side: "sell", amount: "1000", slippageBps: 3000 };
  const bracket = { ...base, kind: "bracket", tpPrice: q.priceUsd * 1.5, slPrice: q.priceUsd * 0.5 };
  assert.equal(L.validateCondition(bracket), null);
  const o = L.newCondition(bracket, Date.now(), q.priceUsd, q.mcapUsd);
  assert.equal(L.evaluateCondition(o, q.priceUsd).fire, false, "armed at the current price");
  assert.equal(L.evaluateCondition(o, q.priceUsd * 0.4).fire, true, "stop-loss fires below SL");
  assert.equal(L.evaluateCondition(L.newCondition(bracket, Date.now(), q.priceUsd, q.mcapUsd), q.priceUsd * 1.6).fire, true, "take-profit fires above TP");
  const lim = { ...base, side: "buy", kind: "limit", amount: "0.001", limitPrice: q.priceUsd * 0.9, trigger: "below" };
  assert.equal(L.validateCondition(lim), null);
  // the one-tap execute is the trade box's own sell
  const fill = await X.tradeClient(CHAIN, curveToken, "sell", "1000", { slippageBps: 3000 });
  assert.equal((await pub.getTransactionReceipt({ hash: fill.txHash })).status, "success");
  // a TWAP slice is recorded only after the server reads its success receipt
  const { checkSliceReceipt } = await import("../lib/server/live/sliceReceipt.ts");
  const chk = await checkSliceReceipt(CHAIN, fill.txHash, ME, curveToken, "sell");
  assert.equal(chk.ok, true, JSON.stringify(chk));
  record("orders: watcher price for a pad token", "passed", `$${q.priceUsd.toPrecision(4)} (${q.source})`);
  record("orders: SL / TP / limit trigger + one-tap fill", "passed", "fill receipt read by sliceReceipt");
});

test("graduation: buy the curve out, then trade the pool", { skip, timeout: 420_000 }, async () => {
  assert.ok(curveToken);
  let L = await launchState(curveToken);
  for (let i = 0; i < 6 && !L.graduated; i++) {
    await X.tradeClient(CHAIN, curveToken, "buy", i < 2 ? "5" : "20", { slippageBps: 5000 }).catch((e) => console.log(`[fork ${CHAIN}] buy ${i}: ${e.shortMessage ?? e.message}`));
    X.invalidateQuoteCache?.(curveToken);
    L = await launchState(curveToken);
  }
  assert.equal(L.graduated, true, "the curve graduated");
  record("graduation (curve → pool)", "passed", `${L.gradV2 ? "v2 pair" : "v3 pool"} ${L.pool}`);
  const b0 = await bal(curveToken, ME);
  const buy = await X.tradeClient(CHAIN, curveToken, "buy", "0.01", { slippageBps: 3000 });
  assert.equal((await pub.getTransactionReceipt({ hash: buy.txHash })).status, "success");
  const b1 = await bal(curveToken, ME);
  assert.ok(b1 > b0);
  const sell = await X.tradeClient(CHAIN, curveToken, "sell", formatEther(b1 / 10n), { slippageBps: 3000 });
  assert.equal((await pub.getTransactionReceipt({ hash: sell.txHash })).status, "success");
  record("buy + sell after graduation", "passed");
});

test("create: V3/LP launch, atomic opening buy, allowlist window (only listed wallets buy)", { skip, timeout: 300_000 }, async () => {
  const pad = getAddress(cfg.contracts.launchpad);
  const unit = await pub.readContract({ address: pad, abi: parseAbi(["function mcapUnitOf(address) view returns (uint256)"]), functionName: "mcapUnitOf", args: [getAddress(cfg.contracts.weth)] }).catch(() => 10n ** 18n);
  const r = await X.launchAndBuyV3Client(CHAIN, {
    name: "Fork Pool", symbol: "FPOOL", metadataURI: meta("fork v3"), category: 0, taxBps: 100, lpMode: 0,
    launchTaxBps: 3000, launchTaxDuration: 600, quote: "", lockDuration: LOCK, holdersBps: 0, marketingBps: 0, marketing: "",
    baseIn: parseEther("0.01"), openMcapRaw: unit * 1000n, allowlistWindow: 600, slippageBps: 3000,
  });
  v3Token = r.token;
  assert.ok(r.tokensOut > 0n);
  const L = await launchState(v3Token);
  assert.equal(Number(L.mode), 0);
  record("create: V3/LP launch + atomic opening buy, tax 1% + launch tax 30%", "passed", `${v3Token}, opened with ${formatEther(r.tokensOut)} tokens`);
  await AL.setAllowlistedClient(CHAIN, v3Token, [LISTED], true);
  // the pad's router gate: an outsider's buy reverts inside the window, a listed wallet's goes through
  const router = getAddress(cfg.contracts.router), weth = getAddress(cfg.contracts.weth);
  const W = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)"]);
  const RT = parseAbi(["function buy(address,uint256,uint256,address,uint256) returns (uint256)"]);
  const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
  const tryBuy = async (who) => {
    for (const data of [encodeFunctionData({ abi: W, functionName: "deposit" }), encodeFunctionData({ abi: W, functionName: "approve", args: [router, parseEther("0.01")] })]) {
      const h = await raw("eth_sendTransaction", [{ from: who, to: weth, data, value: data.startsWith("0xd0e30db0") ? numberToHex(parseEther("0.01")) : "0x0" }]);
      await pub.waitForTransactionReceipt({ hash: h });
    }
    const data = encodeFunctionData({ abi: RT, functionName: "buy", args: [v3Token, parseEther("0.01"), 1n, who, dl] });
    return pub.call({ account: who, to: router, data }).then(() => "ok", (e) => e.shortMessage ?? e.message);
  };
  const outsider = await tryBuy(OTHER), listed = await tryBuy(LISTED);
  assert.equal(listed, "ok", `listed wallet: ${listed}`);
  assert.notEqual(outsider, "ok", "an unlisted wallet cannot buy in the window");
  record("allowlist (V3/LP window): listed buys, outsider refused", "passed", `outsider: ${String(outsider).slice(0, 60)}`);
  const buy = await X.tradeClient(CHAIN, v3Token, "buy", "0.01", { slippageBps: 3000 }); // the creator is allowlisted by the pad
  assert.equal((await pub.getTransactionReceipt({ hash: buy.txHash })).status, "success");
  const held = await bal(v3Token, ME);
  const sell = await X.tradeClient(CHAIN, v3Token, "sell", formatEther(held / 2n), { slippageBps: 3000 });
  assert.equal((await pub.getTransactionReceipt({ hash: sell.txHash })).status, "success");
  record("buy + sell on the V3/LP pool", "passed");
});

test("create: allowlisted curve launch (PresaleVault): create, whitelist upload", { skip, timeout: 300_000 }, async () => {
  if (!cfg.contracts.presaleVault?.trim()) { record("create: allowlisted curve (PresaleVault)", "not run", "no PresaleVault configured on this chain"); return; }
  const { id } = await PS.createPresaleClient(CHAIN, {
    name: "Fork Gate", symbol: "FGATE", metadataURI: meta("fork gated"), taxBps: 100, lpMode: 0,
    launchTaxBps: 3000, launchTaxDuration: 600, lockDuration: LOCK, category: 0,
  }, { reservedBps: 1000, perWalletCap: "0", deadline: Math.floor(Date.now() / 1000) + 3600, unlockRamp: 0, maxBuyWindow: 0, maxBuyBps: 0, whitelistOnly: true });
  await PS.setWhitelistClient(CHAIN, id, [LISTED, ME], true);
  assert.equal(await PS.isWhitelisted(CHAIN, id, LISTED), true);
  assert.equal(await PS.isWhitelisted(CHAIN, id, OTHER), false);
  await PS.contributeClient(CHAIN, id, "0.01");
  const v = await PS.getPresaleView(CHAIN, id);
  record("create: allowlisted curve (PresaleVault) + whitelist + contribute", "passed", `presale #${id}, raised ${JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x)).slice(0, 120)}`);
});

test("bundle: fund → buy → sell → sweep through the EVM desk's adapter (pad route)", { skip, timeout: 420_000 }, async () => {
  assert.ok(v3Token && curveToken);
  const { evmAdapter } = await import("../lib/client/bundle/evmAdapter.ts");
  const ad = evmAdapter(CHAIN);
  const wallets = Array.from({ length: 4 }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
  const done = (st) => st.filter((s) => s.phase === "done").length;
  const why = (st) => [...new Set(st.filter((s) => s.phase !== "done").map((s) => s.note))].join(" | ");
  // fund from the connected wallet (wagmi sendTransaction), 0.5% fee
  const f = await ad.fund({ owner: ME, legs: wallets.map((w) => ({ wallet: w, amount: parseEther("0.05") })) });
  assert.equal(done(f), wallets.length, why(f));
  record("bundle: fund 4 wallets", "passed");
  // a pool token (V3/LP, window still open: the bundle wallets are allowlisted first, as the creator would)
  await AL.setAllowlistedClient(CHAIN, v3Token, wallets.map((w) => w.address), true);
  for (const [label, token] of [["V3/LP pool", v3Token], ["graduated curve", curveToken]]) {
    const b = await ad.trade({ token, side: "buy", feeBps: 100, legs: wallets.map((w) => ({ wallet: w, amount: parseEther("0.005") })), slipBps: 3000 });
    assert.equal(done(b), wallets.length, `${label} buy: ${why(b)}`);
    await ad.settled?.();
    const held = await Promise.all(wallets.map((w) => bal(token, w.address)));
    assert.ok(held.every((h) => h > 0n), `${label}: every wallet holds`);
    const s = await ad.trade({ token, side: "sell", feeBps: 100, legs: wallets.map((w, i) => ({ wallet: w, amount: held[i] / 2n })), slipBps: 3000 });
    assert.equal(done(s), wallets.length, `${label} sell: ${why(s)}`);
    await ad.settled?.();
    record(`bundle: buy + sell x4 (${label})`, "passed");
  }
  // a fresh curve token (still on its curve)
  // a fresh TAXED curve token (2% + the 30% launch tax), bought at the desk's own default slippage (5%): the floor must
  // net the creator tax the pad's check compares against (review 2026-11-12: a gross floor reverted every wallet)
  const c2 = await X.launchClient(CHAIN, { name: "Fork Curve2", symbol: "FCRV2", metadataURI: meta("fork curve 2"), mode: 1, category: 0, taxBps: 200, lpMode: 0, launchTaxBps: 3000, launchTaxDuration: 600, quote: "", lockDuration: LOCK, holdersBps: 0, marketingBps: 0, marketing: "" });
  const b = await ad.trade({ token: c2.token, side: "buy", feeBps: 100, legs: wallets.map((w) => ({ wallet: w, amount: parseEther("0.005") })) });
  assert.equal(done(b), wallets.length, `curve buy: ${why(b)}`);
  await ad.settled?.();
  const held = await Promise.all(wallets.map((w) => bal(c2.token, w.address)));
  const s = await ad.trade({ token: c2.token, side: "sell", feeBps: 100, legs: wallets.map((w, i) => ({ wallet: w, amount: held[i] / 2n })) });
  assert.equal(done(s), wallets.length, `curve sell: ${why(s)}`);
  await ad.settled?.();
  const wethLeft = await Promise.all(wallets.map((w) => bal(getAddress(cfg.contracts.weth), w.address)));
  assert.ok(wethLeft.every((x) => x === 0n), "nothing left wrapped in a bundle wallet");
  record("bundle: buy + sell x4 (on the curve, 2% + 30% launch tax, default 5% slippage)", "passed");
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const sw = await ad.sweep({ token: c2.token, to, wallets });
  assert.equal(done(sw), wallets.length, why(sw));
  assert.ok((await bal(c2.token, to)) > 0n);
  assert.ok((await pub.getBalance({ address: to })) > 0n);
  record("bundle: sweep tokens + native to the owner", "passed");
  record("bundle: claim", "not run", "the EVM bundle desk has no claim step (dividend claims are Arc-only: lib/client/bundleDividends.ts)");
});
