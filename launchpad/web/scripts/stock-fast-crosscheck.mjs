#!/usr/bin/env node
// STARKPad stocks fast lane: POST-DEPLOY CROSS-CHECK of a deployed StockEscrow against the server code. Read-only:
// views and simulations only, nothing is signed or sent. A go-live step (docs/STOCK_FAST_LANE_GO.md): every line must
// say PASS before the instant flags are turned on.
//   1. class: the escrow runs the pinned audited class.
//   2. quote_hash: the on-chain view `quote_hash(quote)` equals the server's quoteHash(escrow, quote, chainId) for
//      sample quotes (buy and sell, edge values), so a quote the server signs is the one the contract checks.
//   3. events: every event the server decodes (EVENT, INSTANT_EVENT) is a variant of the escrow's Event enum, its
//      selector is the server's constant, and its #[key] count is the one the decoders assume; with --tx, the escrow's
//      events in those receipts all carry a known selector.
//   4. panics: the escrow's "SE: ..." reasons survive simulateCalls (the server's own simulation path) and map through
//      instantError() to the expected user text (quote expired, quote lives too long, zero quote id).
//   node scripts/stock-fast-crosscheck.mjs --escrow 0x... --sender 0x<any deployed account> [--token 0x<listed S- token>] [--tx 0x..,0x..]
// env: STARKNET_RPC_URL (a fork: http://127.0.0.1:<port>/rpc).
import { registerHooks, register } from "node:module";
registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return n("next/server.js", c); return n(s, c); } });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { hash } = await import("starknet");
const A = await import("../lib/starknet/stockFastAbi.ts");
const { simulateCalls } = await import("../lib/server/starknet/sim.ts");

const PINNED_CLASS = "0x225e8e91013a8ae48ef15e781fd285c46db6d2450e1e41a0671e207795e8bf9";
const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
// #[key] fields after the selector, as the decoders read them (escrow.cairo event structs)
const KEYS = { OrderOpened: 3, BuyFilled: 3, SellFilled: 3, Refunded: 2, SwapBuy: 3, SwapSell: 3, InventoryDeposited: 1, InventoryWithdrawn: 1, QuoteKeySet: 0, Paused: 0, PriceBandSet: 1, QuotesVoided: 0 };

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, x, i, arr) => (x.startsWith("--") ? [...acc, [x.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []));
const RPC = (process.env.STARKNET_RPC_URL || "").trim();
if (!args.escrow || !args.sender || !RPC) { console.error("need --escrow, --sender and STARKNET_RPC_URL"); process.exit(2); }
const escrow = "0x" + BigInt(args.escrow).toString(16), sender = "0x" + BigInt(args.sender).toString(16);
const rpc = async (method, params) => { const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 400)); return j.result; };
const call = (fn, cd) => rpc("starknet_call", [{ contract_address: escrow, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => "0x" + BigInt(x).toString(16)) }, "latest"]);
let fails = 0;
const line = (ok, name, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`); };

// 1. class
const cls = await rpc("starknet_getClassHashAt", ["latest", escrow]);
line(BigInt(cls) === BigInt(PINNED_CLASS), "X1 the escrow runs the pinned audited class", cls);

// 2. quote_hash
const chainId = await rpc("starknet_chainId", []);
const head = await rpc("starknet_getBlockWithTxHashes", ["latest"]);
const now = BigInt(head.timestamp);
let token = args.token;
if (!token) { const l = await call("tokens_list", []); token = l[1]; }
const samples = [
  { side: 1, user: sender, token, amountIn: 5_000_000n, amountOut: 27_000_000_000_000_000n, maxFeeBps: 50, validFrom: now, expiry: now + 30n, epoch: 0n, quoteId: "0x1" },
  { side: 2, user: sender, token, amountIn: 10n ** 18n, amountOut: 179_123_456n, maxFeeBps: 100, validFrom: now - 5n, expiry: now + 55n, epoch: 7n, quoteId: "0x" + "f".repeat(62) },
  { side: 1, user: sender, token, amountIn: (1n << 128n) - 1n, amountOut: 1n, maxFeeBps: 0, validFrom: 0n, expiry: 60n, epoch: (1n << 64n) - 1n, quoteId: "0x2" },
];
for (const [i, q] of samples.entries()) {
  const [on] = await call("quote_hash", A.quoteFelts(q));
  const off = A.quoteHash(escrow, q, chainId);
  line(BigInt(on) === BigInt(off), `X2.${i + 1} quote_hash on chain = server quoteHash (${q.side === 1 ? "buy" : "sell"} sample ${i + 1})`, `chain ${on}, server ${off}`);
}

// 3. events
const abi = (await rpc("starknet_getClassAt", ["latest", escrow])).abi;
const abiJ = typeof abi === "string" ? JSON.parse(abi) : abi;
const evEnum = abiJ.find((x) => x.type === "event" && x.kind === "enum" && /::Event$/.test(x.name) && /stock|escrow/i.test(x.name)) ?? abiJ.find((x) => x.type === "event" && x.kind === "enum");
const variants = new Map((evEnum?.variants ?? []).map((v) => [v.name, v.type]));
for (const [name, selector] of Object.entries({ ...A.EVENT, ...A.INSTANT_EVENT })) {
  const ty = variants.get(name);
  const st = ty && abiJ.find((x) => x.type === "event" && x.name === ty);
  const keys = st?.members?.filter((m) => m.kind === "key").length;
  const ok = !!st && BigInt(selector) === BigInt(hash.getSelectorFromName(name)) && (KEYS[name] === undefined || keys === KEYS[name]);
  line(ok, `X3 event ${name}: in the escrow's Event enum, selector ${selector.slice(0, 12)}.., ${keys ?? "?"} key fields`, ok ? "" : `variant ${ty ?? "missing"}, keys ${keys}, expected ${KEYS[name]}`);
}
const known = new Set(Object.values({ ...A.EVENT, ...A.INSTANT_EVENT }).map((x) => BigInt(x)));
const allSel = new Set([...variants.keys()].map((n) => BigInt(hash.getSelectorFromName(n))));
for (const tx of args.tx && args.tx !== true ? String(args.tx).split(",") : []) {
  const rc = await rpc("starknet_getTransactionReceipt", [tx]);
  const mine = (rc.events ?? []).filter((e) => BigInt(e.from_address) === BigInt(escrow));
  const bad = mine.filter((e) => !allSel.has(BigInt(e.keys[0])));
  const decoded = mine.filter((e) => known.has(BigInt(e.keys[0]))).length;
  line(mine.length > 0 && bad.length === 0, `X3r receipt ${tx.slice(0, 12)}..: ${mine.length} escrow events, all selectors in the ABI, ${decoded} decoded by the server`);
}

