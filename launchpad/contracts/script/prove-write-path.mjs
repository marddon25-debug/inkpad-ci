#!/usr/bin/env node
/**
 * THE WRITE PATH, WITH THE PRICE FEED PULLED OUT FROM UNDER IT.
 *
 *   ~/.foundry/bin/anvil --port 8600 --silent &
 *   cd contracts && PRIVATE_KEY=0xac09…ff80 MIN_CURVE_VIRTUAL_BASE=400000000000000000 ~/.foundry/bin/forge script script/DeployLocal.s.sol \
 *       --rpc-url http://127.0.0.1:8600 --private-key 0xac09…ff80 --broadcast --slow
 *   node script/prove-write-path.mjs
 *
 * WHY THIS EXISTS. Every `prove-*` script in this repo is a READ-path proof, and the round
 * that fixed `quoteUsdInfo` closed with the observation that nobody had measured what the
 * paths that MOVE VALUE do with a read that did not come back. `kycPayments.ts:107` is the
 * one place that states the distinction ("Deliberately STRICTER than the display path") and
 * refuses `live:false` outright. Whether the TRADE path is equally disciplined was, in that
 * round's own words, "the one place left where an unread value can cost money rather than
 * credibility". A read-path argument about a write path is not an answer. So: sign.
 *
 * WHAT IS REAL HERE. `web/lib/server/actions.ts` is compiled by the app's own tsc and its
 * `trade()` is CALLED - the same function `/api/trade` calls. It picks the venue, wraps and
 * approves, quotes, derives `minOut`, and signs, against a real `Launchpad` + `LaunchRouter`
 * on a local Anvil. Only two modules are stubbed, and neither participates in any number:
 *   • `./client`  - the viem clients + deployed addresses, pointed at this Anvil. Everything
 *                   `actions.ts` reads off it (`addr`, `quotes`, `baseDecimals`, …) comes
 *                   from `deployments/local.json`, i.e. from the chain.
 *   • `./read`    - `launchedTokens`, used ONLY by `walletInfo`, which `trade()` never calls.
 *
 * SIX SECTIONS:
 *   1. every leg (curve buy, curve sell, router buy, router sell) signs a `minOut` that is
 *      EXACTLY the venue's own `eth_call` return, slipped by the app's own bps - to the wei;
 *   2. the fill clears that `minOut` on chain, and the position really moved;
 *   3. THE MEASUREMENT THIS SCRIPT IS FOR: replay every leg from an identical snapshot with
 *      CoinGecko unreachable, and diff the signed `minOut` in WEI. A price feed that can move
 *      a signed number by one wei is a price feed inside the write path;
 *   4. a trade that cannot be priced is NOT SIGNED - the simulation is made to revert and the
 *      wallet's position is asserted unchanged, so there is no `minOut: 0` fallback;
 *   5. the slippage clamp is the only thing between a caller's number and `minOut`, measured
 *      at every boundary the API route can hand it (null, "", NaN, 0, negative, 1e9);
 *   6. the WRITE path's discipline against the DISPLAY path's, on the same dead feed:
 *      `assetUsd()` throws where `quoteUsdInfo()` returns an anchor.
 *
 * LOCAL ONLY. Refuses any RPC that is not a local Anvil holding Anvil's own default account.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8600";
/// Anvil account #1 - publicly known, exists in every anvil, and nowhere else. It is also
/// `ANVIL_DEV_KEY` in web/lib/server/client.ts, i.e. the wallet the app itself falls back to.
///
/// #1 AND NOT #0 ON PURPOSE. DeployLocal launches from #0, so #0 is every fixture's CREATOR,
/// which is also its tax sink: a curve buy signed by #0 pays the tax straight back to #0 and
/// its wallet delta is the GROSS. Every "the quote is the fill" assertion below would then
/// hold for the broken quote too. Trading from a wallet that is nobody's treasury is what
/// makes the tax visible at all. (`prove-app-v2-path.mjs` documents the same trap.)
const ANVIL_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

let passed = 0;
const fail = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};
const ok = (m) => {
  passed++;
  console.log(`  ok  ${m}`);
};
const eq = (got, want, m) => (got === want ? ok(`${m} (${got})`) : fail(`${m}: got ${got}, want ${want}`));

// ─────────────────────────────────────────────────────────────────────────────────────
// 1. stage the app's own modules, compile them with the app's own tsc
// ─────────────────────────────────────────────────────────────────────────────────────
// Staged INSIDE web/ so both tsc and node resolve `viem` from the app's own node_modules -
// the same copy the app ships. Removed on the way out; the leading dot keeps Next off it.
const stage = mkdtempSync(join(WEB, ".provewrite-"));
process.on("exit", () => rmSync(stage, { recursive: true, force: true }));
const src = join(stage, "src");
mkdirSync(join(src, "lib/server"), { recursive: true });
mkdirSync(join(src, "lib/generated"), { recursive: true });

// The real modules, byte for byte, except for one line: `import "server-only"` is a build
// guard for the Next bundler and throws in plain node. Nothing else is touched, and the
// substitution is asserted rather than assumed.
const actionsSrc = readFileSync(join(WEB, "lib/server/actions.ts"), "utf8");
if (!actionsSrc.startsWith('import "server-only";\n')) fail("actions.ts no longer starts with the server-only guard - restage");
writeFileSync(join(src, "lib/server/actions.ts"), actionsSrc.replace('import "server-only";\n', "\n"));
for (const f of ["lib/padShape.ts", "lib/generated/launchpad.abi.ts", "lib/generated/router.abi.ts", "lib/generated/weth.abi.ts"]) {
  cpSync(join(WEB, f), join(src, f));
}
// `prices.ts` for section 6, same treatment.
const pricesSrc = readFileSync(join(WEB, "lib/server/prices.ts"), "utf8");
writeFileSync(join(src, "lib/server/prices.ts"), pricesSrc.replace('import "server-only";\n', "\n"));

// ── the two stubs ────────────────────────────────────────────────────────────────────
// `./read` - `launchedTokens` is imported by actions.ts for `walletInfo` only. `trade()`
// and `launch()` never reach it.
writeFileSync(
  join(src, "lib/server/read.ts"),
  `export type Socials = Record<string, string>;
export async function launchedTokens(_chainKey: string): Promise<{ address: \`0x\${string}\`; symbol: string; name: string }[]> {
  throw new Error("launchedTokens is not part of the write path");
}
`,
);
// `./client` - real viem clients on this Anvil, addresses from deployments/local.json.
const dep = JSON.parse(readFileSync(resolve(CONTRACTS, "deployments/local.json"), "utf8"));
writeFileSync(
  join(src, "lib/server/client.ts"),
  `import { createPublicClient, createWalletClient, defineChain, http, type Address, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
const D = ${JSON.stringify({ ...dep, rpcUrl: RPC })} as const;
export const devAccount = privateKeyToAccount("${ANVIL_KEY}");
const chain = defineChain({ id: D.chainId, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [D.rpcUrl] } } });
const basePublic = createPublicClient({ chain, transport: http(D.rpcUrl) }) as PublicClient;
// ONE INJECTABLE FAILURE, and the same one the connected-wallet stub carries: what does the
// write path do when the LIVE CREATOR TAX is the read that did not come back? Everything else
// - the simulation, the launch record, every balance - still goes to the real chain, so the
// fixture changes exactly one read. A shallow copy rather than a wrapper: viem binds each
// action to the client at creation, so the untouched ones still run against \`basePublic\`.
const publicClient = {
  ...basePublic,
  readContract: (a: any): Promise<any> =>
    process.env.PROVE_BREAK_ANTISNIPE && a?.functionName === "antiSnipe"
      ? Promise.reject(new Error("injected: antiSnipe() unavailable"))
      : basePublic.readContract(a),
} as unknown as PublicClient;
const walletClient = createWalletClient({ account: devAccount, chain, transport: http(D.rpcUrl) });
export interface ChainClients {
  cfg: { key: string; chainId: number; label: string };
  viemChain: typeof chain;
  publicClient: PublicClient;
  walletClient: WalletClient;
  addr: { launchpad: Address; router: Address; weth: Address };
  baseSymbol: string; nativeSymbol: string; baseDecimals: number;
  quotes: { address: string; symbol: string; decimals: number }[];
}
export function clientsFor(_k?: string | null): ChainClients {
  return {
    cfg: { key: "local", chainId: D.chainId, label: "Anvil" },
    viemChain: chain, publicClient, walletClient,
    addr: { launchpad: D.contracts.launchpad as Address, router: D.contracts.router as Address, weth: D.contracts.weth as Address },
    baseSymbol: "WETH", nativeSymbol: "ETH", baseDecimals: 18,
    quotes: [{ address: D.contracts.weth, symbol: "WETH", decimals: 18 }],
  };
}
`,
);

// The APP'S OWN compilerOptions, extended rather than re-guessed: the app compiles with
// `lib: ["dom", …]` and `strict`, and viem's overloads resolve differently without them.
// If actions.ts stops typechecking under the app's own settings, this script stops too.
// ── the CONNECTED-WALLET half ────────────────────────────────────────────────────────
// `lib/client/exec.ts` is the path a real user takes; `lib/server/actions.ts` is only the
// no-wallet fallback (and `requiresConnectedWallet` refuses it off a local node). Proving
// one and arguing about the other is the mistake this audit keeps finding, so the real
// `tradeClient` is compiled and called too. Its three browser-only imports are stubbed:
// `wagmi/actions` onto viem, `@/lib/wagmi` onto nothing, `@/lib/chains` onto this Anvil.
mkdirSync(join(src, "lib/client"), { recursive: true });
for (const f of ["lib/client/exec.ts", "lib/client/v2Math.ts", "lib/generated/pool.abi.ts"]) cpSync(join(WEB, f), join(src, f));
writeFileSync(join(src, "lib/wagmi.ts"), "export const wagmiConfig = {} as const;\n");
writeFileSync(
  join(src, "lib/chains.ts"),
  `import type { Address } from "viem";
const D = ${JSON.stringify({ ...dep, rpcUrl: RPC })} as const;
export interface LaunchpadChain {
  key: string; chainId: number; label: string; feeTier: number;
  baseSymbol: string; baseDecimals: number; nativeSymbol: string;
  contracts: { launchpad: string; router: string; weth: string; v2Router?: string; v2Launcher?: string; v4Launcher?: string; v2DividendRouter?: string };
}
const LOCAL: LaunchpadChain = {
  key: "local", chainId: D.chainId, label: "Anvil", feeTier: D.feeTier,
  baseSymbol: "WETH", baseDecimals: 18, nativeSymbol: "ETH",
  contracts: { launchpad: D.contracts.launchpad, router: D.contracts.router, weth: D.contracts.weth },
};
export const getChain = (_k?: string | null): LaunchpadChain => LOCAL;
// The route asks for the chain by KEY and answers "bad chain" when it is not served, so the
// stub refuses an unknown one rather than serving Anvil for every string.
export const requireChain = (k: string | null | undefined): LaunchpadChain => {
  if (k !== LOCAL.key) throw new Error(\`unknown chain: \${k}\`);
  return LOCAL;
};
// The env switch stands in for a chain whose deployment JSON does not list the quote the
// LAUNCH RECORD names - the only state in which exec.ts probes \`decimals()\` at all.
export const quotesFor = (c: LaunchpadChain) =>
  process.env.PROVE_NO_QUOTE_TABLE ? [] : [{ address: c.contracts.weth as Address, symbol: "WETH", decimals: 18 }];
export const v4LauncherFor = (_c: LaunchpadChain) => "";
export const v2LauncherFor = (_c: LaunchpadChain) => "";
export const hasCustomDividends = (_c: LaunchpadChain) => false;
export const hasV2DividendRouter = (_c: LaunchpadChain) => false;
export const v2DexName = (_c: LaunchpadChain) => "Uniswap v2";
`,
);
// ── the REFERRAL LEDGER's own write path ─────────────────────────────────────────────
// `/api/referral` is the one route that turns a signed trade into a CREDIT, and the unit that
// credit is denominated in used to come from the request body while its magnitude came from
// the chain. Section 8 posts a real receipt at the real handler with a lying body, so the
// route itself is staged here, verbatim, alongside everything it reaches: the ledger, the
// durable store, the signature check, the body cap and the rate limiter. Only `next/server`
// is stubbed, and `NextResponse.json` is a JSON serializer - it participates in no number.
const REFERRAL_CHAIN = [
  ["app/api/referral/route.ts", "lib/server/referralRoute.ts"],
  ["lib/server/referrals.ts", "lib/server/referrals.ts"],
  ["lib/server/kv.ts", "lib/server/kv.ts"],
  ["lib/server/verify.ts", "lib/server/verify.ts"],
  ["lib/server/apiError.ts", "lib/server/apiError.ts"],
  ["lib/server/comments.ts", "lib/server/comments.ts"],
  ["lib/unread.ts", "lib/unread.ts"],
];
for (const [from, to] of REFERRAL_CHAIN) {
  const body = readFileSync(join(WEB, from), "utf8");
  writeFileSync(join(src, to), body.replace('import "server-only";\n', "\n"));
}
// `route.ts` lives at `app/api/referral/route.ts` in the app and at `lib/server/` here, which
// changes nothing it does: every specifier in it is either `@/…` (mapped below, depth-
// independent by construction) or a bare package. Asserted rather than assumed.
{
  const routeSrc = readFileSync(join(src, "lib/server/referralRoute.ts"), "utf8");
  const specs = [...routeSrc.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  const relative = specs.filter((s) => s.startsWith("."));
  if (relative.length) fail(`app/api/referral/route.ts grew a RELATIVE import (${relative.join(", ")}) - restage it at its real depth`);
  if (!routeSrc.includes("quoteSymbol:")) fail("app/api/referral/route.ts no longer passes a quoteSymbol - restage section 8");
}

mkdirSync(join(src, "stubs"), { recursive: true });
// `next/server`, kept to the one member every staged module uses. It is a serializer.
writeFileSync(
  join(src, "stubs/nextServer.ts"),
  `export const NextResponse = {
  json(body: unknown, init?: { status?: number }): Response {
    return new Response(JSON.stringify(body), {
      status: init?.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  },
};
`,
);
writeFileSync(
  join(src, "stubs/wagmiActions.ts"),
  `import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
const chain = defineChain({ id: ${dep.chainId}, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["${RPC}"] } } });
export const account = privateKeyToAccount("${ANVIL_KEY}");
const pub = createPublicClient({ chain, transport: http("${RPC}") });
const wal = createWalletClient({ account, chain, transport: http("${RPC}") });
// wagmi's actions take (config, args); viem's take (args). Nothing else differs for the
// eight this module uses, so each one is a one-line forward - no behaviour of its own.
export const getAccount = (_c: any) => ({ address: account.address, chainId: chain.id });
export const switchChain = async (_c: any, _a: any) => {};
// \`any\` returns because wagmi's own actions are generic over the ABI and infer the exact
// return type; viem's do too, but not through this one-line forward. The modules under test
// cast every read anyway (\`as bigint\`, \`as Address\`), so nothing is loosened that they rely on.
export const readContract = (_c: any, a: any): Promise<any> => {
  // TWO injectable failures, for two questions, and nothing else is touched.
  //   • decimals() - the scale the write path multiplies the user's typed amount by;
  //   • antiSnipe() - the live creator tax the curve buy's minOut is derived from.
  if (process.env.PROVE_BREAK_DECIMALS && a?.functionName === "decimals") return Promise.reject(new Error("injected: decimals() unavailable"));
  if (process.env.PROVE_BREAK_ANTISNIPE && a?.functionName === "antiSnipe") return Promise.reject(new Error("injected: antiSnipe() unavailable"));
  return pub.readContract(a);
};
export const simulateContract = (_c: any, a: any): Promise<any> => pub.simulateContract({ ...a, account: a.account ?? account });
export const waitForTransactionReceipt = (_c: any, a: any): Promise<any> => pub.waitForTransactionReceipt({ hash: a.hash });
export const writeContract = (_c: any, a: any): Promise<any> => wal.writeContract({ ...a, chain, account });
export const getBytecode = (_c: any, a: any): Promise<any> => pub.getBytecode(a);
export const call = (_c: any, a: any): Promise<any> => pub.call(a);
`,
);

const outDir = join(stage, "out");
writeFileSync(
  join(stage, "tsconfig.json"),
  JSON.stringify({
    extends: "../tsconfig.json",
    compilerOptions: {
      noEmit: false, outDir: "./out", rootDir: "./src", module: "es2020", declaration: false, incremental: false,
      paths: { "@/*": ["./src/*"], "wagmi/actions": ["./src/stubs/wagmiActions.ts"], "next/server": ["./src/stubs/nextServer.ts"] },
    },
    include: ["src/**/*.ts"],
  }),
);
execFileSync("npx", ["tsc", "-p", stage], { cwd: WEB, stdio: "inherit" });
writeFileSync(join(outDir, "package.json"), '{"type":"module"}');
// tsc emits the app's own specifiers verbatim (the Next bundler resolves them); node's ESM
// loader resolves neither the extensionless relative ones nor `@/…`. Rewrite the SPECIFIER
// only - not one byte of the modules under test.
const rewrite = (p, depth) => {
  const up = "../".repeat(depth);
  writeFileSync(
    p,
    readFileSync(p, "utf8")
      // relative first: the two rewrites below emit relative specifiers that already carry
      // the extension, and running this pass after them would suffix them twice.
      .replace(/(from\s+")(\.\.?\/[^"]*?)(")/g, (_m, a, spec, z) => `${a}${spec}.js${z}`)
      .replace(/(from\s+")wagmi\/actions(")/g, (_m, a, z) => `${a}${up}stubs/wagmiActions.js${z}`)
      .replace(/(from\s+")next\/server(")/g, (_m, a, z) => `${a}${up}stubs/nextServer.js${z}`)
      .replace(/(from\s+")@\/([^"]*?)(")/g, (_m, a, spec, z) => `${a}${up}${spec}.js${z}`),
  );
};
rewrite(join(outDir, "lib/server/actions.js"), 2);
rewrite(join(outDir, "lib/padShape.js"), 1);
rewrite(join(outDir, "lib/client/exec.js"), 2);
for (const [, to] of REFERRAL_CHAIN) rewrite(join(outDir, to.replace(/\.ts$/, ".js")), to.split("/").length - 1);
const actions = await import(`file://${join(outDir, "lib/server/actions.js")}`);
const prices = await import(`file://${join(outDir, "lib/server/prices.js")}`);
const exec = await import(`file://${join(outDir, "lib/client/exec.js")}`);
if (typeof actions.trade !== "function") fail("web/lib/server/actions.ts did not export trade()");
if (typeof exec.tradeClient !== "function") fail("web/lib/client/exec.ts did not export tradeClient()");
// The referral chain writes a durable blob through `lib/server/kv.ts`, which resolves its
// filesystem fallback from `process.cwd()` AT IMPORT TIME. Own that directory: the repo must
// not grow a `.data/` because a proof ran, and the ledger must start empty every run or a
// second run would answer "duplicate" out of the first run's blob. Absolute paths only, above
// and below - nothing here is resolved relative to the working directory.
process.chdir(stage);
const referralRoute = await import(`file://${join(outDir, "lib/server/referralRoute.js")}`);
const referrals = await import(`file://${join(outDir, "lib/server/referrals.js")}`);
if (typeof referralRoute.POST !== "function") fail("app/api/referral/route.ts did not export POST()");

// ─────────────────────────────────────────────────────────────────────────────────────
// 2. the chain
// ─────────────────────────────────────────────────────────────────────────────────────
const { createPublicClient, http, parseAbi, parseEther, formatEther, decodeFunctionData, parseEventLogs } =
  await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);

const chain = { id: dep.chainId, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(ANVIL_KEY);

const bal = await pub.getBalance({ address: account.address });
if (bal < 1000n * 10n ** 18n) fail(`${RPC} is not a local anvil (anvil #0 holds ${bal} wei) - refusing to sign`);

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
// The pad's OWN shape, resolved the way the app resolves it (lib/padShape.ts). Hand-writing
// a 17-field getLaunch here decodes a pool address into the tickLower int24 slot on a pad
// that predates `gradV2` - the exact failure that module exists to prevent.
const padShape = await import(`file://${join(outDir, "lib/padShape.js")}`);
const padViewAbi = await padShape.padAbiForClient(pub, dep.chainId, dep.contracts.launchpad);
const padAbi = parseAbi([
  "function buy(address,uint256,uint256,uint256) returns (uint256)",
  "function sell(address,uint256,uint256,uint256) returns (uint256)",
]);
const routerAbi = parseAbi([
  "function buy(address,uint256,uint256,address,uint256) returns (uint256)",
  "function sell(address,uint256,uint256,address,uint256) returns (uint256)",
]);
const PAD = dep.contracts.launchpad;
const ROUTER = dep.contracts.router;
const WETH = dep.contracts.weth;

const snap = () => pub.request({ method: "evm_snapshot", params: [] });
const revert = (id) => pub.request({ method: "evm_revert", params: [id] });

// Pick one CURVE token (still on the curve) and one V3-LP token out of the demo set, by
// asking the pad rather than by trusting the fixture's ordering.
// The HIGHEST-taxed of each kind. An untaxed fixture makes every assertion below true for
// the broken quote as well, so the tax is the fixture requirement, not an incidental.
let curveToken = "";
let poolToken = "";
let curveTax = -1;
let poolTax = -1;
for (const t of dep.demoTokens) {
  const st = await pub.readContract({ address: PAD, abi: padViewAbi, functionName: "getLaunch", args: [t] });
  const tax = Number(st.baseTaxBps);
  if (st.mode === 1 && !st.graduated && tax > curveTax) [curveToken, curveTax] = [t, tax];
  if (st.mode === 0 && tax > poolTax) [poolToken, poolTax] = [t, tax];
}
if (!curveToken) fail("the fixture has no live curve launch - re-run DeployLocal");
if (!poolToken) fail("the fixture has no V3-LP launch - re-run DeployLocal");
// THE PREMISE. A trader who is the launch's own tax sink gets the tax handed back and their
// wallet delta is the gross, under which a gross-derived minOut looks perfectly correct.
const tokenAbi = parseAbi([
  "function treasury() view returns (address)",
  "function taxExempt(address) view returns (bool)",
  "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)",
]);
for (const t of [curveToken, poolToken]) {
  const st = await pub.readContract({ address: PAD, abi: padViewAbi, functionName: "getLaunch", args: [t] });
  const treasury = await pub.readContract({ address: t, abi: tokenAbi, functionName: "treasury" });
  if (treasury.toLowerCase() === account.address.toLowerCase()) fail(`the trader is ${t}'s tax sink - the tax would come straight back and this proof would be vacuous`);
  if (await pub.readContract({ address: t, abi: tokenAbi, functionName: "taxExempt", args: [account.address] })) fail(`the trader is tax-exempt on ${t}`);
  if (Number(st.baseTaxBps) === 0) fail(`${t} is untaxed - the tax assertions would prove nothing`);
}
console.log(`trader ${account.address}\ncurve  ${curveToken}\npool   ${poolToken}\n`);

// FIXTURE SETUP, not part of the path under test. `trade()` wraps and approves on its own;
// this is only so the INDEPENDENT raw simulations below (the yardstick) can run at all.
{
  const { createWalletClient } = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
  const w = createWalletClient({ account, chain, transport: http(RPC) });
  const wethAbi = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)"]);
  await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: WETH, abi: wethAbi, functionName: "deposit", value: parseEther("5") }) });
  for (const s of [PAD, ROUTER]) {
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: WETH, abi: wethAbi, functionName: "approve", args: [s, 2n ** 256n - 1n] }) });
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────
// 3. the legs. Each one signs through the app's own trade().
// ─────────────────────────────────────────────────────────────────────────────────────
const SLIP = 200; // the app's DEFAULT_SLIPPAGE_BPS
const applySlippage = (out, bps) => (out * BigInt(10000 - bps)) / 10000n;

