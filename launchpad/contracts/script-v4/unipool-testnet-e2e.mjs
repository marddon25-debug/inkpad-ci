// Arc TESTNET end-to-end for the UniPool stack deployed by DeployUniPoolTestnet.s.sol (everything that touches USDC,
// which forge cannot simulate on Arc). Signs with the OTC harness's throwaway testnet keys (A = owner/maker, B = trader).
//   node script-v4/unipool-testnet-e2e.mjs
import { createPublicClient, createWalletClient, http, parseAbi, encodeAbiParameters, keccak256, formatUnits } from "../../web/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../../web/node_modules/viem/_esm/accounts/index.js";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = "https://rpc.testnet.arc.network";
const chain = { id: 5042002, name: "Arc Testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const D = JSON.parse(readFileSync(new URL("../deployments/unipool-5042002.json", import.meta.url)));
const keys = JSON.parse(readFileSync(new URL("../otc/test-harness/keys.json", import.meta.url)));
const pk = (v) => (typeof v === "string" ? v : v.privateKey || v.pk);
const A = privateKeyToAccount(pk(keys["0"]));
const B = privateKeyToAccount(pk(keys["1"]));
const pub = createPublicClient({ chain, transport: http(RPC) });
const wa = createWalletClient({ chain, transport: http(RPC), account: A });
const wb = createWalletClient({ chain, transport: http(RPC), account: B });
const USDC = "0x3600000000000000000000000000000000000000";
const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";

const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const KEY_T = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const SEEDER = parseAbi([`function add(${KEY_T} k, int24 lo, int24 hi, int256 liquidity)`]);
const SIDE = "(uint8 levels,uint16 firstBps,uint16 stepBps,uint8 curve,uint16 deployBps)";
const BOOK = parseAbi([
  `function createBook(address currency0, address currency1, int24 tickSpacing, bool tokenIsC0, ${SIDE} ask, ${SIDE} bid, (uint16 takerFeeBps,uint16 platformCutBps,uint16 ownerCutBps) fees) returns (uint256)`,
  "function deposit(uint256 bookId, uint256 tokenAmount, uint256 quoteAmount, uint256 minShares) returns (uint256)",
  "function quote(uint256 bookId, bool buy, uint256 amountIn) view returns (uint256 out, uint256 used)",
  "function ladder(uint256 bookId, bool buy) view returns (uint256[] pricesX36, uint256[] remaining)",
  "function owed(address, address) view returns (uint256)",
  "function claimFor(address recipient, address asset) returns (uint256)",
]);
const HOOK = parseAbi(["function owed(address, address) view returns (uint256)", "function claimFor(address recipient, address currency) returns (uint256)", "function currentLpFee(bytes32) view returns (uint24)"]);
const HOP_T = "(uint8 kind,address pool,address tokenOut,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)";
const ROUTER = parseAbi([`function swap((address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,address to,uint256 deadline,uint8 flags,(uint256 amountIn,${HOP_T}[] hops)[] legs) r) payable returns (uint256 out)`]);

const key = { currency0: D.currency0, currency1: D.currency1, fee: 0x800000, tickSpacing: 60, hooks: D.hook };
const bookId = BigInt(D.poolId);
const token = D.token;
const log = {};

async function send(w, req, label) {
  const t0 = Date.now();
  const hash = await w.writeContract({ ...req, chain });
  const rc = await pub.waitForTransactionReceipt({ hash, pollingInterval: 250 });
  const ms = Date.now() - t0;
  console.log(`${rc.status === "success" ? "ok " : "FAIL"} ${label} gas=${rc.gasUsed} ${ms}ms ${hash}`);
  if (rc.status !== "success") throw new Error(`${label} reverted`);
  log[label] = { hash, gas: String(rc.gasUsed), ms };
  return rc;
}
const bal = (t, who) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [who] });
const v4hop = (out) => ({ kind: 2, pool: "0x0000000000000000000000000000000000000000", tokenOut: out, fee: 0x800000, tickSpacing: 60, hooks: D.hook, hookData: "0x" });
const bookHop = (out, buy) => ({ kind: 4, pool: D.book, tokenOut: out, fee: buy ? 1 : 0, tickSpacing: 0, hooks: "0x0000000000000000000000000000000000000000", hookData: encodeAbiParameters([{ type: "uint256" }], [bookId]) });
const dl = () => BigInt(Math.floor(Date.now() / 1000) + 300);

