#!/usr/bin/env node
/**
 * THE NUMBER THAT WAS NEVER TRUE: NEXT'S DATA CACHE, HOLDING JSON-RPC RESPONSE BODIES.
 *
 *   ~/.foundry/bin/anvil --port 8621 --chain-id 4663 --silent &
 *   node script/prove-stale.mjs
 *
 * A FRESH anvil, every run. This harness deploys the pad onto it itself (deterministic
 * addresses from nonce 0), so a used chain gives the wrong ones and it will say so.
 *
 * ── WHAT IS BEING PROVEN, AND WHY IT IS NOT A PERFORMANCE STORY ───────────────────────
 * Next patches `globalThis.fetch`. Inside a route handler's async store it decides on its
 * own whether to PERSIST the response body to `.next/cache/fetch-cache`. viem's http
 * transport hands its `init` straight to that patched fetch, so a JSON-RPC POST is just
 * another fetch to Next, and the rule it applies is (next/dist/server/lib/patch-fetch.js):
 *
 *     autoNoCache = (authHeader || method not GET/HEAD) && store.revalidate === 0
 *
 * `export const dynamic = "force-dynamic"` sets `forceDynamic` and NOTHING ELSE. The route
 * module then runs `store.revalidate ??= userland.revalidate ?? false`, i.e. `false`, and
 * `false !== 0` - so `autoNoCache` is false, the call is filed under `cacheReason: "auto
 * cache"` and written with `revalidate: 31536000`. A YEAR. Routes that export POST or
 * OPTIONS escape by accident (`hasNonStaticMethods` sets `store.revalidate = 0` and revives
 * `autoNoCache`); the GET-only ones - market, trades, scan, tokens, backing, wallets - do
 * not. And viem's request-id counter (`utils/rpc/id.js`) restarts at 0 in every fresh
 * process, so a cold instance's first calls are byte-identical to a dead instance's and hit
 * a year-old entry.
 *
 * That is why this is a blocker and not a slow page. `eth_getLogs` stays live, because its
 * `toBlock` moves - so the trade feed keeps ticking beside a frozen price, and the page
 * reads as a quiet market rather than as an outage. Section 5 puts a real number on it:
 * with the defect in place a reader is served a market cap and a liquidity figure that the
 * chain had ALREADY MOVED PAST, off the same disk, from the same URL, in the same second.
 *
 * ── THE SIX SECTIONS ──────────────────────────────────────────────────────────────────
 *   1. guards + the fork, staged by this script (a launchpad, five demo launches).
 *   2. THE ORACLE: `getLaunch(token).realBase`, read off the chain with a plain viem client
 *      that never enters a Next process, so nothing under test supplies its own yardstick.
 *   3. an ISOLATED COPY of web/ - same files, `node_modules` symlinked, one deployment JSON
 *      swapped for the fork's. Nothing in web/ is written to and no other agent's `.next`
 *      is touched.
 *   4. THE SHAPE ON DISK, under `next dev` AND `next start`, in three variants: shipped,
 *      transport-fix-only, and the defect. Entries are counted in `.next/cache/fetch-cache`
 *      and decoded, so the claim is "this JSON-RPC body is on disk at revalidate 31536000",
 *      not "a file appeared".
 *   5. THE READER, END TO END, in both runtimes: prime the cache, move the curve on chain,
 *      restart the process, ask again. The defect serves the PRE-MOVE figure; the shipped
 *      build serves the chain's, off the SAME stale entries, which are left on disk.
 *   6. THE COST, because `swrCache` exists precisely so the app does not hammer RPCs and a
 *      fix that turned a cached read into a per-request storm would be a worse bug than the
 *      one it closed. Measured, not asserted from the shape of the code.
 *   7. THE SWEEP: every server-side fetch and every viem transport in the repo, listed with
 *      its file:line and whether it is protected, and by which of the two mechanisms.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own default
 * account, and the only key it signs with is anvil's published one.
 */

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8621";
/// The app never talks to the node directly: it talks to the counting proxy in section 1,
/// which is how "did this call leave the process" becomes a measurement rather than a guess.
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 8620);
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const DEV_PORT = Number(process.env.DEV_PORT ?? 3621);
const START_PORT = Number(process.env.START_PORT ?? 3622);
const CHAIN_KEY = "robinhood"; // the chain slot the fork's deployment record takes
const CHAIN_ID = 4663;
/// anvil account #0 - a publicly known throwaway key that exists in every anvil, nowhere else.
const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const ANVIL_0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const FORGE = join(process.env.HOME ?? "", ".foundry/bin/forge");