/** Run one leg and return everything the assertions need.
 *  `via` selects WHICH of the app's two signers runs it: `actions.trade` is the no-wallet
 *  server fallback, `exec.tradeClient` is the connected wallet, i.e. what a real user signs.
 *  `gross` (curve buy only) is the venue's own RETURN value, captured by an independent raw
 *  simulation before the trade - i.e. exactly the number a naive quote would have used. */
async function leg(name, token, side, amount, slippageBps = SLIP, via = "server") {
  let gross;
  if (name.startsWith("curve") && side === "buy") {
    gross = (await pub.simulateContract({
      account, address: PAD, abi: padAbi, functionName: "buy",
      args: [token, parseEther(amount), 0n, 2n ** 32n * 4n],
    })).result;
  }
  const before = {
    token: await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] }),
    weth: await pub.readContract({ address: WETH, abi: erc20, functionName: "balanceOf", args: [account.address] }),
  };
  const r = via === "client"
    ? await exec.tradeClient("local", token, side, amount, { slippageBps })
    : await actions.trade("local", token, side, amount, slippageBps);
  const rc = await pub.getTransactionReceipt({ hash: r.txHash });
  const tx = await pub.getTransaction({ hash: r.txHash });
  const after = {
    token: await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] }),
    weth: await pub.readContract({ address: WETH, abi: erc20, functionName: "balanceOf", args: [account.address] }),
  };
  return {
    name, side, r, rc, tx, gross,
    expectedOut: BigInt(r.expectedOut),
    minOut: BigInt(r.minOut),
    dToken: after.token - before.token,
    dWeth: after.weth - before.weth,
  };
}

