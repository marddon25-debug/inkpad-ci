// STARKPad polish pass (2026-10-15), offline: Starknet registered as one of the launchpad's chains
// (separate registry, like Solana/NEAR/Stellar/Tron, linking into STARKPad), the real fill read
// from a receipt (the swap toast showed the quote), and the per-account "tokens I traded here" list
// the portfolio reads (a token bought on the Trade tab was missing from the portfolio).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { hash } = await import("starknet");
const D = await import("../lib/starknet/deployments.ts");
const F = await import("../lib/starknet/fills.ts");
const ROOT = new URL("..", import.meta.url).pathname;
const read = (p) => fs.readFileSync(ROOT + p, "utf8");

test("Starknet is a launchpad chain: its own registry, live, linking into STARKPad (not into CHAINS)", () => {
  assert.equal(D.STARKNET_LIVE.length, 1);
  const s = D.starknetChain("starknet");
  assert.ok(s && D.starknetLive(s));
  assert.equal(s.product, "STARKPad");
  assert.ok(s.href.startsWith("/starknet") && s.launchHref === "/starknet#launch" && s.portfolioHref === "/starknet#portfolio");
  assert.match(s.terminalHref, /^\/terminal\/0x[0-9a-f]{64}\?chain=starknet$/);
  assert.equal(D.starknetLive({ ...s, deployed: false }), false);
  assert.equal(D.starknetTokenHref("0xabc"), "/terminal/0xabc?chain=starknet");
  // chains.ts re-exports it (the app-wide entry point), and never puts it in CHAINS (EVM consumers)
  const chains = read("lib/chains.ts");
  assert.match(chains, /export \{ STARKNET_CHAINS, STARKNET_LIVE[^}]*\} from "\.\/starknet\/deployments"/);
});

test("every launchpad surface lists Starknet: switcher, home feed, /chains, /dev, terminal, portfolio", () => {
  assert.match(read("components/Nav.tsx"), /STARKNET_LIVE\)?\.map/);
  // home: STARKPad's launches ride the all-networks feed (lib/server/discover.ts), with a Starknet
  // chip from lib/networks.ts; only Pad's hosts leave it out (next.config.js host rules).
  assert.match(read("app/(site)/page.tsx"), /<DiscoverFeed \/>/);
  assert.match(read("lib/server/discover.ts"), /STARKNET_LIVE\.length[\s\S]*key: "starknet"/);
  assert.match(read("lib/networks.ts"), /STARKNET_LIVE\.map/);
  assert.match(read("components/NetworkPicker.tsx"), /pad \? list\.filter\(\(n\) => n\.family !== "starknet"\) : list/);
  assert.match(read("app/(site)/chains/page.tsx"), /<StarknetChainCards \/>/);
  assert.match(read("components/dev/ProLaunch.tsx"), /key: "starknet"[\s\S]*<StarknetProTab \/>/);
  assert.match(read("app/(site)/terminal/page.tsx"), /<StarknetTerminalExamples \/>/);
  // one all-networks portfolio page, so one Starknet entry on it (signed in or not)
  assert.equal((read("app/(site)/portfolio/page.tsx").match(/<StarknetPortfolioCard \/>/g) ?? []).length, 1);
  // the marks live in ChainMarks.tsx (pure SVG, shared with the OG image); ChainLogo draws them
  assert.match(read("components/ChainMarks.tsx"), /case "starknet":/);
  // the directory card asks for the small summary, which the API answers before its list branch
  const api = read("app/api/starknet/launches/route.ts");
  assert.ok(api.indexOf('!u.searchParams.get("summary")') > 0 && api.indexOf('!u.searchParams.get("summary")') < api.indexOf('u.searchParams.get("summary")) {'));
  // a malformed / older answer never crashes the page that shows the card
  assert.match(read("components/starknet/ChainEntries.tsx"), /typeof d\.stats\.count === "number"/);
});

const T = hash.getSelectorFromName("Transfer");
const ME = "0x" + "a1".repeat(32);
const TOK = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const POOL = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
const SEQ = "0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8";