const SCRATCH = process.env.STALE_SCRATCH ?? join(tmpdir(), "prove-stale");
const COPY = join(SCRATCH, "web");
const FETCH_CACHE = join(COPY, ".next/cache/fetch-cache");

const problems = [];
const ok = (cond, what) => {
  if (!cond) problems.push(what);
  console.log(`${cond ? "  ok  " : " FAIL "} ${what}`);
};
const die = (m) => {
  console.error(`FAIL: ${m}`);
  cleanup();
  process.exit(1);
};

const servers = new Set();
function cleanup() {
  for (const p of servers) {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {}
  }
  servers.clear();
  try {
    proxy?.close();
  } catch {}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1. THE FORK, AND A COUNTING PROXY IN FRONT OF IT ─────────────────────────────────

const viem = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { createPublicClient, createWalletClient, http, parseAbi } = viem;
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);

const forkChain = {
  id: CHAIN_ID,
  name: "stale-fork",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const pub = createPublicClient({ chain: forkChain, transport: http(RPC) });
const account = privateKeyToAccount(ANVIL_0_KEY);
const wallet = createWalletClient({ account, chain: forkChain, transport: http(RPC) });

let bal;
try {
  bal = await pub.getBalance({ address: ANVIL_0 });
} catch (e) {
  die(`${RPC} did not answer - start it with:\n  ~/.foundry/bin/anvil --port 8621 --chain-id ${CHAIN_ID} --silent &`);
}
if (bal < 1000n * 10n ** 18n) die(`${RPC} is not a local anvil (anvil #0 holds ${bal} wei) - refusing to sign`);
if ((await pub.getChainId()) !== CHAIN_ID) die(`${RPC} is chain ${await pub.getChainId()}, not ${CHAIN_ID} - start anvil with --chain-id ${CHAIN_ID}`);

console.log("── 1. the fork, and the counting proxy ────────────────────────────────────────");

/**
 * THE INSTRUMENT. Every RPC the app makes goes through here, so "the Data Cache answered
 * this" is the observable `reqs` did not move - the same measurement that found the defect
 * (2 of 7 calls left the process). A count is also the only honest way to answer the other
 * half of the question in section 6: whether `no-store` turned a cached read into a storm.
 */
const http_ = await import("node:http");
let seen = { reqs: 0, calls: 0, methods: {} };
const proxy = http_
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      seen.reqs++;
      try {
        const p = JSON.parse(body.toString("utf8"));
        for (const one of Array.isArray(p) ? p : [p]) {
          seen.calls++;
          seen.methods[one.method] = (seen.methods[one.method] ?? 0) + 1;
        }
      } catch {}
      try {
        const up = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body });
        const text = await up.text();
        res.writeHead(up.status, { "content-type": "application/json" });
        res.end(text);
      } catch (e) {
        res.writeHead(502).end(JSON.stringify({ error: String(e) }));
      }
    });
  })
  .listen(PROXY_PORT, "127.0.0.1");
const resetCount = () => (seen = { reqs: 0, calls: 0, methods: {} });

