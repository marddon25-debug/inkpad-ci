// /api/wallet's featured + tracked tokens (lib/server/actions.ts walletInfo), against a stub chain
// behind viem's REAL readContract (a `custom` transport), so ABI lookups, result decoding and
// viem's own error classes are the production ones.
//
// Production bugs these pin (measured on pad.club, 2026-10-16):
//   - `&tokens=0x3600…` (Arc USDC's ERC-20 face) NEVER appeared as an `external` holding, even on
//     a good call: the tracked path asked viem for symbol/name/decimals against an ABI that only
//     had balanceOf/allowance/approve. viem throws AbiFunctionNotFoundError before any request,
//     and the catch read that as "not an ERC-20" and dropped the row.
//   - that same catch dropped a tracked token whose read was THROTTLED (HTTP 429) without saying
//     so: a wallet that holds it rendered as complete. "Untested is not clean": a read that did
//     not answer marks holdings unread; only an answer that the address is not a token skips it.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    const fromActions = context.parentURL?.endsWith("/lib/server/actions.ts");
    if (fromActions && specifier === "./client") {
      return { url: "data:text/javascript,export const clientsFor=(k)=>globalThis.__walletStub.clientsFor(k);export const devAccount={address:'0x70997970C51812dc3A010C7d01b50e0d17dc79C8'};", shortCircuit: true };
    }
    if (fromActions && specifier === "./read") {
      return { url: "data:text/javascript,export const launchedTokens=(k)=>globalThis.__walletStub.launchedTokens(k);export const getTokenLookup=(k,a)=>globalThis.__walletStub.getTokenLookup(k,a);export const listTokens=async()=>[];", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";

const viem = await import("viem");
const { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, erc20Abi, multicall3Abi, HttpRequestError } = viem;
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";

const WHO = "0xa6274c9b22C127143B201294EDdc51C344444444";
const USDC = "0x3600000000000000000000000000000000000000"; // Arc USDC's ERC-20 face (the `weth` slot)
const PAD = "0x7FEBA5bB54BFEbFd4F93E90716Fe241d0B07091D"; // FEATURED_TOKENS["arc-mainnet"]
const LAUNCH = "0xEd48AB5C1FE3C369e3C06764Fa3a7A524A52353a";
const EOA = "0x1111111111111111111111111111111111111111";
const THROTTLED = "0x2222222222222222222222222222222222222222";

const usdc = { decimals: 6, symbol: "USDC", name: "USDC", balances: { [WHO.toLowerCase()]: 2_398_479_718n } };
const pad = { decimals: 18, symbol: "PAD", name: "PAD", balances: {} };
const launch = { decimals: 18, symbol: "DUKE", name: "ARC DUKE", balances: { [WHO.toLowerCase()]: 3n * 10n ** 18n } };

/** A stub chain: token -> { decimals, symbol, name, balances }. `throttle` answers 429 like Cloudflare. */
function stubChain({ tokens, native = 0n, throttle = new Set(), noMulticall = false }) {
  // Every Arc wallet read asks the base asset's balance: the chain always has it.
  tokens = { [USDC]: usdc, ...tokens };
  const calls = [];
  // `requests` counts upstream JSON-RPC requests (what a public RPC rate-limits); `calls` the token reads inside them.
  const stats = { requests: 0 };
  const throttled = () => new HttpRequestError({ url: "https://rpc.example", status: 429, body: {}, details: '{"code":-32005,"message":"rate limit exceeded"}' });
  // One token call; `null` = no code at this address (a node answers "0x" for an EOA).
  const leg = (to, data) => {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    calls.push(`${to}:${functionName}`);
    const t = tokens[to];
    if (!t) return "0x";
    const value = functionName === "balanceOf" ? (t.balances[args[0].toLowerCase()] ?? 0n) : t[functionName];
    return encodeFunctionResult({ abi: erc20Abi, functionName, result: value });
  };
  const client = createPublicClient({
    transport: custom({
      async request({ method, params }) {
        stats.requests++;
        if (method === "eth_getBalance") return `0x${native.toString(16)}`;
        if (method !== "eth_call") throw new Error(`unexpected ${method}`);
        const to = params[0].to.toLowerCase();
        if (to === MULTICALL3 && !noMulticall) {
          // Multicall3 aggregate3: a throttle refuses the whole REQUEST, as a rate-limited node does.
          const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
          if (args[0].some((c) => throttle.has(c.target.toLowerCase()))) throw throttled();
          return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: args[0].map((c) => ({ success: true, returnData: leg(c.target.toLowerCase(), c.callData) })) });
        }
        if (to === MULTICALL3) return "0x"; // a chain without Multicall3: no code there
        if (throttle.has(to)) throw throttled();
        return leg(to, params[0].data);
      },
    }, { retryCount: 0 }),
  });
  return { client, calls, stats };
}

