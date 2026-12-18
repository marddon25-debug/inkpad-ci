#!/usr/bin/env node
/**
 * A READ THE *READER* MAKES, REFUSED - AND WHAT EVERY SURFACE DOWNSTREAM THEN SAYS.
 *
 *   pkill -f "anvil --fork-url"
 *   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
 *       --fork-block-number <head-2000> --port 8562 --silent &
 *   sleep 20
 *   MIN_CURVE_VIRTUAL_BASE=1350000000000000000 ~/.foundry/bin/forge script script/BscLockProof.s.sol --tc BscLockProof --rpc-url http://127.0.0.1:8562 \
 *       --broadcast --private-key 0xac09…ff80 --skip-simulation
 *   FORK_RPC=http://127.0.0.1:8562 node script/prove-reader-unread.mjs
 *
 * ── WHY THIS FILE EXISTS ───────────────────────────────────────────────────────────────
 * `prove-scan-rows.mjs` stages three degraded fixtures and they are all the same fixture: a
 * node declining a call the SCANNER makes (`eth_getCode`, `eth_getStorageAt`, the token's
 * `pair()`). Not one of them narrows a call the READER makes. That is not a gap in coverage,
 * it is a gap in the DOCTRINE: `lib/server/scanner.ts` carries the reads it could not make
 * and refuses to grade a row that rests on one, and everything it is grading arrives from
 * `lib/server/read.ts` as a finished number with no such history attached.
 *
 * So 367 green assertions across five harnesses could not see this:
 *
 *   `currentTaxBps: snipe ? Number(snipe[0]) : Number(st.baseTaxBps)`
 *
 * `antiSnipe()` is the ONLY read on the per-token path with a `.catch` - the other four throw
 * and take the token off the feed, which is honest. This one substituted the BASE rate. A
 * launch at `MAX_LAUNCH_TAX` published 2.00%, /api/token-info published 200 bps, /api/scan
 * turned a warn row into a pass and gained a point, and `authorities.unread` was empty,
 * because nothing had ever told the scanner there was anything to guard.
 *
 * Every fixture on this fork settled at 200/200 before this round, so "publish the base rate"
 * and "publish the live rate" were the same number in every test that existed. The staging
 * script now launches `hotTax` INSIDE its anti-snipe window - 3000 bps live over a 200 bps
 * base - which is the whole reason this file can measure anything.
 *
 * ── WHAT IS REAL AND WHAT IS INJECTED ─────────────────────────────────────────────────
 * Real: the chain (a local BNB Chain fork), `lib/server/read.ts`, `lib/server/tokenInfo.ts`,
 * `lib/server/scanner.ts`, `lib/server/client.ts`, `lib/chains.ts`, `lib/unread.ts`,
 * `components/SafetyPanel.tsx` and `components/TokenCard.tsx`, all stripped by the app's own
 * sucrase. Injected: deployment JSON in the shape `DeployMainnet.s.sol` writes, pointed at
 * the fork, a stub for `server-only`, and ONE narrowed transport rule per fixture chain.
 * NOTHING in web/ is modified.
 *
 * THE RULE IS NARROWED TO ONE SELECTOR ON ONE ADDRESS, for the reason `prove-scan-rows`
 * gives: refusing every call to a token would refuse its name and its balance too, the token
 * would drop off the feed, and a token that is absent proves nothing about a token that is
 * WRONG. `Multicall3.aggregate3` is dropped alongside it because `read.ts` documents that
 * fallback as NORMAL (`mcall`'s catch), and because the batched path reads `antiSnipe`
 * inside the multicall where a per-selector rule cannot reach it.
 *
 * Two `[chains]` warnings on stdout are EXPECTED and are the injection working: the fork's
 * deployment record claims `bsc-mainnet`, so `lib/chains.ts` drops the stub of that key it
 * ships with, and the staged pad has no router so every fixture chain reads as undeployed.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil, and it signs nothing.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8562";
const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const UNIV3_FACTORY = "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7";
const PANCAKE_V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
/** Canonical Multicall3 - `lib/server/cache.ts` MULTICALL3, the address every batched wave
 *  goes to. Narrowing on the ADDRESS rather than the selector covers `aggregate3` and the
 *  enumeration's paged calls alike. */
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
/** keccak("antiSnipe()")[0:4] - the one read this proof is about. */
const ANTISNIPE = "0xc41ba810";

const problems = [];
let passed = 0;
const check = (ok, what) => {
  if (ok) passed++;
  else problems.push(what);
  console.log(`${ok ? "  ok  " : " FAIL "} ${what}`);
};
const die = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};

// ── 1. the staged fork state ─────────────────────────────────────────────────────────
const fxPath = resolve(CONTRACTS, "deployments/bsc-fork-lockproof.json");
if (!existsSync(fxPath)) die(`${fxPath} is missing - run script/BscLockProof.s.sol first`);
const fx = JSON.parse(readFileSync(fxPath, "utf8"));
for (const k of ["launchpad", "hotTax", "hotTaxBps", "hotTaxBaseBps", "lockV2", "lockV3"]) {
  if (!fx[k]) die(`${fxPath} has no "${k}" - re-run script/BscLockProof.s.sol (it stages the anti-snipe fixture)`);
}

const viem = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { createPublicClient, http, parseAbi } = viem;
const forkChain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain: forkChain, transport: http(RPC) });

const bal = await pub.getBalance({ address: ANVIL_0 });
if (bal < 1000n * 10n ** 18n) die(`${RPC} is not a local anvil fork (anvil #0 holds ${bal} wei) - refusing to run`);

const forkBlock = await (async () => {
  try {
    const r = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_nodeInfo", params: [] }),
    });
    const j = await r.json();
    const n = Number(j?.result?.forkConfig?.forkBlockNumber ?? 0);
    if (n > 0) return n;
  } catch {}
  const head = Number(await pub.getBlockNumber());
  return Math.max(0, head - 120);
})();

// ── 2. THE ORACLE: the chain's own answer, read before any app code is loaded ────────
const tokenAbi = parseAbi([
  "function currentTaxBps() view returns (uint16)",
  "function baseTaxBps() view returns (uint16)",
  "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)",
]);
const padAbi = parseAbi(["function MAX_LAUNCH_TAX() view returns (uint16)", "function router() view returns (address)"]);
const call = (address, abi, fn, args = []) =>
  pub.readContract({ address, abi, functionName: fn, args }).then((v) => ({ ok: true, v }), () => ({ ok: false, v: null }));

const padRouter = (await call(fx.launchpad, padAbi, "router")).v ?? "0x0000000000000000000000000000000000000000";
const maxLaunchTax = Number((await call(fx.launchpad, padAbi, "MAX_LAUNCH_TAX")).v ?? 0);
const hotLive = Number((await call(fx.hotTax, tokenAbi, "currentTaxBps")).v ?? -1);
const hotBase = Number((await call(fx.hotTax, tokenAbi, "baseTaxBps")).v ?? -1);
const hotSnipe = (await call(fx.hotTax, tokenAbi, "antiSnipe")).v;
const settledLive = Number((await call(fx.lockV2, tokenAbi, "currentTaxBps")).v ?? -1);
const settledBase = Number((await call(fx.lockV2, tokenAbi, "baseTaxBps")).v ?? -1);

console.log(`fork ${RPC}   pad ${fx.launchpad}   fromBlock ${forkBlock}`);
console.log(`the chain, asked what each launch charges RIGHT NOW:`);
console.log(`  hotTax ${fx.hotTax}  currentTaxBps=${hotLive}  baseTaxBps=${hotBase}  timeLeft=${hotSnipe?.[3]}s  volumeLeft=${hotSnipe?.[4]}`);
console.log(`  lockV2 ${fx.lockV2}  currentTaxBps=${settledLive}  baseTaxBps=${settledBase}   <- settled: the shape every old fixture had`);