/** The `minOut` that was actually put on the wire, decoded out of the signed calldata.
 *  `trade()`'s return value is a report; this is the argument the chain saw. */
function signedMinOut(tx, onCurve) {
  const d = decodeFunctionData({ abi: onCurve ? padAbi : routerAbi, data: tx.input });
  return d.args[2];
}

// ── the mutation, run FIRST so section 1 cannot be vacuous ───────────────────────────
// `minOut` is only meaningful against the quantity the venue COMPARES it to. Three of the
// four legs return exactly what they check; `Launchpad.buy` returns the GROSS curve output
// and checks `tokensOut - tax >= minTokensOut` (Launchpad.sol:669-674). So the number a
// caller gets back from the simulation is, on that one leg, NOT a valid minOut - and this
// is what happens if you use it anyway.
console.log("SECTION 0  the mutation: minOut taken from the curve buy's RETURN value");
{
  const s = await snap();
  const tax = BigInt((await pub.readContract({ address: curveToken, abi: tokenAbi, functionName: "antiSnipe" }))[0]);
  if (tax === 0n) fail("the curve fixture is untaxed - this section would prove nothing");
  const amt = parseEther("0.05");
  const gross = (await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "buy", args: [curveToken, amt, 0n, 2n ** 32n * 4n] })).result;
  const naive = applySlippage(gross, SLIP); // what quoting off the return value produces
  const net = gross - (gross * tax) / 10000n; // what the pad actually pays, and checks
  console.log(`  tax ${tax}bps  gross ${gross}  net ${net}`);
  console.log(`  naive minOut ${naive}  >  the pad's own check value ${net}   short by ${naive - net} wei`);
  if (naive <= net) fail("the fixture's tax is under the slippage tolerance - re-stage with a taxed curve");
  let reverted = "";
  try {
    await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "buy", args: [curveToken, amt, naive, 2n ** 32n * 4n] });
  } catch (e) {
    reverted = (e.shortMessage ?? e.message).split("\n")[0];
  }
  if (!reverted) fail("the naive minOut did NOT revert - the premise of this whole section is gone");
  ok(`the naive minOut reverts: ${reverted}`);
  await revert(s);
}