test("received(): the real fill from receipt Transfers, both layouts, inflows only", () => {
  const ev = [
    // keyed layout (ETH/STRK): pool -> me 1.5e18
    { from_address: TOK, keys: [T, POOL, ME], data: ["0x14d1120d7b160000", "0x0"] },
    // data layout (OZ tokens): pool -> me 0.25e18
    { from_address: TOK, keys: [T], data: [POOL, ME, "0x3782dace9d90000", "0x0"] },
    // the fee this account paid in the same token: not a smaller fill
    { from_address: TOK, keys: [T, ME, SEQ], data: ["0x1000", "0x0"] },
    // another token: ignored
    { from_address: POOL, keys: [T, POOL, ME], data: ["0x999", "0x0"] },
    // an unrelated event of the token: ignored
    { from_address: TOK, keys: [hash.getSelectorFromName("Approval"), ME, POOL], data: ["0x1", "0x0"] },
  ];
  assert.equal(F.received(ev, TOK, ME), 1_750_000_000_000_000_000n);
  // u256 high limb
  assert.equal(F.received([{ from_address: TOK, keys: [T], data: [POOL, ME, "0x0", "0x1"] }], TOK, ME), 1n << 128n);
  // nothing arrived: null (the toast then falls back to the quote, never "0")
  assert.equal(F.received(ev, TOK, "0x1234"), null);
  assert.equal(F.received([], TOK, ME), null);
});

test("the swap toast reports the receipt's fill, and the tx API reads it", () => {
  assert.match(read("components/starknet/SwapBox.tsx"), /waitStarknetTx\(hash, undefined, address \? \{ token: p\.buy\.address, owner: address \}/);
  assert.match(read("components/starknet/SwapBox.tsx"), /fmtUnits\(r\.received \?\? p\.buy\.expected/);
  assert.match(read("app/api/starknet/tx/route.ts"), /received\(rc\.events, token, owner\)/);
});

test("bridge-in: 'Done' only after the arrival swap LANDED (it was toasted on submission)", () => {
  const src = read("components/starknet/bridgeInEngine.ts");
  const i = src.search(/const sh = await executeStarknet\(conn!, (plan\.)?calls\);/);
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 600), /waitStarknetTx\(sh\)[\s\S]*reverted/);
});

test("remembered tokens: per account, newest first, deduped, capped at 20, junk ignored", async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const H = await import("../lib/client/starknetHeld.ts");
  H.rememberStarknetToken(ME, TOK);
  H.rememberStarknetToken(ME, "0x0" + TOK.slice(3)); // same token, other spelling
  H.rememberStarknetToken(ME, POOL);
  H.rememberStarknetToken("", TOK);
  H.rememberStarknetToken(ME, "not-an-address");
  const mine = H.heldStarknetTokens("0x00" + ME.slice(2));
  assert.deepEqual(mine, ["0x" + BigInt(POOL).toString(16), "0x" + BigInt(TOK).toString(16)]);
  for (let i = 1; i <= 30; i++) H.rememberStarknetToken(ME, "0x" + i.toString(16));
  assert.equal(H.heldStarknetTokens(ME).length, 20);
  assert.equal(H.heldStarknetTokens(ME)[0], "0x1e");
  assert.deepEqual(H.heldStarknetTokens("0x99"), []);
  store.set("starkpad:held:v1", "{broken");
  assert.deepEqual(H.heldStarknetTokens(ME), []);
  // the portfolio passes them as extras
  assert.match(read("components/starknet/Portfolio.tsx"), /heldStarknetTokens\(address\)/);
});

// ── Reviewer findings (2026-10-15), each reproduced on a fork / mainnet dry run first ──────────