// ── 3. the app, loaded with the app's own toolchain ──────────────────────────────────
const scratch = mkdtempSync(join(tmpdir(), "unreadproof-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
// THE OFF-CHAIN STORES MOVE INTO THE SCRATCH DIRECTORY. `lib/server/kv.ts` resolves its
// filesystem fallback from `process.cwd()` at import time, and section 10 needs that store to
// FAIL - which means owning it. Nothing in the repo is touched, and every absolute path this
// file already uses (CONTRACTS, WEB) is resolved above.
process.chdir(scratch);

const chainJson = (key, chainId, baseSymbol = "WBNB") => ({
  chainId,
  key,
  rpcUrl: RPC,
  baseSymbol,
  baseDecimals: 18,
  fromBlock: forkBlock,
  feeTier: 3000,
  contracts: {
    factory: UNIV3_FACTORY,
    weth: WBNB,
    launchpad: fx.launchpad,
    locker: fx.v3Locker,
    router: padRouter,
    v2Factory: PANCAKE_V2_FACTORY,
    v2Router: PANCAKE_V2_ROUTER,
    curveGraduator: fx.graduator,
  },
  demoTokens: [],
});

/**
 * ONE CHAIN KEY PER FIXTURE, all pointing at the same fork.
 *
 * Not decoration: `getToken`, `tokenInfo` and `tokenScan` are each behind a stale-while-
 * revalidate cache keyed by (chain, address), so a second read of the same pair is answered
 * without touching the transport at all and the narrowed rule would never fire. Distinct
 * chain ids because `lib/chains.ts` drops a second entry claiming an id already taken - and
 * because `lib/padShape.ts` caches the pad's struct width per chain id, which is exactly the
 * kind of cross-fixture leak a shared id would hide.
 */
const CHAINS_UNDER_TEST = [
  ["healthy", "bsc-mainnet", 56, "./generated/base.json"],
  ["mc-only", "bsc-fork-mc", 5661, "./generated/robinhood.json"],
  ["dropped", "bsc-fork-drop", 5662, "./generated/ethereum-sepolia.json"],
  ["empty", "bsc-fork-empty", 5663, "./generated/base-sepolia.json"],
  ["reverted", "bsc-fork-revert", 5664, "./generated/robinhood-testnet.json"],
  // THE SECOND LAUNDERED READ, and the only difference is the quote asset's SYMBOL. This
  // harness refuses every off-chain fetch, so an asset WITH a USD reference falls back to the
  // fixed anchor in ./server/prices. That constant then multiplies every market cap on the
  // feed, and unless the payload says so there is nothing on screen to tell it apart from a
  // measured rate. WETH was the first asset this was proven on.
  ["weth", "bsc-fork-weth", 5665, "./generated/op-sepolia.json", "WETH"],
  // AND THE CONTROL, which is the whole reason the flag above is not a blanket warning: an
  // asset nobody quotes in dollars. `quoteUsdInfo` answers 0 for it and the UI shows the
  // figure in quote units - a real answer, nothing failed, nothing to name.
  //
  // THIS ENTRY USED TO BE WBNB, and that is the bug this round found. WBNB is the DEFAULT
  // quote on bsc-mainnet, the chain being deployed to, and it was in neither branch of
  // `quoteUsdInfo` - so it took this control's place and made "every USD figure is 0" look
  // like the intended answer for the production chain. BNB has a continuously quoted USD
  // market; a symbol nobody has ever traded is what this control actually needs.
  ["unref", "bsc-fork-unref", 5666, "./generated/unichain-sepolia.json", "ZZZ"],
  // THE READ THAT DOES NOT DEGRADE A FIELD - IT DELETES THE TOKEN. Every fixture above
  // narrows an OPTIONAL read and asks what the surfaces then print in one cell. This one
  // refuses the launchpad itself, so nothing about the token reads at all, and the question
  // becomes what the app says about a launch it could not look up. It used to say the launch
  // does not exist. See section 8 at the bottom.
  ["padblind", "bsc-fork-padblind", 5667, "./generated/arbitrum-sepolia.json"],
  // THE VENUE AXIS, THE ATTESTATION REGISTRY AND THE MARKET PAYLOAD'S OTHER TWO SOURCES.
  //
  // Every fixture above runs on ONE launch - `hotTax`, a bonding curve - and then asserts
  // about the whole pipeline. Three venues reach these modules by three different code paths
  // (a curve prices off its own reserves, a v3 pool off `slot0`, a graduated v2 pair off
  // `getReserves`), and a rule proven on one of them is a rule proven on one of them.
  //
  // ONE key, several TOKENS. The caches this file works around are keyed by (chain, address),
  // so distinct tokens on one chain are as isolated as distinct chains - the only thing that
  // would break it is `listTokens`, which seeds the per-token cache for EVERY token on the
  // chain, so nothing below calls it on this key.
  ["venues", "bsc-fork-venues", 5668, "./generated/arc.json"],
];
const KEY = Object.fromEntries(CHAINS_UNDER_TEST.map(([name, key]) => [name, key]));
const SUBSTITUTE = {};
for (const [name, key, id, slot, baseSymbol] of CHAINS_UNDER_TEST) {
  const file = join(scratch, `chain-${name}.json`);
  writeFileSync(file, JSON.stringify(chainJson(key, id, baseSymbol), null, 2));
  SUBSTITUTE[slot] = file;
}
writeFileSync(join(scratch, "server-only.js"), "module.exports = {};\n");
process.env.NEXT_PUBLIC_CHAINS = CHAINS_UNDER_TEST.map(([, key]) => key).join(",");

// ── 4. THE TRANSPORT, NARROWED ───────────────────────────────────────────────────────
// Off-chain sources are refused outright: Sourcify, ScamSniffer and CoinGecko are third
// parties and none of them is the subject of this proof. On top of that, per chain key, at
// most two eth_ rules - and every other read in the same scan goes to the real fork.
//
// The rule is keyed by the RPC URL's chain, which every request here shares, so it is keyed
// by a module-level switch the fixtures set around each call instead. That is the same shape
// `prove-scan-rows` uses and it is safe for the same reason: nothing here runs concurrently.
const realFetch = globalThis.fetch;
let blockedFetches = 0;
/** `{ multicall: bool, antiSnipe: "drop"|"empty"|"revert"|null, pad: bool, token: address,
 *  poolBal: address, logs: bool }`, or null. `pad` refuses every eth_call to the LAUNCHPAD,
 *  which is the one contract no read on this path can route around; `poolBal` refuses the two
 *  `balanceOf(pool)` reads `marketdata.ts` prices a pool with, and NOTHING else - the same
 *  selector against the CREATOR is a required read on the summary path and stays open, which
 *  is what makes it a fixture for one figure rather than for the token; `logs` refuses
 *  `eth_getLogs`, which is how an archive-less RPC degrades the trade sweep to silence. */
let rule = null;
const counts = { multicall: 0, antiSnipe: 0, pad: 0, poolBal: 0, logs: 0 };
const rpcTarget = (p) => (typeof p?.params?.[0] === "string" ? p.params[0] : (p?.params?.[0]?.to ?? ""));
const rpcData = (p) => String(p?.params?.[0]?.data ?? "").toLowerCase();
const BALANCE_OF = "0x70a08231"; // balanceOf(address)

/**
 * THE DURABLE STORE, AS UPSTASH'S REST TRANSPORT - section 13.
 *
 * `lib/server/kv.ts` has two implementations behind one interface, and only ONE of them runs
 * on Vercel: the branch taken when `KV_REST_API_URL` + `KV_REST_API_TOKEN` are set. Nothing
 * in this repo has ever set them, so every fixture for that module - including this file's
 * own section 10 - exercised the FILESYSTEM mirror, and the production branch's `catch` could
 * be flipped to `read: true` with every harness green. That branch is the one the site runs.
 *
 * So it is staged at the transport, the same way every other failure here is: the REST call
 * is a plain POST of `["GET", key]`, and this answers it. `null` when set, the mode is
 * inert and nothing is intercepted.
 */
const KV_ENDPOINT = "http://127.0.0.1:8613/kv";
let kvMode = null; // "down" | "miss" | "blob" | "corrupt"
let kvBlob = "{}";
const kvAsked = [];
const kvRespond = (cmd) => {
  kvAsked.push(cmd);
  // 502: the store is reachable and failing. `upstash()` throws on !ok, which is the shape a
  // socket reset takes too - both land in the one catch this section is about.
  if (kvMode === "down") return new Response('{"error":"upstash is having a day"}', { status: 502, headers: { "content-type": "application/json" } });
  const result = kvMode === "miss" ? null : kvMode === "corrupt" ? '{"0xdeadbeef": 1' : kvBlob;
  return new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });
};

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : (input?.url ?? String(input));
  if (kvMode && url.startsWith(KV_ENDPOINT)) {
    let cmd = null;
    try {
      cmd = JSON.parse(String(init?.body ?? "null"));
    } catch {}
    return kvRespond(cmd);
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)) {
    blockedFetches++;
    return Promise.reject(new Error(`prove-reader-unread refuses off-chain fetch: ${url}`));
  }
  if (!rule || !init?.body) return realFetch(input, init);
  let payload = null;
  try {
    payload = JSON.parse(String(init.body));
  } catch {}
  const reqs = Array.isArray(payload) ? payload : [payload];
  const isMulticall = (p) => rule.multicall && p?.method === "eth_call" && String(rpcTarget(p)).toLowerCase() === MULTICALL3;
  const isAntiSnipe = (p) =>
    rule.antiSnipe && p?.method === "eth_call" && String(rpcTarget(p)).toLowerCase() === rule.token && rpcData(p).startsWith(ANTISNIPE);
  const isPad = (p) => rule.pad && p?.method === "eth_call" && String(rpcTarget(p)).toLowerCase() === String(fx.launchpad).toLowerCase();
  // `balanceOf(<the pool>)` and nothing else. The ARGUMENT is what is matched, not the
  // selector: `balanceOf(<the creator>)` is a required read on the same token in the same
  // scan, and refusing it would drop the launch instead of degrading one figure.
  const isPoolBal = (p) =>
    rule.poolBal && p?.method === "eth_call" && rpcData(p).startsWith(BALANCE_OF) && rpcData(p).endsWith(String(rule.poolBal).slice(2).toLowerCase());
  const isLogs = (p) => rule.logs && p?.method === "eth_getLogs";

  // A DROPPED REQUEST IS A TRANSPORT FAILURE, so it is staged at the transport: a 429, which
  // is what a public RPC sends inside a rate-limit window and which viem retries. Nothing
  // below is a decode error dressed up as one.
  if (reqs.some((p) => isMulticall(p) || isPad(p) || isPoolBal(p) || isLogs(p) || (isAntiSnipe(p) && rule.antiSnipe === "drop"))) {
    for (const p of reqs) {
      if (isMulticall(p)) counts.multicall++;
      if (isPad(p)) counts.pad++;
      if (isPoolBal(p)) counts.poolBal++;
      if (isLogs(p)) counts.logs++;
      if (isAntiSnipe(p) && rule.antiSnipe === "drop") counts.antiSnipe++;
    }
    return new Response('{"error":"rate limited"}', { status: 429, headers: { "content-type": "application/json" } });
  }

  // The other two are the chain ANSWERING: an empty return (a contract whose fallback returns
  // nothing) and a revert (a contract with no such function and no fallback). Both are the
  // shape a pre-antiSnipe token gives, and both must read as "there is no window here" -
  // never as "the rate is unknown", or three shipped chains go grey for no reason.
  if (reqs.some(isAntiSnipe)) {
    const one = (p) => {
      if (!isAntiSnipe(p)) return null;
      counts.antiSnipe++;
      return rule.antiSnipe === "empty"
        ? { jsonrpc: "2.0", id: p.id ?? null, result: "0x" }
        : { jsonrpc: "2.0", id: p.id ?? null, error: { code: 3, message: "execution reverted", data: "0x" } };
    };
    const body = Array.isArray(payload) ? payload.map((p) => one(p) ?? p) : one(payload);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
};

const req = createRequire(join(WEB, "package.json"));
const { transform } = req("sucrase");
req("pirates").addHook(
  (code, filePath) =>
    transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
  { exts: [".ts", ".tsx"], ignoreNodeModules: true },
);

const Module = req("node:module");
const tsconfig = req(join(WEB, "tsconfig.json"));
const aliasRoot = resolve(WEB, (tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*").replace(/\/\*$/, ""));
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === "server-only") return join(scratch, "server-only.js");
  if (parent?.filename?.endsWith(join("lib", "chains.ts")) && SUBSTITUTE[request]) return SUBSTITUTE[request];
  return resolveFilename.call(this, request.startsWith("@/") ? join(aliasRoot, request.slice(2)) : request, parent, ...rest);
};

const { getToken, getTokenLookup, listTokens, feedStatus, getTrades } = req(join(WEB, "lib/server/read.ts"));
const { launchpadTokenState } = req(join(WEB, "lib/server/verifyContract.ts"));
const { marketData } = req(join(WEB, "lib/server/marketdata.ts"));
const { tokenInfoFor } = req(join(WEB, "lib/server/tokenInfo.ts"));
const { tokenScan } = req(join(WEB, "lib/server/scanner.ts"));
const { boardFor } = req(join(WEB, "lib/server/board.ts"));
const { UNREAD_ANTISNIPE, UNREAD_KYC, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_TRADES, isUnread } = req(join(WEB, "lib/unread.ts"));
const { launchTaxActive, launchTaxTitle } = req(join(WEB, "components/TokenCard.tsx"));
const { SafetyPanel } = req(join(WEB, "components/SafetyPanel.tsx"));
const React = req("react");
const { renderToStaticMarkup } = req("react-dom/server");
const { CHAINS } = req(join(WEB, "lib/chains.ts"));
for (const [, key] of CHAINS_UNDER_TEST) {
  if (!CHAINS.some((c) => c.key === key)) die(`lib/chains.ts is not serving ${key} (it has: ${CHAINS.map((c) => c.key).join(", ")})`);
}