console.log("\nSECTION 1-2  every leg: minOut is the venue's own quote, slipped, and the fill clears it");
const legs = [];
legs.push(await leg("curve buy", curveToken, "buy", "0.05"));
legs.push(await leg("curve sell", curveToken, "sell", "1000"));
legs.push(await leg("pool  buy", poolToken, "buy", "0.05"));
legs.push(await leg("pool  sell", poolToken, "sell", "1000"));

for (const L of legs) {
  const onCurve = L.name.startsWith("curve");
  if (L.rc.status !== "success") fail(`${L.name}: the signed transaction reverted`);
  eq(L.minOut, applySlippage(L.expectedOut, SLIP), `${L.name}: minOut == expectedOut slipped ${SLIP}bps`);
  eq(signedMinOut(L.tx, onCurve), L.minOut, `${L.name}: the calldata carries that same minOut`);
  if (L.minOut <= 0n) fail(`${L.name}: signed a zero minOut - that is the sandwich hole`);
  // THE ASSERTION THAT MATTERS. The app's quote is not "about right", it is the fill the
  // wallet measures - so `minOut` is a guarantee about the number the trader keeps.
  const got = L.side === "buy" ? L.dToken : L.dWeth;
  eq(got, L.expectedOut, `${L.name}: the app's quote IS the fill, to the wei`);
  if (got < L.minOut) fail(`${L.name}: fill ${got} is under the signed minOut ${L.minOut}`);
  // …and the tax really left the wallet, so none of the above is the untaxed degenerate case.
  if (L.gross !== undefined && !(got < L.gross)) fail(`${L.name}: the wallet kept the gross (${got}) - the tax did not leave`);
  if (L.gross !== undefined) ok(`${L.name}: kept ${got} of a ${L.gross} gross - the tax left the wallet`);
  const moved = L.side === "buy" ? L.dToken > 0n : L.dToken < 0n;
  if (!moved) fail(`${L.name}: the position did not move`);
}