// 4. SE: panics through the server's simulation path
const cases = [
  { want: "quote expired", q: { validFrom: now - 100n, expiry: now - 50n, quoteId: "0x5e1" } },
  { want: "quote lives too long", q: { validFrom: now - 1n, expiry: now + 100n, quoteId: "0x5e2" } },
  { want: "zero quote id", q: { validFrom: now - 1n, expiry: now + 30n, quoteId: "0x0" } },
];
// the quote must carry the CURRENT epoch, or "quote voided" (checked earlier) answers first
const curEpoch = await call("instant_config", []).then((r) => A.decodeInstantConfig(r)?.quoteEpoch ?? 0n).catch(() => 0n);
const paused = await call("is_paused", []).then((r) => BigInt(r[0]) !== 0n).catch(() => false);
for (const c of cases) {
  const q = { side: 1, user: sender, token, amountIn: 5_000_000n, amountOut: 1n, maxFeeBps: 50, epoch: curEpoch, ...c.q };
  const sim = await simulateCalls(sender, A.swapCalls({ escrow, usdc: SN_USDC, quote: q, minOut: 1n, sig: ["0x1", "0x2"] }));
  const m = A.instantError(sim.revertReason);
  const want = paused ? "swaps are paused" : c.want;
  line(!sim.ok && /SE:/.test(sim.revertReason ?? "") && m.code === want, `X4 "SE: ${want}" passes through simulateCalls and maps to its user text`, `reason "${sim.revertReason}", fix ${m.fix}: ${m.text}`);
}
console.log(fails ? `CROSS-CHECK FAILED: ${fails} line(s)` : "CROSS-CHECK ALL PASS");
process.exit(fails ? 1 : 0);