// ── 5. the fixtures ──────────────────────────────────────────────────────────────────
/** Everything one fixture produces about one launch, through the real app modules. */
async function observe(title, chainKey, token, ruleFor) {
  console.log(`\n──────── ${title}`);
  rule = ruleFor ? { token: String(token).toLowerCase(), ...ruleFor } : null;
  const before = { ...counts };
  const summary = await getToken(chainKey, token).catch((e) => {
    console.log(`  getToken ERROR: ${e?.shortMessage ?? e?.message ?? String(e)}`);
    return null;
  });
  const info = await tokenInfoFor(chainKey, token).catch(() => null);
  const scan = await tokenScan(chainKey, token).catch((e) => {
    console.log(`  scan ERROR: ${e?.shortMessage ?? e?.message ?? String(e)}`);
    return null;
  });
  const feed = await listTokens(chainKey).catch(() => []);
  const status = feedStatus(chainKey);
  rule = null;
  const refused = { multicall: counts.multicall - before.multicall, antiSnipe: counts.antiSnipe - before.antiSnipe };
  const buyRow = scan?.rows.find((r) => r.key === "tax-buy");
  const sellRow = scan?.rows.find((r) => r.key === "tax-sell");
  console.log(`  refused: ${refused.multicall} multicall, ${refused.antiSnipe} antiSnipe`);
  console.log(`  summary: currentTaxBps=${summary?.currentTaxBps} taxBps=${summary?.taxBps} launchTaxBps=${summary?.launchTaxBps} leftSec=${summary?.launchTaxLeftSec}`);
  console.log(`  summary.unread=${JSON.stringify(summary?.unread ?? null)}`);
  console.log(`  token-info: tax.currentBps=${JSON.stringify(info?.tax?.currentBps)} tax.baseBps=${JSON.stringify(info?.tax?.baseBps)}`);
  console.log(`  scan: ${scan?.score.ok}/${scan?.score.total} (+${scan?.score.unknown} unknown)  buy=[${buyRow?.verdict}] ${buyRow?.value}  sell=[${sellRow?.verdict}] ${sellRow?.value}`);
  console.log(`  scan.unread=${JSON.stringify(scan?.unread ?? null)}`);
  console.log(`  feed: ${feed.length} tokens   feedStatus known=${status?.known} served=${status?.served}`);
  return { summary, info, scan, feed, status, refused, buyRow, sellRow };
}