// ─────────────────────────────────────────────────────────────────────────────────────
// 3b. the same four legs through the CONNECTED-WALLET signer, from the same snapshot
// ─────────────────────────────────────────────────────────────────────────────────────
console.log("\nSECTION 2b  lib/client/exec.ts (the path a real user signs) on the same state");
{
  const s = await snap();
  const clientLegs = [];
  clientLegs.push(await leg("curve buy", curveToken, "buy", "0.05", SLIP, "client"));
  clientLegs.push(await leg("curve sell", curveToken, "sell", "1000", SLIP, "client"));
  clientLegs.push(await leg("pool  buy", poolToken, "buy", "0.05", SLIP, "client"));
  clientLegs.push(await leg("pool  sell", poolToken, "sell", "1000", SLIP, "client"));
  for (const L of clientLegs) {
    const onCurve = L.name.startsWith("curve");
    if (L.rc.status !== "success") fail(`client ${L.name}: the signed transaction reverted`);
    eq(L.minOut, applySlippage(L.expectedOut, SLIP), `client ${L.name}: minOut == expectedOut slipped ${SLIP}bps`);
    eq(signedMinOut(L.tx, onCurve), L.minOut, `client ${L.name}: the calldata carries that same minOut`);
    const got = L.side === "buy" ? L.dToken : L.dWeth;
    eq(got, L.expectedOut, `client ${L.name}: the app's quote IS the fill, to the wei`);
    if (L.gross !== undefined && !(got < L.gross)) fail(`client ${L.name}: the wallet kept the gross - the tax did not leave`);
  }
  await revert(s);
}

// ─────────────────────────────────────────────────────────────────────────────────────
// 4. THE MEASUREMENT. Replay every leg from an identical snapshot, with CoinGecko dead.
// ─────────────────────────────────────────────────────────────────────────────────────
console.log("\nSECTION 3  the same four legs with the USD feed unreachable, diffed in wei");

// Prove the feed really is down for this process before leaning on it: `prices.ts` must
// report the anchor and say `live:false`, which is the exact state `kycPayments` refuses.
const realFetch = globalThis.fetch;
let coingeckoCalls = 0;
globalThis.fetch = async (url, init) => {
  const u = String(url?.url ?? url);
  if (u.includes("coingecko")) {
    coingeckoCalls++;
    throw new Error("ECONNREFUSED (this proof cut the price feed)");
  }
  return realFetch(url, init);
};
const down = await prices.quoteUsdInfo("WETH");
if (down.live !== false) fail(`the feed was not actually cut: quoteUsdInfo says live=${down.live}`);
ok(`feed is down: quoteUsdInfo("WETH") = { usd: ${down.usd}, live: false } (the anchor)`);

const base = await snap();
const replay = [];
replay.push(await leg("curve buy", curveToken, "buy", "0.05"));
replay.push(await leg("curve sell", curveToken, "sell", "1000"));
replay.push(await leg("pool  buy", poolToken, "buy", "0.05"));
replay.push(await leg("pool  sell", poolToken, "sell", "1000"));

// The replay ran from a DIFFERENT chain state than section 1 (those trades moved the book),
// so the two runs are not comparable leg-for-leg. Compare each replayed leg against a
// feed-UP run from the SAME snapshot instead: revert, restore the live feed, run again.
await revert(base);
globalThis.fetch = realFetch;
const control = [];
control.push(await leg("curve buy", curveToken, "buy", "0.05"));
control.push(await leg("curve sell", curveToken, "sell", "1000"));
control.push(await leg("pool  buy", poolToken, "buy", "0.05"));
control.push(await leg("pool  sell", poolToken, "sell", "1000"));

for (let i = 0; i < replay.length; i++) {
  const a = replay[i], b = control[i];
  const dMin = a.minOut - b.minOut;
  const dExp = a.expectedOut - b.expectedOut;
  if (dExp !== 0n) fail(`${a.name}: expectedOut moved by ${dExp} wei when the feed died`);
  if (dMin !== 0n) fail(`${a.name}: minOut moved by ${dMin} wei when the feed died`);
  ok(`${a.name}: feed down vs feed up - minOut delta 0 wei (${a.minOut})`);
}
console.log(`  (coingecko was asked ${coingeckoCalls} time(s) by prices.ts directly, 0 times by trade())`);
if (coingeckoCalls !== 1) fail(`the write path reached the price feed ${coingeckoCalls - 1} extra time(s)`);
ok("trade() made no USD price request at all");

// ─────────────────────────────────────────────────────────────────────────────────────
// 5. a trade that cannot be priced is not signed
// ─────────────────────────────────────────────────────────────────────────────────────
console.log("\nSECTION 4  an unpriceable trade signs nothing");
const before = {
  token: await pub.readContract({ address: poolToken, abi: erc20, functionName: "balanceOf", args: [account.address] }),
  weth: await pub.readContract({ address: WETH, abi: erc20, functionName: "balanceOf", args: [account.address] }),
};
// An address the pad has no launch for. `getLaunch` answers a zeroed struct - a REAL answer,
// not a failed read - so the venue check passes it to the router, whose own call then reverts.
// There is no number to derive a minOut from, and a 0 in that slot is the sandwich hole.
const quiet = console.error; // actions.ts logs the revert itself; that is not this proof's output
console.error = () => {};
const refusal = async (label, run) => {
  let threw = "";
  try {
    await run();
  } catch (e) {
    threw = String(e?.message ?? e);
  }
  console.error = quiet;
  if (!threw) fail(`${label}: an unpriceable buy was signed anyway`);
  if (!/Could not price this trade/i.test(threw)) fail(`${label}: refused, but not for the right reason: ${threw}`);
  ok(`${label} refused: ${threw.split("(signing")[0].trim()}`);
  console.error = () => {};
};
await refusal("server", () => actions.trade("local", WETH, "buy", "0.01"));
await refusal("client", () => exec.tradeClient("local", WETH, "buy", "0.01"));
console.error = quiet;
const after = {
  token: await pub.readContract({ address: poolToken, abi: erc20, functionName: "balanceOf", args: [account.address] }),
  weth: await pub.readContract({ address: WETH, abi: erc20, functionName: "balanceOf", args: [account.address] }),
};
eq(after.token - before.token, 0n, "no tokens were bought");
if (after.weth > before.weth) ok(`no quote was spent on a swap (wrapped ${formatEther(after.weth - before.weth)} WETH and stopped)`);
else eq(after.weth - before.weth, 0n, "no quote was spent");

// ─────────────────────────────────────────────────────────────────────────────────────
// 5b. an unmeasured SCALE is refused too, not defaulted to 18
// ─────────────────────────────────────────────────────────────────────────────────────
// `parseUnits(amount, qdec)` is the multiplier on the sum being signed. An assumed 18 against
// a 6-decimal pairing asset turns a typed "100" into 100,000,000,000,000 raw units, and the
// only thing downstream that notices is the wallet running out of balance.
console.log("\nSECTION 5b  the quote's DECIMALS is a write-path input, so an unread one is refused");
{
  const s = await snap();
  const beforeBal = await pub.readContract({ address: curveToken, abi: erc20, functionName: "balanceOf", args: [account.address] });
  process.env.PROVE_NO_QUOTE_TABLE = "1"; // the deployment does not list this quote…
  process.env.PROVE_BREAK_DECIMALS = "1"; // …and its decimals() does not come back
  let scaleThrew = "";
  try {
    await exec.tradeClient("local", curveToken, "buy", "0.05");
  } catch (e) {
    scaleThrew = String(e?.message ?? e);
  }
  delete process.env.PROVE_NO_QUOTE_TABLE;
  delete process.env.PROVE_BREAK_DECIMALS;
  if (!scaleThrew) fail("a buy was scaled by an ASSUMED 18 and signed");
  if (!/decimals/i.test(scaleThrew)) fail(`refused, but not for the right reason: ${scaleThrew}`);
  ok(`refused: ${scaleThrew.split(" - ")[0]}`);
  const afterBal = await pub.readContract({ address: curveToken, abi: erc20, functionName: "balanceOf", args: [account.address] });
  eq(afterBal - beforeBal, 0n, "nothing was bought off the assumed scale");
  // …and with the table present again the SAME buy goes through, so the guard is not just
  // a permanent refusal wearing a message.
  const back = await leg("curve buy", curveToken, "buy", "0.05", SLIP, "client");
  if (back.rc.status !== "success") fail("the control buy did not go through");
  ok(`the same buy signs once the scale is measured (minOut ${back.minOut})`);
  await revert(s);
}