test("Kyber build answers are decoded: recipient, tokens, amount and minimum must be the user's", async () => {
  const { encodeFunctionData, parseAbi } = await import("viem");
  const K = await import("../lib/starknet/kyberCheck.ts");
  const DESC = "(address srcToken, address dstToken, address[] srcReceivers, uint256[] srcAmounts, address[] feeReceivers, uint256[] feeAmounts, address dstReceiver, uint256 amount, uint256 minReturnAmount, uint256 flags, bytes permit)";
  const abi = parseAbi([`function swap((address callTarget, address approveTarget, bytes targetData, ${DESC} desc, bytes clientData) execution)`, `function swapSimpleMode(address caller, ${DESC} desc, bytes executorData, bytes clientData)`]);
  const USER = "0x1111111111111111111111111111111111111111", BAD = "0x2222222222222222222222222222222222222222";
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", WETH = "0x4200000000000000000000000000000000000006";
  const desc = (o = {}) => ({ srcToken: WETH, dstToken: USDC, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: USER, amount: 10n ** 16n, minReturnAmount: 24_456_942n, flags: 0n, permit: "0x", ...o });
  const swap = (o) => encodeFunctionData({ abi, functionName: "swap", args: [{ callTarget: BAD, approveTarget: BAD, targetData: "0x", desc: desc(o), clientData: "0x" }] });
  const want = { user: USER, fromToken: WETH, toToken: USDC, amount: 10n ** 16n, amountOut: 24_579_842n };
  assert.equal(K.kyberCalldataProblem(swap(), want), "");
  assert.equal(K.kyberCalldataProblem(swap({ dstReceiver: BAD }), want), "recipient"); // the reviewer's mocked attack
  assert.equal(K.kyberCalldataProblem(swap({ dstToken: WETH }), want), "token out");
  assert.equal(K.kyberCalldataProblem(swap({ srcToken: USDC }), want), "token in");
  assert.equal(K.kyberCalldataProblem(swap({ amount: 2n * 10n ** 16n }), want), "amount");
  assert.equal(K.kyberCalldataProblem(swap({ minReturnAmount: 1n }), want), "minimum");
  assert.equal(K.kyberCalldataProblem("0xdeadbeef", want), "calldata");
  // native ETH: 0xEeee… in the router, 0x000… or 0xeeee… on our side
  const nat = swap({ srcToken: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" });
  assert.equal(K.kyberCalldataProblem(nat, { ...want, fromToken: "0x0000000000000000000000000000000000000000" }), "");
  const simple = encodeFunctionData({ abi, functionName: "swapSimpleMode", args: [BAD, desc({ dstReceiver: BAD }), "0x", "0x"] });
  assert.equal(K.kyberCalldataProblem(simple, want), "recipient");
  assert.match(read("lib/server/starknet/srcswap.ts"), /kyberCalldataProblem\(b\.data/);
});

test("launch listing: the 80% floor has the locker's tolerance; the real opening buy is capped in the plan", () => {
  const reg = read("lib/server/starknet/launches.ts");
  assert.match(reg, /pooled \* 1000n < \(supply \|\| 1n\) \* \(owner \? 99n : 799n\)/);
  assert.doesNotMatch(reg, /if \(pooledPct < \(owner \? 10 : 80\)\)/);
  const plan = read("lib/server/starknet/launch.ts");
  assert.match(plan, /bought \* 100n > p\.supplyRaw \* BigInt\(MAX_DEV_BUY_PCT\)\) sim = \{ \.\.\.sim, ok: false/);
  assert.match(plan, /const underCap = /);
});

test("Ekubo-direct sells refund unsold input outside launch windows", () => {
  const sw = read("lib/server/starknet/swap.ts");
  assert.match(sw, /const refundIn = !pool \|\| pool\.path\.length !== 1 \|\| consumed < ekIn \|\| !inWindow;/);
});

test("rewards: read from the token's own locker (v3 launches had no card); claim off at 0", () => {
  assert.match(read("lib/server/starknet/rewards.ts"), /snCall\(token, "locker"\)/);
  assert.match(read("components/starknet/RewardsCard.tsx"), /disabled=\{!!busy \|\| claimable === 0n\}/);
});

test("price path uses the pool's real fee (tier + tax) and the plan's opening cap", () => {
  const lf = read("components/starknet/LaunchForm.tsx");
  assert.match(lf, /poolFee: \(f\.tier === "0\.3" \? 0\.003 : 0\.01\) \+ \(v2 \? f\.taxPct \/ 100 : 0\)/);
  assert.match(lf, /startMcapUsd: plan\?\.price\.startMcapUsd \|\|/);
  assert.doesNotMatch(lf, /Anyone who adds liquidity to that pool earns a share/);
});

test("format: tiny prices carry into the exponent; huge supplies get T/Q", async () => {
  const f = await import("../lib/format.ts");
  assert.equal(f.fmtPrice(9.996e-7), "0.0₅1"); // trailing subscript zeros dropped (2026-12-10 review #15)
  assert.equal(f.fmtPrice(0.00099996), "0.001"); // carries all the way to the plain form
  assert.equal(f.fmtPrice(2.1e-9), "0.0₈21");
  assert.equal(f.fmtCompact(1e15), "1.00Q");
  assert.equal(f.fmtCompact(2.5e12), "2.50T");
});

// ── Open items (2026-10-15, second round) ─────────────────────────────────────────────────────

test("bridge-in arrival swap sells only what this bridge delivered (never the wallet's own funds)", async () => {
  const A = await import("../lib/starknet/arrival.ts");
  assert.equal(A.arrivedAmount(150n, 100n, 80n), 50n); // short delivery: the 50 that arrived, not min(150, 80)
  assert.equal(A.arrivedAmount(300n, 100n, 80n), 80n); // capped by the plan
  assert.equal(A.arrivedAmount(100n, 100n, 80n), 0n); // nothing arrived yet
  assert.equal(A.arrivedAmount(90n, 100n, 80n), 0n); // balance fell (spent elsewhere): never negative
  const src = read("components/starknet/bridgeInEngine.ts");
  assert.match(src, /arrivalBase\.set\(snAddress\(l\.sell\), b\)/); // read before anything is sent
  assert.match(src, /use = arrivedAmount\(BigInt\(h\.raw\), base, BigInt\(l\.amount\)\)/);
  assert.doesNotMatch(src, /const use = have < BigInt\(l\.amount\) \? have : BigInt\(l\.amount\)/);
});

test("launches re-list by the STARKPad locker they were made with (v3 / first v2 included)", async () => {
  const V = await import("../lib/starknet/v2.ts");
  for (const l of ["0x02ac4d26a516f14550b81d57b4b6390ff1366fb0706accf547d397136885911", "0x040c31d53c1e517c13cca0caf5f4fe4ad2e64de0f0c11016ea0eaf4ef628daf1"]) assert.ok(V.STARKPAD_LOCKERS.some((x) => BigInt(x) === BigInt(l)));
  const launch = read("lib/server/starknet/launch.ts");
  assert.match(launch, /for \(const l of STARKPAD_LOCKERS\)/);
  assert.match(launch, /!STARKPAD_LOCKERS\.some\(\(l\) => sameAddress\(lockAt, l\)\)/);
  assert.match(read("lib/server/starknet/launches.ts"), /const preVault = /);
});

test("/chains hero counts Starknet with the other networks", () => {
  const p = read("app/(site)/chains/page.tsx");
  assert.match(p, /chains\.length \+ sn\.networks/);
  assert.match(p, /totals\.tokens \+ sn\.tokens/);
});

test("cold Starknet token page: the first answer is time-boxed basics (partial), never a 10-25 s wait", async () => {
  // A node that never answers: every chain read would hang without the time boxes.
  const http = await import("node:http");
  const hang = http.createServer(() => {});
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  process.env.STARKNET_RPC_URL = `http://127.0.0.1:${hang.address().port}/rpc`;
  process.env.KV_REST_API_URL = "";
  process.env.KV_REST_API_TOKEN = "";
  const { registerHooks } = await import("node:module");
  registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return n("next/server.js", c); return n(s, c); } });
  const T = await import("../lib/server/terminal.ts");
  const t0 = Date.now();
  const d = await T.quickStarknet("0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb");
  const ms = Date.now() - t0;
  hang.close();
  hang.closeAllConnections?.();
  assert.ok(ms < 2500, `took ${ms} ms`);
  assert.equal(d.partial, true);
  assert.equal(d.at, 1); // older than any real copy: never replaces one the page shows
  assert.deepEqual(d.trades, []);
  assert.equal(d.holders.status, "unavailable");
  const page = read("app/(site)/terminal/[address]/page.tsx");
  // (any chain's first answer can be partial now: the trade store answers before the indexer read it)
  assert.match(page, /const partial = !!d\?\.partial;/);
  assert.match(page, /snPartial \? 1500 : starknet \? 5000 : 8000/);
  assert.match(read("lib/server/terminal.ts"), /QUICK_WAIT_MS\)\)\]\);\n  if \(!first\)/);
});