function install(chain, launched = [], ours = []) {
  const oursSet = new Set(ours.map((a) => a.toLowerCase()));
  globalThis.__walletStub = {
    // The single-token lookup: "ok" for one of our launches, "absent" for anything else.
    getTokenLookup: async (_k, a) => (oursSet.has(String(a).toLowerCase()) ? { state: "ok", token: { address: a } } : { state: "absent", token: null }),
    clientsFor: (key) => ({
      cfg: { key },
      publicClient: chain.client,
      addr: { weth: USDC },
      baseDecimals: 6,
      baseSymbol: "USDC",
      nativeSymbol: "USDC",
    }),
    launchedTokens: async () => launched,
  };
}


const { walletInfo, walletInfoCached } = await import("../lib/server/actions.ts");

test("a tracked ERC-20 the wallet holds is listed as an external holding, read at its own decimals", async () => {
  const chain = stubChain({ tokens: { [USDC]: usdc, [PAD.toLowerCase()]: pad, [LAUNCH.toLowerCase()]: launch }, native: 2_398_479_718_315_552_400_000n });
  install(chain, [{ address: LAUNCH, symbol: "DUKE", name: "ARC DUKE" }]);
  const w = await walletInfo("arc-mainnet", WHO, [USDC]);
  assert.deepEqual(w.unread, []);
  const row = w.holdings.find((h) => h.address.toLowerCase() === USDC);
  assert.ok(row, `the tracked token is a holding: ${JSON.stringify(w.holdings)}`);
  assert.equal(row.external, true);
  assert.equal(row.symbol, "USDC");
  assert.equal(row.name, "USDC");
  assert.equal(row.balance, 2398.479718, "6-dp balance, not divided by 1e18");
  assert.ok(w.holdings.some((h) => h.symbol === "DUKE" && !h.external), "the pad's own launch is still listed");
  assert.ok(!w.holdings.some((h) => h.symbol === "PAD"), "a featured token with a zero balance is not a holding");
});

test("a tracked token's identity is read once per process, not on every poll", async () => {
  const chain = stubChain({ tokens: { [USDC]: usdc, [PAD.toLowerCase()]: pad } });
  install(chain);
  await walletInfo("arc-mainnet", WHO, [USDC]);
  await walletInfo("arc-mainnet", WHO, [USDC]);
  const metaReads = chain.calls.filter((c) => c.startsWith(`${USDC}:`) && !c.endsWith(":balanceOf"));
  assert.equal(metaReads.length, 0, `cached from the first test's read: ${metaReads}`);
  // One balanceOf per poll: the base-asset leg's, which the tracked row reuses (same token).
  assert.equal(chain.calls.filter((c) => c === `${USDC}:balanceOf`).length, 2, "the BALANCE stays live, read once per poll");
});

test("an address that is not a token is skipped without marking the wallet partial", async () => {
  const chain = stubChain({ tokens: { [PAD.toLowerCase()]: pad } });
  install(chain);
  const w = await walletInfo("arc-mainnet", WHO, [EOA]);
  assert.deepEqual(w.unread, []);
  assert.equal(w.holdings.length, 0);
});

test("a throttled tracked read is UNREAD, never a silent omission", async () => {
  const chain = stubChain({ tokens: { [PAD.toLowerCase()]: pad }, throttle: new Set([THROTTLED]) });
  install(chain);
  const w = await walletInfo("arc-mainnet", WHO, [THROTTLED]);
  // The balances go out as ONE batched request, so a refusal leaves the base leg unread too.
  assert.deepEqual(w.unread, ["base", "holdings"]);
  assert.equal(w.holdings.length, 0);
});