/** The panel a buyer reads, rendered from the summary the fixture actually produced. */
const flat = (t) =>
  renderToStaticMarkup(React.createElement(SafetyPanel, { t }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const healthy = await observe("HEALTHY - every read answers, on a launch inside its anti-snipe window", KEY.healthy, fx.hotTax, null);
const mcOnly = await observe("THE MULTICALL IS REFUSED - the fallback read.ts documents as NORMAL", KEY["mc-only"], fx.hotTax, { multicall: true, antiSnipe: null });
const dropped = await observe("AND antiSnipe() IS REFUSED TOO - the reproduction", KEY.dropped, fx.hotTax, { multicall: true, antiSnipe: "drop" });
const emptied = await observe("THE CHAIN ANSWERS 'no such view' (empty return) - a pre-antiSnipe token", KEY.empty, fx.hotTax, { multicall: true, antiSnipe: "empty" });
const reverted = await observe("THE CHAIN ANSWERS 'no such view' (revert) - the other shape of the same token", KEY.reverted, fx.hotTax, { multicall: true, antiSnipe: "revert" });
const priced = await observe("A QUOTE ASSET WITH A USD REFERENCE, and the reference is unreachable", KEY.weth, fx.hotTax, null);
const unref = await observe("A QUOTE ASSET WITH NO USD REFERENCE AT ALL - the control for that flag", KEY.unref, fx.hotTax, null);

// ── 6. WHAT HAS TO BE TRUE ───────────────────────────────────────────────────────────
console.log("\n──────── assertions");

// THE SETUP, stated before anything is judged on it. Without a launch whose live rate and
// posted rate differ, every assertion below passes for the wrong reason.
check(maxLaunchTax === 3000, `the pad's ceiling is ${maxLaunchTax} bps`);
check(hotLive === maxLaunchTax, `THE SETUP: the staged launch is charging the ceiling right now (${hotLive} bps)`);
check(hotBase === 200, `over a ${hotBase} bps base, so the live rate and the posted rate are ${hotLive - hotBase} points apart`);
check(hotLive !== hotBase, "and they are DIFFERENT NUMBERS - the property every fixture on this fork lacked before this round");
check(settledLive === settledBase, `THE CONTROL FOR THE SETUP: the older fixtures settle at ${settledLive}/${settledBase}, which is why substituting one for the other was invisible`);
check(Number(hotSnipe?.[3] ?? 0) > 0, `the window is open on the time axis (${hotSnipe?.[3]}s left)`);

// ── HEALTHY: the number is the chain's ────────────────────────────────────────────────
check(!!healthy.summary, "a healthy read produces a summary");
check(healthy.summary?.currentTaxBps === hotLive, `the summary carries the rate the token charges (${healthy.summary?.currentTaxBps} vs the chain's ${hotLive})`);
check(healthy.summary?.taxBps === hotBase, `and the base rate beside it (${healthy.summary?.taxBps})`);
// Scoped to the tax read on purpose. The list also carries the USD reference, which this
// harness refuses on purpose (see the block at the bottom) - asserting the list is EMPTY
// would be asserting that a deliberately-broken third party came back.
check(!isUnread(healthy.summary, UNREAD_ANTISNIPE), `the tax read is not reported unread (${JSON.stringify(healthy.summary?.unread)})`);
check(healthy.info?.tax?.currentBps === hotLive, `/api/token-info publishes the live rate (${healthy.info?.tax?.currentBps})`);
check(healthy.buyRow?.verdict !== "unknown", `/api/scan grades the Buy tax row (${healthy.buyRow?.verdict})`);
check(String(healthy.buyRow?.value).includes("30.00%"), `and prints what a buy pays right now (${healthy.buyRow?.value})`);
check(!(healthy.scan?.unread ?? []).includes(UNREAD_ANTISNIPE), "and does not name a read that answered");

// ── THE MULTICALL FALLBACK ALONE: the isolation control ──────────────────────────────
// If this fixture and the next one differed in more than one rule, the next one would prove
// nothing about `antiSnipe()`. Everything here must match the healthy run exactly.
check(mcOnly.refused.multicall > 0, `Multicall3 really was refused (${mcOnly.refused.multicall} calls)`);
check(mcOnly.refused.antiSnipe === 0, "and antiSnipe() was NOT - this fixture changes one thing");
check(mcOnly.summary?.currentTaxBps === hotLive, `the per-token path reads the same live rate (${mcOnly.summary?.currentTaxBps})`);
check(!isUnread(mcOnly.summary, UNREAD_ANTISNIPE), "and reports nothing unread, because nothing was");
check(mcOnly.info?.tax?.currentBps === hotLive, `/api/token-info is unchanged (${mcOnly.info?.tax?.currentBps})`);
check(mcOnly.buyRow?.verdict === healthy.buyRow?.verdict, `/api/scan grades the Buy tax row identically (${mcOnly.buyRow?.verdict})`);
check(mcOnly.buyRow?.value === healthy.buyRow?.value, `with the same value (${mcOnly.buyRow?.value})`);
check(mcOnly.scan?.score.ok === healthy.scan?.score.ok && mcOnly.scan?.score.total === healthy.scan?.score.total, `and the same score (${mcOnly.scan?.score.ok}/${mcOnly.scan?.score.total})`);
check(mcOnly.feed.length === healthy.feed.length && mcOnly.feed.length > 0, `the whole feed still serves through the fallback (${mcOnly.feed.length} tokens)`);

/* ── THE ONE BRANCH IN THIS FILE'S SUBJECT THAT NOTHING HERE REACHES ─────────────────
 *
 * `read.ts` carries the same distinction on the BATCHED path, through `McResult.transport`:
 * a sub-call that reverted (the chain answered) versus one whose CHUNK never landed (nothing
 * was learned). The fixtures above all force the per-token path by refusing Multicall3
 * outright, so `snipeUnread: !snipe && dropped(plan.snipe)` never evaluates true here.
 *
 * IT IS NOT A MISSING FIXTURE. It is arithmetic, and worth writing down so the next pass
 * does not spend the round rediscovering it:
 *
 *   • `mcall` sets `transport` per CHUNK, and a plan's `launch` and `snipe` are pushed
 *     adjacently, so the branch needs `launch` at index 119 and `snipe` at 120 - the plan has
 *     to straddle a `MC_CHUNK` (120) boundary. Any other arrangement either keeps both in a
 *     chunk that landed, or loses `getLaunch` too and drops the token to the per-token path.
 *   • a plan is 6 sub-calls cold, 3 warm, plus 1-2 more when a pool is pinned: the reachable
 *     block sizes are 3, 4, 5, 6 and 8. EVERY ONE OF THEM DIVIDES 120. So with a uniform
 *     population every prefix sum is ≡ 0 (mod b) and 119 is not, at any pad size. The only
 *     size that could work is 7 (7·17 = 119), which needs `immutableCache` cold while
 *     `poolCache` is warm - and `rememberImmutable` writes both together.
 *   • so it takes a HETEROGENEOUS pad: >120 sub-calls in wave A plus at least one launch
 *     whose recorded `pool` is the zero address (3 calls, not 4). `Launchpad.launch` creates
 *     the venue address at LAUNCH on every mode this fixture has - `youngV2Pair`,
 *     `lockYoungV3Pool` and `hotTaxPool` are all non-zero on launches that have never traded -
 *     so this pad cannot produce one. A second pad, ~31 launches, one of them pool-less.
 *
 * Left as a note rather than a `console.log`: nothing is being measured here, and a printed
 * "finding" that is really a to-do is how the last three rounds accumulated theirs.
 */

// ── THE REPRODUCTION: one more refused read ──────────────────────────────────────────
check(dropped.refused.antiSnipe > 0, `antiSnipe() really was refused (${dropped.refused.antiSnipe} attempts, i.e. the read plus viem's retries)`);
check(!!dropped.summary, "the token is STILL SERVED - a dropped optional read must not take a launch off the feed");
check(dropped.summary?.currentTaxBps !== hotBase, `THE DEFECT: the live rate is not silently replaced by the base rate (${dropped.summary?.currentTaxBps}, base ${hotBase})`);
check(dropped.summary?.currentTaxBps === 0, `it is 0, the sentinel every consumer already floors at the base (${dropped.summary?.currentTaxBps})`);
check(isUnread(dropped.summary, UNREAD_ANTISNIPE), `and the summary NAMES the read that did not come back (${JSON.stringify(dropped.summary?.unread)})`);
check(dropped.summary?.taxBps === hotBase, `while the reads that DID answer are untouched (taxBps ${dropped.summary?.taxBps})`);
check(dropped.summary?.launchTaxBps === maxLaunchTax, `including the posted window off the launch record (launchTaxBps ${dropped.summary?.launchTaxBps})`);
check(dropped.feed.length === healthy.feed.length, `and the feed is not short (${dropped.feed.length} of ${healthy.feed.length})`);
check(!!dropped.status && dropped.status.served === dropped.status.known, `feedStatus reports nothing lost (served ${dropped.status?.served} of ${dropped.status?.known}), so x-tokenlist-partial does not cry wolf`);

// ── the machine feed ─────────────────────────────────────────────────────────────────
check(dropped.info?.tax?.currentBps === null, `/api/token-info publishes null, not a number a router would act on (${JSON.stringify(dropped.info?.tax?.currentBps)})`);
check(dropped.info?.tax?.currentBps !== hotBase, "and specifically not the base rate, which is what an aggregator would have discounted by");
check(dropped.info?.tax?.baseBps === hotBase, `while the base rate is still published, because it was read (${dropped.info?.tax?.baseBps})`);

// ── /api/scan: the free point ────────────────────────────────────────────────────────
check(dropped.buyRow?.verdict === "unknown", `the Buy tax row is UNKNOWN rather than a pass (${dropped.buyRow?.verdict})`);
check(dropped.buyRow?.value === "unknown", `and says so where the rate would be (${dropped.buyRow?.value})`);
check(/antiSnipe/.test(String(dropped.buyRow?.reason)), `naming the read that did not answer (${dropped.buyRow?.reason})`);
check(/MAX_LAUNCH_TAX|anti-snipe/i.test(String(dropped.buyRow?.detail)), `and what that leaves unknown (${String(dropped.buyRow?.detail).slice(0, 90)}…)`);
check(dropped.sellRow?.verdict === "unknown", `so is the Sell tax row, which quotes the same number (${dropped.sellRow?.verdict})`);
check((dropped.scan?.score.unknown ?? 0) > (healthy.scan?.score.unknown ?? 0), `the count of undecided checks goes UP (${dropped.scan?.score.unknown} vs ${healthy.scan?.score.unknown})`);
check((dropped.scan?.score.total ?? 0) < (healthy.scan?.score.total ?? 0), `the denominator goes DOWN, because an unrun check is not a question this scan answered (${dropped.scan?.score.total} vs ${healthy.scan?.score.total})`);
check((dropped.scan?.score.ok ?? 99) <= (healthy.scan?.score.ok ?? 0), `and the passes do not go UP - the free point is gone (${dropped.scan?.score.ok} vs ${healthy.scan?.score.ok})`);
check((dropped.scan?.unread ?? []).includes(UNREAD_ANTISNIPE), `the report publishes the read among the ones that did not answer (${JSON.stringify(dropped.scan?.unread)})`);
check(!(healthy.scan?.unread ?? []).includes(UNREAD_ANTISNIPE), "which the healthy report does not, so the field means something");

// ── the page a buyer reads ───────────────────────────────────────────────────────────
{
  const hot = flat(healthy.summary);
  const blind = flat(dropped.summary);
  console.log(`\n  SafetyPanel healthy -> ${hot.match(/Tax [^ ]+ ?[a-z]*/)?.[0]}  ${hot.match(/\d\/\d/)?.[0]}`);
  console.log(`  SafetyPanel dropped -> ${blind.match(/Tax [^ ]+ ?[a-z]*/)?.[0]}  ${blind.match(/\d\/\d/)?.[0]}`);
  check(hot.includes("30.00% now"), "the healthy panel prints the rate a trade pays right now");
  check(!hot.includes("6/6"), "and does not score a clean sweep over a 30% haircut");
  check(!/2\.00% now/.test(blind), "THE PANEL DOES NOT PRINT THE BASE RATE AS THE LIVE ONE when the read failed");
  check(/did not read/.test(blind), `it says the live rate did not read (${blind.match(/the live rate[^.]*/)?.[0] ?? "(not found)"})`);
  check(/floor/.test(blind), "and that the base is a floor rather than the price");
  check(!blind.includes("6/6"), `and it cannot show a perfect score over a rate nobody read (${blind.match(/\d\/\d/)?.[0]})`);
  check(/unknown/.test(blind), `while publishing how many checks went undecided (${blind.match(/\d+ unknown/)?.[0] ?? "(none)"})`);
  // The denominator, which is the assertion a "just print a warning" fix would fail.
  const denom = (s) => Number((s.match(/(\d)\/(\d)/) ?? [0, 0, 0])[2]);
  check(denom(blind) === denom(hot) - 1, `the undecided row leaves the denominator entirely (${denom(blind)} vs ${denom(hot)})`);
}

// ── the chip on the card and the token page ──────────────────────────────────────────
{
  const ltHot = launchTaxActive(healthy.summary);
  const ltBlind = launchTaxActive(dropped.summary);
  check(!!ltHot && ltHot.unread === false, "a healthy launch inside its window still gets the launch-tax chip");
  check(ltHot?.label === "30% launch tax", `quoting the live rate (${ltHot?.label})`);
  check(!!ltBlind, "AND THE CHIP DOES NOT VANISH when the rate is unread - `currentTaxBps > taxBps` is false for 0");
  check(ltBlind?.unread === true, "it says the rate is unknown");
  check(/unknown/.test(String(ltBlind?.label)), `on the chip itself (${ltBlind?.label})`);
  check(/did not read/.test(launchTaxTitle(ltBlind ?? ltHot)), "and explains it in the tooltip");
  check(!/^0% /.test(String(ltBlind?.label)), "and never prints 0% launch tax, which is what the sentinel would render as");
}

// ── THE OVER-CORRECTION, which is the other way to be wrong ──────────────────────────
// A pre-antiSnipe token is not an unread token: the base rate IS the live rate there, and
// three shipped chains are full of them. If "the read failed" and "there is no such view"
// were folded together, every launch on ethereum-sepolia, base-sepolia and robinhood would
// go grey - a false alarm on every one of them, which is how a reader learns to ignore the
// row that is not false.
for (const [what, fixture] of [["an empty return", emptied], ["a revert", reverted]]) {
  check(fixture.refused.antiSnipe > 0, `${what}: the call really was answered that way (${fixture.refused.antiSnipe})`);
  check(!!fixture.summary, `${what}: the token is served`);
  check(!isUnread(fixture.summary, UNREAD_ANTISNIPE), `${what}: THE TAX READ is not reported unread - the chain answered (${JSON.stringify(fixture.summary?.unread)})`);
  check(fixture.summary?.currentTaxBps === hotBase, `${what}: the base rate IS the live rate for a token with no anti-snipe view (${fixture.summary?.currentTaxBps})`);
  check(fixture.info?.tax?.currentBps === hotBase, `${what}: and /api/token-info publishes it as a number, not null (${JSON.stringify(fixture.info?.tax?.currentBps)})`);
  check(fixture.buyRow?.verdict !== "unknown", `${what}: /api/scan still grades the Buy tax row (${fixture.buyRow?.verdict})`);
  check(fixture.scan?.score.total === healthy.scan?.score.total, `${what}: and the denominator is unchanged (${fixture.scan?.score.total})`);
}

// ── THE SECOND FIELD WITH THE SAME SHAPE: the USD figure ─────────────────────────────
// `priceUsd` and `mcapUsd` are `priceBase * quoteUsd`, and `quoteUsd` answers a fixed anchor
// when CoinGecko is unreachable - documented in ./prices as "so a rate-limit never breaks the
// page", which is right for a label and invisible for a market cap. `ethUsdInfo` already knew
// the difference and only a payment path was asking; the feed now asks too.
const QUOTE_USD_UNREAD = "the quote asset's USD price";
{
  const marked = isUnread(priced.summary, QUOTE_USD_UNREAD);
  console.log(`\n  WETH chain: priceUsd=${priced.summary?.priceUsd} mcapUsd=${priced.summary?.mcapUsd} unread=${JSON.stringify(priced.summary?.unread)}`);
  check(!!priced.summary, "the WETH-quoted chain serves the launch");
  check((priced.summary?.mcapUsd ?? 0) > 0, `it publishes a USD market cap (${priced.summary?.mcapUsd})`);
  check(marked, `and NAMES the reference it could not read (${JSON.stringify(priced.summary?.unread)})`);
  check(isUnread(priced.summary, UNREAD_ANTISNIPE) === false, "while the live tax read, which did answer, is not swept up with it");
  // THE CONTROL, and it is the whole reason this is not a blanket flag: an asset nobody
  // quotes in dollars. `priceUsd: 0` there is a real answer - the UI shows the base figure -
  // and flagging it would put a warning on every launch on every chain in this fixture.
  console.log(`  unreferenced chain: mcapUsd=${unref.summary?.mcapUsd} unread=${JSON.stringify(unref.summary?.unread)}`);
  check(!!unref.summary, "the unreferenced chain serves the launch too");
  check((unref.summary?.mcapUsd ?? -1) === 0, `CONTROL: an asset with no USD reference has no USD figure (${unref.summary?.mcapUsd})`);
  check(!isUnread(unref.summary, QUOTE_USD_UNREAD), "and nothing is flagged for it, because nothing failed");
}

// ── THE ASSERTION THAT USED TO SIT HERE AND SAID THE OPPOSITE ────────────────────────
//
// The control above was WBNB, asserting "a WBNB quote has no USD reference, so there is no
// USD figure". It passed, it was precise, and it was wrong about the world: WBNB is the
// DEFAULT quote on bsc-mainnet - the chain this whole round is deploying to - and BNB has one
// of the deepest USD markets there is. What the assertion actually pinned was a hole in
// `quoteUsdInfo`, which matched stables and WETH/ETH and answered `{ usd: 0, live: true }` for
// everything else. Every USD figure on every default launch on the deploy target was then
// `x * 0`, reported as a live rate so no `unread` entry could fire, and `fmtUsdCompact(0)` is
// the string "$0". Measured on a fork against a graduated launch holding 17.244 WBNB in its
// real PancakeSwap pair, with every read healthy: header "Liquidity $0" beside a card reading
// "Market cap 45.058 WBNB".
//
// So the same fixture is asserted here with the sign flipped. bsc-mainnet is not a special
// case of the WETH rule - it is the rule.
{
  console.log(`\n  bsc-mainnet (WBNB): mcapUsd=${healthy.summary?.mcapUsd} unread=${JSON.stringify(healthy.summary?.unread)}`);
  check((healthy.summary?.mcapUsd ?? 0) > 0, `THE DEPLOY TARGET publishes a USD market cap on a WBNB quote (${healthy.summary?.mcapUsd})`);
  check(isUnread(healthy.summary, QUOTE_USD_UNREAD), "and, with CoinGecko refused here, names the reference it could not read");
  check(!isUnread(healthy.summary, UNREAD_ANTISNIPE), "while everything that DID read is still unflagged");
  // The anchor is per asset. One ETH-shaped constant standing in for BNB would be ~5x out and
  // would look entirely plausible in the column it lands in.
  const bnbRate = (healthy.summary?.mcapUsd ?? 0) / ((healthy.summary?.priceBase ?? 1) * 1e9);
  check(bnbRate > 0 && bnbRate < 5000, `the anchor behind it is BNB-shaped, not ETH-shaped (${bnbRate})`);
}

// ── THE SECOND PAYLOAD, which carried the same figures and NONE of the history ───────
//
// Everything above is `TokenSummary`, which learned to carry the USD reference last round.
// `lib/server/marketdata.ts` produces the OTHER payload the token page renders - the six-stat
// header, the liquidity figure, the 24h volume - and it imported `quoteUsd`, the blind getter
// whose own docstring says "prefer `quoteUsdInfo` anywhere the number is shown: this one
// cannot say where it came from". So with the reference refused, the summary said so and this
// did not, and the header printed Market cap / Liquidity / Volume off the fixed anchor. The
// page prefers `market.quoteUsd` over the summary's rate, so the candle chart's whole y-axis
// was denominated in it too.
//
// Rendered against the real fork, through the real module. Nothing here is a fixture object.
{
  const mdWbnb = await marketData(KEY.healthy, fx.hotTax).catch((e) => ({ error: String(e?.message ?? e) }));
  const mdUnref = await marketData(KEY.unref, fx.hotTax).catch((e) => ({ error: String(e?.message ?? e) }));
  console.log(`\n  marketData(WBNB):  quoteUsd=${mdWbnb.quoteUsd} mcapUsd=${mdWbnb.mcapUsd} mcapBase=${mdWbnb.mcapBase} unread=${JSON.stringify(mdWbnb.unread)}`);
  console.log(`  marketData(no ref): quoteUsd=${mdUnref.quoteUsd} mcapUsd=${mdUnref.mcapUsd} mcapBase=${mdUnref.mcapBase} unread=${JSON.stringify(mdUnref.unread)}`);
  check(!mdWbnb.error, `the market payload is produced at all (${mdWbnb.error ?? "ok"})`);
  check((mdWbnb.quoteUsd ?? 0) > 0, `it converts at a WBNB rate (${mdWbnb.quoteUsd})`);
  check(isUnread(mdWbnb, QUOTE_USD_UNREAD), `and NAMES the reference it could not read (${JSON.stringify(mdWbnb.unread)})`);
  // The two payloads have to agree, because they are rendered three inches apart. Disagreeing
  // about whether a number was read is exactly the defect this whole file is about.
  check(
    isUnread(mdWbnb, QUOTE_USD_UNREAD) === isUnread(healthy.summary, QUOTE_USD_UNREAD),
    "and it agrees with the token summary on the same page about it",
  );
  // The surfaces need something to fall back TO, so the base figures travel with the USD ones.
  check((mdWbnb.mcapBase ?? 0) > 0, `the market cap in quote units travels beside the USD one (${mdWbnb.mcapBase})`);
  check(typeof mdWbnb.volume24hBase === "number", `so does the 24h volume (${mdWbnb.volume24hBase})`);
  check(mdWbnb.quoteSymbol === "WBNB", `and the unit to label them with (${mdWbnb.quoteSymbol})`);
  // THE CONTROL AGAIN, one layer out: no reference is not a failed reference.
  check(!mdUnref.error && mdUnref.quoteUsd === 0, `CONTROL: an unreferenced quote converts at 0 (${mdUnref.quoteUsd})`);
  check(!isUnread(mdUnref, QUOTE_USD_UNREAD), `and flags nothing for it (${JSON.stringify(mdUnref.unread)})`);
}

// ── 8. A LIVE LAUNCH TOLD IT DOES NOT EXIST ──────────────────────────────────────────
//
// Everything above narrows an OPTIONAL read and asks what one cell then prints. This is the
// other half of the same doctrine: what the app says when the read that fails is not
// optional at all.
//
// `getToken` answered `null` for two different facts - "getLaunch answered and there is no
// launch at this address" and "eight reads went out and none came back" - and the same
// function already computed the difference (`noPool`) to decide what it could cache, then
// discarded it at its own boundary. So one refused `eth_call` on a cold cache made
// `/api/scan` and `/api/verify-contract` answer, verbatim:
//
//     "that address is not a token launched here"
//
// about a launch that is live on the chain they are describing. The FEED never had this
// problem and that is the contrast worth stating: a token missing from `listTokens` is one
// row fewer, `feedStatus` reports 9 of 10 served, and `/api/tokenlist` sends
// `x-tokenlist-partial`. Absence is honest in a LIST. It is not honest in a SENTENCE.
//
// The rule here refuses every eth_call to the LAUNCHPAD, which is the one contract this path
// cannot route around - not an optional view with a fallback, so nothing about the token
// reads at all. That is the shape of the failure the defect needed.
{
  console.log(`\n──────── THE PAD ITSELF IS REFUSED - a live launch the app cannot look up`);

  // ── THE CONTROLS FIRST, on the healthy chain. A fix that turns every real 404 into
  // "try again" is the same defect facing the other way, and it would be invisible without
  // an address that genuinely is not a launch. WBNB is one: a real ERC20 on this fork, with
  // a name and a symbol, that this launchpad did not create.
  const gateReal = await launchpadTokenState(KEY.healthy, fx.hotTax);
  const gateNot = await launchpadTokenState(KEY.healthy, WBNB);
  const lookReal = await getTokenLookup(KEY.healthy, fx.hotTax);
  const lookNot = await getTokenLookup(KEY.healthy, WBNB);
  const scanNot = await tokenScan(KEY.healthy, WBNB).then(() => null, (e) => e);
  console.log(`  healthy: gate(launch)=${gateReal} gate(WBNB)=${gateNot} lookup(launch)=${lookReal.state} lookup(WBNB)=${lookNot.state}`);
  console.log(`  healthy: scan(WBNB) -> ${scanNot?.status} "${scanNot?.message}"`);
  check(gateReal === "yes", `the gate confirms a real launch (${gateReal})`);
  check(lookReal.state === "ok" && !!lookReal.token, `and the reader returns it (${lookReal.state})`);
  check(gateNot === "no", `CONTROL: an address this pad did not launch is a definite no (${gateNot})`);
  check(lookNot.state === "absent", `CONTROL: and the reader calls it absent, not unread (${lookNot.state})`);
  check(scanNot?.status === 404, `CONTROL: so the 404 SURVIVES the fix (${scanNot?.status})`);
  check(/not a token launched here/.test(String(scanNot?.message)), `CONTROL: with the sentence that is true about it (${scanNot?.message})`);

  // ── THE DEFECT. Same live launch, same fork, one contract refused.
  const padBefore = counts.pad;
  rule = { token: String(fx.hotTax).toLowerCase(), multicall: true, pad: true };
  const gateBlind = await launchpadTokenState(KEY.padblind, fx.hotTax);
  const lookBlind = await getTokenLookup(KEY.padblind, fx.hotTax);
  const scanBlind = await tokenScan(KEY.padblind, fx.hotTax).then(() => null, (e) => e);
  const feedBlind = await listTokens(KEY.padblind).catch(() => []);
  rule = null;
  const padRefused = counts.pad - padBefore;
  console.log(`  refused: ${padRefused} eth_calls to the launchpad`);
  console.log(`  blind: gate=${gateBlind} lookup=${lookBlind.state}`);
  console.log(`  blind: scan -> ${scanBlind?.status} "${scanBlind?.message}"`);
  check(padRefused > 0, `the launchpad really was refused (${padRefused} calls, i.e. the reads plus viem's retries)`);
  check(gateBlind !== "no", `THE DEFECT: the gate does not answer "not a launch" about a launch it could not read (${gateBlind})`);
  check(gateBlind === "unread", `it says the read did not come back (${gateBlind})`);
  check(lookBlind.state !== "absent", `THE DEFECT, one layer in: the reader does not call the token absent either (${lookBlind.state})`);
  check(lookBlind.state === "unread" && lookBlind.token === null, `it says the same thing the gate does (${lookBlind.state})`);

  // THE SENTENCE, which is the whole point - the rest is plumbing.
  check(!!scanBlind, "the scan still refuses to serve a report it could not build");
  check(!/not a token launched here/.test(String(scanBlind?.message)), `and NEVER says the launch does not exist (${scanBlind?.message})`);
  check(scanBlind?.status === 503, `it answers 503, not 404 - the difference between "you are wrong" and "ask me again" (${scanBlind?.status})`);
  check(/try again/.test(String(scanBlind?.message)), `and tells the caller what to do about it (${scanBlind?.message})`);
  check(scanBlind?.expose === true, "the message is marked publishable, so apiFail's 5xx blanking does not swallow it");

  // AND IT MUST NOT STICK. The old gate cached the failure as a negative for a full minute,
  // so one blip became 60s of a wrong sentence for everybody who asked about that token.
  const gateAfter = await launchpadTokenState(KEY.padblind, fx.hotTax);
  console.log(`  and immediately after, with the rule lifted: gate=${gateAfter}`);
  check(gateAfter === "yes", `the very next call, unblocked, confirms the launch (${gateAfter}) - the failure was never cached as a no`);

  // THE FEED, for contrast: the surface that was ALREADY honest about this stays honest.
  const st = feedStatus(KEY.padblind);
  console.log(`  feed: ${feedBlind.length} tokens   feedStatus known=${st?.known} served=${st?.served}`);
  check(Array.isArray(feedBlind), "the list surface answers with a list rather than an error");
  check(feedBlind.length === 0, `and with the pad unreadable it is empty (${feedBlind.length}) - one row fewer, which is what a list is entitled to say`);
}

// ── 9. THE SAME RULE, ON ALL THREE VENUES ────────────────────────────────────────────
//
// Everything above this line runs on ONE launch: `hotTax`, a bonding curve that has not
// graduated. The reader reaches its answer by a different path per venue - a curve prices off
// its own reserves and reads no pool at all, a v3 launch reads `slot0()`, a graduated v2
// launch reads `getReserves()` and would REVERT on `slot0()` - and the last of those is the
// venue this whole round is about. "The dropped tax read is carried" was therefore proven on
// the one venue where the surrounding reads are simplest, and checked by hand on the other
// two by whoever reviewed it. Hand-checking is not a harness.
//
// So the reproduction is run on one launch per venue, on a chain key nothing has called
// `listTokens` on, and the venue of each is taken FROM THE CHAIN rather than from the
// fixture's name.
{
  console.log(`\n──────── THE SAME DROPPED READ, ON EACH OF THE THREE VENUES`);
  /** What an ADDRESS is, decided only by which call it answers - the same oracle
   *  `prove-feed-shape.mjs` uses. A PancakeSwap pair has `getReserves()` and no `slot0()`; a
   *  Uniswap v3 pool has `slot0()` and no `getReserves()`. */
  const venueAbi = parseAbi([
    "function getReserves() view returns (uint112,uint112,uint32)",
    "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  ]);
  const protocolOf = async (pool) => {
    if (!pool || /^0x0+$/.test(pool)) return "none";
    const [res, s0] = await Promise.all([call(pool, venueAbi, "getReserves"), call(pool, venueAbi, "slot0")]);
    if (res.ok && !s0.ok) return "v2";
    if (s0.ok && !res.ok) return "v3";
    return "neither";
  };
  // `gradV2` is the venue a launch is BOUND FOR, set at launch and true from the first block
  // for every curve on this chain - not "is trading on a pair". So the axis is the triple,
  // and the triple is checked against the POOL ADDRESS ITSELF below.
  const venues = [
    ["a bonding curve, pre-graduation", fx.hotTax, { mode: "CURVE", graduated: false, gradV2: true }],
    ["a V3LP launch on a Uniswap v3 pool", fx.lockV3, { mode: "V3LP", graduated: false, gradV2: false, protocol: "v3" }],
    ["a curve graduated onto a PancakeSwap v2 pair", fx.lockV2, { mode: "CURVE", graduated: true, gradV2: true, protocol: "v2" }],
  ];
  const seen = [];
  for (const [what, token, expect] of venues) {
    const before = counts.antiSnipe;
    rule = { token: String(token).toLowerCase(), multicall: true, antiSnipe: "drop" };
    const summary = await getToken(KEY.venues, token).catch(() => null);
    const scan = await tokenScan(KEY.venues, token).catch(() => null);
    rule = null;
    const refused = counts.antiSnipe - before;
    const buy = scan?.rows.find((r) => r.key === "tax-buy");
    console.log(`  ${what}: mode=${summary?.mode} graduated=${summary?.graduated} gradV2=${summary?.gradV2} priceBase=${summary?.priceBase}`);
    console.log(`    refused ${refused} antiSnipe calls -> currentTaxBps=${summary?.currentTaxBps} unread=${JSON.stringify(summary?.unread)} buyRow=[${buy?.verdict}]`);
    // THE VENUE IS THE FIXTURE'S POINT, so it is asserted rather than assumed: if a staging
    // change turned all three into the same shape, every assertion below would still pass and
    // the axis would be gone.
    check(!!summary, `${what}: the launch is served`);
    check(summary?.mode === expect.mode && summary?.graduated === expect.graduated, `${what}: it really is ${expect.mode}${expect.graduated ? ", graduated" : ", not graduated"}`);
    check(!!summary?.gradV2 === expect.gradV2, `${what}: bound for ${expect.gradV2 ? "a v2 pair" : "a v3 pool"} (gradV2=${summary?.gradV2})`);
    // THE VENUE, decided by the chain rather than by the fixture's name.
    if (expect.protocol) {
      const proto = await protocolOf(summary?.pool);
      check(proto === expect.protocol, `${what}: and its pool address really is a ${expect.protocol} venue (it answers as "${proto}")`);
    } else {
      check(!summary?.graduated, `${what}: and it is on the curve, so no venue prices it at all`);
    }
    check((summary?.priceBase ?? 0) > 0, `${what}: it is priced (${summary?.priceBase}) - so the read this venue needs DID happen`);
    // AND THE RULE UNDER TEST, unchanged from the curve fixture above.
    check(refused > 0, `${what}: antiSnipe() really was refused (${refused})`);
    check(summary?.currentTaxBps === 0, `${what}: the live rate is the sentinel, not the base (${summary?.currentTaxBps} vs base ${summary?.taxBps})`);
    check(isUnread(summary, UNREAD_ANTISNIPE), `${what}: and the summary names the read that did not come back`);
    check(buy?.verdict === "unknown", `${what}: /api/scan leaves the Buy tax row undecided rather than scoring it (${buy?.verdict})`);
    check(!/^0/.test(String(buy?.value)), `${what}: and never prints the sentinel as a rate (${buy?.value})`);
    seen.push(`${summary?.mode}${summary?.graduated ? "+grad" : ""}${summary?.gradV2 ? "+v2" : ""}`);
  }
  // THE AXIS ITSELF: three DIFFERENT shapes, or this section is one fixture written out
  // three times.
  check(new Set(seen).size === 3, `the three fixtures really are three different venues (${seen.join(", ")})`);
}

// ── 10. THE ATTESTATION REGISTRY, WHICH HAD THREE CONSUMERS AND NO PRODUCER ──────────
//
// `UNREAD_KYC` is carried by `TokenSummary.unread`, published by `/api/token-info` as
// `creatorKyc: null`, rendered by `SafetyPanel` as "not checked" and by the board as "kyc
// unknown". Every one of those branches was unreachable. `verify.ts` read the registry
// through `kvLoad`, and `kvLoad` served the caller's fallback for EVERY failure - so an
// unreachable store came back as `{}`, which is not a missing answer but the sentence "no
// creator on this platform is verified", published about every creator on the feed.
//
// `kv.ts` now separates "the store says there is no such key" (a first run: still a read)
// from "the store did not answer", and `verify.ts` throws on the second. This is the fixture
// that could not exist before: the local store made to fail, on BOTH producers - the batched
// feed path, where the registry is read once per scan, and the per-token path, where it is
// read per launch. The two used to disagree: one dropped the token off the feed entirely and
// the other published `kyc: false`. Same failure, two different lies.
{
  console.log(`\n──────── THE KYC REGISTRY DOES NOT ANSWER`);
  const dataDir = join(scratch, ".data");
  const registry = join(dataDir, "verified.json");
  mkdirSync(registry, { recursive: true }); // a DIRECTORY where a blob belongs -> EISDIR, not ENOENT
  // `kv.ts` caches a SUCCESSFUL read for 3s, and the fixtures above have all read this
  // registry. Outlast it, or the store never gets asked and this proves nothing.
  await new Promise((r) => setTimeout(r, 3200));

  const blindBatch = await getToken(KEY.venues, fx.burnV2).catch(() => null);
  rule = { token: String(fx.youngV2).toLowerCase(), multicall: true };
  const blindPerToken = await getToken(KEY.venues, fx.youngV2).catch(() => null);
  rule = null;
  const infoBlind = await tokenInfoFor(KEY.venues, fx.burnV2).catch(() => null);
  console.log(`  batched path:   kyc=${blindBatch?.kyc} unread=${JSON.stringify(blindBatch?.unread)}`);
  console.log(`  per-token path: kyc=${blindPerToken?.kyc} unread=${JSON.stringify(blindPerToken?.unread)}`);
  check(!!blindBatch, "the launch is STILL SERVED with the registry down - it is an off-chain store, not the chain");
  check(isUnread(blindBatch, UNREAD_KYC), `the BATCHED producer names the registry (${JSON.stringify(blindBatch?.unread)})`);
  check(blindBatch?.kyc === false, "while the boolean stays false, because false is what every consumer floors at");
  check(!!blindPerToken, "and so is the launch read one at a time");
  check(isUnread(blindPerToken, UNREAD_KYC), `the PER-TOKEN producer names it too (${JSON.stringify(blindPerToken?.unread)})`);
  check(infoBlind?.verified?.creatorKyc === null, `/api/token-info publishes null rather than false (${JSON.stringify(infoBlind?.verified?.creatorKyc)})`);

  // THE PANEL AND THE BOARD, off the summary this fixture actually produced.
  const panel = flat(blindBatch);
  check(/Creator not checked/.test(panel), `SafetyPanel's Creator row says the registry was not checked (${panel.match(/Creator [a-z ]+/)?.[0] ?? "(not found)"})`);
  check(/did not answer/.test(panel), `and says why, in the row's own risk line (${panel.match(/the KYC registry[^-]*- [^A-Z]*/)?.[0]?.trim() ?? "(not found)"})`);
  check(!/anonymous/.test(panel), "and never calls the creator anonymous off a failed read");

  // ── THE OTHER SHAPE OF "the store did not answer": BYTES THAT DO NOT PARSE. ────────
  //
  // `readBlob` has TWO catches on the filesystem path - the `readFileSync` (staged above as
  // EISDIR) and the `JSON.parse` under it - and `kv.ts`'s own docstring names the second
  // ("Corrupt JSON counts as not-read for the same reason: 'the bytes are unparseable' is
  // not 'nobody is verified'"). Only the first had a fixture, so the sentence was a comment
  // and the branch under it could be flipped to `read: true` with this whole file green.
  //
  // Not an exotic state, either: `writeFileSync` is not atomic, which is exactly why
  // `writeBlob` writes a uniquely-named temp file and renames it. A truncated blob is what
  // this store looks like when that discipline is missing, or when a disk fills mid-write.
  //
  // ONE PATH is enough here, and deliberately: the EISDIR fixture above already carried the
  // signal through both producers, the panel and /api/token-info. What is unproven is only
  // that the SECOND catch reports the same thing as the first.
  rmSync(registry, { recursive: true, force: true });
  writeFileSync(registry, '{"0xdeadbeef": 1'); // a blob truncated mid-object
  // No second sleep: `kvRead` never caches a read it could not make, so the EISDIR reads
  // above left the cache empty and this one reaches the store. That is itself a property of
  // the module under test, and the assertions below are what would notice if it stopped
  // holding - a cached `{}` would come back read, and the flag would vanish.
  const corruptBefore = counts.pad;
  const corrupt = await getToken(KEY.venues, fx.burnYoungV3).catch(() => null);
  console.log(`  unparseable bytes: kyc=${corrupt?.kyc} unread=${JSON.stringify(corrupt?.unread)}`);
  check(counts.pad === corruptBefore, "nothing on the CHAIN was refused for this fixture - the only broken thing is the blob");
  check(!!corrupt, "the launch is served with the registry unparseable");
  check(isUnread(corrupt, UNREAD_KYC), `and the registry is named unread for bytes that do not parse, not only for a file that does not open (${JSON.stringify(corrupt?.unread)})`);
  check(corrupt?.kyc === false, "with the boolean floored at false, as on every other path");
  check(/Creator not checked/.test(flat(corrupt)), "and the panel says so");

  // ── THE CONTROL. Lift the failure and the SAME code must go back to answering. A store
  // that says "no such key" - a platform where nobody has been attested yet - is a READING,
  // and flagging it would put "kyc unknown" on every launch on a fresh deployment.
  rmSync(registry, { recursive: true, force: true });
  const readBatch = await getToken(KEY.venues, fx.burnYoungV2).catch(() => null);
  rule = { token: String(fx.forgedV2).toLowerCase(), multicall: true };
  const readPerToken = await getToken(KEY.venues, fx.forgedV2).catch(() => null);
  rule = null;
  console.log(`  CONTROL (no blob at all): batched kyc=${readBatch?.kyc} unread=${JSON.stringify(readBatch?.unread)}`);
  check(!!readBatch && !isUnread(readBatch, UNREAD_KYC), `CONTROL: an EMPTY registry is an answer and is not flagged (${JSON.stringify(readBatch?.unread)})`);
  check(readBatch?.kyc === false, "and the creator is reported un-attested, which is the truth about them");
  check(!!readPerToken && !isUnread(readPerToken, UNREAD_KYC), "CONTROL: the per-token path agrees");
  check(!/not checked/.test(flat(readBatch)), "and the panel goes back to a plain verdict");
}

// ── 11. THE MARKET PAYLOAD'S OTHER TWO SOURCES ───────────────────────────────────────
//
// `MarketData.unread` carries three flags and only one of them - the holder index, which is
// absent by CONFIGURATION on this chain - is reachable without staging a failure.
// `prove-feed-shape.mjs` now runs the producer for that one. These are the other two, and
// they are the ones with a `catch` in front of them: a pool whose balances did not read used
// to publish "$0 liquidity" under a live chart, and a trade sweep that did not come back used
// to publish a quiet, fully-formed "nothing traded today".
{
  console.log(`\n──────── THE MARKET PAYLOAD, WITH ONE SOURCE REFUSED AT A TIME`);
  // ONE FIGURE, not the token: `balanceOf(<the pool>)` is refused and `balanceOf(<the
  // creator>)` - a required read on the same token in the same scan - is not. The multicall
  // goes with it because `poolReserves` tries Multicall3 first and falls back to two direct
  // reads; refusing only one of the two would measure the fallback, not the failure.
  rule = { token: String(fx.burnV2).toLowerCase(), multicall: true, poolBal: String(fx.burnV2Pair).toLowerCase() };
  const noPool = await marketData(KEY.venues, fx.burnV2).catch((e) => ({ error: String(e?.message ?? e) }));
  rule = null;
  console.log(`  reserves refused (${counts.poolBal} calls): liquidityUsd=${noPool.liquidityUsd} liquidityBase=${noPool.liquidityBase} unread=${JSON.stringify(noPool.unread)}`);
  check(counts.poolBal > 0, `the pool's balance reads really were refused (${counts.poolBal})`);
  check(!noPool.error, `the payload is still produced (${noPool.error ?? "ok"})`);
  check(noPool.liquidityUsd === 0, "the figure itself is 0, because there is nothing else it could be");
  check(isUnread(noPool, UNREAD_LIQUIDITY), `and the producer NAMES the reserves as unread (${JSON.stringify(noPool.unread)})`);
  check(!isUnread(noPool, UNREAD_TRADES), "while the sweep, which answered, is not swept up with it");

  // THE TRADE SWEEP. `getEventsChunked` degrades by design - a refused `getLogs` breaks the
  // loop and returns what it had - so an empty result is either "nothing has traded" or "the
  // sweep failed". The launch record decides between them, and it is read here off the chain
  // rather than off the module's own answer.
  //
  // ON A TOKEN NOTHING HAS SWEPT YET, which is not fussiness: `getTrades` is
  // stale-while-revalidate, so a token some earlier fixture already swept answers from cache
  // with the rule never reaching the transport, and the assertion below would be measuring
  // the cache. The first attempt at this section used the venue axis's own launch and passed
  // through `getLogs` zero times.
  const logsBefore = counts.logs;
  const TRADED = fx.forgedV2;
  rule = { token: String(TRADED).toLowerCase(), logs: true };
  const noTrades = await marketData(KEY.venues, TRADED).catch((e) => ({ error: String(e?.message ?? e) }));
  const sweptTrades = await getTrades(KEY.venues, TRADED).catch(() => []);
  rule = null;
  const rec = await getToken(KEY.venues, TRADED).catch(() => null);
  console.log(`  getLogs refused (${counts.logs - logsBefore} calls): txns24h=${noTrades.txns24h} volume24hUsd=${noTrades.volume24hUsd} unread=${JSON.stringify(noTrades.unread)}`);
  console.log(`  the launch record says it must have traded: realBase=${rec?.realBase} graduated=${rec?.graduated}`);
  check(counts.logs - logsBefore > 0, `eth_getLogs really was refused (${counts.logs - logsBefore})`);
  check(sweptTrades.length === 0, `so the sweep came back empty (${sweptTrades.length} trades)`);
  check(!!rec && (rec.realBase > 0 || rec.graduated), "while the launch record proves it cannot be (quote was collected, or the curve filled)");
  check(noTrades.txns24h === 0, "the 24h figures are all 0, because an empty sweep has nothing in it");
  check(isUnread(noTrades, UNREAD_TRADES), `and the producer NAMES the contradiction (${JSON.stringify(noTrades.unread)})`);
  check(!isUnread(noTrades, UNREAD_LIQUIDITY), "while the reserves, which answered, are not");

  // AND THE CONTROL FOR THE SWEEP, which is what stops the fixture above from passing on a
  // token that simply has no trades: the same fork, the same chain key, `getLogs` open.
  const tradedOk = await getTrades(KEY.venues, fx.burnYoungV2).catch(() => []);
  const mdTraded = await marketData(KEY.venues, fx.burnYoungV2).catch((e) => ({ error: String(e?.message ?? e) }));
  console.log(`  CONTROL (getLogs open): ${tradedOk.length} trades swept, unread=${JSON.stringify(mdTraded.unread)}`);
  check(tradedOk.length > 0, `CONTROL: an unrefused sweep on this same chain key finds trades (${tradedOk.length})`);
  check(!isUnread(mdTraded, UNREAD_TRADES), "so nothing is flagged for it, and the refusal above was the difference");

  // THE CONTROL, and it is the one that keeps this from becoming a blanket warning: a launch
  // whose reads all answer must carry NEITHER flag - and the holder index must still be
  // flagged, because this chain genuinely has none.
  const healthyMd = await marketData(KEY.venues, fx.burnV3Lp).catch((e) => ({ error: String(e?.message ?? e) }));
  console.log(`  CONTROL (nothing refused): liquidityBase=${healthyMd.liquidityBase} txns24h=${healthyMd.txns24h} unread=${JSON.stringify(healthyMd.unread)}`);
  check(!healthyMd.error && healthyMd.liquidityBase > 0, `CONTROL: an unrefused pool reads its reserves (${healthyMd.liquidityBase})`);
  check(!isUnread(healthyMd, UNREAD_LIQUIDITY), "and nothing is flagged for them");
  check(!isUnread(healthyMd, UNREAD_TRADES), "nor for the sweep");
  check(isUnread(healthyMd, UNREAD_HOLDERS), "while the holder index, which this chain does not have, still is");
}

// ── 12. THE BOARD SAYS IT TOO ────────────────────────────────────────────────────────
//
// `lib/server/board.ts` turns the same summary into a chip a reader skims, and it has its own
// branch for the unread rate: "launch tax unknown", with a note saying the base is the floor
// rather than the price. It was a listed deliverable of the round that added it and nothing
// ever rendered it, so it could be relabelled or deleted with every harness green.
{
  console.log(`\n──────── THE BOARD'S OWN COPY OF THE UNREAD RATE`);
  // The feed for this key was scanned under the rule, inside `observe` above, so its cached
  // summaries carry the unread flag. Re-applying it covers the case where that cache has
  // aged out and the board triggers a rescan: either way, the rate is refused.
  rule = { token: String(fx.hotTax).toLowerCase(), multicall: true, antiSnipe: "drop" };
  const blindBoard = await boardFor(KEY.dropped).catch((e) => ({ error: String(e?.message ?? e), cards: [] }));
  rule = null;
  const hotBoard = await boardFor(KEY.healthy).catch((e) => ({ error: String(e?.message ?? e), cards: [] }));
  const cardOf = (b, a) => b.cards?.find((c) => c.address.toLowerCase() === String(a).toLowerCase());
  const flagOf = (b, a) => cardOf(b, a)?.flags?.find((f) => f.key === "launchtax");
  const blindCard = cardOf(blindBoard, fx.hotTax);
  const hotCard = cardOf(hotBoard, fx.hotTax);
  const blindFlag = flagOf(blindBoard, fx.hotTax);
  const hotFlag = flagOf(hotBoard, fx.hotTax);
  console.log(`  unread board: currentTaxBps=${blindCard?.currentTaxBps} flag=${JSON.stringify(blindFlag?.label)} risk=${blindCard?.risk}`);
  console.log(`  healthy board: currentTaxBps=${hotCard?.currentTaxBps} flag=${JSON.stringify(hotFlag?.label)} risk=${hotCard?.risk}`);
  check(!!blindCard, "the launch has a card on the board even with its rate unread");
  check(blindCard?.currentTaxBps === 0, `carrying the sentinel the summary produced (${blindCard?.currentTaxBps})`);
  check(!!blindFlag, "and a launch-tax flag - the chip does not vanish when the rate does");
  check(blindFlag?.label === "launch tax unknown", `which says the rate is unknown (${JSON.stringify(blindFlag?.label)})`);
  check(!/^0%/.test(String(blindFlag?.label)), "and never renders the sentinel as a rate");
  check(/floor, not the price/.test(String(blindFlag?.note)), `with a note saying the base is a floor (${String(blindFlag?.note).slice(-40)})`);
  check(blindFlag?.level === "warn", `graded as a warning rather than passed over (${blindFlag?.level})`);
  // THE CONTROL: a rate that DID read is quoted, not called unknown.
  check(hotCard?.currentTaxBps === hotLive, `CONTROL: the healthy board carries the live rate (${hotCard?.currentTaxBps})`);
  check(hotFlag?.label === `${hotLive / 100}% launch tax`, `CONTROL: and the chip quotes it (${JSON.stringify(hotFlag?.label)})`);
  check(!/unknown/.test(String(hotFlag?.label)), "CONTROL: with nothing called unknown about it");
}

// ── 13. THE STORE BRANCH THAT ACTUALLY RUNS IN PRODUCTION ────────────────────────────
//
// Everything above - including section 10, which is the fixture that made `UNREAD_KYC`
// reachable at all - exercised `kv.ts`'s FILESYSTEM mirror, because `KV_ENABLED` is false
// unless `KV_REST_API_URL` + `KV_REST_API_TOKEN` are set and nothing in this repo sets them.
// On Vercel they ARE set, so the deployed site takes the other branch, and that branch's
// `catch` could be changed to `read: true` with every harness in this repo green. The signal
// three surfaces render would then be dead again - on the only deployment that matters.
//
// So the store is provisioned, and answered at the transport (see `kvRespond`): the REST API
// is a POST of `["GET", key]`, which is a thing this file can stand in for exactly.
//
// A FRESH MODULE GRAPH, because `KV_ENABLED` is computed once at import. `require.cache` is
// dropped for `kv.ts` and its consumer and both are loaded again with the env set - so what
// runs below is the production branch of the same file, not a copy of it.
{
  console.log(`\n──────── THE KV BRANCH: THE ONE THAT RUNS ON VERCEL`);
  const kvPath = req.resolve(join(WEB, "lib/server/kv.ts"));
  const verifyPath = req.resolve(join(WEB, "lib/server/verify.ts"));
  const fsKv = req(kvPath);
  check(fsKv.KV_ENABLED === false, "THE PREMISE: every fixture above ran the FILESYSTEM branch (KV_ENABLED=false)");

  delete req.cache[kvPath];
  delete req.cache[verifyPath];
  process.env.KV_REST_API_URL = KV_ENDPOINT;
  process.env.KV_REST_API_TOKEN = "proof-token";
  const kv = req(kvPath);
  const verify = req(verifyPath);
  check(kv.KV_ENABLED === true, "and THIS instance is provisioned, so it takes the KV branch (KV_ENABLED=true)");
  if (kv === fsKv) die("the module cache was not busted - both instances are the same object");

  // ── THE STORE DOES NOT ANSWER. A 502 is a store that is reachable and failing; a socket
  // reset lands in the same catch. Neither is "there is no such key".
  kvMode = "down";
  const askedBefore = kvAsked.length;
  const down = await kv.kvRead("proof-down", { fallback: true });
  const downCreators = await verify.verifiedCreators().then(() => null, (e) => String(e?.message ?? e));
  console.log(`  store 502: kvRead -> read=${down.read} v=${JSON.stringify(down.v)}`);
  console.log(`  verifiedCreators() -> ${downCreators}`);
  check(kvAsked.length > askedBefore, `the store really was asked over REST (${kvAsked.length - askedBefore} commands)`);
  check(String(kvAsked.at(-1)?.[0]) === "GET", `and the command was a GET (${JSON.stringify(kvAsked.at(-1))})`);
  check(down.read === false, "a failed KV GET is NOT reported as a read");
  check(down.v?.fallback === true, "while the caller's fallback is still returned, so a caller that wants it gets it");
  check(typeof downCreators === "string" && downCreators.includes(UNREAD_KYC), `and verify.ts throws rather than answering "nobody is verified" (${downCreators})`);

  // ── THE SAME BRANCH, BYTES THAT DO NOT PARSE. The KV path's `JSON.parse` sits inside the
  // same try, so this is the one catch answering both questions - measured, not argued.
  kvMode = "corrupt";
  const bad = await kv.kvRead("proof-corrupt", { fallback: true });
  const badCreators = await verify.verifiedCreators().then(() => null, (e) => String(e?.message ?? e));
  console.log(`  store returns unparseable bytes: kvRead -> read=${bad.read}`);
  check(bad.read === false, "an unparseable KV blob is NOT reported as a read either");
  check(typeof badCreators === "string" && badCreators.includes(UNREAD_KYC), "and verify.ts throws for it too");

  // ── THE CONTROL, and it is the whole reason the two above are not just "KV is off". A
  // store that says "no such key" HAS answered: it is a deployment where nothing has been
  // attested yet, and flagging it would put "kyc unknown" on every launch on day one.
  kvMode = "miss";
  const miss = await kv.kvRead("proof-miss", { fallback: true });
  const missCreators = await verify.verifiedCreators().then((v) => v, (e) => String(e?.message ?? e));
  console.log(`  store returns null (a miss): kvRead -> read=${miss.read} v=${JSON.stringify(miss.v)}`);
  console.log(`  verifiedCreators() -> ${JSON.stringify(missCreators)}`);
  check(miss.read === true, "CONTROL: a KV miss IS an answer - the key has never been written");
  check(miss.v?.fallback === true, "and it comes back as the caller's empty value");
  check(Array.isArray(missCreators), `CONTROL: verify.ts answers rather than throwing (${JSON.stringify(missCreators)})`);
  check(missCreators.length === 1 && String(missCreators[0]) === verify.PLATFORM_OWNER.toLowerCase(), "with just the platform owner, which load() seeds");

  // ── AND A STORE THAT HOLDS SOMETHING: the values have to survive the round trip, or
  // "read: true" above would be a constant rather than a measurement.
  kvMode = "blob";
  const attested = "0x00000000000000000000000000000000000000ab";
  kvBlob = JSON.stringify({ [attested]: 1734567890 });
  await new Promise((r) => setTimeout(r, 3200)); // the miss above was cached for 3s
  const held = await verify.isVerified(attested);
  const notHeld = await verify.isVerified("0x00000000000000000000000000000000000000cd");
  console.log(`  store holds one attestation: isVerified(that one)=${held} isVerified(another)=${notHeld}`);
  check(held === true, "a creator the KV store attests reads back attested");
  check(notHeld === false, "and one it does not is reported un-attested, which is an answer about them");

  // ── RESTORE. Nothing after this section may run on a provisioned store.
  kvMode = null;
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  delete req.cache[kvPath];
  delete req.cache[verifyPath];
  check(req(kvPath).KV_ENABLED === false, "and the store is de-provisioned again on the way out");
}

// ── 14. A FIELD WITH NO TEST IS A FIELD THAT CAN BE DELETED ──────────────────────────
//
// `/api/utility` answers `{ live, state }`. `live` is the boolean it always sent; `state` is
// what the probe LEARNED, and it exists because `live: false` is ALSO the answer when our own
// egress failed - publishing that as "Offline" is a claim about somebody else's product made
// out of our own network. The token page reads `state ?? (live ? "live" : "none")`.
//
// Nothing tested the field, so it could be removed and every harness would stay green while
// every genuinely-down utility silently became "unknown". The kill is the pair: two responses
// whose `live` is IDENTICAL and whose `state` is not.
{
  console.log(`\n──────── /api/utility: THE FIELD THAT SEPARATES "offline" FROM "we could not tell"`);
  const readMod = req(join(WEB, "lib/server/read.ts"));
  const utility = req(join(WEB, "app/api/utility/route.ts"));
  const ask = async (url) =>
    (await utility.GET(new Request(`http://127.0.0.1/api/utility?url=${encodeURIComponent(url)}`, {
      headers: { "x-real-ip": `10.9.0.${Math.floor(Math.random() * 250) + 1}` },
    }))).json();

  // ── THE REAL PRODUCER FIRST, on the two outcomes reachable without a socket. `hostIsSafe`
  // declining is OUR refusal to look, and a malformed URL never gets that far; both are
  // "nothing was learned", and neither may render as a verdict about the site.
  const badUrl = await ask("not-a-url");
  const declined = await ask("http://localhost/dashboard");
  console.log(`  malformed url  -> ${JSON.stringify(badUrl)}`);
  console.log(`  we declined to look -> ${JSON.stringify(declined)}`);
  check(badUrl.state === "none" && badUrl.valid === false, `a malformed URL is not a verdict (${JSON.stringify(badUrl)})`);
  check(declined.state === "none" && declined.live === false, `and neither is our own SSRF guard declining (${JSON.stringify(declined)})`);

  // ── AND THE STATUS TABLE the probe grades a real status line with. Exported and pure
  // precisely so it can be asserted without a socket, which is why the stub below stands in
  // for the SOCKET only, never for the judgement.
  check(readMod.utilityStateForStatus(200) === "live", "a 200 is live");
  check(readMod.utilityStateForStatus(404) === "down", "a 404 is down - their server said nothing is served there");
  check(readMod.utilityStateForStatus(503) === "down", "a 503 is down - their server said it is failing");
  check(readMod.utilityStateForStatus(403) === "none", "a 403 is NOT down - it is a fact about our request, not their product");

  // ── THE PAIR. One socket outcome per call, substituted at the module boundary the route
  // reads it through, so the route's own mapping is what is measured.
  const realProbe = readMod.probeUtilityState;
  const withProbe = async (state) => {
    readMod.probeUtilityState = async () => state;
    try {
      return await ask("https://example.com/app");
    } finally {
      readMod.probeUtilityState = realProbe;
    }
  };
  const isDown = await withProbe("down");
  const notKnown = await withProbe("none");
  const isLive = await withProbe("live");
  console.log(`  probe "down" -> ${JSON.stringify(isDown)}`);
  console.log(`  probe "none" -> ${JSON.stringify(notKnown)}`);
  console.log(`  probe "live" -> ${JSON.stringify(isLive)}`);
  check(readMod.probeUtilityState === realProbe, "the real probe is back in place afterwards");
  check(isLive.live === true && isLive.state === "live", `a confirmed link is live on both fields (${JSON.stringify(isLive)})`);
  check(isDown.live === notKnown.live, `THE POINT: "their server is down" and "we could not tell" carry the SAME boolean (live=${isDown.live})`);
  check(isDown.state === "down" && notKnown.state === "none", `and are told apart ONLY by state (${isDown.state} vs ${notKnown.state})`);

  // ── THE CONSUMER'S OWN LINE, reproduced from app/token/[address]/page.tsx:170. Deleting
  // `state` does not break the page - it silently re-labels every genuinely-down utility.
  const chip = (r) => r.state ?? (r.live ? "live" : "none");
  const chipWithoutState = (r) => (r.live ? "live" : "none");
  check(chip(isDown) === "down", `the page renders a down utility as down (${chip(isDown)})`);
  check(chip(notKnown) === "none", `and an unknown one as unknown (${chip(notKnown)})`);
  check(chipWithoutState(isDown) === chipWithoutState(notKnown), "while WITHOUT the field the page cannot tell them apart - which is the cost of dropping it");
}

// ── THE SANITY LIMIT ─────────────────────────────────────────────────────────────────
check(kvAsked.length > 0, `the KV transport really was exercised (${kvAsked.length} REST commands)`);
check(blockedFetches > 0, `the off-chain sources really were refused (${blockedFetches} calls blocked)`);
check(counts.multicall > 0 && counts.antiSnipe > 0, `the fixtures fired at all (${counts.multicall} multicall, ${counts.antiSnipe} antiSnipe refusals in total)`);
check(counts.pad > 0, `and so did the launchpad rule (${counts.pad} refusals)`);
check(counts.poolBal > 0 && counts.logs > 0, `and so did the two market-source rules (${counts.poolBal} pool balance, ${counts.logs} getLogs)`);

console.log(`\n${passed} assertions passed, ${problems.length} failed`);
for (const p of problems) console.error(`  FAIL ${p}`);
process.exit(problems.length ? 1 : 0);