// ─────────────────────────────────────────────────────────────────────────────────────
// 6. the clamp is the ONLY thing between a caller's number and minOut
// ─────────────────────────────────────────────────────────────────────────────────────
console.log("\nSECTION 5  clampSlippageBps at every boundary /api/trade can hand it");
const clamp = actions.clampSlippageBps;
eq(clamp(undefined), 200, "undefined -> the default");
eq(clamp(NaN), 200, "NaN -> the default");
// `Number(null)` and `Number("")` are both 0, which the clamp reads as the 1bp FLOOR, not as
// "unset" - so /api/trade maps null/""/undefined to undefined BEFORE calling. That mapping is
// the only thing between a stale client omitting the field and a 1bp tolerance on every trade.
eq(clamp(Number("")), 1, "Number('') is 0, and 0 is the floor - which is why the route maps it first");
const routeMap = (v) => (v === null || v === undefined || v === "" ? undefined : Number(v));
eq(clamp(routeMap(null)), 200, "the route's own mapping: null -> the default");
eq(clamp(routeMap("")), 200, "the route's own mapping: '' -> the default");
eq(clamp(0), 1, "0 -> the 1bp floor (0 would make minOut == the quote exactly)");
eq(clamp(-5), 1, "negative -> the 1bp floor");
eq(clamp(1e9), 5000, "absurd -> MAX_SLIPPAGE_BPS");
eq(clamp(250), 250, "a real value passes through");
// And the clamp is load-bearing on the wire, not just in the return value.
await revert(await snap());
const tight = await leg("curve buy @1bp", curveToken, "buy", "0.05", 1);
eq(tight.minOut, applySlippage(tight.expectedOut, 1), "a 1bp tolerance really reaches the calldata");
eq(signedMinOut(tight.tx, true), tight.minOut, "…and it is what the pad was asked to enforce");

// ─────────────────────────────────────────────────────────────────────────────────────
// 7. the write path's discipline vs the display path's, on the same dead feed
// ─────────────────────────────────────────────────────────────────────────────────────
console.log("\nSECTION 6  write-path strictness vs display-path forgiveness on a dead feed");
globalThis.fetch = async (url, init) => {
  const u = String(url?.url ?? url);
  if (u.includes("coingecko")) throw new Error("ECONNREFUSED (this proof cut the price feed)");
  return realFetch(url, init);
};
prices.__resetForTest?.();
const info = await prices.ethUsdInfo();
if (info.live !== false) fail("ethUsdInfo claimed a live price with the feed cut");
ok(`display path: ethUsdInfo() = { usd: ${info.usd}, live: false } - serves the anchor`);
// kycPayments.assetUsd is three lines over that same call; reproduced here rather than
// imported because the module pulls in the KV store and a chain config it does not need.
const assetUsd = async () => {
  const { usd, live } = await prices.ethUsdInfo();
  if (!live || !(usd > 0)) throw Object.assign(new Error("could not read a live ETH price - try again"), { status: 503 });
  return usd;
};
let kycThrew = "";
try {
  await assetUsd();
} catch (e) {
  kycThrew = String(e.message);
}
if (!kycThrew) fail("the payment path priced a $199 fee off the anchor");
ok(`write path: assetUsd() throws instead - "${kycThrew}"`);
globalThis.fetch = realFetch;

// ─────────────────────────────────────────────────────────────────────────────────────
// 8. THE ANTI-SNIPE WINDOW - the state every fixture above was missing
// ─────────────────────────────────────────────────────────────────────────────────────
//
// `creatorTaxBps` used to end `catch { return base }` on BOTH signers, and every assertion in
// this file was blind to it for one reason: `DeployLocal` launches nothing with an elevated
// launch tax, so on every token this script could reach, `base` WAS the live rate and the
// substitution was invisible. Dropping the read changed no number, so nothing went red. The
// fixture, not the assertion, was the hole - the same shape `prove-reader-unread` had to
// stage `hotTax` on the fork to close on the read path.
//
// So this section STAGES ONE: a launch opened at the pad's own `MAX_LAUNCH_TAX` over a 200 bps
// base, with `MAX_LAUNCH_TAX_DURATION` on the clock, both read off the pad rather than typed
// in. The setup is asserted before anything is judged on it, so a pad whose ceiling changed
// stops this section instead of quietly making it vacuous again.
console.log("\nSECTION 7  a launch INSIDE its anti-snipe window, and its live rate refused");
const { launchpadAbi } = await import(`file://${join(outDir, "lib/generated/launchpad.abi.js")}`);
const { createWalletClient: mkWallet } = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const ZERO = "0x0000000000000000000000000000000000000000";
// ANVIL #2, and it has to be a THIRD account: the launch's creator is its own tax sink
// (`_taxSink` pays the creator when no split is configured), so a launch created by the
// trader would hand the tax straight back and every assertion below would hold for the
// broken quote too. #0 is `DeployLocal`'s creator, #1 is the trader, so #2 it is.
const CREATOR_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const creator = privateKeyToAccount(CREATOR_KEY);
if (creator.address.toLowerCase() === account.address.toLowerCase()) fail("the hot launch's creator is the trader - the tax would come straight back");
const creatorWallet = mkWallet({ account: creator, chain, transport: http(RPC) });

const padConstAbi = parseAbi([
  "function MAX_LAUNCH_TAX() view returns (uint16)",
  "function MAX_LAUNCH_TAX_DURATION() view returns (uint32)",
]);
const MAX_TAX = Number(await pub.readContract({ address: PAD, abi: padConstAbi, functionName: "MAX_LAUNCH_TAX" }));
const MAX_WIN = Number(await pub.readContract({ address: PAD, abi: padConstAbi, functionName: "MAX_LAUNCH_TAX_DURATION" }));
const HOT_BASE = 200; // the MEME cap, i.e. the highest steady rate this category may carry
if (!(MAX_TAX > HOT_BASE)) fail(`the pad's MAX_LAUNCH_TAX (${MAX_TAX}) is not above the base - there is no window to stage`);

const hotToken = await (async () => {
  const hash = await creatorWallet.writeContract({
    address: PAD, abi: launchpadAbi, functionName: "launch",
    args: [{
      name: "Hot Tax", symbol: "HOT",
      metadataURI: 'data:application/json;utf8,{"description":"launched inside its anti-snipe window"}',
      mode: 1, category: 0, taxBps: HOT_BASE, lpMode: 0,
      launchTaxBps: MAX_TAX, launchTaxDuration: MAX_WIN,
      quote: ZERO, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: ZERO,
    }],
  });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") fail("staging the hot launch reverted");
  const ev = parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: rc.logs });
  const t = ev[0]?.args?.token;
  if (!t) fail("the pad emitted no Launched event for the hot launch");
  return t;
})();