// ── the deployment. Addresses are deterministic from nonce 0, which is why a FRESH anvil
// is a hard requirement rather than a convenience: a used one silently deploys elsewhere
// and every read below would be about a chain with no launchpad on it.
mkdirSync(SCRATCH, { recursive: true });
const fixturePath = join(SCRATCH, "chain.json");
let fx = existsSync(fixturePath) ? JSON.parse(readFileSync(fixturePath, "utf8")) : null;
const deployedAlready = fx && (await pub.getCode({ address: fx.contracts.launchpad }))?.length > 2;
if (!deployedAlready) {
  console.log("  staging: forge script DeployChain.s.sol (fresh anvil, deterministic addresses)");
  // `_writeJson` writes deployments/<CHAIN_KEY>.json, which is a tracked record of a REAL
  // deploy. Borrow the slot and put it back; the harness owns nothing in that directory.
  const record = join(CONTRACTS, `deployments/${CHAIN_KEY}.json`);
  const backup = existsSync(record) ? readFileSync(record, "utf8") : null;
  try {
    execFileSync(FORGE, ["script", "script/DeployChain.s.sol", "--rpc-url", RPC, "--broadcast", "--slow"], {
      cwd: CONTRACTS,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        RPC_URL: RPC,
        PUBLIC_RPC_URL: PROXY, // the app must reach the node THROUGH the counter
        CHAIN_KEY,
        SEED_DEMO: "true",
        // Required by DeployChain (no default there, on purpose). The harness stages its own
        // throwaway anvil, so it states the number the way it states every other input here.
        MIN_CURVE_VIRTUAL_BASE: "400000000000000000",
        BASE_SYMBOL: "ETH",
        PRIVATE_KEY: ANVIL_0_KEY,
      },
    });
    fx = JSON.parse(readFileSync(record, "utf8"));
  } finally {
    if (backup !== null) writeFileSync(record, backup);
  }
  writeFileSync(fixturePath, JSON.stringify(fx, null, 2));
}
if (fx.rpcUrl !== PROXY) die(`the staged deployment points at ${fx.rpcUrl}, not the counting proxy`);
if (!(fx.demoTokens?.length >= 3)) die("the stage seeded no demo launches - SEED_DEMO did not take");
console.log(`  launchpad ${fx.contracts.launchpad}   ${fx.demoTokens.length} demo launches`);

// ── 2. THE ORACLE ────────────────────────────────────────────────────────────────────
//
// What the chain says, read with a plain viem client that never enters a Next process and
// is never subject to the patched fetch. Everything in sections 4-6 is graded against this
// and against nothing produced by the app - a mutated app that moved its own yardstick
// would otherwise pass while proving nothing.
console.log("\n── 2. the oracle: the launch record, straight off the chain ───────────────────");

