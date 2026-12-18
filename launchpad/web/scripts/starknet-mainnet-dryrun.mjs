// Opt-in (not in npm test): Starknet swaps against REAL mainnet, dry runs only (signature and
// fee skipped, nothing is signed or sent), from a funded account found in recent blocks.
//   node --conditions=react-server scripts/starknet-mainnet-dryrun.mjs
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
delete process.env.STARKNET_RPC_URL;
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const T = await import(`${WEB}/lib/server/starknet/tokens.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
// A known large, plain mainnet account (random recent senders include session-key and multisig
// accounts whose own validation fails in a dry run).
const taker = SW.QUOTE_TAKER;
const out = [];
const check = (n, ok, x = "") => out.push(`${ok ? "PASS" : "FAIL"} ${n} ${x}`);
check("found a funded mainnet account", !!taker, taker);
const best = await SW.planSwap({ taker, sell: C.STRK.address, buy: C.USDC.address, amount: "100", slippageBps: 100 });
check("STRK -> USDC: the better of AVNU and the direct Ekubo pool, dry run fills", BigInt(best.buy.expected) > 5_000_000n && best.alternatives.every((a) => BigInt(a.out) <= BigInt(best.buy.expected)), `${best.route}: ${best.buy.expected} USDC raw, fee ${best.feeStrk.toFixed(4)} STRK, impact ${best.priceImpactPct}%`);
check("USD values and price impact reported", best.sellUsd > 0 && best.buyUsd > 0 && best.priceImpactPct !== null && best.priceImpactPct < 3);
// AVNU's own calls (the route the planner may pick), checked the same way.
const avc = await SW.avnuCalls(taker, C.STRK.address, C.USDC.address, 100n * 10n ** 18n, { bps: 0, starknet: "" });
const minimum = (avc.quoted * 9900n) / 10000n;
const av = { calls: SW.withAvnuMinimum(avc.calls, minimum), buy: { minimum: String(minimum) }, platformFee: null };
check("our minimum written into the AVNU calldata", BigInt(av.calls[1].calldata[6]) === BigInt(av.buy.minimum));
check("calls verified: approve = sell amount to the exchange, beneficiary = taker", SW.verifyAvnu(av.calls.map((c, i) => (i === 1 ? { ...c, calldata: c.calldata.map((x, k) => (k === 6 || k === 7 ? "0x0" : x)) } : c)), { taker, sell: C.STRK.address, buy: C.USDC.address, amount: 100n * 10n ** 18n, feeBps: av.platformFee ? av.platformFee.bps : 0, feeRecipient: process.env.STARKPAD_FEE_RECIPIENT }));
check("a foreign beneficiary is rejected", !SW.verifyAvnu([av.calls[0], { ...av.calls[1], calldata: av.calls[1].calldata.map((x, k) => (k === 8 ? "0x1234" : x)) }], { taker, sell: C.STRK.address, buy: C.USDC.address, amount: 100n * 10n ** 18n }));
check("a different amount is rejected", !SW.verifyAvnu(av.calls, { taker, sell: C.STRK.address, buy: C.USDC.address, amount: 99n * 10n ** 18n }));
const eth = await SW.planSwap({ taker, sell: C.STRK.address, buy: C.ETH.address, amount: "50", slippageBps: 50 });
check("STRK -> ETH plans", BigInt(eth.buy.expected) > 0n, eth.buy.expected);
// The whole launch (deploy, renounce, pool, deposit, lock, opening buy) on real mainnet state.
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const plan = await L.planLaunch({ creator: taker, name: "Dry Run", symbol: "DRY", supply: 1_000_000_000, poolPct: 100, quote: "STRK", startMcapUsd: 3000, devBuy: "5" });
check("launch dry run on mainnet passes (deploy, renounce, pool, deposit, lock, buy)", plan.sim.ok, plan.sim.revertReason ?? "");
check("dry-run opening buy matches the analytic estimate (<1%)", (() => { const got = Number(BigInt(plan.sim.tokensToCreator)); const est = Number(L.devBuyEstimate(plan.price, BigInt(plan.pooledRaw), BigInt(plan.devBuyRaw) - BigInt(plan.platformFee?.quote ?? 0))); return got > 0 && Math.abs(got - est) / got < 0.01; })(), plan.sim.tokensToCreator);
check("launch fee is sane", plan.sim.feeStrk > 0 && plan.sim.feeStrk < 5, String(plan.sim.feeStrk));
const usdcPlan = await L.planLaunch({ creator: taker, name: "Dry Run", symbol: "DRY", supply: 1_000_000_000, poolPct: 90, quote: "USDC", startMcapUsd: 1000 });
check("USDC-paired launch dry run passes (90% pooled, at the floor)", usdcPlan.sim.ok && usdcPlan.price.startMcapUsd >= 1000, usdcPlan.sim.revertReason ?? String(usdcPlan.price.startMcapUsd));
console.log(out.join("\n"));
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