// ── THE SETUP, asserted. Without these four lines every measurement below is vacuous. ──
const hotSnipe = await pub.readContract({ address: hotToken, abi: tokenAbi, functionName: "antiSnipe" });
const HOT_LIVE = BigInt(hotSnipe[0]);
console.log(`  staged ${hotToken}  currentTax=${hotSnipe[0]}  base=${hotSnipe[1]}  launchTax=${hotSnipe[2]}  timeLeft=${hotSnipe[3]}s`);
eq(Number(hotSnipe[0]), MAX_TAX, "THE SETUP: the staged launch charges the pad's ceiling right now");
eq(Number(hotSnipe[1]), HOT_BASE, "over a base rate that is a different number");
if (Number(hotSnipe[3]) <= 0) fail("the staged window is already closed on the time axis");
ok(`the window is open (${hotSnipe[3]}s left on the time axis, ${hotSnipe[4]} tokens on the sales axis)`);
if ((await pub.readContract({ address: hotToken, abi: tokenAbi, functionName: "treasury" })).toLowerCase() === account.address.toLowerCase()) {
  fail("the trader is the hot launch's tax sink - this section would be vacuous");
}

// ── WHAT THE DROPPED READ COSTS, in wei, on this exact launch ────────────────────────
const HOT_AMT = parseEther("0.05");
{
  const s = await snap();
  const gross = (await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "buy", args: [hotToken, HOT_AMT, 0n, 2n ** 32n * 4n] })).result;
  const paid = gross - (gross * HOT_LIVE) / 10000n; // what the pad pays, and checks minOut against
  const liveMin = applySlippage(paid, SLIP); // minOut off the LIVE rate
  const baseMin = applySlippage(gross - (gross * BigInt(HOT_BASE)) / 10000n, SLIP); // …off the base
  console.log(`  gross tokensOut                    ${gross}`);
  console.log(`  pad pays and checks against        ${paid}`);
  console.log(`  minOut, antiSnipe() read LIVE      ${liveMin}`);
  console.log(`  minOut, antiSnipe() DROPPED        ${baseMin}`);
  console.log(`  overshoot beyond what the pad pays ${baseMin - paid} wei`);
  if (!(liveMin <= paid)) fail("the live-rate minOut does not clear what the pad pays - the fixture is wrong");
  if (!(baseMin > paid)) fail("the base-rate minOut clears anyway - the slippage tolerance swallowed the whole premium");
  let reverted = "";
  try {
    await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "buy", args: [hotToken, HOT_AMT, baseMin, 2n ** 32n * 4n] });
  } catch (e) {
    reverted = (e.shortMessage ?? e.message).split("\n")[0];
  }
  if (!reverted) fail("the base-derived minOut did NOT revert - there is nothing here to fix");
  ok(`the base-derived minOut reverts on chain: ${reverted}`);
  await revert(s);
}

// ── THE CONTROL: with the rate READ, both signers price this launch to the wei ───────
for (const via of ["server", "client"]) {
  const s = await snap();
  const L = await leg("curve buy @hot", hotToken, "buy", "0.05", SLIP, via);
  if (L.rc.status !== "success") fail(`${via}: the hot buy reverted`);
  const paid = L.gross - (L.gross * HOT_LIVE) / 10000n;
  eq(L.expectedOut, paid, `${via}: the quote is the LIVE-rate net, not the base-rate one`);
  eq(L.dToken, L.expectedOut, `${via}: and it is the fill, to the wei`);
  eq(L.minOut, applySlippage(paid, SLIP), `${via}: minOut is that number slipped ${SLIP}bps`);
  eq(signedMinOut(L.tx, true), L.minOut, `${via}: the calldata carries it`);
  if (!(L.dToken < L.gross)) fail(`${via}: the wallet kept the gross - the launch tax did not leave`);
  ok(`${via}: kept ${L.dToken} of a ${L.gross} gross (${MAX_TAX / 100}% left the wallet)`);
  await revert(s);
}

// ── THE REFUSAL: the rate does not come back, and nothing is signed ──────────────────
{
  const s = await snap();
  // Both signers must say the SAME thing, because they sign the same contracts. The constant
  // is exported from each module and compared, so a message that drifts on one side is red.
  eq(exec.UNREAD_TAX_REFUSAL, actions.UNREAD_TAX_REFUSAL, "both signers carry one refusal message");
  // FIXTURE SETUP, not the path under test: hold enough WETH that `ensureQuote` has nothing to
  // wrap. The nonce below is the measurement - "the refusal sent NOTHING" - and a wrap on the
  // way in would be a transaction this section did not mean to count.
  {
    const w = mkWallet({ account, chain, transport: http(RPC) });
    const wethAbi2 = parseAbi(["function deposit() payable"]);
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: WETH, abi: wethAbi2, functionName: "deposit", value: parseEther("2") }) });
  }
  const before = await pub.readContract({ address: hotToken, abi: erc20, functionName: "balanceOf", args: [account.address] });
  const nonceBefore = await pub.getTransactionCount({ address: account.address });
  process.env.PROVE_BREAK_ANTISNIPE = "1";
  const quiet2 = console.error;
  const refuseTax = async (label, run) => {
    let threw = "";
    let status;
    console.error = () => {}; // actions.ts logs its own simulate failures; not this proof's output
    try {
      await run();
    } catch (e) {
      threw = String(e?.message ?? e);
      status = e?.status;
    }
    console.error = quiet2; // RESTORED BEFORE JUDGING, or `fail` writes into the void
    if (!threw) fail(`${label}: a hot-window buy was signed off the BASE rate`);
    if (threw !== exec.UNREAD_TAX_REFUSAL) fail(`${label}: refused, but not for the right reason: ${threw}`);
    ok(`${label} refused: ${threw.split(" - ")[0]}`);
    // AND THE TRADER HAS TO BE TOLD. `apiError.apiFail` surfaces a 4xx message and replaces
    // every 5xx with a bare "trade failed" - so on the server leg the STATUS is what decides
    // whether this refusal reaches the person who asked for it or arrives as a shrug.
    if (label === "server") {
      if (!(Number(status) >= 400 && Number(status) < 500)) {
        fail(`server: refused with status ${status}, which apiFail answers as a generic "trade failed" - the reason never reaches the trader`);
      }
      ok(`and it is carried as a ${status}, which apiFail surfaces verbatim rather than swallowing`);
    }
  };
  await refuseTax("client", () => exec.tradeClient("local", hotToken, "buy", "0.05"));
  await refuseTax("server", () => actions.trade("local", hotToken, "buy", "0.05"));
  console.error = quiet2;
  const after = await pub.readContract({ address: hotToken, abi: erc20, functionName: "balanceOf", args: [account.address] });
  eq(after - before, 0n, "no tokens were bought off the unread rate");
  // THE COST THIS FIX IS ABOUT, measured directly. Signing off the base rate does not lose
  // funds - the pad's own check catches it - it burns the trader's gas on a transaction that
  // was always going to revert. So the assertion is not "the balance is unchanged" (a revert
  // leaves it unchanged too); it is that NOTHING WAS SENT. Under the old `catch { return
  // base }` this is 2, and both of them are reverted `Slippage()` transactions.
  eq((await pub.getTransactionCount({ address: account.address })) - nonceBefore, 0, "and nothing was SENT at all - two refusals, zero transactions, zero gas");

  // ── NARROWING CONTROL 1: the leg that never used the rate is NOT refused. ──────────
  // `Launchpad.sell` returns exactly the quantity it checks, so the creator tax is not an
  // input to its minOut at all. A blanket refusal here would cost trades and buy nothing.
  //
  // A leg that REFUSES here throws out of `leg`, so both controls run through this: a
  // refusal has to arrive as a named failure, not as an uncaught stack trace. The
  // over-strict mutation (refuse on every failed read, whatever the record says) and the
  // unscoped one (ask for the rate on all four legs) are exactly what it catches.
  const mustSign = async (what, run) => {
    try {
      return await run();
    } catch (e) {
      fail(`${what}: refused a trade that never needed the live rate - "${String(e?.message ?? e).split(" - ")[0]}"`);
    }
  };
  delete process.env.PROVE_BREAK_ANTISNIPE;
  const seed = await leg("curve buy @hot", hotToken, "buy", "0.05", SLIP, "client");
  if (seed.rc.status !== "success") fail("could not seed a position to sell");
  process.env.PROVE_BREAK_ANTISNIPE = "1";
  const sold = await mustSign("the hot SELL", () => leg("curve sell @hot", hotToken, "sell", "1000", SLIP, "client"));
  if (sold.rc.status !== "success") fail("the hot SELL reverted with the rate unread");
  eq(sold.dWeth, sold.expectedOut, "CONTROL: the sell still signs with antiSnipe() down, and the quote is still the fill");

  // ── NARROWING CONTROL 2: a launch with NO premium on record still trades. ──────────
  // `LaunchToken.currentTaxBps` returns the base outright when `launchTaxBps <= base`, so on
  // that launch the base is the token's own answer rather than a guess - and that is also
  // every token minted before `antiSnipe()` existed. Refusing those would take the whole
  // pre-window population off the site for a read they never needed.
  const stCurve = await pub.readContract({ address: PAD, abi: padViewAbi, functionName: "getLaunch", args: [curveToken] });
  if (Number(stCurve.launchTaxBps) > Number(stCurve.baseTaxBps)) fail("the control launch carries a premium too - it cannot separate the two cases");
  ok(`CONTROL launch ${curveToken} has no premium on record (launchTax ${stCurve.launchTaxBps} <= base ${stCurve.baseTaxBps})`);
  const settled = await mustSign("a launch with NO premium on record", () => leg("curve buy", curveToken, "buy", "0.05", SLIP, "client"));
  if (settled.rc.status !== "success") fail("a launch with no premium reverted with the rate unread");
  eq(settled.dToken, settled.expectedOut, "CONTROL: it signs with antiSnipe() down, and the base-rate quote IS the fill");
  delete process.env.PROVE_BREAK_ANTISNIPE;
  await revert(s);
}