async function main() {
  const max = 2n ** 256n - 1n;
  // ── A: liquidity (full range, ~50 UNIT + ~0.05 USDC at 0.001 USDC/UNIT), the book, a deposit, B's tokens ──
  const newBook = process.argv.includes("--new-book"); // pool + B's setup already done; only a fresh book
  if (!process.argv.includes("--trades-only")) {
    if (!newBook) {
      await send(wa, { address: token, abi: ERC20, functionName: "approve", args: [D.seeder, max] }, "A approve UNIT->seeder");
      await send(wa, { address: USDC, abi: ERC20, functionName: "approve", args: [D.seeder, max] }, "A approve USDC->seeder");
      await send(wa, { address: D.seeder, abi: SEEDER, functionName: "add", args: [key, -887220, 887220, 1_500_000_000_000n] }, "A add liquidity");
    }
    const side = { levels: 5, firstBps: 10, stepBps: 10, curve: 0, deployBps: 5000 };
    await send(wa, { address: D.book, abi: BOOK, functionName: "createBook", args: [D.currency0, D.currency1, 60, D.currency0 === token, side, side, { takerFeeBps: 20, platformCutBps: 2500, ownerCutBps: 2500 }] }, "A createBook");
    await send(wa, { address: token, abi: ERC20, functionName: "approve", args: [D.book, max] }, "A approve UNIT->book");
    await send(wa, { address: USDC, abi: ERC20, functionName: "approve", args: [D.book, max] }, "A approve USDC->book");
    await send(wa, { address: D.book, abi: BOOK, functionName: "deposit", args: [bookId, 20n * 10n ** 18n, 20_000n, 1n] }, "A deposit 20 UNIT + 0.02 USDC");
    if (!newBook) {
      await send(wa, { address: token, abi: ERC20, functionName: "transfer", args: [B.address, 100n * 10n ** 18n] }, "A send B 100 UNIT");
      await send(wb, { address: USDC, abi: ERC20, functionName: "approve", args: [D.router, max] }, "B approve USDC->router");
      await send(wb, { address: token, abi: ERC20, functionName: "approve", args: [D.router, max] }, "B approve UNIT->router");
    }
  }

  // ── B: compare pool-only vs book+pool for the same 0.005 USDC buy (eth_call of the real router), then trade ──
  const amt = 5_000n;
  const routeOf = (legs, flags) => ({ tokenIn: USDC, tokenOut: token, amountIn: amt, minOut: 1n, to: B.address, deadline: dl(), flags, legs });
  const poolOnly = routeOf([{ amountIn: 0n, hops: [v4hop(token)] }], 8);
  const bq = await pub.readContract({ address: D.book, abi: BOOK, functionName: "quote", args: [bookId, true, 3_000n] });
  const split = routeOf([{ amountIn: 3_000n, hops: [bookHop(token, true)] }, { amountIn: 0n, hops: [v4hop(token)] }], 8);
  const simPool = await pub.simulateContract({ account: B, address: D.router, abi: ROUTER, functionName: "swap", args: [poolOnly] });
  const simSplit = await pub.simulateContract({ account: B, address: D.router, abi: ROUTER, functionName: "swap", args: [split] });
  log.compare = { usdcIn: String(amt), poolOnlyOut: String(simPool.result), bookPlusPoolOut: String(simSplit.result), bookQuoteFor3000: String(bq[0]) };
  console.log("pool only out", formatUnits(simPool.result, 18), "| book+pool out", formatUnits(simSplit.result, 18));

  const t0 = await bal(token, B.address);
  split.minOut = (simSplit.result * 99n) / 100n;
  await send(wb, { address: D.router, abi: ROUTER, functionName: "swap", args: [split] }, "B buy 0.005 USDC book+pool");
  const got = (await bal(token, B.address)) - t0;
  log.buyReceived = String(got);
  console.log("B received", formatUnits(got, 18), "UNIT");

  // sell 2 UNIT back through the book (fee on the USDC proceeds)
  const u0 = await bal(USDC, B.address);
  const sell = { tokenIn: token, tokenOut: USDC, amountIn: 2n * 10n ** 18n, minOut: 1n, to: B.address, deadline: dl(), flags: 1, legs: [{ amountIn: 0n, hops: [bookHop(USDC, false)] }] };
  const src = await send(wb, { address: D.router, abi: ROUTER, functionName: "swap", args: [sell] }, "B sell 2 UNIT via book");
  // USDC is Arc's gas token: the balance delta is net of the gas paid, so add it back (18-dp native -> 6-dp ERC-20)
  const gasUsdc = (src.gasUsed * src.effectiveGasPrice) / 10n ** 12n;
  log.sellReceivedUsdc = String((await bal(USDC, B.address)) - u0 + gasUsdc);

  // ── fees: the hook's platform share + the book's platform cut, claimed to the fee wallet (permissionless) ──
  const hookOwed = await pub.readContract({ address: D.hook, abi: HOOK, functionName: "owed", args: [FEE_WALLET, token] });
  const bookOwed = await pub.readContract({ address: D.book, abi: BOOK, functionName: "owed", args: [FEE_WALLET, token] });
  log.feesOwed = { hookPlatformUNIT: String(hookOwed), bookPlatformUNIT: String(bookOwed) };
  console.log("owed to 4444: hook", String(hookOwed), "book", String(bookOwed));
  const w0 = await bal(token, FEE_WALLET);
  if (hookOwed > 0n) await send(wa, { address: D.hook, abi: HOOK, functionName: "claimFor", args: [FEE_WALLET, token] }, "claim hook fees -> 4444");
  if (bookOwed > 0n) await send(wa, { address: D.book, abi: BOOK, functionName: "claimFor", args: [FEE_WALLET, token] }, "claim book fees -> 4444");
  log.feeWalletGotUNIT = String((await bal(token, FEE_WALLET)) - w0);
  console.log("4444 received", log.feeWalletGotUNIT);
  writeFileSync(new URL("../deployments/unipool-5042002-e2e.json", import.meta.url), JSON.stringify(log, null, 2));
}
main().catch((e) => { console.error(e?.shortMessage ?? e); process.exit(1); });