test("a throttled identity read on a held token is UNREAD too, and is retried next poll", async () => {
  const T = "0x3333333333333333333333333333333333333333";
  const tok = { decimals: 8, symbol: "TT", name: "Tracked", balances: { [WHO.toLowerCase()]: 5n * 10n ** 8n } };
  let throttleMeta = true;
  const base = stubChain({ tokens: { [T]: tok, [PAD.toLowerCase()]: pad } });
  const client = {
    ...base.client,
    getBalance: base.client.getBalance,
    // identity reads are throttled whether they go one by one or batched in an aggregate3 (walletInfo primes symbol/name/
    // decimals in Multicall3 batches since 2026-11-11: selectors 0x95d89b41 / 0x06fdde03 / 0x313ce567); balances are not
    readContract: (a) => {
      const metaBatch = a.functionName === "aggregate3" && (a.args?.[0] ?? []).some((c) => /^0x(95d89b41|06fdde03|313ce567)/.test(c.callData));
      return throttleMeta && ((a.functionName !== "balanceOf" && a.functionName !== "aggregate3") || metaBatch)
        ? Promise.reject(new HttpRequestError({ url: "https://rpc.example", status: 429 }))
        : base.client.readContract(a);
    },
  };
  install({ client });
  const first = await walletInfo("arc-mainnet", WHO, [T]);
  assert.deepEqual(first.unread, ["holdings"]);
  throttleMeta = false;
  const second = await walletInfo("arc-mainnet", WHO, [T]);
  assert.deepEqual(second.unread, []);
  assert.deepEqual(second.holdings.map((h) => [h.symbol, h.balance, h.external]), [["TT", 5, true]]);
});

test("a failed native or base read is reported as unread, never as a zero balance", async () => {
  const chain = stubChain({ tokens: { [PAD.toLowerCase()]: pad }, throttle: new Set([USDC]) });
  install({ client: { ...chain.client, getBalance: () => Promise.reject(new HttpRequestError({ url: "https://rpc.example", status: 429 })), readContract: chain.client.readContract } });
  const w = await walletInfo("arc-mainnet", WHO, []);
  assert.equal(w.ethBalance, null);
  assert.equal(w.wethBalance, null);
  // (the featured PAD leg rides the same refused batch, so holdings are unread too)
  assert.deepEqual(w.unread.sort(), ["base", "holdings", "native"]);
});

// A featured token can be one of our own launches (PAD is: pad v3 on Arc). When the launch list
// missed it (a refused read there), the row must still open its launch page (/token), not the
// terminal: Portfolio links `external` rows to /terminal and the rest to /token.
test("a featured token that is our launch is NOT external (Portfolio opens /token); another is external (/terminal)", async () => {
  const held = { ...pad, balances: { [WHO.toLowerCase()]: 7n * 10n ** 18n } };
  const other = { decimals: 18, symbol: "MALA", name: "MALA", balances: { [WHO.toLowerCase()]: 2n * 10n ** 18n } };
  const MALA = "0x4f7dc89dc44ad08c20d9680d2ee9cfad69bfda55";
  const chain = stubChain({ tokens: { [PAD.toLowerCase()]: held, [MALA]: other } });
  install(chain, [], [PAD]); // the launch list came back without PAD
  const w = await walletInfo("arc-mainnet", WHO, [MALA]);
  const a = w.holdings.find((h) => h.symbol === "PAD");
  const m = w.holdings.find((h) => h.symbol === "MALA");
  assert.ok(a && m, JSON.stringify(w.holdings));
  assert.equal(a.external, undefined, "our launch: links to /token");
  assert.equal(a.balance, 7);
  assert.equal(m.external, true, "a third-party token: links to /terminal");
});

// Capacity (10k-user audit, 2026-10-31): every balance used to be its own eth_call, two at a time, so one
// Portfolio poll cost 2 + N upstream requests (N = every launch on the chain + tracked tokens) and ~20-50 open
// portfolios exhausted Arc's public RPC. Now: getBalance + ONE aggregate3 per 400 tokens.
const manyLaunches = (n) => Array.from({ length: n }, (_, i) => ({ address: `0x${(0x1000 + i).toString(16).padStart(40, "0")}`, symbol: `T${i}`, name: `T${i}` }));
/** The stub's token table for those launches (none held unless overridden). */
const asTokens = (launched) => Object.fromEntries(launched.map((t) => [t.address, { decimals: 18, symbol: t.symbol, name: t.name, balances: {} }]));