const padAbi = parseAbi([
  "function getLaunch(address token) view returns ((uint8 mode,uint8 category,uint8 lpMode,address quote,uint16 baseTaxBps,uint16 launchTaxBps,uint32 launchTaxDuration,uint64 unlockTime,bool graduated,bool gradV2,address pool,int24 tickLower,int24 tickUpper,uint256 virtualBase,uint256 virtualToken,uint256 realBase,address vault) v)",
  "function buy(address token,uint256 baseIn,uint256 minTokensOut,uint256 deadline) returns (uint256)",
]);
const wethAbi = parseAbi([
  "function deposit() payable",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const PAD = fx.contracts.launchpad;
const WETH = fx.contracts.weth;

const launchOf = (token) => pub.readContract({ address: PAD, abi: padAbi, functionName: "getLaunch", args: [token] });

// A CURVE launch that has not graduated. Deliberate, and it is the whole reason this proof
// is deterministic: `getLaunch` is the FIRST RPC call any read of a token makes, so it is
// always request id 0 in a fresh process, always byte-identical across processes, and
// always a Data Cache hit when the defect is present. Reads that only start after the
// module goes concurrent (`Promise.all`) get whatever id the race hands them and so miss at
// random - real, but not something to hang an assertion on.
let CURVE = null;
for (const t of fx.demoTokens) {
  const v = await launchOf(t);
  if (Number(v.mode) === 1 && !v.graduated) {
    CURVE = t;
    break;
  }
}
if (!CURVE) die("the stage seeded no un-graduated CURVE launch - nothing here can move a reserve");

/** Chain truth for the one figure this harness follows.
 *
 *  `lib/server/marketdata.ts` on an un-graduated curve: "The curve's own reserves ARE its
 *  liquidity: the base collected so far, plus the token side at the curve price", i.e.
 *  `realBase * 2`. Restated here rather than imported ON PURPOSE - see prove-app-v2-path's
 *  fixture sizing for the same discipline. If the app's rule and this one ever disagree
 *  that is a finding, and it would be invisible if this line called into the app. */
const truthLiquidityBase = async () => Number((await launchOf(CURVE)).realBase) / 1e18 * 2;

/** Move the chain: buy `eth` of the quote asset into the curve. A real transaction through
 *  the real pad, not a storage poke, so `realBase`, the curve price and the market cap all
 *  move together exactly as they would for a trader. */
async function buyOnCurve(eth) {
  const amt = BigInt(Math.round(eth * 1e18));
  await wallet.writeContract({ address: WETH, abi: wethAbi, functionName: "deposit", value: amt });
  await wallet.writeContract({ address: WETH, abi: wethAbi, functionName: "approve", args: [PAD, amt] });
  const h = await wallet.writeContract({
    address: PAD,
    abi: padAbi,
    functionName: "buy",
    args: [CURVE, amt, 0n, 99999999999n],
  });
  if ((await pub.waitForTransactionReceipt({ hash: h })).status !== "success") die("the staging buy reverted");
}

// Give the curve a non-trivial starting reserve, so "frozen" and "followed" are two clearly
// different numbers rather than two roundings of zero.
if ((await launchOf(CURVE)).realBase === 0n) await buyOnCurve(4);
console.log(`  curve launch ${CURVE}   realBase ${(await launchOf(CURVE)).realBase} wei`);
ok((await truthLiquidityBase()) > 1, `the staged curve holds a reserve worth measuring (${await truthLiquidityBase()})`);

// ── 3. THE ISOLATED COPY OF THE APP ──────────────────────────────────────────────────
//
// Same files, `node_modules` symlinked, one deployment JSON swapped for the fork's. Three
// reasons it is a copy and not `web/` itself: the chain table is compiled into the build so
// pointing the app at a fork means writing `lib/generated/<key>.json`, which is not this
// harness's to write; `next build` would clobber a `.next` another agent's dev server is
// serving out of; and the Data Cache being counted has to be one nothing else writes to.
console.log("\n── 3. an isolated copy of web/ ────────────────────────────────────────────────");

rmSync(COPY, { recursive: true, force: true });
mkdirSync(COPY, { recursive: true });
execFileSync(
  "rsync",
  ["-a", "--exclude", "node_modules", "--exclude", ".next", "--exclude", ".vercel", "--exclude", ".data",
   "--exclude", "tsconfig.tsbuildinfo", `${WEB}/`, `${COPY}/`],
  { stdio: "inherit" },
);
symlinkSync(join(WEB, "node_modules"), join(COPY, "node_modules"));
writeFileSync(join(COPY, `lib/generated/${CHAIN_KEY}.json`), JSON.stringify(fx, null, 2));
console.log(`  ${COPY}  (lib/generated/${CHAIN_KEY}.json <- the fork)`);

/**
 * THE THREE VARIANTS, as source rewrites on the COPY.
 *
 * `shipped` is whatever web/ holds right now, untouched. The other two remove one
 * protection each so the measurement has something to be a measurement OF: a harness that
 * only ever runs the fixed build proves that the number is right today, not that this
 * mechanism is what makes it right.
 */
const ROUTES = execFileSync("find", ["app", "-name", "route.ts"], { cwd: COPY, encoding: "utf8" }).trim().split("\n");
const stripTransport = () => {
  const p = join(COPY, "lib/server/client.ts");
  const s = readFileSync(p, "utf8");
  const out = s.split("http(cfg.rpcUrl, RPC_FETCH)").join("http(cfg.rpcUrl)")
    .split("http(`${cfg.blockscout}/api/eth-rpc`, RPC_FETCH)").join("http(`${cfg.blockscout}/api/eth-rpc`)");
  if (out === s) die("could not remove the transport fix from the copy - lib/server/client.ts changed shape");
  writeFileSync(p, out);
};
const stripRouteDirective = () => {
  let n = 0;
  for (const rel of ROUTES) {
    const p = join(COPY, rel);
    const s = readFileSync(p, "utf8");
    const out = s.replace(/^\/\/ CACHE DIRECTIVE[\s\S]*?^export const fetchCache = "force-no-store";$/m, "");
    if (out !== s) {
      writeFileSync(p, out);
      n++;
    }
  }
  if (n === 0) die("no route carried the fetchCache directive - the copy is not the shipped app");
  return n;
};
const restore = () => {
  copyFileSync(join(WEB, "lib/server/client.ts"), join(COPY, "lib/server/client.ts"));
  for (const r of ROUTES) copyFileSync(join(WEB, r), join(COPY, r));
};
const VARIANTS = {
  shipped: () => restore(),
  "transport-only": () => {
    restore();
    stripRouteDirective();
  },
  defect: () => {
    restore();
    stripRouteDirective();
    stripTransport();
  },
};

// ── the server driver ────────────────────────────────────────────────────────────────
const ENV = { ...process.env, NEXT_PUBLIC_CHAINS: CHAIN_KEY, [`NEXT_PUBLIC_RPC_${CHAIN_KEY.toUpperCase().replace(/-/g, "_")}`]: PROXY };

async function boot(runtime) {
  const port = runtime === "dev" ? DEV_PORT : START_PORT;
  const p = spawn("npx", ["next", runtime === "dev" ? "dev" : "start", "-p", String(port)], {
    cwd: COPY,
    env: ENV,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  servers.add(p);
  const base = `http://127.0.0.1:${port}`;
  // READINESS IS PROBED ON A PATH THAT DOES NOT EXIST, and that is not fussiness. The first
  // draft probed `/api/chains`, which reads the chain - so by the time the measurement began
  // `swrCache` was already warm and a cold `/market` "cost" 2 requests instead of 13. The
  // instrument was reading its own warm-up. A 404 proves the server is answering and touches
  // no chain, no third party and no cache.
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    try {
      const r = await fetch(`${base}/__prove_stale_probe__`, { signal: AbortSignal.timeout(2000) });
      // the port has to be free before the next boot claims it, so stopping is awaited
      if (r.status > 0) return { base, stop: async () => (stop(p), await sleep(1200)) };
    } catch {}
  }
  stop(p);
  die(`next ${runtime} never came up on ${port}`);
}
function stop(p) {
  try {
    process.kill(-p.pid, "SIGKILL");
  } catch {}
  servers.delete(p);
}
/** `next build` is ~70s, so it runs when the sources under it have actually changed and not
 *  once per section. It does NOT clear `.next/cache`, which section 5 depends on: the stale
 *  entries have to survive the rebuild that switches the app from broken to fixed. */
let current = null;
let builtAs = null;
const useVariant = (v) => {
  VARIANTS[v]();
  current = v;
};
async function ensureBuilt() {
  if (builtAs === current) return;
  execFileSync("npx", ["next", "build"], { cwd: COPY, env: ENV, stdio: ["ignore", "ignore", "inherit"] });
  builtAs = current;
}

const market = async (base, token = CURVE) => {
  const r = await fetch(`${base}/api/token/${token}/market?chain=${CHAIN_KEY}`, { signal: AbortSignal.timeout(60_000) });
  const j = await r.json();
  if (!j.market) die(`/api/token/.../market answered no market: ${JSON.stringify(j).slice(0, 200)}`);
  return j.market;
};
const clearDataCache = () => rmSync(FETCH_CACHE, { recursive: true, force: true });
const entries = () => (existsSync(FETCH_CACHE) ? readdirSync(FETCH_CACHE) : []);

// ── 4. THE SHAPE ON DISK, BOTH RUNTIMES ──────────────────────────────────────────────
console.log("\n── 4. what lands in .next/cache/fetch-cache, under both runtimes ──────────────");

/** One entry, decoded: what it is and how long Next intends to keep it. */
function describe(name) {
  const j = JSON.parse(readFileSync(join(FETCH_CACHE, name), "utf8"));
  const body = Buffer.from(j.data?.body ?? "", "base64").toString("utf8");
  return { kind: j.kind, revalidate: j.revalidate, body };
}

const shapeRuns = [];
for (const runtime of ["dev", "start"]) {
  for (const variant of ["defect", "transport-only", "shipped"]) {
    // `next start` costs a build per variant, so it runs the two that carry the claim:
    // the defect, and the app as it ships. `transport-only` is measured in dev, where it
    // is free, and it is the one that isolates the one-liner in the blocker report.
    if (runtime === "start" && variant === "transport-only") continue;
    useVariant(variant);
    if (runtime === "start") await ensureBuilt();
    clearDataCache();
    const srv = await boot(runtime);
    resetCount();
    const m = await market(srv.base);
    const names = entries();
    const rpc = seen.reqs;
    await srv.stop();
    shapeRuns.push({ runtime, variant, count: names.length, rpc });
    const label = `next ${runtime} / ${variant}`;
    if (variant === "defect") {
      ok(names.length > 0, `${label}: Next persisted ${names.length} response bodies to disk`);
      const rpcEntries = names.map(describe).filter((e) => /"jsonrpc"\s*:\s*"2\.0"/.test(e.body));
      ok(rpcEntries.length > 0, `${label}: and ${rpcEntries.length} of them are JSON-RPC bodies, not page data`);
      ok(
        rpcEntries.every((e) => e.revalidate === 31536000),
        `${label}: every one is filed at revalidate ${rpcEntries[0]?.revalidate} - a year (${rpcEntries.length}/${rpcEntries.length})`,
      );
    } else {
      ok(names.length === 0, `${label}: nothing was written to the Data Cache (${names.length} entries)`);
    }
    ok(Number.isFinite(m.liquidityBase), `${label}: the route still answered (liquidityBase ${m.liquidityBase})`);
  }
}
// The control that makes the three above mean something: they are the SAME request, and the
// only difference between them is one word in the app's own source.
for (const runtime of ["dev", "start"]) {
  const d = shapeRuns.find((r) => r.runtime === runtime && r.variant === "defect");
  const s = shapeRuns.find((r) => r.runtime === runtime && r.variant === "shipped");
  ok(d.count > 0 && s.count === 0, `next ${runtime}: ${d.count} entries with the fix removed, ${s.count} with it in place`);
}

// ── 5. THE READER, END TO END ────────────────────────────────────────────────────────
//
// An entry count is not the claim. The claim is that somebody looking at the page is shown
// a figure the chain has already moved past, so this moves the chain and looks at the page.
//
// The two builds are pointed at the SAME stale entries on disk - the defect run primes them
// and the shipped run is not allowed to clear them - because "the fix works on a clean
// cache" would be true of doing nothing at all.
console.log("\n── 5. the reader: move the curve, restart the process, ask again ──────────────");

const readerRuns = [];
for (const runtime of ["dev", "start"]) {
  console.log(`\n  ── next ${runtime}`);
  useVariant("defect");
  if (runtime === "start") await ensureBuilt();
  clearDataCache();

  let srv = await boot(runtime);
  const before = await market(srv.base);
  const truthBefore = await truthLiquidityBase();
  ok(
    Math.abs(before.liquidityBase - truthBefore) < 1e-9,
    `next ${runtime}: the cold read IS the chain (liquidityBase ${before.liquidityBase} = realBase x 2)`,
  );
  const primed = entries();
  await srv.stop();

  // the chain moves - a real buy, through the real pad
  await buyOnCurve(2);
  const truthAfter = await truthLiquidityBase();
  ok(truthAfter > truthBefore, `next ${runtime}: the chain moved (${truthBefore} -> ${truthAfter} liquidity in base units)`);

  // a FRESH process, over the primed cache. Nothing else changed.
  srv = await boot(runtime);
  resetCount();
  const stale = await market(srv.base);
  const staleRpc = seen.reqs;
  await srv.stop();
  ok(
    stale.liquidityBase === before.liquidityBase,
    `next ${runtime} / DEFECT: the restarted server served the PRE-MOVE figure verbatim (${stale.liquidityBase})`,
  );
  ok(
    Math.abs(stale.liquidityBase - truthAfter) > 1e-9,
    `next ${runtime} / DEFECT: which is NOT what the chain holds (${stale.liquidityBase} vs ${truthAfter})`,
  );
  ok(
    stale.mcapBase === before.mcapBase && stale.priceBase === before.priceBase,
    `next ${runtime} / DEFECT: the price and the market cap are frozen with it (${stale.priceBase} / ${stale.mcapBase})`,
  );

  // Same disk, same chain, same URL. Only the app's source changes.
  // By NAME and not by count: the defect keeps writing while it runs, so the total grows -
  // what has to hold is that every entry the PRIMING run wrote is still lying there when the
  // fixed build answers, or "it followed the chain" would just mean the cache went missing.
  const kept = new Set(entries());
  useVariant("shipped");
  if (runtime === "start") await ensureBuilt();
  const survived = primed.filter((n) => kept.has(n));
  ok(survived.length === primed.length, `next ${runtime}: all ${primed.length} entries the priming run wrote are STILL on disk (${survived.length}/${primed.length}, ${kept.size} total)`);
  srv = await boot(runtime);
  resetCount();
  const fixed = await market(srv.base);
  const fixedRpc = seen.reqs;
  await srv.stop();
  ok(
    Math.abs(fixed.liquidityBase - truthAfter) < 1e-9,
    `next ${runtime} / SHIPPED: the same request over the same stale cache follows the chain (${fixed.liquidityBase})`,
  );
  ok(
    fixed.mcapBase > stale.mcapBase && fixed.priceBase > stale.priceBase,
    `next ${runtime} / SHIPPED: and so do the price and the market cap (${stale.priceBase}/${stale.mcapBase} -> ${fixed.priceBase}/${fixed.mcapBase})`,
  );
  readerRuns.push({ runtime, staleRpc, fixedRpc });
  console.log(`     rpc requests that LEFT the process: ${staleRpc} with the defect, ${fixedRpc} shipped - the difference is what the disk was answering`);
}

// ── 6. THE COST ──────────────────────────────────────────────────────────────────────
//
// `swrCache` (lib/server/cache.ts) exists so a feed of N tokens does not fire 5N calls, and
// it sits IN PROCESS, ahead of the transport - a hit there never reaches fetch at all. So
// the prediction is that `no-store` costs nothing per request and costs exactly the stale
// reads once per process start. Predictions are cheap; this measures it.
console.log("\n── 6. what no-store costs ─────────────────────────────────────────────────────");

useVariant("shipped");
await ensureBuilt(); // section 5 left the shipped build in place, so this is usually free
clearDataCache();
{
  const srv = await boot("start");
  const loads = [];
  const tokenPage = async () => {
    for (const p of ["", "/market", "/trades", "/candles"]) {
      await fetch(`${srv.base}/api/token/${CURVE}${p}?chain=${CHAIN_KEY}`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.text());
    }
  };
  for (let i = 0; i < 3; i++) {
    resetCount();
    await tokenPage();
    loads.push(seen.reqs);
  }
  const feed = [];
  for (let i = 0; i < 2; i++) {
    resetCount();
    for (const u of [`/api/tokens?chain=${CHAIN_KEY}`, `/api/recent-buys?chain=${CHAIN_KEY}`]) {
      await fetch(`${srv.base}${u}`, { signal: AbortSignal.timeout(120_000) }).then((r) => r.text());
    }
    feed.push(seen.reqs);
  }
  await srv.stop();
  console.log(`  a token page (4 endpoints), loaded 3x in one process: ${loads.join(" -> ")} rpc requests`);
  console.log(`  the feed page (tokens + recent-buys), loaded 2x:       ${feed.join(" -> ")} rpc requests`);
  ok(loads[1] === 0 && loads[2] === 0, `a repeat page load costs ZERO rpc requests - swrCache absorbs it, ahead of the transport`);
  ok(feed[1] === 0, `and so does a repeat feed load (${feed[0]} -> ${feed[1]})`);
  // THE ONE PLACE IT COSTS ANYTHING, from section 5's own numbers and not from section 4's:
  // section 4 clears the cache before every run, so its "defect" run WRITES the cache rather
  // than reading it and is cold both ways. The only run where the Data Cache was ever load
  // bearing is the restart in section 5, and there the saving was exactly the stale reads.
  for (const r of readerRuns) {
    ok(
      r.fixedRpc > r.staleRpc,
      `next ${r.runtime}: the whole cost is ${r.fixedRpc - r.staleRpc} extra requests on a COLD PROCESS (${r.staleRpc} -> ${r.fixedRpc}), once, and nothing per request after it`,
    );
  }
  console.log(`  and every one of those requests is a read the defect was answering off a year-old file.`);
}

// ── 7. THE SWEEP ─────────────────────────────────────────────────────────────────────
//
// Two mechanisms protect a server-side fetch, and every one of them must be under one:
//   (a) `cache: "no-store"` on the call itself, or `fetchOptions: { cache: "no-store" }` on
//       the viem transport that makes it;
//   (b) `export const fetchCache = "force-no-store"` on the route handler it runs under,
//       which sets `curRevalidate = 0` for EVERY fetch in that request regardless of who
//       made it - the only lever that reaches a module this round did not own.
// The pages are the gap (b) cannot cover, so they are checked separately.
console.log("\n── 7. the sweep: every server-side fetch and every viem transport ─────────────");

const rel = (p) => p.slice(WEB.length + 1);
const listFiles = (dir, exts) =>
  execFileSync("find", [dir, "-type", "f"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter((f) => exts.some((e) => f.endsWith(e)));

const SERVER_ROOTS = [join(WEB, "lib/server"), join(WEB, "app/api")];
const callSites = [];
for (const root of SERVER_ROOTS) {
  for (const f of listFiles(root, [".ts", ".tsx"])) {
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((ln, i) => {
      if (!/\bfetch\(/.test(ln) || /^\s*(\/\/|\*|\/\*)/.test(ln)) return;
      // 40 lines, because `lib/server/prices.ts` carries a fifteen-line explanation of WHY it
      // says no-store between the call and the word. A window that clipped it would have
      // reported last round's fix as missing, which is the same class of mistake as the bug.
      const window = lines.slice(i, i + 40).join("\n");
      callSites.push({ file: rel(f), line: i + 1, own: /cache:\s*"no-store"/.test(window) });
    });
  }
}
// EVERY viem http transport in the app, wherever it is built. Deliberately matched on the
// call and not on `transport:` - `lib/wagmi.ts` builds a whole map of them inside a `.map()`
// and would not be seen by a narrower pattern, and that is the one that is evaluated in BOTH
// runtimes. An import line is excluded because `import { http } from "viem"` is not a call.
const transports = [];
for (const f of [...listFiles(join(WEB, "lib"), [".ts"]), ...listFiles(join(WEB, "app"), [".ts", ".tsx"])]) {
  const lines = readFileSync(f, "utf8").split("\n");
  lines.forEach((ln, i) => {
    if (!/(^|[^A-Za-z0-9_.])http\(/.test(ln)) return;
    if (/^\s*(\/\/|\*|\/\*|import\b)/.test(ln)) return;
    transports.push({ file: rel(f), line: i + 1, own: /RPC_FETCH|cache:\s*"no-store"/.test(ln) });
  });
}
const routeFiles = execFileSync("find", ["app", "-name", "route.ts"], { cwd: WEB, encoding: "utf8" }).trim().split("\n");
const directed = routeFiles.filter((r) => readFileSync(join(WEB, r), "utf8").includes('export const fetchCache = "force-no-store"'));

console.log("  viem transports:");
for (const t of transports) console.log(`    ${t.own ? "no-store " : "COVERED  "} ${t.file}:${t.line}`);
console.log("  fetch call sites under lib/server + app/api:");
for (const c of callSites) console.log(`    ${c.own ? "no-store " : "COVERED  "} ${c.file}:${c.line}`);

ok(directed.length === routeFiles.length, `every route handler carries the directive (${directed.length}/${routeFiles.length})`);
const clientTs = transports.filter((t) => t.file === "lib/server/client.ts");
ok(clientTs.length === 3 && clientTs.every((t) => t.own), `all three transports in lib/server/client.ts carry no-store (${clientTs.filter((t) => t.own).length}/3)`);
ok(transports.some((t) => t.file === "lib/wagmi.ts" && t.own), "the wagmi transport carries it too - that module is evaluated server-side under ssr: true");

/**
 * THE RESIDUAL SET, NAMED. Each of these is protected by (b) and by nothing else, so each
 * is one deleted directive away from being the same defect. Listing them by name rather
 * than counting them is the point: the assertion is that the set does not GROW, so a new
 * un-marked third-party fetch fails this harness on the day it is written.
 */
const EXPECTED_COVERED = new Set([
  "lib/server/kv.ts", // Upstash REST, POST
  "lib/server/marketdata.ts", // Blockscout REST, GET  <- would freeze holders for a year
  "lib/server/scanner.ts", // Blockscout REST, GET  <- same, on the risk scan
  "lib/server/simulate.ts", // the local anvil the simulator spawns, POST
  "lib/server/preflight.ts", // its own createPublicClient, per-chain probe
  "lib/server/profiles.ts", // the ENS mainnet client
  "app/api/bridge/route.ts", // LI.FI, GET
]);
const covered = [...new Set([...callSites, ...transports].filter((x) => !x.own).map((x) => x.file))];
const surprises = covered.filter((f) => !EXPECTED_COVERED.has(f));
for (const f of covered) console.log(`    covered only by the route directive: ${f}`);
ok(surprises.length === 0, `no NEW un-marked server fetch has appeared${surprises.length ? `: ${surprises.join(", ")}` : ""}`);

// The pages, which no route directive reaches. Both make chain reads; both are now
// no-store at the transport, and their own `revalidate` is what bounds their cost.
for (const p of ["app/sitemap.ts", "app/token/[address]/opengraph-image.tsx"]) {
  const src = readFileSync(join(WEB, p), "utf8");
  const m = src.match(/^export const revalidate = (\d+);/m);
  ok(!!m, `${p} bounds its own cost with revalidate = ${m?.[1]} (the route directive cannot reach a page)`);
}

// ── done ─────────────────────────────────────────────────────────────────────────────
cleanup();
console.log("");
if (problems.length) {
  console.error(`FAIL - ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log("PASS - Next's Data Cache holds no JSON-RPC body, in either runtime, and a reader sees the chain.");