// ─────────────────────────────────────────────────────────────────────────────────────
// 9. THE REFERRAL LEDGER'S UNIT, taken from the launch record rather than the caller
// ─────────────────────────────────────────────────────────────────────────────────────
//
// `/api/referral` credits a reward computed from volume the server decodes off the receipt -
// and used to denominate it in `body.quoteSymbol`, a string the caller sends. The magnitude
// was measured and the UNIT was a claim, so a trader could move 0.05 WETH and have it
// credited as 0.05 of anything they liked, in a ledger keyed by symbol. Nothing in the accrual
// noticed, because the number was right.
//
// The route reads the symbol off the launch record now. That change had no test, which is the
// same hole as section 7's: the assertion cannot exist without a fixture that makes the two
// sources DISAGREE. So the body lies, deliberately, on a receipt this script signed.
console.log("\nSECTION 8  the referral reward's UNIT, on a real receipt with a lying body");
{
  const s = await snap();
  // A real trade, through the app's own signer, so the receipt is one the route will accept.
  const traded = await leg("curve buy", curveToken, "buy", "0.05", SLIP, "client");
  if (traded.rc.status !== "success") fail("the trade to report did not land");
  const stTraded = await pub.readContract({ address: PAD, abi: padViewAbi, functionName: "getLaunch", args: [curveToken] });
  const TRUE_SYMBOL = "WETH"; // what `clientsFor().quotes` names this launch's quote asset
  const LIE = "USDC"; // what the caller claims, and what the old code would have credited
  if (String(stTraded.quote).toLowerCase() !== WETH.toLowerCase()) fail("the traded launch is not quoted in WETH - restage this section");
  if (TRUE_SYMBOL === LIE) fail("the lie and the truth are the same string - this section proves nothing");

  // The referrer is bound only when the TRADER signed for it, so sign it the way the app does.
  const referrer = "0x1111111111111111111111111111111111111111";
  const sig = await account.signMessage({ message: referrals.referralBindMessage(account.address, referrer) });
  const post = async (body) =>
    (await referralRoute.POST(
      new Request("http://127.0.0.1/api/referral", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": `10.0.0.${Math.floor(Math.random() * 250) + 1}` },
        body: JSON.stringify(body),
      }),
    )).json();

  const res = await post({
    action: "record", chain: "local", trader: account.address, referrer, sig,
    txHash: traded.r.txHash, quoteSymbol: LIE, volume: 999999,
  });
  console.log(`  POST -> ${JSON.stringify(res)}`);
  if (!res.ok) fail(`the route refused a receipt it signed itself: ${JSON.stringify(res)}`);
  const led = await referrals.stats(referrer);
  console.log(`  ledger: rewards=${JSON.stringify(led.rewards)} volume=${JSON.stringify(led.volume)}`);
  const units = Object.keys(led.volume);
  eq(units.length, 1, "the ledger credited exactly one unit");
  eq(units[0], TRUE_SYMBOL, `and it is the LAUNCH RECORD's quote, not the body's "${LIE}"`);
  if (led.volume[LIE] !== undefined) fail(`the caller's unit reached the ledger (${JSON.stringify(led.volume)})`);
  // …and the MAGNITUDE is the receipt's, not the body's 999999 - the half that already worked,
  // asserted here so a regression cannot trade one for the other.
  const credited = led.volume[TRUE_SYMBOL];
  if (!(credited > 0.049 && credited < 0.0501)) fail(`the credited volume is not the 0.05 the receipt moved (${credited})`);
  ok(`the credited volume is the receipt's ${credited} ${TRUE_SYMBOL}, not the body's 999999`);
  eq(led.rewards[TRUE_SYMBOL], (credited * referrals.REFERRAL_BPS) / 10000, `and the reward is ${referrals.REFERRAL_BPS}bps of it, in the same unit`);

  // ── AND THE BODY DOES NOT HAVE TO SAY IT AT ALL. `lib/client/referral.ts` no longer puts
  // either field on the wire, so the credit must be identical when they are absent - a
  // stronger statement than "the lie is ignored", and the one that says the route reads the
  // chain rather than merely distrusting the caller.
  const traded2 = await leg("curve buy", curveToken, "buy", "0.05", SLIP, "client");
  if (traded2.rc.status !== "success") fail("the second trade did not land");
  const res2 = await post({ action: "record", chain: "local", trader: account.address, referrer, sig, txHash: traded2.r.txHash });
  if (!res2.ok) fail(`a body with no quoteSymbol and no volume was refused: ${JSON.stringify(res2)}`);
  const led2 = await referrals.stats(referrer);
  eq(Object.keys(led2.volume).length, 1, "still exactly one unit after a body that named none");
  eq(Object.keys(led2.volume)[0], TRUE_SYMBOL, "and it is still the launch record's");
  eq(led2.trades, 2, "both trades credited");
  await revert(s);
}

process.chdir(CONTRACTS);
rmSync(stage, { recursive: true, force: true });
console.log(
  `\nPASS - ${passed} assertions. Both signers (lib/client/exec.ts and lib/server/actions.ts) derive every\n` +
    `minOut from the quantity the venue's own check compares it to, on all four legs; the USD feed moves\n` +
    `none of them, at zero wei; an unread price, quote, scale or LIVE CREATOR TAX is refused rather than\n` +
    `defaulted; and the referral ledger takes both halves of a credit - the amount and its unit - from\n` +
    `the chain rather than from the caller.`,
);