test("a wallet read batches every balance: 2 upstream requests for 200 launches + featured + tracked, not 2 + N", async () => {
  const launched = manyLaunches(200);
  const held = { decimals: 18, symbol: "T7", name: "T7", balances: { [WHO.toLowerCase()]: 4n * 10n ** 18n } };
  const chain = stubChain({ tokens: { ...asTokens(launched), [PAD.toLowerCase()]: pad, [launched[7].address]: held } });
  install(chain, launched);
  const w = await walletInfo("arc-mainnet", WHO, [USDC, EOA]);
  assert.deepEqual(w.unread, []);
  assert.equal(chain.stats.requests, 2, "eth_getBalance + one aggregate3");
  assert.ok(w.holdings.some((h) => h.symbol === "T7" && h.balance === 4), JSON.stringify(w.holdings));
  assert.equal(chain.calls.filter((c) => c === `${USDC}:balanceOf`).length, 1, "the tracked base asset reuses the base leg");
});

test("over 400 tokens the batch splits into chunks, each its own request", async () => {
  const launched = manyLaunches(1000);
  const chain = stubChain({ tokens: { ...asTokens(launched), [PAD.toLowerCase()]: pad } });
  install(chain, launched);
  const w = await walletInfo("arc-mainnet", WHO, []);
  assert.deepEqual(w.unread, []);
  assert.equal(chain.stats.requests, 1 + Math.ceil((1 + 1000 + 1) / 400), "getBalance + ceil(legs / 400) aggregate3 calls");
});

test("a chain without Multicall3 falls back to one read per token, with the same answers", async () => {
  const chain = stubChain({ tokens: { [PAD.toLowerCase()]: pad, [LAUNCH.toLowerCase()]: launch }, noMulticall: true });
  install(chain, [{ address: LAUNCH, symbol: "DUKE", name: "ARC DUKE" }]);
  const w = await walletInfo("arc-mainnet", WHO, [EOA]);
  assert.deepEqual(w.unread, []);
  assert.equal(w.wethBalance, 2398.479718);
  assert.deepEqual(w.holdings.map((h) => [h.symbol, h.balance]), [["DUKE", 3]]);
});

test("walletInfoCached: one upstream read per wallet per window, shared by concurrent callers; partial reads are not kept", async () => {
  const launched = manyLaunches(50);
  const chain = stubChain({ tokens: { ...asTokens(launched), [PAD.toLowerCase()]: pad } });
  install(chain, launched);
  const who = "0x5555555555555555555555555555555555555555";
  const burst = await Promise.all(Array.from({ length: 20 }, () => walletInfoCached("arc-mainnet", who, [])));
  assert.equal(chain.stats.requests, 2, "20 concurrent opens of one wallet = one read");
  assert.ok(burst.every((w) => w === burst[0]));
  await walletInfoCached("arc-mainnet", who, []);
  assert.equal(chain.stats.requests, 2, "a poll inside the window is served from memory");
  await walletInfoCached("arc-mainnet", who.toLowerCase(), []);
  assert.equal(chain.stats.requests, 2, "the key ignores address case");
  await walletInfoCached("arc-mainnet", who, [EOA]);
  assert.equal(chain.stats.requests, 4, "a different tracked set is a different read");

  const bad = stubChain({ tokens: { [PAD.toLowerCase()]: pad }, throttle: new Set([USDC]) });
  install(bad);
  const p = "0x6666666666666666666666666666666666666666";
  assert.deepEqual((await walletInfoCached("arc-mainnet", p, [])).unread, ["base", "holdings"]);
  await walletInfoCached("arc-mainnet", p, []);
  assert.equal(bad.stats.requests, 4, "a partial answer is retried on the next poll, not cached");

  const dev = stubChain({ tokens: { [PAD.toLowerCase()]: pad } });
  install(dev);
  await walletInfoCached("arc-mainnet", undefined, []);
  await walletInfoCached("arc-mainnet", undefined, []);
  assert.equal(dev.stats.requests, 4, "the no-address dev wallet is never cached (TradePanel re-reads it after a trade)");
});
